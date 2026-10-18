import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { parseTree, type ParseError } from "jsonc-parser";
import { readFileWithinRoot } from "../platform/files";
import type { CursorPaths } from "../platform/paths";
import { buffersFitJsonStructureBudget } from "../protocol/jsonStructure";
import { getSshWorkspaceFolderIdentity } from "./workspaceMappingCandidates";

export const MAX_REMOTE_WORKSPACE_URI_BYTES = 16 * 1024;
const MAX_WORKSPACE_METADATA_BYTES = 64 * 1024;
const STAGE_PREFIX = ".cursor-setting-sync-remote-context-";

export interface RemoteWorkspaceRegistrationSource {
  sourceWorkspaceId: string;
  sourceWorkspaceUri: string;
}

interface DirectoryIdentity {
  path: string;
  stat: BigIntStats;
}

interface ExistingIdentity {
  id: string;
  uri: string;
  approved: boolean;
}

export function canRegisterRemoteWorkspaceIdentity(source: RemoteWorkspaceRegistrationSource): boolean {
  try {
    if (typeof source.sourceWorkspaceId !== "string" || !/^[a-f0-9]{32}$/.test(source.sourceWorkspaceId) ||
      typeof source.sourceWorkspaceUri !== "string") return false;
    const bytes = Buffer.from(source.sourceWorkspaceUri, "utf8");
    return bytes.byteLength > 0 && bytes.byteLength <= MAX_REMOTE_WORKSPACE_URI_BYTES &&
      bytes.toString("utf8") === source.sourceWorkspaceUri &&
      getSshWorkspaceFolderIdentity(source.sourceWorkspaceUri) !== null &&
      createHash("md5").update(bytes).digest("hex") === source.sourceWorkspaceId;
  } catch {
    return false;
  }
}

export async function registerRemoteWorkspaceIdentity(
  paths: Pick<CursorPaths, "workspaceStorageRoot" | "extensionStorage">,
  source: RemoteWorkspaceRegistrationSource,
): Promise<{ id: string; uri: string; created: boolean }> {
  if (!canRegisterRemoteWorkspaceIdentity(source)) {
    throw new Error("The incoming SSH folder does not have a verified workspace identity.");
  }
  const roots = await plainDirectoryAncestors(paths.workspaceStorageRoot);
  await assertDirectoriesUnchanged(roots);
  const root = resolve(paths.workspaceStorageRoot);
  const target = join(root, source.sourceWorkspaceId);
  const existing = await lstatOrMissing(target);
  if (existing !== null) {
    const identity = await readExistingIdentity(root, target, existing, roots, source);
    return { id: identity.id, uri: identity.uri, created: false };
  }

  const content = Buffer.from(JSON.stringify({ folder: source.sourceWorkspaceUri,
    cursorSettingSync: { remoteRegistration: 1, workspaceId: source.sourceWorkspaceId } }), "utf8");
  const stageName = `${STAGE_PREFIX}${randomUUID()}.json`;
  const stagePath = join(root, stageName);
  let stageStat: BigIntStats | null = null;
  let targetStat: BigIntStats | null = null;
  try {
    await assertDirectoriesUnchanged(roots);
    const handle = await fs.open(stagePath, "wx", 0o600);
    try {
      stageStat = await handle.stat({ bigint: true });
      if (!stageStat.isFile() || stageStat.nlink !== 1n) throw new Error("The workspace identity staging file is not exclusive.");
      await assertDirectoriesUnchanged(roots);
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertDirectoriesUnchanged(roots);
    try {
      await fs.mkdir(target);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const raced = await lstatOrMissing(target);
      if (raced === null) throw new Error("The workspace directory changed during registration.", { cause: error });
      const identity = await readExistingIdentity(root, target, raced, roots, source);
      return { id: identity.id, uri: identity.uri, created: false };
    }
    targetStat = await fs.lstat(target, { bigint: true });
    await assertDirectoryUnchanged({ path: target, stat: targetStat });
    await assertDirectoriesUnchanged(roots);
    await assertOwnedFile(stagePath, stageStat);
    if (!(await readFileWithinRoot(root, stageName, MAX_WORKSPACE_METADATA_BYTES)).equals(content)) {
      throw new Error("The workspace identity staging content changed.");
    }
    await assertDirectoriesUnchanged(roots);
    await assertDirectoryUnchanged({ path: target, stat: targetStat });
    await fs.link(stagePath, join(target, "workspace.json"));
    await assertDirectoriesUnchanged(roots);
    await assertDirectoryUnchanged({ path: target, stat: targetStat });
    await assertOwnedFile(join(target, "workspace.json"), stageStat);
    if (!(await readFileWithinRoot(root, `${source.sourceWorkspaceId}/workspace.json`, MAX_WORKSPACE_METADATA_BYTES)).equals(content)) {
      throw new Error("The registered workspace identity changed during publication.");
    }
    await assertDirectoriesUnchanged(roots);
    await assertOwnedFile(stagePath, stageStat);
    await fs.unlink(stagePath);
    stageStat = null;
    await assertDirectoriesUnchanged(roots);
    await assertDirectoryUnchanged({ path: target, stat: targetStat });
    const registered = await readExistingIdentity(root, target, targetStat, roots, source);
    return { id: registered.id, uri: registered.uri, created: true };
  } catch (error) {
    if (targetStat !== null) {
      try {
        await assertDirectoriesUnchanged(roots);
        await assertDirectoryUnchanged({ path: target, stat: targetStat });
        await fs.rmdir(target);
      } catch {
        // A populated or replaced directory belongs to its current owner.
      }
    }
    throw error;
  } finally {
    if (stageStat !== null) {
      try {
        await assertDirectoriesUnchanged(roots);
        await assertOwnedFile(stagePath, stageStat);
        await fs.unlink(stagePath);
      } catch {
        // Never remove a replacement file or follow a changed parent.
      }
    }
  }
}

export async function readApprovedRemoteWorkspaceRegistration(
  paths: Pick<CursorPaths, "workspaceStorageRoot" | "extensionStorage">,
  source: RemoteWorkspaceRegistrationSource,
): Promise<boolean> {
  if (!canRegisterRemoteWorkspaceIdentity(source)) return false;
  try {
    const roots = await plainDirectoryAncestors(paths.workspaceStorageRoot);
    const root = resolve(paths.workspaceStorageRoot);
    const target = join(root, source.sourceWorkspaceId);
    const existing = await lstatOrMissing(target);
    if (existing === null) return false;
    return (await readExistingIdentity(root, target, existing, roots, source)).approved;
  } catch {
    return false;
  }
}

async function readExistingIdentity(
  root: string,
  target: string,
  expected: BigIntStats,
  roots: readonly DirectoryIdentity[],
  source: RemoteWorkspaceRegistrationSource,
): Promise<ExistingIdentity> {
  await assertDirectoriesUnchanged(roots);
  await assertDirectoryUnchanged({ path: target, stat: expected });
  const metadataPath = join(target, "workspace.json");
  const before = await lstatOrMissing(metadataPath);
  if (before === null || before.isSymbolicLink() || !before.isFile()) {
    throw new Error("An existing workspace directory has no verified folder identity; it was preserved.");
  }
  const content = await readFileWithinRoot(root, `${source.sourceWorkspaceId}/workspace.json`, MAX_WORKSPACE_METADATA_BYTES);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new Error("The existing workspace metadata is not valid UTF-8.");
  }
  if (!Buffer.from(text, "utf8").equals(content) || !buffersFitJsonStructureBudget([content])) {
    throw new Error("The existing workspace metadata cannot be verified safely.");
  }
  const errors: ParseError[] = [];
  const parsed = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
  const properties = parsed?.children ?? [];
  const field = properties.find(property => property.children?.[0]?.value === "folder");
  const marker = properties.find(property => property.children?.[0]?.value === "cursorSettingSync");
  const approved = marker !== undefined && approvedMarker(marker.children?.[1], source.sourceWorkspaceId);
  if (errors.length !== 0 || parsed?.type !== "object" ||
    (properties.length !== 1 && !(properties.length === 2 && approved)) ||
    properties.some(property => property.type !== "property" || property.children?.length !== 2) ||
    field?.children?.[1]?.type !== "string" || field.children[1].value !== source.sourceWorkspaceUri ||
    properties.filter(property => property.children?.[0]?.value === "folder").length !== 1 ||
    (marker !== undefined && !approved)) {
    throw new Error("The existing workspace metadata does not match the approved SSH folder; it was preserved.");
  }
  await assertDirectoriesUnchanged(roots);
  await assertDirectoryUnchanged({ path: target, stat: expected });
  const after = await assertOwnedFile(metadataPath, before);
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("The existing workspace metadata changed while it was verified.");
  }
  return { id: source.sourceWorkspaceId, uri: source.sourceWorkspaceUri, approved };
}

