import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRemoteWorkspaceIdentity } from "../src/chat/remoteWorkspaceRegistration";
import { bootstrapApprovedRemoteWorkspaceDatabase, type RemoteWorkspaceBootstrapOptions } from "../src/helper/remoteWorkspaceBootstrap";
import { applyNonGlobalChanges, CursorReopenedError } from "../src/helper/resourceApply";
import type { HelperRequest } from "../src/helper/types";
import type { CursorPaths } from "../src/platform/paths";
import { applyWorkspaceDatabaseSnapshot, captureWorkspaceDatabaseSnapshot, serializeWorkspaceDatabaseSnapshot } from "../src/helper/workspaceDatabaseMerge";
import { sha256 } from "../src/protocol/canonical";
import { filterPortableWorkspaceRows } from "../src/resources/workspaceStatePolicy";
import { WorkspaceDatabaseRecoveryRequiredError, workspaceStorageResourceId } from "../src/resources/workspaceStorage";

const faults = vi.hoisted(() => ({ failStageUnlink: false }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
    if (faults.failStageUnlink && String(path).includes(".cursor-setting-sync-workspace-bootstrap-")) {
      throw Object.assign(new Error("fixture unlink denied"), { code: "EPERM" });
    }
    return actual.unlink(path);
  } };
});

const roots: string[] = [];
const stagePrefix = ".cursor-setting-sync-workspace-bootstrap-";
const uri = "vscode-remote://ssh-remote+fixture-host/home/fixture/project";
const id = createHash("md5").update(uri).digest("hex");
const sourceId = "source-workspace";

