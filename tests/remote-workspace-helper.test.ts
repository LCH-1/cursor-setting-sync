import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRemoteWorkspaceIdentity } from "../src/chat/remoteWorkspaceRegistration";
import type { HelperRequest, HelperResult } from "../src/helper/types";
import { finalizerHandoffKeyProof, writeFinalizerCancelMarker } from "../src/helper/finalizerHandoff";
import { captureWorkspaceDatabaseSnapshot, serializeWorkspaceDatabaseSnapshot } from "../src/helper/workspaceDatabaseMerge";
import { extractCursorSchema, findCursorSchemaGaps, validateCursorSnapshot, type CursorSchemaSnapshot } from "../src/monitor/cursorSchema";
import { readJsonFile, writeJsonAtomic } from "../src/platform/files";
import type { CursorPaths } from "../src/platform/paths";
import { acquireFileLock } from "../src/platform/lock";
import { sha256 } from "../src/protocol/canonical";
import { EventReconciler } from "../src/protocol/reconciler";
import { SyncRepository } from "../src/protocol/repository";
import { filterPortableWorkspaceRows } from "../src/resources/workspaceStatePolicy";
import { workspaceStorageResourceId } from "../src/resources/workspaceStorage";

const helperPath = join(__dirname, "..", "dist", "helper.js");
const nativeBundleRun = process.env.REQUIRE_SQLITE_BACKUP === "1" || process.env.CI === "true";
const temporaryRoots: string[] = [];
const workspaceUri = "vscode-remote://ssh-remote+registered-fixture/home/fixture/project";
const workspaceId = createHash("md5").update(workspaceUri).digest("hex");
const composerId = "2d6b1080-dbc2-4189-bfec-cdc46c527311";

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("registered workspace helper prerequisites", () => {
  it("requires the current built helper when a native bundle run is requested", () => {
    if (nativeBundleRun) expect(existsSync(helperPath), "Build dist/helper.js before the native helper run").toBe(true);
  });
});

