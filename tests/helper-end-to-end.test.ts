import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SyncRepository } from "../src/protocol/repository";
import { EventReconciler } from "../src/protocol/reconciler";
import { restoreDatabaseBackup } from "../src/helper/database";
import { withReadableBackup } from "../src/helper/compressedBackups";
import { canonicalBytes, sha256 } from "../src/protocol/canonical";
import { MAX_CHAT_CORE_METADATA_ROWS, MAX_CHAT_HEADER_METADATA_ROWS_PER_PAGE, portableChatCoreHash, StateVscdbChatAdapter, type PortableChatSnapshotV2 } from "../src/chat/stateVscdb";
import { captureChunkedChat, chunkedChatMetadata, CHAT_CHUNK_BYTES } from "../src/chat/chunked";
import { pathExists, readJsonFile, writeJsonAtomic } from "../src/platform/files";
import type { HelperChange, HelperRequest, HelperResult } from "../src/helper/types";
import type { ResourceSnapshot } from "../src/types";
import type { CursorPaths } from "../src/platform/paths";
import { parseCursorProcessIds } from "../src/platform/compatibility";
import { INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON } from "../src/sync/chatContinuationPolicy";
import { buildChatTipEnrichmentCandidateIndex } from "../src/chat/enrichment";
import { extractCursorSchema, findCursorSchemaGaps, validateCursorSnapshot, type CursorSchemaSnapshot } from "../src/monitor/cursorSchema";
import { APPLY_FAILURE_BLOCK_PREFIX, OBJECT_EXTENSION, RESTART_TO_APPLY_TITLE } from "../src/constants";
import { finalChatScanFailureDetail } from "../src/sync/chatVerificationPolicy";

/**
 * Drives the built `dist/helper.js` the way the extension does - a request file
 * on disk, the repository key on stdin, a detached process - and checks that a
 * change published by another device reaches this device's database, that the
 * pre-apply backup exists, and that restoring it rolls the write back.
 *
 * Every unit test in this suite exercises the apply functions directly, which
 * is why none of them caught anything this series went wrong with: the failures
 * were all in the orchestration around those functions - the exit wait, what
 * counts as a running Cursor, the lock, the request/result files - and nothing
 * ran the bundle end to end. This does.
 */
const HELPER = join(__dirname, "..", "dist", "helper.js");
const COMPOSER = "3f8f0a52-2f21-4a53-9f6b-1a2b3c4d5e6f";
const temporaryRoots: string[] = [];

/**
 * The helper's first act is to wait for every Cursor process to exit, so this
 * can only run on a machine where Cursor is closed - on a developer's machine
 * it would otherwise sit in that wait until the timeout, which is the helper
 * behaving correctly rather than a failure. Run `npm test` with Cursor closed
 * to include it.
 */
function cursorIsRunning(): boolean {
  try {
    const listing =
      process.platform === "win32"
        ? execFileSync("tasklist", [
            "/FI",
            "IMAGENAME eq Cursor.exe",
            "/FO",
            "CSV",
            "/NH",
          ], { windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).toString()
        : execFileSync("ps", ["-axo", "pid=,comm="], { timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).toString();
    const pids = parseCursorProcessIds(listing, process.platform);
    if (process.platform !== "win32" || pids.length === 0) return pids.length > 0;
    let classification: string | null = null;
    try {
      classification = execFileSync("powershell", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Cursor.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
      ], { windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] }).toString();
    } catch { /* An unclassified survivor keeps counting. */ }
    return survivingCursorProcessIds(pids, classification).length > 0;
  } catch {
    return true;
  }
}

function survivingCursorProcessIds(pids: readonly number[], classification: string | null): number[] {
  if (classification === null) return [...pids];
  let value: unknown;
  try { value = JSON.parse(classification); } catch { return [...pids]; }
  const rows: unknown[] = Array.isArray(value) ? value : [value];
  const commands = new Map<number, string | null>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row) ||
      !("ProcessId" in row) || typeof row.ProcessId !== "number" ||
      !Number.isSafeInteger(row.ProcessId) || row.ProcessId <= 0) return [...pids];
    commands.set(row.ProcessId, commands.has(row.ProcessId) ? null :
      "CommandLine" in row && typeof row.CommandLine === "string" ? row.CommandLine : null);
  }
  return pids.filter(pid => !isExactCrashpadCommand(commands.get(pid)));
}

function isExactCrashpadCommand(command: string | null | undefined): boolean {
  if (command == null || command.includes('\\"')) return false;
  const words: string[] = [];
  let quoted = false;
  let word = "";
  for (const character of command) {
    if (character === '"') quoted = !quoted;
    else if (/\s/.test(character) && !quoted) {
      if (word !== "") words.push(word);
      word = "";
    } else word += character;
  }
  if (quoted) return false;
  if (word !== "") words.push(word);
  if (words.length < 2 || !/^(?:.*[\\/])?Cursor\.exe$/i.test(words[0]!)) return false;
  const types = words.slice(1).filter(argument => argument.startsWith("--type="));
  return types.length === 1 && types[0] === "--type=crashpad-handler";
}

const releaseRun =
  process.env.CI === "true" || process.env.REQUIRE_SQLITE_BACKUP === "1";
const cursorRunning = cursorIsRunning();
const runnable = existsSync(HELPER) && !cursorRunning;
const describeBuilt = runnable ? describe : describe.skip;