afterEach(async () => {
  vi.restoreAllMocks();
  faults.failStageUnlink = false;
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(headers: "none" | "old" | "new-null" | "new-populated" = "none") {
  const root = await fs.mkdtemp(join(tmpdir(), "cursor-workspace-bootstrap-"));
  roots.push(root);
  const paths = { workspaceStorageRoot: join(root, "workspaceStorage"), extensionStorage: join(root, "storage") };
  await Promise.all([fs.mkdir(paths.workspaceStorageRoot), fs.mkdir(paths.extensionStorage)]);
  await registerRemoteWorkspaceIdentity(paths, { sourceWorkspaceId: id, sourceWorkspaceUri: uri });
  const directory = join(paths.workspaceStorageRoot, id);
  const target = join(directory, "state.vscdb");
  const metadataPath = join(directory, "workspace.json");
  const metadata = await fs.readFile(metadataPath);
  const source = join(root, "source.vscdb");
  const database = new DatabaseSync(source);
  database.exec("CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); PRAGMA user_version=2");
  database.prepare("INSERT INTO ItemTable VALUES (?,?)").run("notepadData", "fixture notepad");
  database.prepare("INSERT INTO ItemTable VALUES (?,?)").run("memento/workbench.parts.editor", "foreign layout");
  database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("fixture-row", Buffer.from([1, 2, 3]));
  if (headers !== "none") {
    database.exec("CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT" +
      (headers.startsWith("new") ? ",subagentTypeName TEXT)" : ")"));
    const values = ["fixture-composer", sourceId, 1, 2, 0, 0, 3, 4, "{}"];
    if (headers.startsWith("new")) {
      database.prepare("INSERT INTO composerHeaders VALUES (?,?,?,?,?,?,?,?,?,?)").run(...values, headers === "new-null" ? null : "fixture-agent");
    } else database.prepare("INSERT INTO composerHeaders VALUES (?,?,?,?,?,?,?,?,?)").run(...values);
  }
  database.close();
  const incoming = filterPortableWorkspaceRows(captureWorkspaceDatabaseSnapshot(source, { workspaceId: sourceId, includeComposerHeaders: true }).snapshot);
  let count = 0;
  const apply = vi.fn(async (stage: string, beforeDestructiveWrite: () => Promise<void>) => {
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    const result = await applyWorkspaceDatabaseSnapshot({ targetPath: stage, backupPath: join(root, `backup-${++count}.vscdb`),
      targetWorkspaceId: id, incoming, hooks: { beforeDestructiveWrite,
        postWriteSnapshotHash: snapshot => sha256(serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(snapshot))) } });
    return result.appliedSnapshotHash!;
  });
  const options: RemoteWorkspaceBootstrapOptions = { paths, targetWorkspaceId: id, targetWorkspaceUri: uri, incoming,
    ensureExclusiveAccess: async () => {}, applyStagedDatabase: apply };
  return { root, paths, directory, target, metadataPath, metadata, incoming, options, apply };
}

async function stages(root: string): Promise<string[]> {
  return (await fs.readdir(root)).filter(name => name.startsWith(stagePrefix));
}

async function expectUnpublished(f: Awaited<ReturnType<typeof fixture>>) {
  await expect(fs.lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await stages(f.paths.workspaceStorageRoot)).toEqual([]);
}

function integrationRequest(f: Awaited<ReturnType<typeof fixture>>) {
  const userDataRoot = join(f.root, "User");
  const paths = { ...f.paths, userDataRoot, profilesRoot: join(userDataRoot, "profiles"),
    globalDatabase: join(userDataRoot, "globalStorage", "state.vscdb") } as CursorPaths;
  const relativePath = `${id}/state.vscdb`;
  const content = serializeWorkspaceDatabaseSnapshot({ ...f.incoming, workspaceId: id,
    tables: f.incoming.tables.map(table => table.name !== "composerHeaders" ? table : { ...table,
      rows: table.rows.map(row => ({ ...row, values: row.values.map((value, index) =>
        table.columns[index] === "workspaceId" ? { type: "text" as const, value: id } : value) })) }) });
  const resourceId = workspaceStorageResourceId(relativePath);
  const change = { resourceId, kind: "workspace-storage" as const, operation: "put" as const,
    eventHash: "a".repeat(64), changeIndex: 0, semanticHash: sha256(content), metadata: {
      workspaceId: id, workspaceUri: uri, relativePath, lastUpdatedAt: 2 } };
  const request: HelperRequest = { version: 1, requestId: "fixture-request", mode: "apply-and-restart",
    createdAt: new Date().toISOString(), repositoryRoot: join(f.root, "repository"), storageRoot: paths.extensionStorage,
    cursorExecutable: process.execPath, extensionHostPid: process.pid, restart: false,
    expectedCursorVersion: "fixture", expectedVscodeVersion: "fixture", extensionVersion: "1.0.28",
    paths, changes: [change], workspaceMappings: {}, syncOptions: { ignoredSettings: [], ignoredExtensions: [],
      machineScopedSettings: [], syncChat: false, syncWorkspaceStorage: true, gitSync: false, maxPayloadBytes: 128 * 1024 * 1024 } };
  return { request, prepared: { content, change } };
}

describe("approved remote workspace database bootstrap", () => {
  it.each(["none", "old", "new-null", "new-populated"] as const)("publishes a verified %s snapshot once without exposing an empty target", async headers => {
    const f = await fixture(headers);
    if (headers === "new-populated") f.options.supportsSubagentTypeName = true;
    const result = await bootstrapApprovedRemoteWorkspaceDatabase(f.options);
    const actual = captureWorkspaceDatabaseSnapshot(f.target, { workspaceId: sourceId, databaseWorkspaceId: id, includeComposerHeaders: true }).snapshot;
    expect(result).toBe(sha256(serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(actual))));
    expect(f.apply).toHaveBeenCalledOnce();
    expect((await fs.lstat(f.target)).nlink).toBe(1);
    expect(await stages(f.paths.workspaceStorageRoot)).toEqual([]);
    expect(await fs.readFile(f.metadataPath)).toEqual(f.metadata);
    const database = new DatabaseSync(f.target, { readOnly: true });
    try {
      expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(database.prepare("SELECT value FROM ItemTable WHERE key='notepadData'").get()?.value).toBe("fixture notepad");
      expect(database.prepare("SELECT key FROM ItemTable WHERE key='memento/workbench.parts.editor'").get()).toBeUndefined();
      if (headers !== "none") {
        expect(database.prepare("SELECT workspaceId FROM composerHeaders").get()?.workspaceId).toBe(id);
        const names = database.prepare("PRAGMA table_info(composerHeaders)").all().map(row => row.name);
        expect(names.includes("subagentTypeName")).toBe(headers === "new-populated");
      }
    } finally { database.close(); }
    const bytes = await fs.readFile(f.target);
    expect(await bootstrapApprovedRemoteWorkspaceDatabase(f.options)).toBeNull();
    expect(await fs.readFile(f.target)).toEqual(bytes);
    expect(f.apply).toHaveBeenCalledOnce();
  });

  it("preserves files applied before the missing database and reuses the approval for restoration", async () => {
    const f = await fixture();
    await fs.mkdir(join(f.directory, "images"));
    await fs.writeFile(join(f.directory, "notepads.json"), "fixture notepad file");
    await fs.writeFile(join(f.directory, "images", "fixture.bin"), Buffer.from([9, 8]));
    expect(await bootstrapApprovedRemoteWorkspaceDatabase(f.options)).toMatch(/^[a-f0-9]{64}$/u);
    expect(await fs.readFile(join(f.directory, "notepads.json"), "utf8")).toBe("fixture notepad file");
    expect(await fs.readFile(join(f.directory, "images", "fixture.bin"))).toEqual(Buffer.from([9, 8]));
    await fs.unlink(f.target);
    expect(await bootstrapApprovedRemoteWorkspaceDatabase(f.options)).toMatch(/^[a-f0-9]{64}$/u);
    expect(await fs.readFile(f.metadataPath)).toEqual(f.metadata);
  });

  it("does not infer new optional-column support from the incoming schema", async () => {
    const f = await fixture("new-populated");
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow("cannot preserve populated");
    expect(f.apply).not.toHaveBeenCalled();
    await expectUnpublished(f);
    expect((await fs.readdir(f.root)).some(name => name.startsWith("backup-"))).toBe(false);
  });

  it.each(["unmarked", "mismatched"])("does not create a database for %s registration metadata", async mode => {
    const f = await fixture();
    await fs.writeFile(f.metadataPath, JSON.stringify(mode === "unmarked" ? { folder: uri } :
      { folder: uri, cursorSettingSync: { remoteRegistration: 1, workspaceId: "0".repeat(32) } }));
    const bytes = await fs.readFile(f.metadataPath);
    expect(await bootstrapApprovedRemoteWorkspaceDatabase(f.options)).toBeNull();
    expect(f.apply).not.toHaveBeenCalled();
    expect(await fs.readFile(f.metadataPath)).toEqual(bytes);
    await expectUnpublished(f);
  });

  it("preserves an existing corrupt target without invoking merge or SQLite", async () => {
    const f = await fixture();
    const bytes = Buffer.from("fixture existing unknown database");
    await fs.writeFile(f.target, bytes);
    expect(await bootstrapApprovedRemoteWorkspaceDatabase(f.options)).toBeNull();
    expect(await fs.readFile(f.target)).toEqual(bytes);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it.each(["-wal", "-shm", "-journal"])("preserves an unexplained %s sidecar and refuses creation", async suffix => {
    const f = await fixture();
    const bytes = Buffer.from("fixture unknown sidecar");
    await fs.writeFile(f.target + suffix, bytes);
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow("already exists");
    expect(await fs.readFile(f.target + suffix)).toEqual(bytes);
    expect(f.apply).not.toHaveBeenCalled();
    await expectUnpublished(f);
  });

  it("validates payload limits before creating a stage or backup", async () => {
    const f = await fixture();
    f.options.limits = { maxPlainBytes: 1 };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow();
    expect(f.apply).not.toHaveBeenCalled();
    await expectUnpublished(f);
  });

  it.each(["initial", "after-apply"])("propagates offline lifecycle failure at %s and removes only its private stage", async phase => {
    const f = await fixture();
    const error = new CursorReopenedError("fixture Cursor reopened");
    let applied = false;
    f.options.applyStagedDatabase = async (stage, guard) => { const hash = await f.apply(stage, guard); applied = true; return hash; };
    f.options.ensureExclusiveAccess = async () => { if (phase === "initial" || applied) throw error; };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toBe(error);
    await expectUnpublished(f);
  });

  it.each(["metadata", "target", "sidecar", "directory"])("rejects a concurrent %s change after the verified merge", async change => {
    const f = await fixture();
    const foreign = Buffer.from("fixture concurrent owner");
    f.options.applyStagedDatabase = async (stage, guard) => {
      const hash = await f.apply(stage, guard);
      if (change === "metadata") await fs.writeFile(f.metadataPath, JSON.stringify({ folder: uri }));
      if (change === "target") await fs.writeFile(f.target, foreign);
      if (change === "sidecar") await fs.writeFile(f.target + "-wal", foreign);
      if (change === "directory") {
        await fs.rename(f.directory, f.directory + "-previous");
        await fs.mkdir(f.directory);
        await fs.writeFile(f.metadataPath, f.metadata);
      }
      return hash;
    };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow();
    expect(await stages(f.paths.workspaceStorageRoot)).toEqual([]);
    if (change === "target") expect(await fs.readFile(f.target)).toEqual(foreign);
    else await expect(fs.lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    if (change === "sidecar") expect(await fs.readFile(f.target + "-wal")).toEqual(foreign);
  });

  it("recaptures the stage rather than accepting the merge callback's stale hash", async () => {
    const f = await fixture();
    f.options.applyStagedDatabase = async (stage, guard) => {
      const hash = await f.apply(stage, guard);
      const database = new DatabaseSync(stage);
      database.prepare("UPDATE cursorDiskKV SET value=?").run("fixture later mutation");
      database.close();
      return hash;
    };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow("does not match");
    await expectUnpublished(f);
  });

  it("does not delete a replaced staging path", async () => {
    const f = await fixture();
    let replaced = "";
    const bytes = Buffer.from("fixture different owner");
    f.options.applyStagedDatabase = async (stage, guard) => {
      const hash = await f.apply(stage, guard);
      await fs.rename(stage, stage + "-original");
      await fs.writeFile(stage, bytes);
      replaced = stage;
      return hash;
    };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow("changed or is linked");
    expect(await fs.readFile(replaced)).toEqual(bytes);
    await expect(fs.lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a pre-existing external alias of the private stage", async () => {
    const f = await fixture();
    const alias = join(f.root, "fixture-external-alias.vscdb");
    f.options.applyStagedDatabase = async (stage, guard) => {
      const hash = await f.apply(stage, guard);
      await fs.link(stage, alias);
      return hash;
    };
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toThrow("changed or is linked");
    expect((await fs.lstat(alias)).nlink).toBe(1);
    await expectUnpublished(f);
  });

  it("fails fatally when the published SQLite staging alias cannot be removed", async () => {
    const f = await fixture();
    faults.failStageUnlink = true;
    await expect(bootstrapApprovedRemoteWorkspaceDatabase(f.options)).rejects.toBeInstanceOf(WorkspaceDatabaseRecoveryRequiredError);
    expect((await fs.lstat(f.target)).nlink).toBe(2);
    expect(await stages(f.paths.workspaceStorageRoot)).toHaveLength(1);
    expect(await fs.readFile(f.metadataPath)).toEqual(f.metadata);
  });

  it.each(["unknown", "old", "supported"] as const)("requires actual local schema support for populated optional fields: %s", async schema => {
    const f = await fixture("new-populated");
    const { request, prepared } = integrationRequest(f);
    if (schema !== "unknown") {
      await fs.mkdir(join(request.paths.userDataRoot, "globalStorage"), { recursive: true });
      const local = new DatabaseSync(request.paths.globalDatabase);
      local.exec("CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT" +
        (schema === "supported" ? ",subagentTypeName TEXT)" : ")"));
      local.close();
    }
    const before = schema === "unknown" ? null : await fs.readFile(request.paths.globalDatabase);
    const result = await applyNonGlobalChanges(request, [prepared]);
    if (schema === "supported") {
      expect(result.failures).toEqual([]);
      expect(result.applied).toEqual([prepared.change.resourceId]);
      const actual = new DatabaseSync(f.target, { readOnly: true });
      try { expect(actual.prepare("SELECT subagentTypeName FROM composerHeaders").get()?.subagentTypeName).toBe("fixture-agent"); }
      finally { actual.close(); }
    } else {
      expect(result.applied).toEqual([]);
      expect(result.failures).toHaveLength(1);
      expect(result.backups).toEqual([]);
      await expectUnpublished(f);
    }
    if (before !== null) expect(await fs.readFile(request.paths.globalDatabase)).toEqual(before);
  });

  it("propagates an uncertain published alias through the per-resource apply catch", async () => {
    const f = await fixture();
    const { request, prepared } = integrationRequest(f);
    faults.failStageUnlink = true;
    await expect(applyNonGlobalChanges(request, [prepared])).rejects.toBeInstanceOf(WorkspaceDatabaseRecoveryRequiredError);
    expect((await fs.lstat(f.target)).nlink).toBe(2);
  });
});