describe.skipIf(!nativeBundleRun || !existsSync(helperPath))("registered workspace through the built offline helper", () => {
  it("keeps the fully keyed independent successor alive beyond the host's five-second shutdown deadline", async () => {
    const f = await createFixture("final-export");
    const oldLock = await acquireFileLock(join(f.request.storageRoot, "shutdown-finalizer.lock"));
    expect(oldLock).not.toBeNull();
    const previousTip = structuredClone(f.repository.state.tips[f.resourceId]);
    const requestPath = join(f.request.storageRoot, `helper-request-${f.request.requestId}.json`);
    const readyPath = join(f.request.storageRoot, "parent-launched.json");
    const resultPath = join(f.request.storageRoot, `helper-result-${f.request.requestId}.json`);
    const parentSource = `const {spawn}=require('node:child_process');const fs=require('node:fs');
      let key='';process.stdin.on('data',c=>key+=c);process.stdin.on('end',()=>{
        const child=spawn(process.execPath,[${JSON.stringify(helperPath)},${JSON.stringify(requestPath)}],
          {detached:true,windowsHide:true,stdio:['pipe','ignore','ignore']});
        child.on('error',()=>process.exit(2));child.stdin.end(key);child.unref();
        fs.writeFileSync(${JSON.stringify(readyPath)},JSON.stringify({pid:child.pid}));
        setTimeout(()=>process.exit(0),5000);
      });`;
    const parent = execFile(process.execPath, ["-e", parentSource], { timeout: 15_000, windowsHide: true });
    const parentExit = new Promise<void>((resolve, reject) => {
      parent.once("error", reject);
      parent.once("exit", (code, signal) => code === 0 && signal === null ? resolve() : reject(new Error("Synthetic extension host did not exit normally.")));
    });
    try {
      f.request.extensionHostPid = parent.pid!;
      f.request.finalizerHandoff = { version: 1, nonce: randomUUID(), keyProof: "" };
      f.request.finalizerHandoff.keyProof = finalizerHandoffKeyProof(f.request, Buffer.from(f.repository.masterKey));
      await writeJsonAtomic(requestPath, f.request);
      parent.stdin?.end(`${Buffer.from(f.repository.masterKey).toString("base64")}\n`);
      await vi.waitFor(async () => {
        const ready = await readJsonFile<{pid: number}>(readyPath);
        const owner = await readJsonFile<{pid: number; requestId: string; nonce: string}>(join(f.request.storageRoot, "cancel-finalizers-owner"));
        expect(owner).toMatchObject({ pid: ready.pid, requestId: f.request.requestId, nonce: f.request.finalizerHandoff!.nonce });
        expect(owner.pid).not.toBe(parent.pid);
        expect(owner.pid).not.toBe(process.pid);
      }, { timeout: 10_000 });
      await parentExit;
      expect(existsSync(resultPath)).toBe(false);
      expect(existsSync(f.targetDatabase)).toBe(false);
      expect(await readJsonFile<{pid: number}>(oldLock!.path)).toMatchObject({ pid: process.pid });
      await f.repository.refreshState();
      expect(f.repository.state.pendingDatabaseChanges).toHaveLength(1);
      await oldLock!.release();
      let result!: HelperResult;
      await vi.waitFor(async () => { result = await readJsonFile<HelperResult>(resultPath); }, { timeout: 40_000 });
      expect(result).toMatchObject({ success: true, error: null, applied: [f.resourceId], warnings: [] });
      expect(capturePortableState(f.targetDatabase).content).toEqual(f.incomingContent);
      await f.repository.refreshState();
      expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
      expect(f.repository.state.projections[f.resourceId]?.versionId).toBe(f.versionId);
      expect(f.repository.state.tips[f.resourceId]).toEqual(previousTip);
    } finally {
      parent.stdin?.end();
      await parentExit;
      await oldLock!.release();
      await writeFinalizerCancelMarker(f.request.storageRoot, "quit");
      await vi.waitFor(async () => { await readJsonFile<HelperResult>(resultPath); }, { timeout: 40_000 });
    }
  }, 75_000);

  it.each(["wrong", "truncated"] as const)("preserves the existing exporter and its cancellation state before a %s key can take over", async keyMode => {
    const f = await createFixture("final-export");
    f.request.finalizerHandoff = { version: 1, nonce: randomUUID(), keyProof: "" };
    f.request.finalizerHandoff.keyProof = finalizerHandoffKeyProof(f.request, Buffer.from(f.repository.masterKey));
    const oldLock = await acquireFileLock(join(f.request.storageRoot, "shutdown-finalizer.lock"));
    expect(oldLock).not.toBeNull();
    const marker = Buffer.from("2020-01-01T00:00:00.000Z");
    const owner = Buffer.from(JSON.stringify({ pid: process.pid, kind: "restart" }));
    await writeFile(join(f.request.storageRoot, "cancel-finalizers"), marker);
    await writeFile(join(f.request.storageRoot, "cancel-finalizers-owner"), owner);
    const lockBytes = await readFile(oldLock!.path);
    try {
      const key = Buffer.from(f.repository.masterKey);
      if (keyMode === "wrong") key[0] = key[0]! ^ 1;
      const result = await runHelper(f, keyMode === "wrong" ? key : key.subarray(0, 16));
      expect(result.success).toBe(false);
      expect(result.applied).toEqual([]);
      expect(existsSync(f.targetDatabase)).toBe(false);
      expect(await readFile(oldLock!.path)).toEqual(lockBytes);
      expect(await readFile(join(f.request.storageRoot, "cancel-finalizers"))).toEqual(marker);
      expect(await readFile(join(f.request.storageRoot, "cancel-finalizers-owner"))).toEqual(owner);
      await f.repository.refreshState();
      expect(f.repository.state.pendingDatabaseChanges).toHaveLength(1);
    } finally { await oldLock!.release(); }
  }, 30_000);

  it.each(["apply-and-restart", "final-export"] as const)("creates an approved unopened workspace, acknowledges its exact foreign tip, and stays settled on the next shutdown (%s)", async mode => {
    const f = await createFixture(mode);
    const metadata = await readFile(f.metadataPath);
    await expect(readFile(f.targetDatabase)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(dirname(f.targetDatabase))).toEqual(["workspace.json"]);
    const originalTip = structuredClone(f.repository.state.tips[f.resourceId]);
    const originalEvents = await targetEventVersions(f.repository, f.resourceId);
    expect(originalEvents).toHaveLength(1);
    expect(f.repository.state.pendingDatabaseChanges.map(change => change.resourceId)).toEqual([f.resourceId]);

    const result = await runHelper(f);
    expect(result.error).toBeNull();
    expect(result.success).toBe(true);
    expect(result.interrupted).not.toBe(true);
    expect(result.mode).toBe(mode);
    expect(result.warnings).toEqual([]);
    expect(result.applied).toEqual([f.resourceId]);
    expect(result.skipped.filter(message => message.includes(f.resourceId))).toEqual([]);
    expect(await readFile(f.metadataPath)).toEqual(metadata);
    expect((await readdir(dirname(f.targetDatabase))).sort()).toEqual(["state.vscdb", "workspace.json"]);
    const actual = capturePortableState(f.targetDatabase);
    expect(actual.content).toEqual(f.incomingContent);
    expect(actual.rows).toMatchObject({
      items: [{ key: "notepadData", value: "portable note" }],
      values: [{ key: "portable-binary", value: new Uint8Array([0, 128, 255]) },
        { key: "portable-text", value: "workspace content" }],
      headers: [{ composerId, workspaceId }],
    });
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(f.repository.state.conflicts.filter(conflict => conflict.resolvedAt === undefined)).toEqual([]);
    expect(f.repository.state.projections[f.resourceId]).toMatchObject({
      resourceId: f.resourceId, kind: "workspace-storage", versionId: f.versionId,
      semanticHash: sha256(f.incomingContent),
    });
    expect(f.repository.state.tips[f.resourceId]).toEqual(originalTip);
    expect(await targetEventVersions(f.repository, f.resourceId)).toEqual(originalEvents);

    f.request.requestId = randomUUID();
    f.request.createdAt = new Date().toISOString();
    f.request.mode = "final-export";
    f.request.changes = [];
    const repeat = await runHelper(f);
    expect(repeat.error).toBeNull();
    expect(repeat.success).toBe(true);
    expect(repeat.interrupted).not.toBe(true);
    expect(repeat.warnings).toEqual([]);
    expect(repeat.applied).toEqual([]);
    expect(repeat.skipped.filter(message => message.includes(f.resourceId))).toEqual([]);
    expect(capturePortableState(f.targetDatabase)).toEqual(actual);
    expect(await readFile(f.metadataPath)).toEqual(metadata);
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(f.repository.state.tips[f.resourceId]).toEqual(originalTip);
    expect(await targetEventVersions(f.repository, f.resourceId)).toEqual(originalEvents);
  }, 120_000);
});

function createDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); " +
    "CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB); " +
    "CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER," +
    "isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT)");
  return database;
}

function capturePortableState(databasePath: string) {
  const captured = captureWorkspaceDatabaseSnapshot(databasePath, { workspaceId, includeComposerHeaders: true });
  expect(captured.warnings).toEqual([]);
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    return { content: serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(captured.snapshot)), rows: {
      items: database.prepare("SELECT key,value FROM ItemTable ORDER BY key").all(),
      values: database.prepare("SELECT key,value FROM cursorDiskKV ORDER BY key").all(),
      headers: database.prepare("SELECT * FROM composerHeaders ORDER BY composerId").all(),
    } };
  } finally { database.close(); }
}

async function targetEventVersions(repository: SyncRepository, resourceId: string): Promise<string[]> {
  return (await repository.listEvents()).flatMap(event => event.manifest.changes.flatMap((change, index) =>
    change.resourceId === resourceId ? [`${event.eventHash}#${index}`] : [])).sort();
}

async function createFixture(mode: "apply-and-restart" | "final-export") {
  const root = await mkdtemp(join(tmpdir(), "cursor-registered-workspace-helper-"));
  temporaryRoots.push(root);
  const storageRoot = join(root, "storage");
  const userDataRoot = join(root, "User");
  const globalDatabase = join(root, "state.vscdb");
  const cursorHome = join(root, ".cursor");
  const paths: CursorPaths = {
    appRoot: root, userDataRoot, globalDatabase, globalStorageRoot: root,
    workspaceStorageRoot: join(userDataRoot, "workspaceStorage"), profilesRoot: join(userDataRoot, "profiles"),
    snippetsRoot: join(userDataRoot, "snippets"), promptsRoot: join(userDataRoot, "prompts"),
    userTasks: join(userDataRoot, "tasks.json"), userMcp: join(userDataRoot, "mcp.json"), cursorHome,
    cursorMcp: join(cursorHome, "mcp.json"), cursorCliConfig: join(cursorHome, "cli-config.json"),
    cursorCommands: join(cursorHome, "commands"), cursorSkills: join(cursorHome, "skills"), cursorRules: join(cursorHome, "rules"),
    cursorProjects: join(cursorHome, "projects"), cursorChats: join(cursorHome, "chats"),
    cursorAcpSessions: join(cursorHome, "acp-sessions"), cursorExtensionsManifest: join(cursorHome, "extensions", "extensions.json"),
    extensionStorage: storageRoot, helperScript: helperPath,
  };
  await Promise.all([mkdir(storageRoot, { recursive: true }), mkdir(paths.workspaceStorageRoot, { recursive: true })]);
  createDatabase(globalDatabase).close();
  await writeFile(join(root, "product.json"), JSON.stringify({ version: "3.25.9", vscodeVersion: "1.128.0" }));
  await createSupportedCursorInstallation(root);
  const producer = { extensionVersion: "1.0.29", cursorVersion: "3.25.9", vscodeVersion: "1.128.0" };
  const repository = await SyncRepository.create(join(root, "repository"), storageRoot,
    "a sufficiently long registered workspace helper passphrase", 128 * 1024 * 1024, producer);
  const sourcePath = join(root, "incoming.vscdb");
  const source = createDatabase(sourcePath);
  try {
    source.prepare("INSERT INTO ItemTable VALUES (?,?)").run("notepadData", "portable note");
    source.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("portable-binary", Buffer.from([0, 128, 255]));
    source.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("portable-text", "workspace content");
    source.prepare("INSERT INTO composerHeaders VALUES (?,?,1,2,0,0,0,NULL,?)").run(composerId, workspaceId,
      JSON.stringify({ workspaceIdentifier: { id: workspaceId } }));
  } finally { source.close(); }
  const incomingContent = serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(
    captureWorkspaceDatabaseSnapshot(sourcePath, { workspaceId, includeComposerHeaders: true }).snapshot,
  ));
  const relativePath = `${workspaceId}/state.vscdb`;
  const resourceId = workspaceStorageResourceId(relativePath);
  const peer = await SyncRepository.openWithMasterKey(repository.root, join(root, "peer-storage"), repository.repository,
    Buffer.from(repository.masterKey), repository.maxPayloadBytes, producer);
  try {
    await peer.publish([{ resourceId, kind: "workspace-storage", content: incomingContent,
      semanticHash: sha256(incomingContent), metadata: { relativePath, workspaceId, workspaceUri, lastUpdatedAt: 2 } }], []);
  } finally { peer.masterKey.fill(0); }
  new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
  const tip = repository.state.tips[resourceId]![0]!;
  expect(tip.deviceId).not.toBe(repository.state.device.deviceId);
  repository.state.pendingDatabaseChanges = [{ resourceId, kind: "workspace-storage", eventHash: tip.eventHash, changeIndex: tip.changeIndex }];
  await repository.saveState();
  await registerRemoteWorkspaceIdentity(paths, { sourceWorkspaceId: workspaceId, sourceWorkspaceUri: workspaceUri });
  const request: HelperRequest = {
    version: 1, requestId: randomUUID(), mode, createdAt: new Date().toISOString(), repositoryRoot: repository.root,
    storageRoot, cursorExecutable: process.execPath, extensionHostPid: 0x7ffffffe, restart: false,
    expectedCursorVersion: producer.cursorVersion, expectedVscodeVersion: producer.vscodeVersion,
    extensionVersion: producer.extensionVersion, paths, changes: mode === "final-export" ? [] : [{ ...tip, resourceId }],
    workspaceMappings: {}, syncOptions: { syncChat: false, syncWorkspaceStorage: true, applyOnShutdown: true,
      ignoredSettings: [], ignoredExtensions: [], machineScopedSettings: [], maxPayloadBytes: repository.maxPayloadBytes, gitSync: false },
  };
  return { repository, request, resourceId, incomingContent, versionId: tip.versionId,
    targetDatabase: join(paths.workspaceStorageRoot, workspaceId, "state.vscdb"),
    metadataPath: join(paths.workspaceStorageRoot, workspaceId, "workspace.json") };
}

