import type { BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readApprovedRemoteWorkspaceRegistration } from "../chat/remoteWorkspaceRegistration";
import { readFileWithinRoot } from "../platform/files";
import type { CursorPaths } from "../platform/paths";
import { openDatabase } from "../platform/sqlite";
import { sha256 } from "../protocol/canonical";
import { filterPortableWorkspaceRows } from "../resources/workspaceStatePolicy";
import { WorkspaceDatabaseRecoveryRequiredError } from "../resources/workspaceStorage";
import {
  captureWorkspaceDatabaseSnapshot,
  serializeWorkspaceDatabaseSnapshot,
  type WorkspaceDatabaseLimits,
  type WorkspaceDatabaseSnapshot,
} from "./workspaceDatabaseMerge";

const STAGE_PREFIX = ".cursor-setting-sync-workspace-bootstrap-";
const MAX_METADATA_BYTES = 64 * 1024;

interface DirectoryIdentity {
  path: string;
  stat: BigIntStats;
}

export interface RemoteWorkspaceBootstrapOptions {
  paths: Pick<CursorPaths, "workspaceStorageRoot" | "extensionStorage">;
  targetWorkspaceId: string;
  targetWorkspaceUri: string;
  incoming: WorkspaceDatabaseSnapshot;
  limits?: Partial<WorkspaceDatabaseLimits>;
  supportsSubagentTypeName?: boolean;
  ensureExclusiveAccess: () => Promise<void>;
  applyStagedDatabase: (stagePath: string, beforeDestructiveWrite: () => Promise<void>) => Promise<string>;
}