function approvedMarker(marker: ReturnType<typeof parseTree>, workspaceId: string): boolean {
  if (marker?.type !== "object" || marker.children?.length !== 2 ||
    marker.children.some(property => property.type !== "property" || property.children?.length !== 2)) return false;
  const version = marker.children.find(property => property.children?.[0]?.value === "remoteRegistration");
  const identity = marker.children.find(property => property.children?.[0]?.value === "workspaceId");
  return version?.children?.[1]?.type === "number" && version.children[1].value === 1 &&
    identity?.children?.[1]?.type === "string" && identity.children[1].value === workspaceId;
}

async function plainDirectoryAncestors(path: string): Promise<DirectoryIdentity[]> {
  if (!isAbsolute(path)) throw new Error("The workspace storage root must be absolute.");
  const ancestors: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    ancestors.unshift(current);
    if (dirname(current) === current) break;
  }
  const result: DirectoryIdentity[] = [];
  for (const current of ancestors) {
    const identity = { path: current, stat: await fs.lstat(current, { bigint: true }) };
    await assertDirectoryUnchanged(identity);
    result.push(identity);
  }
  return result;
}

async function assertDirectoriesUnchanged(identities: readonly DirectoryIdentity[]): Promise<void> {
  for (const identity of identities) await assertDirectoryUnchanged(identity);
}

async function assertDirectoryUnchanged(identity: DirectoryIdentity): Promise<void> {
  const current = await fs.lstat(identity.path, { bigint: true });
  if (current.isSymbolicLink() || !current.isDirectory() || !sameIdentity(current, identity.stat)) {
    throw new Error("A workspace registration parent directory changed or is linked.");
  }
}

async function assertOwnedFile(path: string, expected: BigIntStats): Promise<BigIntStats> {
  const current = await fs.lstat(path, { bigint: true });
  if (current.isSymbolicLink() || !current.isFile() || !sameIdentity(current, expected)) {
    throw new Error("A workspace registration file changed or is linked.");
  }
  return current;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

async function lstatOrMissing(path: string): Promise<BigIntStats | null> {
  try { return await fs.lstat(path, { bigint: true }); }
  catch (error) { if (hasCode(error, "ENOENT")) return null; throw error; }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