async function runHelper(fixture: Awaited<ReturnType<typeof createFixture>>, key = Buffer.from(fixture.repository.masterKey)): Promise<HelperResult> {
  const requestPath = join(fixture.request.storageRoot, `helper-request-${fixture.request.requestId}.json`);
  await writeJsonAtomic(requestPath, fixture.request);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [helperPath, requestPath], { timeout: 110_000, windowsHide: true }, error => {
      if (error !== null && error.code !== 1) reject(error instanceof Error ? error : new Error("The offline helper did not finish."));
      else resolve();
    });
    child.stdin?.end(`${key.toString("base64")}\n`);
  });
  return readJsonFile<HelperResult>(join(fixture.request.storageRoot, `helper-result-${fixture.request.requestId}.json`));
}

async function createSupportedCursorInstallation(root: string): Promise<void> {
  const inventory: unknown = JSON.parse(await readFile(join(__dirname, "..", "scripts", "cursor-schema-baseline.json"), "utf8"));
  validateCursorSnapshot(inventory);
  for (const gap of findCursorSchemaGaps(inventory)) {
    inventory.messages[gap.message] = inventory.messages[gap.message]!.filter(field => field.no !== gap.field);
  }
  const source = cursorWorkbenchFor(inventory);
  expect(findCursorSchemaGaps(extractCursorSchema(source))).toEqual([]);
  const workbenchRoot = join(root, "out", "vs", "workbench");
  await mkdir(workbenchRoot, { recursive: true });
  await writeFile(join(workbenchRoot, "workbench.desktop.main.js"), source);
  await writeFile(join(root, "out", "cli.js"), "process.exit(0);\n");
}