export async function bootstrapApprovedRemoteWorkspaceDatabase(options: RemoteWorkspaceBootstrapOptions): Promise<string | null> {
  serializeWorkspaceDatabaseSnapshot(options.incoming, options.limits);
  const hasHeaders = options.incoming.tables.some(table => table.name === "composerHeaders");
  const hasSubagentTypeName = options.incoming.tables.some(table => table.name === "composerHeaders" && table.columns.includes("subagentTypeName"));
  if (hasSubagentTypeName && options.supportsSubagentTypeName !== true && options.incoming.tables.some(table =>
    table.name === "composerHeaders" && table.rows.some(row => row.values[table.columns.indexOf("subagentTypeName")]?.type !== "null"))) {
    throw new Error("The local Cursor schema cannot preserve populated composerHeaders.subagentTypeName values.");
  }
  const userVersion = options.incoming.sqliteUserVersion;
  const source = { sourceWorkspaceId: options.targetWorkspaceId, sourceWorkspaceUri: options.targetWorkspaceUri };
  if (!await readApprovedRemoteWorkspaceRegistration(options.paths, source)) return null;
  const root = resolve(options.paths.workspaceStorageRoot);
  const directory = join(root, options.targetWorkspaceId);
  const target = join(directory, "state.vscdb");
  if (await lstatOrMissing(target) !== null) return null;
  const parents = await plainDirectoryAncestors(directory);
  const approvedDirectory = parents[parents.length - 1]!;
  const metadataPath = join(directory, "workspace.json");
  const metadata = await fs.lstat(metadataPath, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) {
    throw new Error("The remote workspace approval metadata is not an exclusive regular file.");
  }
  const metadataBytes = await readFileWithinRoot(root, `${options.targetWorkspaceId}/workspace.json`, MAX_METADATA_BYTES);
  const stagePath = join(root, `${STAGE_PREFIX}${randomUUID()}.vscdb`);
  let stage: BigIntStats | null = null;
  let published = false;
  const beforeWrite = async () => {
    await options.ensureExclusiveAccess();
    await assertDirectoriesUnchanged(parents);
    const currentDirectory = await fs.lstat(directory, { bigint: true });
    if (!sameGeneration(currentDirectory, approvedDirectory.stat)) {
      throw new Error("The approved remote workspace directory changed before database publication.");
    }
    const currentMetadata = await fs.lstat(metadataPath, { bigint: true });
    if (!sameIdentity(currentMetadata, metadata) || !sameGeneration(currentMetadata, metadata) ||
        !currentMetadata.isFile() || currentMetadata.isSymbolicLink() || currentMetadata.nlink !== 1n ||
        !(await readFileWithinRoot(root, `${options.targetWorkspaceId}/workspace.json`, MAX_METADATA_BYTES)).equals(metadataBytes) ||
        !await readApprovedRemoteWorkspaceRegistration(options.paths, source)) {
      throw new Error("The approved remote workspace metadata changed before database publication.");
    }
    await assertAbsent(target);
    await assertNoSidecars(target);
    if (stage !== null) await assertOwnedStage(stagePath, stage, 1n);
    await assertDirectoriesUnchanged(parents);
  };
  const cleanupStage = async () => {
    if (stage === null) return;
    try {
      await assertDirectoriesUnchanged(parents.slice(0, -1));
      const current = await fs.lstat(stagePath, { bigint: true });
      if (current.isFile() && !current.isSymbolicLink() && sameIdentity(current, stage)) await fs.unlink(stagePath);
    } catch {
      // A replaced staging path or changed parent belongs to its current owner.
    }
  };
  try {
    await beforeWrite();
    const handle = await fs.open(stagePath, "wx", 0o600);
    try {
      stage = await handle.stat({ bigint: true });
      await assertOwnedStage(stagePath, stage, 1n);
    } finally { await handle.close(); }
    await beforeWrite();
    const database = openDatabase(stagePath);
    try {
      database.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; " +
        "CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); " +
        "CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB)");
      if (hasHeaders) {
        database.exec("CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER," +
          "lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT" +
          (hasSubagentTypeName && options.supportsSubagentTypeName === true ? ",subagentTypeName TEXT)" : ")"));
      }
      database.exec(`PRAGMA user_version=${userVersion}`);
    } finally { database.close(); }
    await beforeWrite();
    const appliedHash = await options.applyStagedDatabase(stagePath, beforeWrite);
    if (!/^[a-f0-9]{64}$/u.test(appliedHash)) throw new Error("The staged workspace database has no verified snapshot hash.");
    await beforeWrite();
    await assertNoSidecars(stagePath);
    const sealed = await assertOwnedStage(stagePath, stage, 1n);
    const actual = captureWorkspaceDatabaseSnapshot(stagePath, {
      workspaceId: options.incoming.workspaceId,
      databaseWorkspaceId: options.targetWorkspaceId,
      includeComposerHeaders: true,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
    if (sha256(serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(actual.snapshot), options.limits)) !== appliedHash ||
        !sameGeneration(await assertOwnedStage(stagePath, stage, 1n), sealed)) {
      throw new Error("The staged workspace database does not match its verified applied snapshot.");
    }
    const stagedHandle = await fs.open(stagePath, "r+");
    try {
      if (!sameIdentity(await stagedHandle.stat({ bigint: true }), stage)) throw new Error("The staged workspace database changed before sync.");
      await stagedHandle.sync();
    } finally { await stagedHandle.close(); }
    await beforeWrite();
    if (!sameGeneration(await assertOwnedStage(stagePath, stage, 1n), sealed)) {
      throw new Error("The staged workspace database changed before publication.");
    }
    // A fully merged file becomes visible atomically; an existing database always wins.
    await fs.link(stagePath, target);
    published = true;
    await options.ensureExclusiveAccess();
    await assertDirectoriesUnchanged(parents);
    const publishedFile = await assertOwnedStage(target, stage, 2n);
    const publishedMetadata = await fs.lstat(metadataPath, { bigint: true });
    if (publishedFile.size !== sealed.size || publishedFile.mtimeNs !== sealed.mtimeNs ||
        !sameIdentity(publishedMetadata, metadata) || !sameGeneration(publishedMetadata, metadata) || publishedMetadata.nlink !== 1n ||
        !(await readFileWithinRoot(root, `${options.targetWorkspaceId}/workspace.json`, MAX_METADATA_BYTES)).equals(metadataBytes) ||
        !await readApprovedRemoteWorkspaceRegistration(options.paths, source)) {
      throw new Error("The new remote workspace database or approval changed during publication.");
    }
    await assertNoSidecars(target);
    try {
      await assertOwnedStage(stagePath, stage, 2n);
      await fs.unlink(stagePath);
      const exclusive = await assertOwnedStage(target, stage, 1n);
      if (exclusive.size !== sealed.size || exclusive.mtimeNs !== sealed.mtimeNs) {
        throw new Error("The new workspace database changed while removing its staging alias.");
      }
    } catch (error) {
      throw new WorkspaceDatabaseRecoveryRequiredError(
        `The new workspace database staging alias could not be safely released: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await options.ensureExclusiveAccess();
    await assertDirectoriesUnchanged(parents);
    const finalMetadata = await fs.lstat(metadataPath, { bigint: true });
    const finalTarget = await assertOwnedStage(target, stage, 1n);
    if (finalTarget.size !== sealed.size || finalTarget.mtimeNs !== sealed.mtimeNs ||
        !sameIdentity(finalMetadata, metadata) || !sameGeneration(finalMetadata, metadata) || finalMetadata.nlink !== 1n ||
        !(await readFileWithinRoot(root, `${options.targetWorkspaceId}/workspace.json`, MAX_METADATA_BYTES)).equals(metadataBytes) ||
        !await readApprovedRemoteWorkspaceRegistration(options.paths, source)) {
      throw new Error("The new remote workspace database or approval changed after publication.");
    }
    await assertNoSidecars(target);
    stage = null;
    return appliedHash;
  } catch (error) {
    if (published && stage !== null) {
      await cleanupStage();
      try { await assertOwnedStage(target, stage, 1n); }
      catch {
        throw new WorkspaceDatabaseRecoveryRequiredError("The published workspace database still has an uncertain staging alias or changed identity; automatic restart is unsafe.");
      }
    }
    throw error;
  } finally {
    await cleanupStage();
  }
}

async function plainDirectoryAncestors(path: string): Promise<DirectoryIdentity[]> {
  if (!isAbsolute(path)) throw new Error("The workspace storage root must be absolute.");
  const paths: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    paths.unshift(current);
    if (dirname(current) === current) break;
  }
  const result: DirectoryIdentity[] = [];
  for (const current of paths) {
    const identity = { path: current, stat: await fs.lstat(current, { bigint: true }) };
    result.push(identity);
    await assertDirectoriesUnchanged([identity]);
  }
  return result;
}

async function assertDirectoriesUnchanged(parents: readonly DirectoryIdentity[]): Promise<void> {
  for (const parent of parents) {
    const current = await fs.lstat(parent.path, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, parent.stat)) {
      throw new Error("A remote workspace bootstrap directory changed or is linked.");
    }
  }
}

async function assertOwnedStage(path: string, expected: BigIntStats, links: bigint): Promise<BigIntStats> {
  const current = await fs.lstat(path, { bigint: true });
  if (!current.isFile() || current.isSymbolicLink() || current.nlink !== links || !sameIdentity(current, expected)) {
    throw new Error("The private workspace database staging file changed or is linked.");
  }
  return current;
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function sameGeneration(left: BigIntStats, right: BigIntStats): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function assertAbsent(path: string): Promise<void> {
  if (await lstatOrMissing(path) !== null) throw new Error("A workspace database target or sidecar already exists; it was preserved.");
}

async function assertNoSidecars(path: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) await assertAbsent(`${path}${suffix}`);
}

async function lstatOrMissing(path: string): Promise<BigIntStats | null> {
  try { return await fs.lstat(path, { bigint: true }); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
}
