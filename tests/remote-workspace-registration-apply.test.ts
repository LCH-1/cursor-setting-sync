import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { registerRemoteWorkspaceIdentity } from "../src/chat/remoteWorkspaceRegistration";
import { applyNonGlobalChanges } from "../src/helper/resourceApply";
import type { PreparedHelperChange } from "../src/helper/database";
import type { HelperRequest } from "../src/helper/types";
import { captureWorkspaceDatabaseSnapshot, serializeWorkspaceDatabaseSnapshot } from "../src/helper/workspaceDatabaseMerge";
import type { CursorPaths } from "../src/platform/paths";
import { canonicalBytes, sha256 } from "../src/protocol/canonical";
import { workspaceStorageResourceId } from "../src/resources/workspaceStorage";

const temporaryRoots: string[] = [];
const sourceWorkspaceUri = "vscode-remote://ssh-remote+fixture-host/home/fixture/project";
const sourceWorkspaceId = createHash("md5").update(sourceWorkspaceUri).digest("hex");

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cursor-registered-workspace-apply-"));
  temporaryRoots.push(root);
  const paths = { workspaceStorageRoot: join(root, "workspaceStorage"), extensionStorage: join(root, "storage"),
    userDataRoot: join(root, "User"), profilesRoot: join(root, "User", "profiles") } as CursorPaths;
  await Promise.all([mkdir(paths.workspaceStorageRoot), mkdir(paths.extensionStorage), mkdir(paths.userDataRoot)]);
  const source = { sourceWorkspaceId, sourceWorkspaceUri };
  const registered = await registerRemoteWorkspaceIdentity(paths, source);
  expect(registered).toEqual({ id: sourceWorkspaceId, uri: sourceWorkspaceUri, created: true });
  const databasePath = join(paths.workspaceStorageRoot, registered.id, "state.vscdb");
  const sourcePath = join(root, "incoming.vscdb");
  const incoming = createDatabase(sourcePath);
  try {
    incoming.prepare("INSERT INTO ItemTable VALUES (?,?)").run("notepadData", "peer notepad");
    incoming.prepare("INSERT INTO ItemTable VALUES (?,?)").run("memento/workbench.parts.editor", "foreign machine layout");
    incoming.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("shared", "peer value");
    incoming.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("peer-only", Buffer.from([3, 2, 1]));
  } finally { incoming.close(); }
  const snapshot = captureWorkspaceDatabaseSnapshot(sourcePath, { workspaceId: sourceWorkspaceId }).snapshot;
  const content = serializeWorkspaceDatabaseSnapshot(snapshot);
  const relativePath = `${sourceWorkspaceId}/state.vscdb`;
  const resourceId = workspaceStorageResourceId(relativePath);
  const prepared: PreparedHelperChange = { content, change: { resourceId, kind: "workspace-storage", operation: "put",
    eventHash: "a".repeat(64), changeIndex: 0, semanticHash: sha256(content), metadata: {
      workspaceId: sourceWorkspaceId, workspaceUri: sourceWorkspaceUri, relativePath, lastUpdatedAt: 2,
    } } };
  const request: HelperRequest = { version: 1, requestId: randomUUID(), mode: "apply-and-restart",
    createdAt: new Date().toISOString(), repositoryRoot: join(root, "repository"), storageRoot: paths.extensionStorage,
    cursorExecutable: process.execPath, extensionHostPid: process.pid, restart: false,
    expectedCursorVersion: "3.25.9", expectedVscodeVersion: "1.128.0", extensionVersion: "1.0.28",
    paths, changes: [prepared.change], workspaceMappings: {}, syncOptions: { ignoredSettings: [], ignoredExtensions: [],
      machineScopedSettings: [], syncChat: false, syncWorkspaceStorage: true, gitSync: false, maxPayloadBytes: 128 * 1024 * 1024 } };
  return { root, paths, source, registered, databasePath, sourcePath, request, prepared, resourceId,
    metadataPath: join(paths.workspaceStorageRoot, registered.id, "workspace.json") };
}

function createDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  return database;
}

function rowsHash(database: DatabaseSync): string {
  return sha256(canonicalBytes({
    items: database.prepare("SELECT rowid,key,typeof(value) AS storage,value FROM ItemTable ORDER BY key").all(),
    chat: database.prepare("SELECT rowid,key,typeof(value) AS storage,value FROM cursorDiskKV ORDER BY key").all(),
  }));
}