function cursorWorkbenchFor(snapshot: CursorSchemaSnapshot): string {
  const symbols = new Map<string, string>();
  const enums = new Set<string>();
  function collect(value: object): void {
    for (const [key, rawEntry] of Object.entries(value)) {
      const entry: unknown = rawEntry;
      if (key === "T" && typeof entry === "string") {
        if (!symbols.has(entry)) symbols.set(entry, `m${symbols.size}`);
        if ("kind" in value && value.kind === "enum") enums.add(entry);
      } else if (typeof entry === "object" && entry !== null) collect(entry);
    }
  }
  for (const name of Object.keys(snapshot.messages)) symbols.set(name, `m${symbols.size}`);
  for (const fields of Object.values(snapshot.messages)) for (const field of fields) collect(field);
  function literal(value: unknown, key = ""): string {
    if (key === "T" && typeof value === "string") return symbols.get(value)!;
    if (Array.isArray(value)) return `[${value.map((entry: unknown) => literal(entry)).join(",")}]`;
    if (typeof value === "object" && value !== null) return `{${Object.entries(value).map(([name, entry]) => `${name}:${literal(entry, name)}`).join(",")}}`;
    if (typeof value === "boolean") return value ? "!0" : "!1";
    return JSON.stringify(value);
  }
  return [...symbols.entries()].map(([name, symbol]) => enums.has(name)
    ? `${symbol}=p.makeEnum(${JSON.stringify(name)},[])`
    : `${symbol}=p.makeMessageType(${JSON.stringify(name)},()=>${literal(snapshot.messages[name] ?? [])})`).join(",");
}
