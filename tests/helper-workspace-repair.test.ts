import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ window: {}, extensions: { all: [] } }));

import { captureWorkspaceDatabaseSnapshot, parseWorkspaceDatabaseSnapshot, serializeWorkspaceDatabaseSnapshot } from "../src/helper/workspaceDatabaseMerge";
import type { HelperRequest, HelperResult } from "../src/helper/types";
import { MONITORED_CURSOR_MESSAGES } from "../src/monitor/cursorSchema";
import { parseCursorProcessIds } from "../src/platform/compatibility";
import { readJsonFile, writeJsonAtomic } from "../src/platform/files";
import type { CursorPaths } from "../src/platform/paths";
import { sha256 } from "../src/protocol/canonical";
import { EventReconciler } from "../src/protocol/reconciler";
import { SyncRepository } from "../src/protocol/repository";
import { workspaceStorageResourceId } from "../src/resources/workspaceStorage";
import { filterPortableWorkspaceRows } from "../src/resources/workspaceStatePolicy";
import { SyncManager } from "../src/sync/manager";
import { HELPER_WARNING_SOURCE, StandingWarningRegistry } from "../src/sync/warningLog";

const HELPER = join(__dirname, "..", "dist", "helper.js");
const WORKSPACE_ID = "1234567890abcdef1234567890abcdef";
const EDITOR_KEY = "memento/workbench.parts.editor";
const PLACEHOLDER_KEY = "zemento/workbench.parts.editor";
const COMPOSER_ID = "11111111-2222-4333-8444-555555555555";
const temporaryRoots: string[] = [];

function cursorIsRunning(): boolean {
  try {
    const listing = process.platform === "win32"
      ? execFileSync("tasklist", ["/FI", "IMAGENAME eq Cursor.exe", "/FO", "CSV", "/NH"]).toString()
      : execFileSync("ps", ["-axo", "pid=,comm="]).toString();
    return parseCursorProcessIds(listing, process.platform).length > 0;
  } catch {
    return true;
  }
}

const cursorRunning = cursorIsRunning();
const releaseRun = process.env.CI === "true" || process.env.REQUIRE_SQLITE_BACKUP === "1";
const describeOffline = existsSync(HELPER) && !cursorRunning ? describe : describe.skip;

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("workspace repair integration prerequisites", () => {
  it("runs the built offline helper when release verification requires it", () => {
    if (!releaseRun) return;
    expect(existsSync(HELPER), "Build dist/helper.js before release verification.").toBe(true);
    expect(cursorRunning, "Close Cursor before release verification of workspace repair.").toBe(false);
  });
});