describe("registered remote workspace database apply", () => {
  it("applies and replays an approved unopened SSH workspace without creating its database beforehand", async () => {
    const f = await fixture();
    const metadata = await readFile(f.metadataPath);
    await expect(readFile(f.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    let exclusiveChecks = 0;
    const result = await applyNonGlobalChanges(f.request, [f.prepared], async () => { exclusiveChecks += 1; });
    expect(result.failures).toEqual([]);
    expect(result.applied).toEqual([f.resourceId]);
    expect(result.skipped).toEqual([]);
    expect(exclusiveChecks).toBeGreaterThan(0);
    expect(result.backups.every(backup => backup.targetPath === f.databasePath)).toBe(true);
    const actual = new DatabaseSync(f.databasePath, { readOnly: true });
    let appliedRowsHash;
    try {
      expect(actual.prepare("SELECT value FROM ItemTable WHERE key='notepadData'").get()?.value).toBe("peer notepad");
      expect(actual.prepare("SELECT key FROM ItemTable WHERE key='memento/workbench.parts.editor'").get()).toBeUndefined();
      expect(actual.prepare("SELECT value FROM cursorDiskKV WHERE key='shared'").get()?.value).toBe("peer value");
      expect(actual.prepare("SELECT value FROM cursorDiskKV WHERE key='peer-only'").get()?.value).toEqual(new Uint8Array([3, 2, 1]));
      expect(actual.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      appliedRowsHash = rowsHash(actual);
    } finally { actual.close(); }
    expect(await readFile(f.metadataPath)).toEqual(metadata);
    f.request.requestId = randomUUID();
    const replay = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(replay.applied).toEqual([f.resourceId]);
    expect(replay.failures).toEqual([]);
    const after = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(rowsHash(after)).toBe(appliedRowsHash);
      expect(after.prepare("SELECT count(*) AS n FROM cursorDiskKV").get()?.n).toBe(2);
    } finally { after.close(); }
    expect(await readFile(f.metadataPath)).toEqual(metadata);
  });

  it("does not bootstrap an unopened legacy folder without an explicit registration approval marker", async () => {
    const f = await fixture();
    const metadata = Buffer.from(JSON.stringify({ folder: sourceWorkspaceUri }));
    await writeFile(f.metadataPath, metadata);
    const result = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(result.applied).toEqual([]);
    expect(result.backups).toEqual([]);
    await expect(readFile(f.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(f.metadataPath)).toEqual(metadata);
  });

  it("does not create a registered workspace database when Cursor exclusivity cannot be proved", async () => {
    const f = await fixture();
    const metadata = await readFile(f.metadataPath);
    const result = await applyNonGlobalChanges(f.request, [f.prepared], async () => { throw new Error("Cursor is running"); });
    expect(result.applied).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.backups).toEqual([]);
    await expect(readFile(f.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(f.metadataPath)).toEqual(metadata);
  });

  it("applies incoming portable state after the registered workspace has an initialized database", async () => {
    const f = await fixture();
    const metadata = await readFile(f.metadataPath);
    createDatabase(f.databasePath).close();
    const result = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(result.applied).toEqual([f.resourceId]);
    expect(result.failures).toEqual([]);
    expect(result.backups).toHaveLength(1);
    const actual = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(actual.prepare("SELECT value FROM ItemTable WHERE key='notepadData'").get()?.value).toBe("peer notepad");
      expect(actual.prepare("SELECT key FROM ItemTable WHERE key='memento/workbench.parts.editor'").get()).toBeUndefined();
      expect(actual.prepare("SELECT value FROM cursorDiskKV WHERE key='shared'").get()?.value).toBe("peer value");
      expect(actual.prepare("SELECT value FROM cursorDiskKV WHERE key='peer-only'").get()?.value).toEqual(new Uint8Array([3, 2, 1]));
      expect(actual.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    } finally { actual.close(); }
    expect(await readFile(f.metadataPath)).toEqual(metadata);
    const backup = new DatabaseSync(result.backups[0]!.backupPath, { readOnly: true });
    try { expect(backup.prepare("SELECT key FROM cursorDiskKV").all()).toEqual([]); }
    finally { backup.close(); }
  });

  it("preserves existing local and unknown state, follows incoming-wins shared-key policy, and replays without duplicate rows", async () => {
    const f = await fixture();
    const database = createDatabase(f.databasePath);
    database.exec("ALTER TABLE ItemTable ADD COLUMN future TEXT; CREATE TABLE futureLocal(id TEXT PRIMARY KEY,value BLOB)");
    database.prepare("INSERT INTO ItemTable VALUES (?,?,?)").run("notepadData", "local notepad", "keep optional local column");
    database.prepare("INSERT INTO ItemTable VALUES (?,?,?)").run("memento/workbench.parts.editor", "local layout", "local future");
    database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("shared", "local before");
    database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("local-only", Buffer.from([0, 255]));
    database.prepare("INSERT INTO futureLocal VALUES (?,?)").run("sentinel", Buffer.from([8, 9]));
    const sharedRowid = database.prepare("SELECT rowid FROM cursorDiskKV WHERE key='shared'").get()?.rowid;
    database.close();
    const metadata = await readFile(f.metadataPath);
    const before = await readFile(f.databasePath);
    expect(await registerRemoteWorkspaceIdentity(f.paths, f.source)).toMatchObject({ created: false });
    expect(await readFile(f.databasePath)).toEqual(before);
    const first = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(first.applied).toEqual([f.resourceId]);
    expect(first.failures).toEqual([]);
    const actual = new DatabaseSync(f.databasePath, { readOnly: true });
    let appliedRowsHash;
    try {
      expect(actual.prepare("SELECT rowid,value FROM cursorDiskKV WHERE key='shared'").get()).toMatchObject({ rowid: sharedRowid, value: "peer value" });
      expect(actual.prepare("SELECT value FROM cursorDiskKV WHERE key='local-only'").get()?.value).toEqual(new Uint8Array([0, 255]));
      expect(actual.prepare("SELECT value FROM futureLocal WHERE id='sentinel'").get()?.value).toEqual(new Uint8Array([8, 9]));
      expect(actual.prepare("SELECT value,future FROM ItemTable WHERE key='notepadData'").get()).toMatchObject({ value: "peer notepad", future: "keep optional local column" });
      expect(actual.prepare("SELECT value,future FROM ItemTable WHERE key='memento/workbench.parts.editor'").get()).toMatchObject({ value: "local layout", future: "local future" });
      appliedRowsHash = rowsHash(actual);
    } finally { actual.close(); }
    const backup = new DatabaseSync(first.backups[0]!.backupPath, { readOnly: true });
    try {
      expect(backup.prepare("SELECT value FROM cursorDiskKV WHERE key='shared'").get()?.value).toBe("local before");
      expect(backup.prepare("SELECT value FROM futureLocal WHERE id='sentinel'").get()?.value).toEqual(new Uint8Array([8, 9]));
    } finally { backup.close(); }
    f.request.requestId = randomUUID();
    const replay = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(replay.applied).toEqual([f.resourceId]);
    expect(replay.failures).toEqual([]);
    const after = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(rowsHash(after)).toBe(appliedRowsHash);
      expect(after.prepare("SELECT count(*) AS n FROM cursorDiskKV").get()?.n).toBe(3);
      expect(after.prepare("SELECT value FROM futureLocal WHERE id='sentinel'").get()?.value).toEqual(new Uint8Array([8, 9]));
    } finally { after.close(); }
    expect(await readFile(f.metadataPath)).toEqual(metadata);
    const appliedFile = await readFile(f.databasePath);
    expect(await registerRemoteWorkspaceIdentity(f.paths, f.source)).toMatchObject({ created: false });
    expect(await readFile(f.databasePath)).toEqual(appliedFile);
  });

  it("does not change an existing database when the registered metadata no longer matches the approved folder", async () => {
    const f = await fixture();
    const database = createDatabase(f.databasePath);
    database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("local-only", "retain existing body");
    database.close();
    const changed = Buffer.from(JSON.stringify({ folder: "vscode-remote://ssh-remote+other-host/home/fixture/project" }));
    await writeFile(f.metadataPath, changed);
    const before = await readFile(f.databasePath);
    await expect(registerRemoteWorkspaceIdentity(f.paths, f.source)).rejects.toThrow("does not match");
    expect(await readFile(f.databasePath)).toEqual(before);
    expect(await readFile(f.metadataPath)).toEqual(changed);
  });

  it("retains corrupt existing database bytes and the registered metadata when apply cannot validate the target", async () => {
    const f = await fixture();
    const corrupt = Buffer.from("unreadable existing workspace bytes must remain");
    await writeFile(f.databasePath, corrupt);
    const metadata = await readFile(f.metadataPath);
    const result = await applyNonGlobalChanges(f.request, [f.prepared]);
    expect(result.applied).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(Object.keys(result.failureByResourceId)).toEqual([f.resourceId]);
    expect(result.backups).toEqual([]);
    expect(await readFile(f.databasePath)).toEqual(corrupt);
    expect(await readFile(f.metadataPath)).toEqual(metadata);
  });
});