// A silent skip here restores the exact blind spot this file documents: every
// orchestration failure in the series shipped because nothing ran the bundle.
// A release run has to opt in and then cannot miss a skipped-because-missing
// bundle; a running Cursor is still a legitimate reason to skip.
describe("helper end-to-end prerequisites", () => {
  it("excludes only a positively classified crashpad from the tasklist survivors", () => {
    const classified = JSON.stringify([
      { ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler --user-data-dir="C:\\fixture data"' },
      { ProcessId: 12, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=renderer' },
      { ProcessId: 13, CommandLine: '"C:\\Cursor\\Cursor.exe"' },
      { ProcessId: 14, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler-extra' },
      { ProcessId: 15, CommandLine: '"C:\\Cursor\\Cursor.exe" --user-data-dir="C:\\ --type=crashpad-handler "' },
      { ProcessId: 16, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler --type=renderer' },
    ]);
    expect(survivingCursorProcessIds([11, 12, 13, 14, 15, 16, 17], classified)).toEqual([12, 13, 14, 15, 16, 17]);
    expect(survivingCursorProcessIds([11], JSON.stringify({ ProcessId: 11,
      CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler' }))).toEqual([]);
  });

  it.each([null, "", "invalid", "null", "[]", JSON.stringify({ ProcessId: "11", CommandLine: "--type=crashpad-handler" })])(
    "keeps all survivors when CIM classification is missing or invalid (%s)", classification => {
      expect(survivingCursorProcessIds([11, 12], classification)).toEqual([11, 12]);
    });

  it("keeps survivors whose command line is unreadable or ambiguously classified", () => {
    expect(survivingCursorProcessIds([11, 12, 13, 14], JSON.stringify([
      { ProcessId: 11, CommandLine: null },
      { ProcessId: 12, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler' },
      { ProcessId: 12, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=renderer' },
      { ProcessId: 13, CommandLine: '"C:\\Cursor\\Cursor.exe --type=crashpad-handler' },
    ]))).toEqual([11, 12, 13, 14]);
  });

  it("has the built bundle when a release run demands it", () => {
    if (!releaseRun || existsSync(HELPER)) {
      return;
    }
    throw new Error(
      `dist/helper.js is missing, so the end-to-end helper suite was silently skipped. Run "npm run build" before the suite, or clear CI/REQUIRE_SQLITE_BACKUP to accept the gap locally.`,
    );
  });

  it("has no running Cursor process when a release run demands the helper suite", () => {
    if (!releaseRun || !cursorRunning) {
      return;
    }
    throw new Error(
      "Cursor is running, so the end-to-end helper suite would be silently skipped. Close Cursor before a release run.",
    );
  });
});

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe.skipIf(!existsSync(HELPER))("live helper, end to end", () => {
  it.each(["single", "independent", "missing-provenance"] as const)("authenticates existing equivalent tips with a live host PID without quitting or writing the database (%s)", async mode => {
    const f = await createFixture();
    const snapshot = chatSnapshot();
    const resourceId = `chat/${COMPOSER}`;
    const coreHash = portableChatCoreHash(snapshot);
    const sourceProducer = { extensionVersion: f.request.extensionVersion,
      cursorVersion: f.request.expectedCursorVersion, vscodeVersion: f.request.expectedVscodeVersion };
    const sourceContent = canonicalBytes({ schemaVersion: 1, composerId: snapshot.composerId,
      header: snapshot.header, composerData: snapshot.composerData, bubbles: snapshot.bubbles });
    const source = await f.repository.publish([{
      resourceId, kind: "chat", content: sourceContent, semanticHash: sha256(sourceContent), parents: [],
      metadata: { composerId: COMPOSER, workspaceId: null, lastUpdatedAt: 2, bubbleCount: 0,
        chatSnapshotSchemaVersion: 1, chatCoreHash: coreHash },
    }], []);
    const sourceId = `${source.eventHash!}#0`;
    const content = canonicalBytes(snapshot);
    const enriched: ResourceSnapshot = {
      resourceId, kind: "chat", content, semanticHash: sha256(content), parents: [sourceId],
      metadata: { composerId: COMPOSER, workspaceId: null, lastUpdatedAt: 2, bubbleCount: 0,
        chatSnapshotSchemaVersion: 2, syncOrigin: "agent-kv-enrichment", agentKvEnrichmentAppliesCore: false,
        chatCoreHash: coreHash, agentKvBlobCount: 0, agentKvReferencedCount: 0, agentKvMissingCount: 0,
        enrichedFromVersionId: sourceId, enrichedFromSemanticHash: sha256(sourceContent),
        ...(mode === "missing-provenance" ? {} : { originalProducer: sourceProducer }),
      },
    };
    const event = await f.repository.publish([enriched], []);
    const firstId = `${event.eventHash!}#0`;
    let selectedId = firstId;
    if (mode === "independent") {
      const peer = await SyncRepository.openWithMasterKey(f.repository.root, join(f.request.storageRoot, "peer"),
        f.repository.repository, Buffer.from(f.repository.masterKey), f.repository.maxPayloadBytes, sourceProducer);
      try {
        new EventReconciler().reconcile(await peer.listEvents(), peer.state, null);
        const independent = await peer.publish([enriched], []);
        selectedId = `${independent.eventHash!}#0`;
      } finally { peer.masterKey.fill(0); }
    }
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    const tips = f.repository.state.tips[resourceId]!;
    const tip = tips.find(candidate => candidate.versionId === selectedId)!;
    expect(tips).toHaveLength(mode === "independent" ? 2 : 1);
    expect(tips[0]!.versionId).toBe(selectedId);
    expect(tips.every(candidate => candidate.semanticHash === enriched.semanticHash &&
      candidate.parents.length === 1 && candidate.parents[0] === sourceId)).toBe(true);
    if (mode === "independent") {
      expect(new Set(tips.map(candidate => candidate.deviceId)).size).toBe(2);
      expect(tips[0]!.payload!.objectId).toBe(tips[1]!.payload!.objectId);
    }
    f.repository.state.projections[resourceId] = {
      resourceId, kind: "chat", versionId: mode === "independent" ? firstId : sourceId,
      semanticHash: mode === "independent" ? enriched.semanticHash : sha256(sourceContent),
      ...(mode === "independent" ? { payloadObjectId: tip.payload!.objectId } : {}),
      sourceChatCoreHash: coreHash, sourceBubbleCount: 0,
    };
    f.request.mode = "verify-live";
    f.request.extensionHostPid = process.pid;
    f.request.changes = [{ ...tip, resourceId }];
    const pending = { resourceId, kind: "chat" as const, eventHash: tip.eventHash, changeIndex: tip.changeIndex };
    f.repository.state.pendingDatabaseChanges = [pending];
    await f.repository.saveState();
    const beforeTips = structuredClone(tips);
    const beforeProjection = structuredClone(f.repository.state.projections[resourceId]);
    const beforeEvents = await f.repository.countEvents();
    const db = new DatabaseSync(f.databasePath);
    try {
      db.prepare("INSERT INTO composerHeaders VALUES (?,NULL,1,2,0,0,0,NULL,?)").run(COMPOSER, snapshot.header.value);
      db.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(snapshot.composerData.key, "{}");
      const beforeRows = [db.prepare("SELECT * FROM composerHeaders ORDER BY composerId").all(),
        db.prepare("SELECT key,value FROM cursorDiskKV ORDER BY key").all(), db.prepare("SELECT key,value FROM ItemTable ORDER BY key").all()];
      const result = await runHelper(f);
      expect(result).toMatchObject({ success: true, mode: "verify-live",
        applied: mode === "missing-provenance" ? [] : [resourceId], backupPath: null, warnings: [] });
      expect(await pathExists(join(f.request.storageRoot, "backups"))).toBe(false);
      expect([db.prepare("SELECT * FROM composerHeaders ORDER BY composerId").all(),
        db.prepare("SELECT key,value FROM cursorDiskKV ORDER BY key").all(), db.prepare("SELECT key,value FROM ItemTable ORDER BY key").all()]).toEqual(beforeRows);
      await f.repository.refreshState();
      expect(f.repository.state.pendingDatabaseChanges).toEqual(mode === "missing-provenance" ? [pending] : []);
      expect(f.repository.state.tips[resourceId]).toEqual(beforeTips);
      expect(await f.repository.countEvents()).toBe(beforeEvents);
      if (mode === "missing-provenance") expect(f.repository.state.projections[resourceId]).toEqual(beforeProjection);
      else expect(f.repository.state.projections[resourceId]).toMatchObject({ versionId: selectedId,
        semanticHash: enriched.semanticHash, sourceChatCoreHash: coreHash, sourceBubbleCount: 0,
        retainedLocalHash: sha256(sourceContent) });
    } finally { db.close(); }
  }, 15_000);
});

describeBuilt("the offline helper, end to end", () => {
  it("restores a locally pruned chunked continuation without publishing an incomplete replacement or repeating the apply", async () => {
    const f = await createFixture();
    await createSupportedCursorInstallation(f);
    const resourceId = `chat/${COMPOSER}`;
    const header = { ...chatSnapshot().header, value: "{}" };
    const leaf = Buffer.alloc(0);
    const leafId = sha256(leaf);
    const leafKey = `agentKv:blob:${leafId}`;
    const active = JSON.stringify({ conversationState:
      `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(leafId, "hex")]).toString("base64")}`,
    });
    const coreRowsHash = (database: DatabaseSync) => sha256(canonicalBytes(database.prepare(
      "SELECT key, typeof(value) AS storage, value FROM cursorDiskKV WHERE key=? OR key LIKE ? ORDER BY key",
    ).all(`composerData:${COMPOSER}`, `bubbleId:${COMPOSER}:%`)));
    const source = new DatabaseSync(f.databasePath);
    let manifest;
    let originalCoreRowsHash;
    try {
      source.exec("BEGIN");
      source.prepare("INSERT INTO composerHeaders VALUES (?,NULL,1,2,0,0,0,NULL,?)").run(COMPOSER, header.value);
      const insert = source.prepare("INSERT INTO cursorDiskKV VALUES (?,?)");
      insert.run(`composerData:${COMPOSER}`, JSON.stringify({ fullConversationHeadersOnly: [{ bubbleId: "active" }] }));
      insert.run(`bubbleId:${COMPOSER}:active`, active);
      for (let index = 0; index < MAX_CHAT_CORE_METADATA_ROWS; index++) {
        insert.run(`bubbleId:${COMPOSER}:inactive-${index}`, "{}");
      }
      insert.run(leafKey, leaf);
      source.exec("COMMIT");
      originalCoreRowsHash = coreRowsHash(source);
      source.exec("BEGIN");
      manifest = await captureChunkedChat(source, header, f.repository);
      source.exec("ROLLBACK");
      expect(manifest).toMatchObject({ schemaVersion: 3, bubbleCount: MAX_CHAT_CORE_METADATA_ROWS + 1,
        agentKvBlobCount: 1, agentKvMissingCount: 0, continuationComplete: true });
      expect(source.prepare("DELETE FROM cursorDiskKV WHERE key=?").run(leafKey).changes).toBe(1);
      expect(coreRowsHash(source)).toBe(originalCoreRowsHash);
    } finally { source.close(); }
    const content = canonicalBytes(manifest);
    const headerFingerprint = sha256(canonicalBytes(header));
    await f.repository.publish([{ resourceId, kind: "chat", content, semanticHash: sha256(content), parents: [],
      metadata: { ...chunkedChatMetadata(manifest), headerFingerprint } }], []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    const tip = structuredClone(f.repository.state.tips[resourceId]![0]!);
    f.repository.state.projections[resourceId] = { resourceId, kind: "chat", versionId: tip.versionId,
      semanticHash: tip.semanticHash, payloadObjectId: tip.payload!.objectId, sourceTimestamp: header.lastUpdatedAt,
      sourceBubbleCount: manifest.bubbleCount, sourceChatCoreHash: manifest.chatCoreHash,
      sourceHeaderFingerprint: headerFingerprint };
    f.repository.state.pendingDatabaseChanges = [{ resourceId, kind: "chat", eventHash: tip.eventHash,
      changeIndex: tip.changeIndex, blockedReason: `${APPLY_FAILURE_BLOCK_PREFIX}: ${finalChatScanFailureDetail(resourceId)}` }];
    f.request.changes = [{ ...tip, resourceId }];
    await f.repository.saveState();
    const chatEventHashes = async () => (await f.repository.listEvents())
      .filter(event => event.manifest.changes.some(change => change.resourceId === resourceId))
      .map(event => event.eventHash).sort();
    const chatEventsBefore = await chatEventHashes();
    const first = await runHelper(f);
    expect(first.success, first.error ?? "").toBe(true);
    expect(first.error).toBeNull();
    expect(first.applied).toEqual([resourceId]);
    expect(first.warnings).toEqual([]);
    expect(first.backupPath).not.toBeNull();
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(f.repository.state.conflicts).toEqual([]);
    expect(f.repository.state.tips[resourceId]).toEqual([tip]);
    expect(await chatEventHashes()).toEqual(chatEventsBefore);
    expect(f.repository.state.projections[resourceId]).toMatchObject({ versionId: tip.versionId,
      semanticHash: tip.semanticHash, sourceChatCoreHash: manifest.chatCoreHash,
      sourceBubbleCount: manifest.bubbleCount });
    const restored = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      restored.exec("BEGIN");
      expect(restored.prepare("SELECT value, typeof(value) AS storage FROM cursorDiskKV WHERE key=?").get(leafKey))
        .toMatchObject({ value: new Uint8Array(0), storage: "blob" });
      expect(restored.prepare("SELECT * FROM composerHeaders WHERE composerId=?").get(COMPOSER)).toEqual(header);
      expect(coreRowsHash(restored)).toBe(originalCoreRowsHash);
      const actual = await captureChunkedChat(restored, header, f.repository);
      restored.exec("ROLLBACK");
      expect(actual).toMatchObject({ chatCoreHash: manifest.chatCoreHash, bubbleCount: manifest.bubbleCount,
        continuationComplete: true, agentKvBlobCount: 1, agentKvMissingCount: 0 });
    } finally { restored.close(); }
    await withReadableBackup(first.backupPath!, async path => {
      const before = new DatabaseSync(path, { readOnly: true });
      try {
        expect(before.prepare("SELECT key FROM cursorDiskKV WHERE key=?").get(leafKey)).toBeUndefined();
        expect(coreRowsHash(before)).toBe(originalCoreRowsHash);
      } finally { before.close(); }
    });
    f.request.mode = "final-export";
    f.request.requestId = "11111111-2222-4333-8444-555555555556";
    f.request.createdAt = new Date().toISOString();
    f.request.changes = [];
    f.requestPath = join(f.request.storageRoot, `helper-request-${f.request.requestId}.json`);
    const second = await runHelper(f);
    expect(second).toMatchObject({ success: true, error: null, applied: [], warnings: [] });
    await f.repository.refreshState();
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect(f.repository.state.tips[resourceId]).toEqual([tip]);
    expect(await chatEventHashes()).toEqual(chatEventsBefore);
    const stable = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(stable.prepare("SELECT * FROM composerHeaders WHERE composerId=?").get(COMPOSER)).toEqual(header);
      expect(coreRowsHash(stable)).toBe(originalCoreRowsHash);
      expect(stable.prepare("SELECT value, typeof(value) AS storage FROM cursorDiskKV WHERE key=?").get(leafKey))
        .toMatchObject({ value: new Uint8Array(0), storage: "blob" });
    } finally { stable.close(); }
  }, 120_000);

  it.each(["settled", "missing-payload", "incomplete-continuation", "unknown-block", "local-edit"] as const)("revalidates an entirely blocked durable chat queue through an explicit offline handoff without bypassing source or local protection (%s)", async mode => {
    const f = await createFixture();
    await createSupportedCursorInstallation(f);
    const ids = Array.from({ length: 4 }, (_, index) => `99999999-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
    const resourceIds = ids.map(id => `chat/${id}`);
    const snapshots: PortableChatSnapshotV2[] = ids.map(id => ({
      ...chatSnapshot(id),
      header: { ...chatSnapshot(id).header, lastUpdatedAt: 3 },
      composerData: { ...chatSnapshot(id).composerData, valueBase64: Buffer.from('{"revision":"peer"}').toString("base64") },
    }));
    const snapshotResource = (snapshot: PortableChatSnapshotV2, parents: string[] = []): ResourceSnapshot => {
      const content = canonicalBytes(snapshot);
      return { resourceId: `chat/${snapshot.composerId}`, kind: "chat", content, semanticHash: sha256(content), parents,
        metadata: { composerId: snapshot.composerId, workspaceId: null, lastUpdatedAt: snapshot.header.lastUpdatedAt,
          bubbleCount: snapshot.bubbles.length, chatSnapshotSchemaVersion: 2, chatCoreHash: portableChatCoreHash(snapshot),
          agentKvBlobCount: snapshot.agentKv.blobs.length, agentKvReferencedCount: snapshot.agentKv.referencedIds.length,
          agentKvMissingCount: snapshot.agentKv.missingIds.length } };
    };
    let baseVersion: string | undefined;
    if (mode === "local-edit") {
      const base = chatSnapshot(ids[0]);
      const content = canonicalBytes(base);
      const published = await f.repository.publish([snapshotResource(base)], []);
      baseVersion = `${published.eventHash!}#0`;
      new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
      f.repository.state.projections[resourceIds[0]!] = { resourceId: resourceIds[0]!, kind: "chat",
        versionId: baseVersion, semanticHash: sha256(content), sourceTimestamp: base.header.lastUpdatedAt,
        sourceChatCoreHash: portableChatCoreHash(base), sourceBubbleCount: 0 };
      const local = new DatabaseSync(f.databasePath);
      try {
        local.prepare("INSERT INTO composerHeaders VALUES (?,NULL,1,2,0,0,0,NULL,?)").run(ids[0]!, base.header.value);
        local.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(base.composerData.key, '{"revision":"final local edit"}');
      } finally { local.close(); }
    }
    if (mode === "incomplete-continuation") {
      const missingId = sha256(Buffer.from("still missing original continuation"));
      const provided = Buffer.from("provided original continuation");
      const providedId = sha256(provided);
      snapshots[0]!.composerData.valueBase64 = Buffer.from("{}").toString("base64");
      snapshots[0]!.bubbles = [providedId, missingId].map((id, index) => ({
        key: `bubbleId:${ids[0]}:original-${index}`, valueType: "text",
        valueBase64: Buffer.from(JSON.stringify({ conversationState:
          `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(id, "hex")]).toString("base64")}`,
        })).toString("base64"),
      }));
      snapshots[0]!.agentKv = { blobs: [{ key: `agentKv:blob:${providedId}`, valueType: "blob",
        valueBase64: provided.toString("base64") }], referencedIds: [providedId, missingId].sort(), missingIds: [missingId] };
      const source = snapshots[0]!;
      const content = canonicalBytes({ schemaVersion: 1, composerId: source.composerId,
        header: source.header, composerData: source.composerData, bubbles: source.bubbles });
      const published = await f.repository.publish([{ resourceId: resourceIds[0]!, kind: "chat", content,
        semanticHash: sha256(content), parents: [], metadata: { composerId: source.composerId, workspaceId: null,
          lastUpdatedAt: source.header.lastUpdatedAt, bubbleCount: source.bubbles.length, chatSnapshotSchemaVersion: 1,
          chatCoreHash: portableChatCoreHash(source) } }], []);
      baseVersion = `${published.eventHash!}#0`;
      new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
      f.repository.state.projections[resourceIds[0]!] = { resourceId: resourceIds[0]!, kind: "chat",
        versionId: baseVersion, semanticHash: sha256(content), sourceTimestamp: 3,
        sourceChatCoreHash: portableChatCoreHash(source), sourceBubbleCount: source.bubbles.length };
      const local = new DatabaseSync(f.databasePath);
      try {
        local.prepare("INSERT INTO composerHeaders VALUES (?,NULL,1,3,0,0,0,NULL,?)").run(ids[0]!, source.header.value);
        local.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(source.composerData.key,
          Buffer.from(source.composerData.valueBase64, "base64").toString("utf8"));
        for (const bubble of source.bubbles) {
          local.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(bubble.key,
            Buffer.from(bubble.valueBase64, "base64").toString("utf8"));
        }
      } finally { local.close(); }
    }
    await f.repository.saveState();
    const peer = await SyncRepository.openWithMasterKey(f.repository.root, join(f.request.storageRoot, "peer"),
      f.repository.repository, Buffer.from(f.repository.masterKey), f.repository.maxPayloadBytes,
      { extensionVersion: f.request.extensionVersion, cursorVersion: f.request.expectedCursorVersion,
        vscodeVersion: f.request.expectedVscodeVersion });
    try {
      new EventReconciler().reconcile(await peer.listEvents(), peer.state, null);
      await peer.publish(snapshots.map((snapshot, index) => snapshotResource(snapshot,
        index === 0 && baseVersion !== undefined ? [baseVersion] : [])), []);
    } finally { peer.masterKey.fill(0); }
    await f.repository.refreshState();
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    const tips = resourceIds.map(resourceId => structuredClone(f.repository.state.tips[resourceId]![0]!));
    const unknownReason = `${APPLY_FAILURE_BLOCK_PREFIX}: SQLite quick_check failed`;
    f.repository.state.pendingDatabaseChanges = tips.map((tip, index) => ({
      resourceId: resourceIds[index]!, kind: "chat", eventHash: tip.eventHash, changeIndex: tip.changeIndex,
      blockedReason: mode === "unknown-block" && index === 0 ? unknownReason :
        `${APPLY_FAILURE_BLOCK_PREFIX}: ${finalChatScanFailureDetail(resourceIds[index]!)}${index % 2 === 0 ? "" : ` Run "${RESTART_TO_APPLY_TITLE}" to try it again.`}`,
    }));
    expect(f.repository.state.pendingDatabaseChanges).toHaveLength(4);
    expect(f.repository.state.pendingDatabaseChanges.every(change => change.blockedReason !== undefined)).toBe(true);
    f.request.changes = tips.map((tip, index) => ({ ...tip, resourceId: resourceIds[index]! }));
    if (mode === "settled") {
      const database = new DatabaseSync(f.databasePath);
      try {
        database.exec("BEGIN");
        const insert = database.prepare("INSERT INTO composerHeaders VALUES (?,NULL,1,?,0,1,0,NULL,'{}')");
        for (let index = 0; index < MAX_CHAT_HEADER_METADATA_ROWS_PER_PAGE * 32 + 1; index++) {
          insert.run(`00000000-0000-4000-8000-${(100_000 + index).toString(16).padStart(12, "0")}`, 100_000 - index);
        }
        database.exec("COMMIT");
      } finally { database.close(); }
    } else if (mode === "missing-payload") {
      const payload = tips[0]!.payload!;
      await rm(join(f.repository.root, "devices", payload.deviceId, "blobs", "sha256", payload.objectId.slice(0, 2),
        `${payload.objectId}${OBJECT_EXTENSION}`));
    }
    await f.repository.saveState();
    const result = await runHelper(f);
    expect(result.success, result.error ?? "").toBe(true);
    expect(result.error).toBeNull();
    await f.repository.refreshState();
    const expectedApplied = mode === "settled" ? resourceIds : resourceIds.slice(1);
    expect(result.applied).toEqual(expect.arrayContaining(expectedApplied));
    expect(result.backupPath).not.toBeNull();
    const database = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      for (const resourceId of expectedApplied) {
        const index = resourceIds.indexOf(resourceId);
        expect(database.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(snapshots[index]!.composerData.key)?.value)
          .toBe('{"revision":"peer"}');
        expect(f.repository.state.projections[resourceId]).toMatchObject({ versionId: tips[index]!.versionId,
          semanticHash: tips[index]!.semanticHash, sourceChatCoreHash: portableChatCoreHash(snapshots[index]!) });
      }
      if (mode === "settled") {
        expect(result.warnings).toEqual([]);
        expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
        expect(f.repository.state.conflicts).toEqual([]);
        expect(database.prepare("SELECT count(*) AS n FROM composerHeaders WHERE isSubagent=1").get()?.n)
          .toBe(MAX_CHAT_HEADER_METADATA_ROWS_PER_PAGE * 32 + 1);
      } else {
        expect(result.applied).not.toContain(resourceIds[0]!);
        expect(f.repository.state.pendingDatabaseChanges).toHaveLength(1);
        expect(f.repository.state.pendingDatabaseChanges[0]).toMatchObject({ resourceId: resourceIds[0]!, kind: "chat" });
        if (mode === "local-edit" || mode === "incomplete-continuation") {
          expect(database.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(snapshots[0]!.composerData.key)?.value)
            .toBe(mode === "local-edit" ? '{"revision":"final local edit"}' :
              Buffer.from(snapshots[0]!.composerData.valueBase64, "base64").toString("utf8"));
          if (mode === "incomplete-continuation") {
            expect(f.repository.state.tips[resourceIds[0]!]).toEqual([tips[0]]);
            expect(f.repository.state.pendingDatabaseChanges[0]).toMatchObject({ eventHash: tips[0]!.eventHash,
              changeIndex: tips[0]!.changeIndex });
            expect(database.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'agentKv:blob:%'").all()).toEqual([]);
            for (const bubble of snapshots[0]!.bubbles) {
              expect(database.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(bubble.key)?.value)
                .toBe(Buffer.from(bubble.valueBase64, "base64").toString("utf8"));
            }
          }
        } else {
          expect(database.prepare("SELECT composerId FROM composerHeaders WHERE composerId=?").get(ids[0]!)).toBeUndefined();
          expect(database.prepare("SELECT key FROM cursorDiskKV WHERE key=?").get(snapshots[0]!.composerData.key)).toBeUndefined();
          expect(f.repository.state.tips[resourceIds[0]!]).toEqual([tips[0]]);
          expect(f.repository.state.pendingDatabaseChanges[0]).toMatchObject({ eventHash: tips[0]!.eventHash, changeIndex: tips[0]!.changeIndex });
        }
        if (mode === "unknown-block") expect(f.repository.state.pendingDatabaseChanges[0]!.blockedReason).toBe(unknownReason);
        if (mode === "local-edit") {
          expect((result.warnings ?? []).every(warning => warning.includes(resourceIds[0]!))).toBe(true);
        } else {
          expect(result.warnings).toEqual([]);
        }
        if (mode === "missing-payload") {
          expect(result.skipped.some(reason => reason.includes(resourceIds[0]!) && reason.includes("payload"))).toBe(true);
        }
      }
    } finally { database.close(); }
    await withReadableBackup(result.backupPath!, async path => {
      const beforeIds = readComposerIds(path);
      expect(beforeIds.filter(id => ids.includes(id))).toEqual(
        mode === "local-edit" || mode === "incomplete-continuation" ? [ids[0]] : []);
      if (mode === "settled") expect(beforeIds).toHaveLength(MAX_CHAT_HEADER_METADATA_ROWS_PER_PAGE * 32 + 1);
    });
  }, 120_000);

  it.each(["incomplete", "complete"] as const)("preserves uninspected chat backups through global apply and archive maintenance until the authenticated continuation is complete (%s)", async mode => {
    const f = await createFixture();
    await createSupportedCursorInstallation(f);
    const blobs = ["first original continuation", "second original continuation"].map(text => {
      const bytes = Buffer.from(text);
      return { bytes, id: sha256(bytes) };
    });
    const source = {
      ...chatSnapshot(),
      bubbles: blobs.map(({ id }, index) => ({
        key: `bubbleId:${COMPOSER}:source-${index}`,
        valueBase64: Buffer.from(JSON.stringify({
          conversationState: `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(id, "hex")]).toString("base64")}`,
        })).toString("base64"),
        valueType: "text" as const,
      })),
      agentKv: { blobs: [], referencedIds: blobs.map(blob => blob.id).sort(), missingIds: blobs.map(blob => blob.id).sort() },
    };
    const sourceContent = canonicalBytes(source);
    const resourceId = `chat/${COMPOSER}`;
    const readyId = "55555555-aaaa-4aaa-8aaa-111111111111";
    const ready = chatSnapshot(readyId);
    const readyContent = canonicalBytes(ready);
    await f.repository.publish([{
      resourceId, kind: "chat", content: sourceContent, semanticHash: sha256(sourceContent), parents: [],
      metadata: { composerId: COMPOSER, workspaceId: null, bubbleCount: source.bubbles.length,
        chatSnapshotSchemaVersion: 2, chatCoreHash: portableChatCoreHash(source),
        agentKvBlobCount: 0, agentKvReferencedCount: 2, agentKvMissingCount: 2 },
    }, {
      resourceId: `chat/${readyId}`, kind: "chat", content: readyContent, semanticHash: sha256(readyContent), parents: [],
      metadata: { composerId: readyId, workspaceId: null, bubbleCount: 0, chatSnapshotSchemaVersion: 2,
        chatCoreHash: portableChatCoreHash(ready), agentKvBlobCount: 0, agentKvReferencedCount: 0, agentKvMissingCount: 0 },
    }], []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    const sourceTip = structuredClone(f.repository.state.tips[resourceId]![0]!);
    const readyTip = f.repository.state.tips[`chat/${readyId}`]![0]!;
    const sourcePending = { resourceId, kind: "chat" as const, eventHash: sourceTip.eventHash,
      changeIndex: sourceTip.changeIndex, blockedReason: INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON };
    f.repository.state.pendingDatabaseChanges = [sourcePending, {
      resourceId: `chat/${readyId}`, kind: "chat", eventHash: readyTip.eventHash, changeIndex: readyTip.changeIndex,
    }];
    f.request.changes = [{ ...sourceTip, resourceId }, { ...readyTip, resourceId: `chat/${readyId}` }];
    const backupRoot = join(f.request.storageRoot, "backups");
    await mkdir(backupRoot, { recursive: true });
    const oldBackup = join(backupRoot, "state-original.vscdb");
    const recentBackup = join(backupRoot, "state-recent.vscdb");
    const current = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      await backup(current, oldBackup, { rate: 100 });
      await backup(current, recentBackup, { rate: 100 });
    } finally { current.close(); }
    const original = new DatabaseSync(oldBackup);
    try {
      for (const blob of blobs.slice(0, mode === "complete" ? 2 : 1)) {
        original.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${blob.id}`, blob.bytes);
      }
    } finally { original.close(); }
    const oldBytes = await readFile(oldBackup);
    const recentBytes = await readFile(recentBackup);
    const now = Date.now();
    await utimes(oldBackup, new Date(now), new Date(now - 31 * 24 * 60 * 60_000));
    await utimes(recentBackup, new Date(now), new Date(now - 24 * 60 * 60_000));
    const preservedBackups = [{ path: oldBackup, bytes: oldBytes }, { path: recentBackup, bytes: recentBytes }];
    if (mode === "incomplete") {
      const intermediateBackup = join(backupRoot, "state-intermediate.vscdb");
      await writeFile(intermediateBackup, recentBytes);
      await utimes(intermediateBackup, new Date(now), new Date(now - 2 * 24 * 60 * 60_000));
      preservedBackups.push({ path: intermediateBackup, bytes: recentBytes });
    }
    f.request.managedChatBackups = preservedBackups.map(({ path: backupPath }) => ({
      backupPath, contract: "global", targetPath: f.databasePath,
    }));
    await f.repository.saveState();

    const result = await runHelper(f);
    expect(result).toMatchObject({ success: true, error: null, warnings: [] });
    expect(result.applied).toContain(`chat/${readyId}`);
    expect(result.backupPath).not.toBeNull();
    expect(result.backupPath).toMatch(/\.vscdb\.gz$/);
    await withReadableBackup(result.backupPath!, async path => expect(readComposerIds(path)).toEqual([]));
    await f.repository.refreshState();
    const restored = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(readComposerIds(f.databasePath)).toContain(readyId);
      if (mode === "incomplete") {
        expect(result.applied).not.toContain(resourceId);
        expect(f.repository.state.tips[resourceId]).toEqual([sourceTip]);
        expect(f.repository.state.pendingDatabaseChanges).toEqual([sourcePending]);
        expect(f.repository.state.projections[resourceId]).toBeUndefined();
        expect(readComposerIds(f.databasePath)).not.toContain(COMPOSER);
        expect(restored.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE ? OR key LIKE ? OR key LIKE ?")
          .all(`composerData:${COMPOSER}`, `bubbleId:${COMPOSER}:%`, "agentKv:blob:%")).toEqual([]);
        for (const { path, bytes } of preservedBackups) expect(await readFile(path)).toEqual(bytes);
        expect(result.backups).toEqual(expect.arrayContaining(preservedBackups.map(({ path: backupPath }) => ({
          backupPath, contract: "global", targetPath: f.databasePath,
        }))));
      } else {
        expect(result.applied).toContain(resourceId);
        expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
        const repairedTip = f.repository.state.tips[resourceId]![0]!;
        expect(repairedTip.metadata).toMatchObject({ chatCoreHash: portableChatCoreHash(source),
          agentKvMissingCount: 0, agentKvBlobCount: 2, agentKvEnrichmentAppliesCore: true });
        expect(repairedTip.parents).toEqual([sourceTip.versionId]);
        expect(readComposerIds(f.databasePath)).toContain(COMPOSER);
        expect(restored.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(source.composerData.key)?.value)
          .toBe(Buffer.from(source.composerData.valueBase64, "base64").toString("utf8"));
        for (const bubble of source.bubbles) {
          expect(restored.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(bubble.key)?.value)
            .toBe(Buffer.from(bubble.valueBase64, "base64").toString("utf8"));
        }
        for (const blob of blobs) {
          const row = restored.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(`agentKv:blob:${blob.id}`);
          expect(Buffer.from(row?.value as Uint8Array)).toEqual(blob.bytes);
        }
        expect(await pathExists(oldBackup)).toBe(false);
        expect(await pathExists(`${oldBackup}.gz`)).toBe(false);
        expect(await pathExists(recentBackup)).toBe(false);
        expect(await pathExists(`${recentBackup}.gz`)).toBe(false);
        expect((await readdir(backupRoot)).filter(name => /\.(?:vscdb|db)(?:\.gz)?$/.test(name)))
          .toEqual([result.backupPath!.split(/[\\/]/).at(-1)]);
      }
    } finally { restored.close(); }
  }, 120_000);

  it("preserves global chat recovery sources during a workspace restore while authenticated incomplete branches remain conflicted", async () => {
    const f = await createFixture();
    await createSupportedCursorInstallation(f);
    const blob = Buffer.from("original continuation waiting in a global backup");
    const blobId = sha256(blob);
    const source = {
      ...chatSnapshot(),
      bubbles: [{ key: `bubbleId:${COMPOSER}:original`, valueType: "text" as const,
        valueBase64: Buffer.from(JSON.stringify({ conversationState:
          `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(blobId, "hex")]).toString("base64")}`,
        })).toString("base64") }],
      agentKv: { blobs: [], referencedIds: [blobId], missingIds: [blobId] },
    };
    const resourceId = `chat/${COMPOSER}`;
    const snapshot = (chat: typeof source): ResourceSnapshot => {
      const content = canonicalBytes(chat);
      return { resourceId, kind: "chat", content, semanticHash: sha256(content), parents: [],
        metadata: { composerId: COMPOSER, workspaceId: null, bubbleCount: 1, chatSnapshotSchemaVersion: 2,
          chatCoreHash: portableChatCoreHash(chat), agentKvBlobCount: 0, agentKvReferencedCount: 1, agentKvMissingCount: 1 } };
    };
    await f.repository.publish([snapshot(source)], []);
    const peer = await SyncRepository.openWithMasterKey(f.repository.root, join(f.request.storageRoot, "peer"),
      f.repository.repository, Buffer.from(f.repository.masterKey), f.repository.maxPayloadBytes,
      { extensionVersion: f.request.extensionVersion, cursorVersion: f.request.expectedCursorVersion,
        vscodeVersion: f.request.expectedVscodeVersion });
    try {
      new EventReconciler().reconcile(await peer.listEvents(), peer.state, null);
      await peer.publish([snapshot({ ...source, header: { ...source.header, value: '{"name":"independent incomplete branch"}' } })], []);
    } finally { peer.masterKey.fill(0); }
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    expect(f.repository.state.tips[resourceId]).toHaveLength(2);
    expect(f.repository.state.conflicts.some(conflict => conflict.resourceId === resourceId && conflict.resolvedAt === undefined)).toBe(true);
    expect(buildChatTipEnrichmentCandidateIndex(f.repository.state.tips)).toEqual([]);
    for (const tip of f.repository.state.tips[resourceId]!) {
      expect(buildChatTipEnrichmentCandidateIndex({ [resourceId]: [tip] })).toHaveLength(1);
    }
    const tipsBefore = structuredClone(f.repository.state.tips[resourceId]);
    const conflictsBefore = structuredClone(f.repository.state.conflicts);
    f.repository.state.pendingDatabaseChanges = f.repository.state.tips[resourceId]!.map(tip => ({
      resourceId, kind: "chat", eventHash: tip.eventHash, changeIndex: tip.changeIndex,
      blockedReason: INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON,
    }));
    const pendingBefore = structuredClone(f.repository.state.pendingDatabaseChanges);
    const eventsBefore = await f.repository.countEvents();
    const globalBefore = await readFile(f.databasePath);
    const backupRoot = join(f.request.storageRoot, "backups");
    await mkdir(backupRoot, { recursive: true });
    const oldGlobalBackup = join(backupRoot, "state-original.vscdb");
    const recentGlobalBackup = join(backupRoot, "state-recent.vscdb");
    await writeFile(oldGlobalBackup, globalBefore);
    await writeFile(recentGlobalBackup, globalBefore);
    const globalSource = new DatabaseSync(oldGlobalBackup);
    try { globalSource.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${blobId}`, blob); }
    finally { globalSource.close(); }
    const oldGlobalBefore = await readFile(oldGlobalBackup);
    const now = Date.now();
    await utimes(oldGlobalBackup, new Date(now), new Date(now - 31 * 24 * 60 * 60_000));
    await utimes(recentGlobalBackup, new Date(now), new Date(now - 24 * 60 * 60_000));
    f.request.managedChatBackups = [oldGlobalBackup, recentGlobalBackup].map(backupPath => ({
      backupPath, contract: "global", targetPath: f.databasePath,
    }));
    const workspaceId = "fe1a6c7f473850204df9f61b8a9f6a82";
    const workspaceRoot = join(f.request.paths.workspaceStorageRoot, workspaceId);
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(workspaceRoot, "workspace.json"), '{"folder":"file:///synthetic-restore-target"}');
    const workspacePath = join(workspaceRoot, "state.vscdb");
    const restoreSource = join(backupRoot, `workspace-${workspaceId}-selected.vscdb`);
    for (const [path, value] of [[workspacePath, "newer local workspace"], [restoreSource, "selected prior workspace"]]) {
      const database = new DatabaseSync(path!);
      try {
        database.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
        database.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
        database.prepare("INSERT INTO ItemTable VALUES (?,?)").run("synthetic", value!);
      } finally { database.close(); }
    }
    f.request.mode = "restore-backup";
    f.request.backupToRestore = restoreSource;
    f.request.restoreTargetPath = workspacePath;
    f.request.restoreContract = "workspace";
    await f.repository.saveState();

    const result = await runHelper(f);
    expect(result).toMatchObject({ success: true, error: null, applied: [], warnings: [] });
    const workspace = new DatabaseSync(workspacePath, { readOnly: true });
    try { expect(workspace.prepare("SELECT value FROM ItemTable WHERE key=?").get("synthetic")?.value).toBe("selected prior workspace"); }
    finally { workspace.close(); }
    expect(await readFile(f.databasePath)).toEqual(globalBefore);
    expect(await readFile(oldGlobalBackup)).toEqual(oldGlobalBefore);
    expect(await pathExists(recentGlobalBackup)).toBe(false);
    expect(await pathExists(`${recentGlobalBackup}.gz`)).toBe(true);
    await withReadableBackup(`${recentGlobalBackup}.gz`, async path => expect(await readFile(path)).toEqual(globalBefore));
    expect(result.backups).toEqual(expect.arrayContaining([
      { backupPath: oldGlobalBackup, contract: "global", targetPath: f.databasePath },
      { backupPath: `${recentGlobalBackup}.gz`, contract: "global", targetPath: f.databasePath },
    ]));
    await f.repository.refreshState();
    expect(f.repository.state.tips[resourceId]).toEqual(tipsBefore);
    expect(f.repository.state.conflicts).toEqual(conflictsBefore);
    expect(f.repository.state.pendingDatabaseChanges).toEqual(pendingBefore);
    expect(f.repository.state.projections[resourceId]).toBeUndefined();
    expect(await f.repository.countEvents()).toBe(eventsBefore);
  }, 120_000);

  it("restores a chunked peer chat beyond both old limits and preserves its backup and workspace mapping", async () => {
    const f = await createFixture();
    const sourcePath = join(f.request.storageRoot, "peer.sqlite");
    const source = new DatabaseSync(sourcePath);
    source.exec("CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY,value BLOB)");
    const bubbleCount = 17_000;
    const blob = Buffer.from("immutable peer continuation");
    const blobId = sha256(blob);
    const conversationState = `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(blobId, "hex")]).toString("base64")}`;
    const composer = JSON.stringify({ workspaceIdentifier: { id: "peer-workspace" }, conversationState,
      fullConversationHeadersOnly: Array.from({ length: bubbleCount }, (_, index) => ({ bubbleId: String(index).padStart(8, "0") })) });
    const insert = source.prepare("INSERT INTO cursorDiskKV VALUES(?,?)");
    source.exec("BEGIN");
    insert.run(`composerData:${COMPOSER}`, composer);
    insert.run(`agentKv:blob:${blobId}`, blob);
    for (let index = 0; index < bubbleCount; index++) {
      insert.run(`bubbleId:${COMPOSER}:${String(index).padStart(8, "0")}`, JSON.stringify({ text: "x".repeat(8_192), index }));
    }
    source.exec("COMMIT");
    let manifest;
    try {
      source.exec("BEGIN");
      manifest = await captureChunkedChat(source, { ...chatSnapshot().header, workspaceId: "peer-workspace",
        value: '{"workspaceIdentifier":{"id":"peer-workspace"},"name":"Large peer chat"}' }, f.repository);
      source.exec("ROLLBACK");
    } finally { source.close(); }
    expect(manifest.bubbleCount).toBe(bubbleCount);
    expect(manifest.parts.reduce((n, part) => n + part.payload.plainBytes, 0)).toBeGreaterThan(128 * 1024 * 1024);
    expect(Math.max(...manifest.parts.map(part => part.payload.plainBytes))).toBeLessThanOrEqual(CHAT_CHUNK_BYTES);
    const content = canonicalBytes(manifest);
    const siblingId = "3f8f0a52-2f21-4a53-9f6b-1a2b3c4d5e60";
    const sibling = chatSnapshot(siblingId);
    const siblingContent = canonicalBytes(sibling);
    await f.repository.publish([{ resourceId: `chat/${COMPOSER}`, kind: "chat", content,
      semanticHash: sha256(content), metadata: chunkedChatMetadata(manifest) }, {
      resourceId: `chat/${siblingId}`, kind: "chat", content: siblingContent, semanticHash: sha256(siblingContent),
      metadata: { chatSnapshotSchemaVersion: 2, agentKvBlobCount: 0, agentKvReferencedCount: 0,
        agentKvMissingCount: 0, chatCoreHash: portableChatCoreHash(sibling) },
    }], []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    f.request.changes = [COMPOSER, siblingId].map(id => ({ ...f.repository.state.tips[`chat/${id}`]![0]!, resourceId: `chat/${id}` }));
    f.repository.state.pendingDatabaseChanges = f.request.changes.map(change => ({
      resourceId: change.resourceId, kind: "chat", eventHash: change.eventHash, changeIndex: change.changeIndex,
    }));
    f.request.workspaceMappings = { "peer-workspace": "local-workspace" };
    f.request.extensionVersion = "1.0.16";
    await mkdir(join(f.request.paths.workspaceStorageRoot, "local-workspace"), { recursive: true });
    await writeFile(join(f.request.paths.workspaceStorageRoot, "local-workspace", "workspace.json"), '{"folder":"file:///local-project"}');
    const target = new DatabaseSync(f.databasePath);
    target.prepare("INSERT INTO cursorDiskKV VALUES(?,?)").run(`agentKv:blob:${blobId}`, blob.toString("utf8"));
    target.close();
    await f.repository.saveState();
    const result = await runHelper(f);
    expect(result).toMatchObject({ success: true, error: null });
    expect(result.applied).toEqual(expect.arrayContaining([`chat/${COMPOSER}`, `chat/${siblingId}`]));
    const received = new DatabaseSync(f.databasePath, { readOnly: true });
    try {
      expect(received.prepare("SELECT count(*) AS n FROM cursorDiskKV WHERE key LIKE ?").get(`bubbleId:${COMPOSER}:%`)!.n).toBe(bubbleCount);
      expect(received.prepare("SELECT workspaceId FROM composerHeaders WHERE composerId=?").get(COMPOSER)!.workspaceId).toBe("local-workspace");
      const restored = JSON.parse(received.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(`composerData:${COMPOSER}`)!.value as string) as { workspaceIdentifier: { id: string } };
      expect(restored.workspaceIdentifier.id).toBe("local-workspace");
      expect(received.prepare("SELECT typeof(value) AS t FROM cursorDiskKV WHERE key=?").get(`agentKv:blob:${blobId}`)!.t).toBe("text");
    } finally { received.close(); }
    await f.repository.refreshState();
    const adapter = new StateVscdbChatAdapter(f.request.paths, { forceCoreVerificationResourceIds: [`chat/${COMPOSER}`] });
    adapter.setChatChunkStore(f.repository);
    const afterApply = await adapter.scan(f.repository.state.projections);
    expect(afterApply.snapshots.filter(snapshot => snapshot.resourceId === `chat/${COMPOSER}`)).toEqual([]);
    await withReadableBackup(result.backupPath!, async path => expect(readComposerIds(path)).not.toContain(COMPOSER));
    await restoreDatabaseBackup(f.databasePath, result.backupPath!, f.request.storageRoot);
    expect(readComposerIds(f.databasePath)).not.toContain(COMPOSER);
    const peer = new DatabaseSync(sourcePath, { readOnly: true });
    try { expect(peer.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(`composerData:${COMPOSER}`)!.value).toBe(composer); }
    finally { peer.close(); }
  }, 120_000);

  it("applies a peer's chat, backs the database up first, and restores cleanly", async () => {
    const fixture = await createFixture();

    // A change published by "the other computer".
    const snapshot = chatSnapshot();
    const body = canonicalBytes(snapshot);
    const published = await fixture.repository.publish(
      [
        {
          resourceId: `chat/${COMPOSER}`,
          kind: "chat",
          content: body,
          semanticHash: sha256(body),
          metadata: {
            composerId: COMPOSER,
            workspaceId: null,
            chatSnapshotSchemaVersion: 2,
            agentKvBlobCount: 0,
            agentKvReferencedCount: 0,
            agentKvMissingCount: 0,
            chatCoreHash: portableChatCoreHash(snapshot),
          },
        },
      ],
      [],
    );
    const event = (await fixture.repository.listEvents()).find(
      (candidate) => candidate.eventHash === published.eventHash,
    );
    const change = event?.manifest.changes[0];
    expect(change).toBeDefined();
    const eventHash = published.eventHash ?? "";
    expect(eventHash).not.toBe("");

    fixture.request.changes = [
      {
        eventHash,
        changeIndex: 0,
        resourceId: `chat/${COMPOSER}`,
        kind: "chat",
        operation: "put",
        semanticHash: change?.semanticHash ?? "",
        ...(change?.payload === undefined ? {} : { payload: change.payload }),
        ...(change?.metadata === undefined ? {} : { metadata: change.metadata }),
      } satisfies HelperChange,
    ];
    await fixture.repository.saveState();

    const result = await runHelper(fixture);

    expect(result.error).toBeNull();
    expect(result.success).toBe(true);
    expect(result.applied).toContain(`chat/${COMPOSER}`);

    // The row is really in the database the extension would read.
    expect(readComposerIds(fixture.databasePath)).toContain(COMPOSER);

    // The pre-apply backup exists and still holds the state before the write.
    const backups = await readdir(join(fixture.request.storageRoot, "backups"));
    expect(backups.length).toBeGreaterThan(0);
    expect(result.backupPath).not.toBeNull();
    await withReadableBackup(result.backupPath ?? "", async source => expect(readComposerIds(source)).not.toContain(COMPOSER));

    // And restoring it rolls the apply back, which is the whole point of taking
    // it: an apply nobody can undo is not one anybody should run.
    await restoreDatabaseBackup(
      fixture.databasePath,
      result.backupPath ?? "",
      fixture.request.storageRoot,
    );
    expect(readComposerIds(fixture.databasePath)).not.toContain(COMPOSER);
  }, 120_000);

  it("does not resurrect an explicit request removed from an existing durable queue", async () => {
    const fixture = await createFixture();
    const queuedId = "55555555-aaaa-4aaa-8aaa-555555555555";
    const snapshots = [COMPOSER, queuedId].map(composerId => {
      const snapshot = chatSnapshot(composerId);
      const content = canonicalBytes(snapshot);
      return {
        resourceId: `chat/${composerId}`, kind: "chat" as const, content,
        semanticHash: sha256(content), metadata: {
          composerId, workspaceId: null, chatSnapshotSchemaVersion: 2,
          agentKvBlobCount: 0, agentKvReferencedCount: 0, agentKvMissingCount: 0,
          chatCoreHash: portableChatCoreHash(snapshot),
        },
      };
    });
    await fixture.repository.publish(snapshots, []);
    new EventReconciler().reconcile(await fixture.repository.listEvents(), fixture.repository.state, null);
    fixture.request.changes = snapshots.map(snapshot => ({
      ...fixture.repository.state.tips[snapshot.resourceId]![0]!, resourceId: snapshot.resourceId,
    }));
    const queued = fixture.request.changes.find(change => change.resourceId === `chat/${queuedId}`)!;
    fixture.repository.state.pendingDatabaseChanges = [{
      resourceId: queued.resourceId, kind: queued.kind,
      eventHash: queued.eventHash, changeIndex: queued.changeIndex,
    }];
    await fixture.repository.saveState();
    const result = await runHelper(fixture);
    expect(result.success, result.error ?? "").toBe(true);
    expect(result.applied).toContain(`chat/${queuedId}`);
    expect(result.applied).not.toContain(`chat/${COMPOSER}`);
    expect(readComposerIds(fixture.databasePath)).toContain(queuedId);
    expect(readComposerIds(fixture.databasePath)).not.toContain(COMPOSER);
    const durable = await fixture.repository.stateStore.loadOrCreate(fixture.repository.repository.repositoryId);
    expect(durable.pendingDatabaseChanges).toEqual([]);
  }, 120_000);

  it("drains more than one shutdown page with one global backup", async () => {
    const fixture = await createFixture();
    const pending: HelperChange[] = [];
    const snapshots = Array.from({ length: 300 }, (_unused, index) => {
      const composerId = `00000000-0000-4000-8000-${index
        .toString()
        .padStart(12, "0")}`;
      const snapshot = chatSnapshot(composerId);
      const body = canonicalBytes(snapshot);
      return {
        resourceId: `chat/${composerId}`,
        kind: "chat" as const,
        content: body,
        semanticHash: sha256(body),
        metadata: {
          composerId,
          workspaceId: null,
          lastUpdatedAt: snapshot.header.lastUpdatedAt,
          bubbleCount: snapshot.bubbles.length,
          chatSnapshotSchemaVersion: 2,
          agentKvBlobCount: 0,
          agentKvReferencedCount: 0,
          agentKvMissingCount: 0,
          chatCoreHash: portableChatCoreHash(snapshot),
        },
      };
    });
    for (let offset = 0; offset < snapshots.length; offset += 200) {
      const published = await fixture.repository.publish(
        snapshots.slice(offset, offset + 200),
        [],
      );
      const event = (await fixture.repository.listEvents()).find(
        (candidate) => candidate.eventHash === published.eventHash,
      );
      expect(event).toBeDefined();
      if (event === undefined) {
        throw new Error("Published drain fixture event was not found.");
      }
      for (const [changeIndex, change] of event.manifest.changes.entries()) {
        pending.push({
          eventHash: event.eventHash,
          changeIndex,
          sourceDeviceId: event.stored.header.deviceId,
          resourceId: change.resourceId,
          kind: "chat",
          operation: "put",
          semanticHash: change.semanticHash,
          ...(change.payload === undefined ? {} : { payload: change.payload }),
          ...(change.metadata === undefined ? {} : { metadata: change.metadata }),
        });
      }
    }
    fixture.repository.state.pendingDatabaseChanges = pending.map((change) => ({
      resourceId: change.resourceId,
      kind: change.kind,
      eventHash: change.eventHash,
      changeIndex: change.changeIndex,
    }));
    await fixture.repository.saveState();
    fixture.request.mode = "final-export";
    fixture.request.restart = false;
    fixture.request.syncOptions.applyOnShutdown = true;

    const result = await runHelper(fixture);

    expect(result.success).toBe(true);
    expect(result.error).toBeNull();
    expect(new Set(result.applied)).toEqual(
      new Set(snapshots.map((snapshot) => snapshot.resourceId)),
    );
    const backupFiles = await readdir(
      join(fixture.request.storageRoot, "backups"),
    );
    expect(
      backupFiles.filter(
        (name) => name.startsWith("state-") && name.endsWith(".vscdb.gz"),
      ),
    ).toHaveLength(1);
    const reopened = await SyncRepository.open(
      fixture.request.repositoryRoot,
      fixture.request.storageRoot,
      "a sufficiently long end to end passphrase",
      fixture.request.syncOptions.maxPayloadBytes,
      {
        extensionVersion: fixture.request.extensionVersion,
        cursorVersion: fixture.request.expectedCursorVersion,
        vscodeVersion: fixture.request.expectedVscodeVersion,
      },
    );
    expect(reopened.state.pendingDatabaseChanges).toEqual([]);
  }, 120_000);

  it("restores a backup through the bundle the way the command does", async () => {
    // restoreDatabaseBackup is covered directly, but nothing had ever run the
    // helper in restore-backup mode - the mode Cursor Setting Sync: Restore
    // Backup actually launches. Its request carries fields no other mode uses,
    // and a typo in any of them fails only here.
    const fixture = await createFixture();
    await fixture.repository.saveState();

    const before = readComposerIds(fixture.databasePath);
    const backupPath = join(fixture.request.storageRoot, "backups", "chosen.vscdb");
    await mkdir(join(fixture.request.storageRoot, "backups"), { recursive: true });
    const source = new DatabaseSync(fixture.databasePath, { readOnly: true });
    try {
      await backup(source, backupPath, { rate: 100 });
    } finally {
      source.close();
    }

    // Something lands in the database after that backup was taken.
    const live = new DatabaseSync(fixture.databasePath);
    live.exec(
      `INSERT INTO composerHeaders (composerId, workspaceId, createdAt, lastUpdatedAt,
        isArchived, isSubagent, recency, checkpointAt, value)
       VALUES ('${COMPOSER}', NULL, 1, 2, 0, 0, 0, NULL, '{}')`,
    );
    live.close();
    expect(readComposerIds(fixture.databasePath)).toContain(COMPOSER);

    fixture.request.mode = "restore-backup";
    fixture.request.backupToRestore = backupPath;
    const result = await runHelper(fixture);

    expect(result.error).toBeNull();
    expect(result.success).toBe(true);
    // The write is rolled back, and the state before it is captured first so
    // the restore is itself undoable.
    expect(readComposerIds(fixture.databasePath)).toEqual(before);
    const preRestore = (
      await readdir(join(fixture.request.storageRoot, "backups"))
    ).filter((name) => name.startsWith("pre-restore-") && name.endsWith(".vscdb.gz"));
    expect(preRestore).toHaveLength(1);
    await withReadableBackup(join(fixture.request.storageRoot, "backups", preRestore[0] ?? ""),
      async source => expect(readComposerIds(source)).toContain(COMPOSER));
  }, 120_000);

  it("consumes its request file and reports rather than vanishing", async () => {
    // A helper that dies without deleting its request is how a queue silently
    // stopped draining for a whole day, so the contract is worth pinning: the
    // request goes away and a result takes its place.
    const fixture = await createFixture();
    await fixture.repository.saveState();

    const result = await runHelper(fixture);

    expect(result.success).toBe(true);
    expect(await pathExists(fixture.requestPath)).toBe(false);
  }, 120_000);

  it("exports workspaceStorage in final-export mode", async () => {
    // final-export is the ONLY path that ever backs up workspaceStorage, and
    // nothing had ever run the bundle in that mode: a regression anywhere in
    // it makes every shutdown export a silent no-op, indefinitely, with all
    // tests green.
    const fixture = await createFixture();
    await fixture.repository.saveState();
    const workspaceId = "fe1a6c7f473850204df9f61b8a9f6a82";
    const workspaceRoot = join(
      fixture.request.paths.workspaceStorageRoot,
      workspaceId,
    );
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(
      join(workspaceRoot, "workspace.json"),
      JSON.stringify({
        folder:
          "vscode-remote://ssh-remote%2Bgeekdive_local2/home/ubuntu/server/backend",
      }),
      "utf8",
    );
    const workspaceDatabase = new DatabaseSync(join(workspaceRoot, "state.vscdb"));
    workspaceDatabase.exec(
      "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    workspaceDatabase.exec(
      "CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    workspaceDatabase.exec("INSERT INTO ItemTable(key, value) VALUES ('k', 'v')");
    workspaceDatabase.close();

    fixture.request.mode = "final-export";
    fixture.request.restart = false;
    fixture.request.syncOptions.syncWorkspaceStorage = true;
    const result = await runHelper(fixture);

    expect(result.error).toBeNull();
    expect(result.success).toBe(true);
    const events = await fixture.repository.listEvents();
    const exportedKinds = events.flatMap((event) =>
      event.manifest.changes.map((change) => change.kind),
    );
    expect(exportedKinds).toContain("workspace-storage");
    const exportedIds = events.flatMap((event) =>
      event.manifest.changes.map((change) => change.resourceId),
    );
    expect(exportedIds.some((id) => id.includes(workspaceId))).toBe(true);
  }, 120_000);

  it("applies healthy workspace images while retaining a corrupt database and its queue entry", async () => {
    const fixture = await createFixture();
    const snapshots = [];
    const broken = Buffer.from("corrupt database must remain byte-identical");
    for (const workspaceId of ["broken", "healthy"]) {
      const directory = join(fixture.request.paths.workspaceStorageRoot, workspaceId);
      await mkdir(directory, { recursive: true });
      const workspaceUri = `file:///project-${workspaceId}`;
      await writeFile(join(directory, "workspace.json"), JSON.stringify({ folder: workspaceUri }));
      const files = workspaceId === "broken" ? ["state.vscdb", "images/remote.png"] : ["images/remote.png"];
      for (const file of files) {
        const relativePath = `${workspaceId}/${file}`;
        const content = Buffer.from(`incoming ${relativePath}`);
        snapshots.push({ resourceId: `workspace-storage/${encodeURIComponent(relativePath)}`,
          kind: "workspace-storage" as const, content, semanticHash: sha256(content),
          metadata: { relativePath, workspaceId, workspaceUri } });
      }
      if (workspaceId === "broken") await writeFile(join(directory, "state.vscdb"), broken);
    }
    await fixture.repository.publish(snapshots, []);
    new EventReconciler().reconcile(await fixture.repository.listEvents(), fixture.repository.state, null);
    fixture.request.changes = snapshots.map(snapshot => ({ ...fixture.repository.state.tips[snapshot.resourceId]![0]!, resourceId: snapshot.resourceId }));
    fixture.repository.state.pendingDatabaseChanges = fixture.request.changes.map(change => ({
      resourceId: change.resourceId, kind: change.kind, eventHash: change.eventHash, changeIndex: change.changeIndex,
    }));
    fixture.request.syncOptions.syncWorkspaceStorage = true;
    fixture.request.syncOptions.syncChat = false;
    await fixture.repository.saveState();
    const result = await runHelper(fixture);
    expect(result.success, result.error ?? "").toBe(true);
    expect(result.applied).toHaveLength(2);
    expect(await readFile(join(fixture.request.paths.workspaceStorageRoot, "broken", "state.vscdb"))).toEqual(broken);
    for (const workspaceId of ["broken", "healthy"]) {
      expect(await readFile(join(fixture.request.paths.workspaceStorageRoot, workspaceId, "images", "remote.png"), "utf8"))
        .toBe(`incoming ${workspaceId}/images/remote.png`);
    }
    const durable = await fixture.repository.stateStore.loadOrCreate(fixture.repository.repository.repositoryId);
    expect(durable.pendingDatabaseChanges.map(change => change.resourceId)).toEqual(["workspace-storage/broken%2Fstate.vscdb"]);
  }, 120_000);

  it("supersedes a final export when a newer session cancelled it", async () => {
    const fixture = await createFixture();
    await fixture.repository.saveState();
    fixture.request.mode = "final-export";
    fixture.request.restart = false;
    // The cancel file records when the finalizers were superseded; a stamp
    // after this request's createdAt means a newer session took over.
    await writeFile(
      join(fixture.request.storageRoot, "cancel-finalizers"),
      new Date(Date.now() + 1_000).toISOString(),
      "utf8",
    );

    const result = await runHelper(fixture);

    expect(result.success).toBe(true);
    expect(result.skipped).toContain("Final export was superseded.");
    expect(await fixture.repository.listEvents()).toEqual([]);
  }, 120_000);
});

interface Fixture {
  repository: SyncRepository;
  request: HelperRequest;
  requestPath: string;
  databasePath: string;
}

async function createSupportedCursorInstallation(fixture: Fixture): Promise<void> {
  const inventory: unknown = JSON.parse(await readFile(join(__dirname, "..", "scripts", "cursor-schema-baseline.json"), "utf8"));
  validateCursorSnapshot(inventory);
  for (const gap of findCursorSchemaGaps(inventory)) {
    inventory.messages[gap.message] = inventory.messages[gap.message]!.filter(field => field.no !== gap.field);
  }
  const source = cursorWorkbenchFor(inventory);
  expect(findCursorSchemaGaps(extractCursorSchema(source))).toEqual([]);
  const workbenchRoot = join(fixture.request.paths.appRoot, "out", "vs", "workbench");
  await mkdir(workbenchRoot, { recursive: true });
  await writeFile(join(workbenchRoot, "workbench.desktop.main.js"), source, "utf8");
  await writeFile(join(fixture.request.paths.appRoot, "out", "cli.js"), "process.exit(0);\n", "utf8");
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
  return [...symbols.entries()].map(([name, symbol]) =>
    enums.has(name) ? `${symbol}=p.makeEnum(${JSON.stringify(name)},[])`
      : `${symbol}=p.makeMessageType(${JSON.stringify(name)},()=>${literal(snapshot.messages[name] ?? [])})`,
  ).join(",");
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "cursor-sync-e2e-"));
  temporaryRoots.push(root);
  const databasePath = join(root, "state.vscdb");
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode=WAL");
  database.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  database.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  database.exec(
    `CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER,
      lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER,
      recency INTEGER, checkpointAt INTEGER, value TEXT
    )`,
  );
  database.close();

  const storageRoot = join(root, "extension-storage");
  const repositoryRoot = join(root, "repository");
  const userDataRoot = join(root, "User");
  const cursorHome = join(root, ".cursor");
  await mkdir(storageRoot, { recursive: true });
  await mkdir(userDataRoot, { recursive: true });
  await writeFile(
    join(root, "product.json"),
    JSON.stringify({ version: "3.11.19", vscodeVersion: "1.125.0" }),
    "utf8",
  );

  const repository = await SyncRepository.create(
    repositoryRoot,
    storageRoot,
    "a sufficiently long end to end passphrase",
    128 * 1024 * 1024,
    { extensionVersion: "0.0.1", cursorVersion: "3.11.19", vscodeVersion: "1.125.0" },
  );

  const paths: CursorPaths = {
    appRoot: root,
    userDataRoot,
    globalStorageRoot: root,
    globalDatabase: databasePath,
    workspaceStorageRoot: join(userDataRoot, "workspaceStorage"),
    profilesRoot: join(userDataRoot, "profiles"),
    snippetsRoot: join(userDataRoot, "snippets"),
    promptsRoot: join(userDataRoot, "prompts"),
    userTasks: join(userDataRoot, "tasks.json"),
    userMcp: join(userDataRoot, "mcp.json"),
    cursorHome,
    cursorMcp: join(cursorHome, "mcp.json"),
    cursorCliConfig: join(cursorHome, "cli-config.json"),
    cursorCommands: join(cursorHome, "commands"),
    cursorSkills: join(cursorHome, "skills"),
    cursorRules: join(cursorHome, "rules"),
    cursorProjects: join(cursorHome, "projects"),
    cursorChats: join(cursorHome, "chats"),
    cursorAcpSessions: join(cursorHome, "acp-sessions"),
    cursorExtensionsManifest: join(cursorHome, "extensions", "extensions.json"),
    extensionStorage: storageRoot,
    helperScript: HELPER,
  };

  const requestId = "11111111-2222-4333-8444-555555555555";
  const request: HelperRequest = {
    version: 1,
    requestId,
    mode: "apply-and-restart",
    createdAt: new Date().toISOString(),
    repositoryRoot,
    storageRoot,
    cursorExecutable: process.execPath,
    // A pid that is not alive, so the exit wait is satisfied immediately.
    extensionHostPid: 0x7ffffffe,
    restart: false,
    expectedCursorVersion: "3.11.19",
    expectedVscodeVersion: "1.125.0",
    extensionVersion: "0.0.1",
    paths,
    changes: [],
    workspaceMappings: {},
    syncOptions: {
      ignoredSettings: [],
      ignoredExtensions: [],
      machineScopedSettings: [],
      syncChat: true,
      syncWorkspaceStorage: false,
      maxPayloadBytes: 128 * 1024 * 1024,
      gitSync: false,
    },
  };
  return {
    repository,
    request,
    requestPath: join(storageRoot, `helper-request-${requestId}.json`),
    databasePath,
  };
}

async function runHelper(fixture: Fixture): Promise<HelperResult> {
  await writeJsonAtomic(fixture.requestPath, fixture.request);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [HELPER, fixture.requestPath],
      { timeout: 110_000 },
      (error) => {
        // A non-zero exit still writes a result, which the assertions read.
        if (error && !isReportedFailure(error)) {
          reject(error instanceof Error ? error : new Error("helper failed"));
          return;
        }
        resolve();
      },
    );
    child.stdin?.end(
      `${Buffer.from(fixture.repository.masterKey).toString("base64")}\n`,
    );
  });
  return readJsonFile<HelperResult>(
    join(fixture.request.storageRoot, `helper-result-${fixture.request.requestId}.json`),
  );
}

/** A helper that failed still reports; only a crash without a result is fatal. */
function isReportedFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === 1
  );
}

function readComposerIds(databasePath: string): string[] {
  if (databasePath.length === 0) {
    return [];
  }
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return (
      database.prepare("SELECT composerId FROM composerHeaders").all() as Array<{
        composerId: string;
      }>
    ).map((row) => row.composerId);
  } finally {
    database.close();
  }
}

function chatSnapshot(composerId = COMPOSER) {
  return {
    schemaVersion: 2 as const,
    composerId,
    header: {
      composerId,
      workspaceId: null,
      createdAt: 1,
      lastUpdatedAt: 2,
      isArchived: 0,
      isSubagent: 0,
      recency: 0,
      checkpointAt: null,
      value: JSON.stringify({ name: "written on the other computer" }),
    },
    composerData: {
      key: `composerData:${composerId}`,
      valueBase64: Buffer.from("{}", "utf8").toString("base64"),
      valueType: "text" as const,
    },
    bubbles: [],
    agentKv: {
      blobs: [],
      referencedIds: [],
      missingIds: [],
    },
  };
}