describeOffline("automatic workspace repair in the shutdown helper", () => {
  it("preserves an unexpected generation during journal replay and does not restart Cursor", async () => {
    const f = await createFixture();
    const original = await readFile(f.databasePath);
    const workspaceIdentity = await readFile(join(dirname(f.databasePath), "workspace.json"));
    const repairId = randomUUID();
    const repairRoot = join(f.request.storageRoot, "workspace-database-repair");
    const stagePath = join(dirname(f.databasePath), `.cursor-sync-workspace-repair-${repairId}`);
    const backupPath = join(repairRoot, "workspace-repair-backups", repairId);
    const journalRoot = join(repairRoot, "workspace-repair-journals");
    await Promise.all([mkdir(stagePath), mkdir(backupPath, { recursive: true }), mkdir(journalRoot, { recursive: true })]);
    await Promise.all([writeFile(join(stagePath, "candidate.vscdb"), original), writeFile(join(stagePath, "displaced.vscdb"), original),
      writeFile(join(backupPath, "state.vscdb"), original), writeFile(join(backupPath, "workspace.json"), workspaceIdentity)]);
    const journalPath = join(journalRoot, `${repairId}.json`);
    await writeJsonAtomic(journalPath, { version: 1, databasePath: f.databasePath, stagePath, backupPath,
      source: { "": sha256(original), "-wal": null, "-shm": null, "-journal": null, "workspace.json": sha256(workspaceIdentity) },
      candidateSha256: sha256(original), phase: "displaced" });
    const edited = new DatabaseSync(f.databasePath);
    edited.prepare("INSERT INTO cursorDiskKV VALUES(?,?)").run("new-generation", "retain this newer local row");
    edited.close();
    const before = await readFile(f.databasePath);
    const pending = structuredClone(f.repository.state.pendingDatabaseChanges);
    const eventCount = await f.repository.countEvents();
    const marker = join(f.root, "unexpected-restart.txt");
    await writeFile(join(f.root, "out/cli.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "restart invoked");\n`);
    f.request.restart = true;
    const result = await runHelper(f);
    expect(result).toMatchObject({ success: false, mode: "final-export", applied: [] });
    expect(result.error).toContain("Interrupted workspace database recovery remains unresolved");
    expect(result.error).toContain("database-generation-changed");
    expect(await readFile(f.databasePath)).toEqual(before);
    expect(await readFile(join(backupPath, "state.vscdb"))).toEqual(original);
    expect((await readJsonFile<{ phase: string }>(journalPath)).phase).toBe("displaced");
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual(pending);
    expect(await f.repository.countEvents()).toBe(eventCount);
    await new Promise(resolve => setTimeout(resolve, 750));
    expect(existsSync(marker)).toBe(false);
    f.repository.masterKey.fill(0);
  }, 45_000);

  it("repairs local rows before the same shutdown exports and drains incoming work, then remains settled", async () => {
    const f = await createFixture();
    await corruptWorkspace(f, "disjoint");
    const damaged = await readFile(f.databasePath);
    f.request.mode = "verify-live";
    f.request.extensionHostPid = process.pid;
    const live = await runHelper(f);
    expect(live).toMatchObject({ success: true, mode: "verify-live", applied: [], warnings: [], error: null });
    expect(await readFile(f.databasePath)).toEqual(damaged);
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges.some(change => change.resourceId === f.resourceId)).toBe(true);
    f.request.mode = "final-export";
    f.request.extensionHostPid = 0x7ffffffe;
    const result = await runHelper(f);
    expect(result).toMatchObject({ success: true, mode: "final-export", warnings: [], error: null });
    expect(result.applied).toContain(f.resourceId);
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(f.repository.state.conflicts.filter(conflict => conflict.resolvedAt === undefined)).toEqual([]);
    expect(f.repository.state.lastError).toBeNull();
    expect(readWorkspaceRows(f.databasePath)).toEqual({
      check: ["ok"],
      editor: ['{"keep":1,"added":2}'],
      authored: ["local notepad"],
      content: [{ key: "local", value: "final local edit" }, { key: "peer", value: "remote row" }, { key: "shared", value: "base" }],
      headerCount: 1,
    });
    const tip = f.repository.state.tips[f.resourceId]![0]!;
    const published = parseWorkspaceDatabaseSnapshot((await f.repository.readVersion(tip.versionId)).content!);
    expect(published.tables.find(table => table.name === "cursorDiskKV")!.rows.map(row => row.key)).toEqual(["local", "peer", "shared"]);
    expect(published.tables.find(table => table.name === "ItemTable")!.rows.some(row => row.key === EDITOR_KEY)).toBe(false);
    const consumer = createConsumer(f);
    consumer.registry.observe({ sources: new Map([[HELPER_WARNING_SOURCE, ["Previous workspace database capture failed."]]]), now: Date.now() });
    await consumer.consume();
    expect(consumer.registry.standingFor(HELPER_WARNING_SOURCE)).toEqual([]);
    expect(consumer.status.setStatus).toHaveBeenLastCalledWith("up-to-date", undefined);

    const events = await f.repository.countEvents();
    const stateTips = structuredClone(f.repository.state.tips[f.resourceId]);
    const rows = readWorkspaceRows(f.databasePath);
    const second = await runHelper(f);
    expect(second).toMatchObject({ success: true, mode: "final-export", warnings: [], error: null });
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(await f.repository.countEvents()).toBe(events);
    expect(f.repository.state.tips[f.resourceId]).toEqual(stateTips);
    expect(readWorkspaceRows(f.databasePath)).toEqual(rows);
    await consumer.consume();
    for (let cycle = 0; cycle < 3; cycle += 1) consumer.updateStatus();
    expect(consumer.registry.standingFor(HELPER_WARNING_SOURCE)).toEqual([]);
    expect(consumer.status.setStatus).toHaveBeenLastCalledWith("up-to-date", undefined);
    f.repository.masterKey.fill(0);
  }, 45_000);

  it.each(["overlap", "blob"] as const)("retains a %s duplicate and refuses incoming replacement instead of clearing the warning", async mode => {
    const f = await createFixture();
    await corruptWorkspace(f, mode);
    const before = await readFile(f.databasePath);
    const result = await runHelper(f);
    expect(result.success).toBe(true);
    expect(result.applied).not.toContain(f.resourceId);
    expect(result.warnings?.some(warning => warning.includes("state.vscdb"))).toBe(true);
    expect(await readFile(f.databasePath)).toEqual(before);
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges.some(change => change.resourceId === f.resourceId)).toBe(true);
    const db = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(db.prepare("SELECT value FROM cursorDiskKV WHERE key='peer'").get()).toBeUndefined();
      expect(db.prepare("SELECT value FROM cursorDiskKV WHERE key='local'").get()?.value).toBe("final local edit");
      expect(db.prepare("SELECT value FROM ItemTable NOT INDEXED WHERE key=?").all(EDITOR_KEY)).toHaveLength(2);
    } finally { db.close(); }
    const consumer = createConsumer(f);
    await consumer.consume();
    expect(consumer.registry.standingFor(HELPER_WARNING_SOURCE).length).toBeGreaterThan(0);
    expect(consumer.status.setStatus).not.toHaveBeenLastCalledWith("up-to-date", undefined);
    const second = await runHelper(f);
    expect(second.applied).not.toContain(f.resourceId);
    expect(second.warnings?.some(warning => warning.includes("state.vscdb"))).toBe(true);
    expect(await readFile(f.databasePath)).toEqual(before);
    await consumer.consume();
    expect(consumer.registry.standingFor(HELPER_WARNING_SOURCE).length).toBeGreaterThan(0);
    f.repository.masterKey.fill(0);
  }, 45_000);
});

interface Fixture {
  root: string;
  repository: SyncRepository;
  request: HelperRequest;
  databasePath: string;
  resourceId: string;
  tableRoot: number;
  indexRoot: number;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "cursor-helper-workspace-repair-"));
  temporaryRoots.push(root);
  const userDataRoot = join(root, "User");
  const storageRoot = join(root, "extension-storage");
  const repositoryRoot = join(root, "repository");
  const cursorHome = join(root, ".cursor");
  await Promise.all([mkdir(storageRoot), mkdir(userDataRoot), mkdir(cursorHome), mkdir(join(root, "out/vs/workbench"), { recursive: true })]);
  await writeFile(join(root, "product.json"), JSON.stringify({ version: "3.24.12", vscodeVersion: "1.128.0" }));
  await writeFile(join(root, "out/cli.js"), "process.exit(0);\n");
  await writeFile(join(root, "out/vs/workbench/workbench.desktop.main.js"),
    MONITORED_CURSOR_MESSAGES.map((name, index) => `m${index}=p.makeMessageType(${JSON.stringify(name)},()=>[]);`).join("\n"));
  const globalDatabase = join(root, "global-state.vscdb");
  const globalDb = new DatabaseSync(globalDatabase);
  globalDb.exec("CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB)");
  globalDb.close();
  const workspaceStorageRoot = join(userDataRoot, "workspaceStorage");
  const workspaceDirectory = join(workspaceStorageRoot, WORKSPACE_ID);
  await mkdir(workspaceDirectory, { recursive: true });
  await writeFile(join(workspaceDirectory, "workspace.json"), JSON.stringify({ folder: "vscode-remote://ssh-remote+test/project" }));
  const databasePath = join(workspaceDirectory, "state.vscdb");
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
    CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
    CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT,subagentTypeName TEXT)`);
  db.prepare("INSERT INTO ItemTable VALUES(?,?)").run(EDITOR_KEY, '{"keep":1}');
  db.prepare("INSERT INTO ItemTable VALUES(?,?)").run("notepadData", "local notepad");
  db.prepare("INSERT INTO cursorDiskKV VALUES(?,?)").run("shared", "base");
  db.prepare("INSERT INTO composerHeaders VALUES(?,NULL,1,2,0,0,0,NULL,?,NULL)").run(COMPOSER_ID, "{}");
  const tableRoot = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='ItemTable'").get()!.rootpage);
  const indexRoot = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='sqlite_autoindex_ItemTable_1'").get()!.rootpage);
  db.close();
  const extensionVersion = (JSON.parse(await readFile(join(__dirname, "..", "package.json"), "utf8")) as { version: string }).version;
  const producer = { extensionVersion, cursorVersion: "3.24.12", vscodeVersion: "1.128.0" };
  const repository = await SyncRepository.create(repositoryRoot, storageRoot, "a sufficiently long workspace repair integration passphrase", 1024 * 1024, producer);
  const resourceId = workspaceStorageResourceId(`${WORKSPACE_ID}/state.vscdb`);
  const captured = captureWorkspaceDatabaseSnapshot(databasePath, { workspaceId: WORKSPACE_ID, includeComposerHeaders: true });
  expect(captured.warnings).toEqual([]);
  const content = serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(captured.snapshot));
  const metadata = { workspaceId: WORKSPACE_ID, relativePath: `${WORKSPACE_ID}/state.vscdb`, workspaceUri: "vscode-remote://ssh-remote+test/project", plainBytes: content.byteLength, lastUpdatedAt: 1 };
  const published = await repository.publish([{ resourceId, kind: "workspace-storage", content, semanticHash: sha256(content), parents: [], metadata }], []);
  new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
  const base = repository.state.tips[resourceId]![0]!;
  repository.state.projections[resourceId] = { resourceId, kind: "workspace-storage", versionId: base.versionId, semanticHash: base.semanticHash, payloadObjectId: base.payload!.objectId };
  expect(published.eventHash).not.toBeNull();
  const peer = await SyncRepository.openWithMasterKey(repositoryRoot, join(storageRoot, "peer"), repository.repository, Buffer.from(repository.masterKey), repository.maxPayloadBytes, producer);
  let remoteHash: string;
  try {
    const remote = parseWorkspaceDatabaseSnapshot(content);
    remote.tables.find(table => table.name === "cursorDiskKV")!.rows.push({ key: "peer", values: [{ type: "text", value: "remote row" }] });
    const remoteBytes = serializeWorkspaceDatabaseSnapshot(remote);
    remoteHash = (await peer.publish([{ resourceId, kind: "workspace-storage", content: remoteBytes, semanticHash: sha256(remoteBytes), parents: [base.versionId], metadata: { ...metadata, plainBytes: remoteBytes.byteLength } }], [])).eventHash!;
  } finally { peer.masterKey.fill(0); }
  repository.invalidateSharedGraphObservation();
  new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
  repository.state.pendingDatabaseChanges = [{ resourceId, kind: "workspace-storage", eventHash: remoteHash, changeIndex: 0 }];
  await repository.saveState();
  const paths: CursorPaths = { appRoot: root, userDataRoot, globalStorageRoot: root, globalDatabase, workspaceStorageRoot,
    profilesRoot: join(userDataRoot, "profiles"), snippetsRoot: join(userDataRoot, "snippets"), promptsRoot: join(userDataRoot, "prompts"),
    userTasks: join(userDataRoot, "tasks.json"), userMcp: join(userDataRoot, "mcp.json"), cursorHome, cursorMcp: join(cursorHome, "mcp.json"),
    cursorCliConfig: join(cursorHome, "cli-config.json"), cursorCommands: join(cursorHome, "commands"), cursorSkills: join(cursorHome, "skills"),
    cursorRules: join(cursorHome, "rules"), cursorProjects: join(cursorHome, "projects"), cursorChats: join(cursorHome, "chats"),
    cursorAcpSessions: join(cursorHome, "acp-sessions"), cursorExtensionsManifest: join(cursorHome, "extensions/extensions.json"), extensionStorage: storageRoot, helperScript: HELPER };
  const request: HelperRequest = { version: 1, requestId: randomUUID(), mode: "final-export", createdAt: new Date().toISOString(),
    repositoryRoot, storageRoot, cursorExecutable: process.execPath, extensionHostPid: 0x7ffffffe, restart: false,
    expectedCursorVersion: producer.cursorVersion, expectedVscodeVersion: producer.vscodeVersion, extensionVersion, paths, changes: [], workspaceMappings: {},
    syncOptions: { ignoredSettings: [], ignoredExtensions: [], ignoredUserFiles: [], ignoredUiStateKeys: [], ignoredWorkspaces: [],
      machineScopedSettings: [], syncChat: false, syncWorkspaceStorage: true, applyOnShutdown: true, maxPayloadBytes: repository.maxPayloadBytes, gitSync: false } };
  return { root, repository, request, databasePath, resourceId, tableRoot, indexRoot };
}

async function corruptWorkspace(f: Fixture, mode: "disjoint" | "overlap" | "blob"): Promise<void> {
  const db = new DatabaseSync(f.databasePath);
  db.prepare("INSERT INTO cursorDiskKV VALUES(?,?)").run("local", "final local edit");
  db.prepare("INSERT INTO ItemTable VALUES(?,?)").run(PLACEHOLDER_KEY,
    mode === "blob" ? Buffer.from('{"added":2}') : mode === "overlap" ? '{"keep":2}' : '{"added":2}');
  db.close();
  const bytes = await readFile(f.databasePath);
  const pageSize = bytes.readUInt16BE(16) || 65_536;
  const tableStart = (f.tableRoot - 1) * pageSize;
  const tablePage = bytes.subarray(tableStart, tableStart + pageSize);
  expect(tablePage[0]).toBe(0x0d);
  const placeholder = Buffer.from(PLACEHOLDER_KEY);
  const keyOffset = tablePage.indexOf(placeholder);
  expect(keyOffset).toBeGreaterThan(0);
  expect(tablePage.indexOf(placeholder, keyOffset + 1)).toBe(-1);
  Buffer.from(EDITOR_KEY).copy(tablePage, keyOffset);
  const indexStart = (f.indexRoot - 1) * pageSize;
  const indexPage = bytes.subarray(indexStart, indexStart + pageSize);
  expect(indexPage[0]).toBe(0x0a);
  const cells: Buffer[] = [];
  let removed = 0;
  for (let index = 0; index < indexPage.readUInt16BE(3); index += 1) {
    const offset = indexPage.readUInt16BE(8 + index * 2);
    const payloadLength = readVarint(indexPage, offset);
    const cell = Buffer.from(indexPage.subarray(offset, offset + payloadLength.bytes + payloadLength.value));
    if (cell.includes(placeholder)) removed += 1;
    else cells.push(cell);
  }
  expect(removed).toBe(1);
  indexPage.fill(0);
  indexPage[0] = 0x0a;
  indexPage.writeUInt16BE(cells.length, 3);
  let cursor = pageSize;
  for (let index = 0; index < cells.length; index += 1) {
    const cell = cells[index]!;
    cursor -= cell.length;
    cell.copy(indexPage, cursor);
    indexPage.writeUInt16BE(cursor, 8 + index * 2);
  }
  indexPage.writeUInt16BE(cursor, 5);
  await writeFile(f.databasePath, bytes);
  const damaged = new DatabaseSync(f.databasePath, { readOnly: true });
  try {
    expect(damaged.prepare("SELECT value FROM ItemTable NOT INDEXED WHERE key=?").all(EDITOR_KEY)).toHaveLength(2);
    const errors = damaged.prepare("PRAGMA integrity_check").all().map(row => String(row.integrity_check));
    expect(errors.some(error => error.includes("missing from index"))).toBe(true);
    expect(errors.some(error => error.includes("wrong # of entries"))).toBe(true);
  } finally { damaged.close(); }
}

function readVarint(bytes: Buffer, start: number): { value: number; bytes: number } {
  let value = 0;
  for (let index = 0; index < 8; index += 1) {
    const byte = bytes[start + index]!;
    value = value * 128 + (byte & 0x7f);
    if (byte < 0x80) return { value, bytes: index + 1 };
  }
  throw new Error("Synthetic fixture unexpectedly used an oversized SQLite cell.");
}

function readWorkspaceRows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return { check: db.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check),
      editor: db.prepare("SELECT value FROM ItemTable NOT INDEXED WHERE key=?").all(EDITOR_KEY).map(row => row.value),
      authored: db.prepare("SELECT value FROM ItemTable WHERE key='notepadData'").all().map(row => row.value),
      content: db.prepare("SELECT key,value FROM cursorDiskKV ORDER BY key").all().map(row => ({ key: row.key, value: row.value })),
      headerCount: db.prepare("SELECT count(*) AS n FROM composerHeaders").get()!.n };
  } finally { db.close(); }
}

async function runHelper(f: Fixture): Promise<HelperResult> {
  f.request.requestId = randomUUID();
  const requestPath = join(f.request.storageRoot, `helper-request-${f.request.requestId}.json`);
  await writeJsonAtomic(requestPath, f.request);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [HELPER, requestPath], { timeout: 35_000, windowsHide: true }, error => {
      if (error !== null && error.code !== 1) reject(error instanceof Error ? error : new Error("Workspace repair helper failed."));
      else resolve();
    });
    child.stdin?.end(`${Buffer.from(f.repository.masterKey).toString("base64")}\n`);
  });
  return readJsonFile<HelperResult>(join(f.request.storageRoot, `helper-result-${f.request.requestId}.json`));
}

function createConsumer(f: Fixture) {
  const registry = new StandingWarningRegistry(60 * 60_000);
  const status = { log: vi.fn(), setStatus: vi.fn() };
  const manager = Object.assign(Object.create(SyncManager.prototype) as object, {
    paths: { extensionStorage: f.request.storageRoot }, warnings: registry, status, repository: f.repository,
    compatibility: { compatible: true }, configuration: { enabled: true }, disposed: false, helperFailure: null,
    recordHelperBackups: vi.fn().mockResolvedValue(undefined), reportAbandonedHelpers: vi.fn().mockResolvedValue(undefined),
  }) as unknown as { consumeHelperResults(options: { atStartup: boolean }): Promise<void>; updateStatus(repository: SyncRepository): void };
  return { registry, status,
    consume: async () => {
      await manager.consumeHelperResults({ atStartup: true });
      manager.updateStatus(f.repository);
      expect((await readdir(f.request.storageRoot)).some(name => name.startsWith("helper-result-"))).toBe(false);
    },
    updateStatus: () => manager.updateStatus(f.repository),
  };
}
