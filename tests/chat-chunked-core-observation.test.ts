import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ window: {}, extensions: { all: [] } }));

import {
  chunkedCoreObservationWarning,
  MAX_CHAT_CORE_METADATA_ROWS,
  StateVscdbChatAdapter,
} from "../src/chat/stateVscdb";
import { captureChunkedChat, chunkedChatMetadata, parseChunkedChat } from "../src/chat/chunked";
import { applyGlobalDatabaseChanges } from "../src/helper/database";
import { __testing as helperMainTesting, markAppliedProjections, prepareChanges } from "../src/helper/main";
import { revalidateAppliedChunkedContinuations } from "../src/helper/chatContinuationVerification";
import { readPortableChatSnapshotBounded } from "../src/chat/repair";
import { CursorReopenedError } from "../src/helper/resourceApply";
import type { HelperChange, HelperRequest } from "../src/helper/types";
import type { CursorPaths } from "../src/platform/paths";
import { canonicalBytes, sha256 } from "../src/protocol/canonical";
import { EventReconciler } from "../src/protocol/reconciler";
import { SyncRepository } from "../src/protocol/repository";
import { acknowledgeObservedLocalChats } from "../src/sync/versionPolicy";
import type { ResourceTip } from "../src/types";

const COMPOSER = "11111111-2222-4333-8444-555555555555";
const RESOURCE = `chat/${COMPOSER}`;
const PASSPHRASE = "a long chunked observation regression passphrase";
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function fixture(largeValues = false, sourceWorkspaceId: string | null = null, inactiveCount?: number) {
  const root = await mkdtemp(join(tmpdir(), "cursor-chunked-observation-"));
  roots.push(root);
  const globalDatabase = join(root, "state.vscdb");
  const leaf = Buffer.alloc(0);
  const leafId = sha256(leaf);
  const state = `~${Buffer.concat([Buffer.from([0x0a, 0x20]), Buffer.from(leafId, "hex")]).toString("base64")}`;
  const database = new DatabaseSync(globalDatabase);
  try {
    database.exec(`
      CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
      CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
      CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,
        createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,
        recency INTEGER,checkpointAt INTEGER,value TEXT);
      BEGIN;
    `);
    database.prepare("INSERT INTO composerHeaders VALUES (?,?,1,2,0,0,0,NULL,?)")
      .run(COMPOSER, sourceWorkspaceId, JSON.stringify(sourceWorkspaceId === null ? {} : { workspaceIdentifier: { id: sourceWorkspaceId } }));
    const insert = database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)");
    insert.run(`composerData:${COMPOSER}`, JSON.stringify({ fullConversationHeadersOnly: [{ bubbleId: "active" }],
      ...(sourceWorkspaceId === null ? {} : { workspaceIdentifier: { id: sourceWorkspaceId } }) }));
    insert.run(`bubbleId:${COMPOSER}:active`, JSON.stringify({ conversationState: state }));
    const count = inactiveCount ?? (largeValues ? 7 : MAX_CHAT_CORE_METADATA_ROWS);
    const inactiveValue = largeValues ? Buffer.alloc(5 * 1024 * 1024, 0x78) : "{}";
    for (let index = 0; index < count; index += 1) {
      insert.run(`bubbleId:${COMPOSER}:inactive-${index}`, inactiveValue);
    }
    insert.run(`agentKv:blob:${leafId}`, leaf);
    database.exec("COMMIT");
  } finally { database.close(); }
  const storageRoot = join(root, "storage");
  await mkdir(storageRoot);
  const repository = await SyncRepository.create(join(root, "repository"), storageRoot,
    PASSPHRASE, MAX_PAYLOAD_BYTES,
    { extensionVersion: "1.0.27", cursorVersion: "3.24.12", vscodeVersion: "1.105.0" });
  const paths = {
    appRoot: root, globalDatabase, globalStorageRoot: root, userDataRoot: join(root, "User"),
    workspaceStorageRoot: join(root, "workspaceStorage"), profilesRoot: join(root, "profiles"),
    extensionStorage: storageRoot,
  } as CursorPaths;
  const adapter = new StateVscdbChatAdapter(paths, { offline: !largeValues, periodicDeepVerification: false });
  adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
  adapter.setChatChunkStore(repository);
  const capture = await adapter.scan({});
  expect(capture.warnings).toEqual([]);
  expect(capture.snapshots).toHaveLength(1);
  const baseline = capture.snapshots[0]!;
  const manifest = parseChunkedChat(baseline.content);
  expect(manifest.continuationComplete).toBe(true);
  await repository.publish([baseline], []);
  new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
  expect(await acknowledgeObservedLocalChats(repository, [baseline])).toEqual(new Set());
  const original = repository.state.tips[RESOURCE]![0]!;
  expect(repository.state.projections[RESOURCE]?.versionId).toBe(original.versionId);
  const request: HelperRequest = {
    version: 1, requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", mode: "final-export",
    createdAt: new Date().toISOString(), repositoryRoot: repository.root, storageRoot,
    cursorExecutable: process.execPath, extensionHostPid: 0x7ffffffe, restart: false,
    expectedCursorVersion: "3.24.12", expectedVscodeVersion: "1.105.0", extensionVersion: "1.0.27",
    paths, changes: [], workspaceMappings: {}, syncOptions: {
      ignoredSettings: [], ignoredExtensions: [], machineScopedSettings: [],
      syncChat: true, syncWorkspaceStorage: false, maxPayloadBytes: MAX_PAYLOAD_BYTES, gitSync: false,
    },
  };
  return { repository, request, baseline, manifest, original, leaf, leafId, largeValues };
}

function mutate(f: Awaited<ReturnType<typeof fixture>>, action: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(f.request.paths.globalDatabase);
  try { action(database); } finally { database.close(); }
}

function pruneLeaf(f: Awaited<ReturnType<typeof fixture>>) {
  mutate(f, database => database.prepare("DELETE FROM cursorDiskKV WHERE key=?").run(`agentKv:blob:${f.leafId}`));
}

function forcedAdapter(f: Awaited<ReturnType<typeof fixture>>, onDatabaseOpen?: () => void) {
  const adapter = new StateVscdbChatAdapter(f.request.paths, {
    offline: !f.largeValues, periodicDeepVerification: false,
    forceCoreVerificationResourceIds: [RESOURCE], observeUnchangedCoreResourceIds: [RESOURCE],
    ...(onDatabaseOpen === undefined ? {} : { onDatabaseOpen }),
  });
  adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
  adapter.setChatChunkStore(f.repository);
  return adapter;
}

async function publishIncompletePeerOverLegacyCore(f: Awaited<ReturnType<typeof fixture>>) {
  if (f.largeValues) f.repository.setMaxPayloadBytes(128 * 1024 * 1024);
  const database = new DatabaseSync(f.request.paths.globalDatabase, { readOnly: true });
  let legacyContent: Buffer;
  try {
    const read = readPortableChatSnapshotBounded(database, COMPOSER, 128 * 1024 * 1024);
    expect(read.status).toBe("known");
    if (read.status !== "known") throw new Error("The complete local core must be readable");
    legacyContent = canonicalBytes(read.snapshot);
  } finally { database.close(); }
  const legacySnapshot = { ...f.baseline, content: legacyContent, semanticHash: sha256(legacyContent),
    metadata: { ...f.baseline.metadata, chatSnapshotSchemaVersion: 1 } };
  await f.repository.publish([legacySnapshot], []);
  new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
  await acknowledgeObservedLocalChats(f.repository, [legacySnapshot]);
  const legacyProjection = structuredClone(f.repository.state.projections[RESOURCE]);
  const peer = await SyncRepository.open(f.repository.root, join(f.request.storageRoot, "incomplete-peer"),
    PASSPHRASE, MAX_PAYLOAD_BYTES, f.original.producer!);
  new EventReconciler().reconcile(await peer.listEvents(), peer.state, null);
  const incomplete = { ...f.manifest, parts: f.manifest.parts.filter(part => part.kind === "core"),
    agentKvBlobCount: 0, agentKvMissingCount: 1, continuationComplete: false };
  const partialContent = canonicalBytes(incomplete);
  await peer.publish([{ ...f.baseline, content: partialContent, semanticHash: sha256(partialContent), metadata: chunkedChatMetadata(incomplete) }], []);
  f.repository.invalidateSharedGraphObservation();
  new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
  expect(f.repository.state.projections[RESOURCE]).toEqual(legacyProjection);
  expect(f.repository.hasCurrentIncompleteChat(RESOURCE)).toBe(true);
  expect(legacyProjection!.sourceBubbleCount).toBe(f.manifest.bubbleCount);
}

function helperChange(tip: ResourceTip): HelperChange {
  return { eventHash: tip.eventHash, changeIndex: tip.changeIndex, sourceDeviceId: tip.deviceId,
    resourceId: RESOURCE, kind: tip.kind, operation: tip.operation, semanticHash: tip.semanticHash,
    ...(tip.payload === undefined ? {} : { payload: tip.payload }),
    ...(tip.metadata === undefined ? {} : { metadata: tip.metadata }) };
}

async function verifiedFinalGuardCount(f: Awaited<ReturnType<typeof fixture>>, change: HelperChange): Promise<number> {
  const access = vi.fn(async () => {});
  expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change],
    [chunkedCoreObservationWarning(RESOURCE)], access, () => {})).toEqual(new Set([chunkedCoreObservationWarning(RESOURCE)]));
  expect(access.mock.calls.length).toBeGreaterThanOrEqual(2);
  return access.mock.calls.length;
}

describe("chunked exact-core observations", () => {
  it.each([[false, false], [true, false], [false, true]])("republishes a complete local graph when an incoming incomplete tip has the same legacy core (forced: %s, byte-chunked: %s)", async (forced, largeValues) => {
    const f = await fixture(largeValues);
    await publishIncompletePeerOverLegacyCore(f);
    const adapter = forced ? forcedAdapter(f) : new StateVscdbChatAdapter(f.request.paths,
      { offline: true, periodicDeepVerification: false });
    adapter.setMaxPayloadBytes(largeValues ? 128 * 1024 * 1024 : MAX_PAYLOAD_BYTES);
    adapter.setChatChunkStore(f.repository);
    const recovered = await adapter.scan(f.repository.state.projections);
    expect(recovered.warnings).toEqual([]);
    expect(recovered.snapshots).toHaveLength(1);
    expect(parseChunkedChat(recovered.snapshots[0]!.content).continuationComplete).toBe(true);
    expect(parseChunkedChat(recovered.snapshots[0]!.content).agentKvBlobCount).toBe(1);
    expect(parseChunkedChat(recovered.snapshots[0]!.content).chatCoreHash).toBe(f.manifest.chatCoreHash);
    await f.repository.publish(recovered.snapshots, []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    await acknowledgeObservedLocalChats(f.repository, recovered.snapshots);
    expect((await adapter.scan(f.repository.state.projections)).snapshots).toEqual([]);
  }, 20_000);

  it.each([
    { mode: "legacy continuation", largeValues: false },
    { mode: "byte-chunked legacy continuation", largeValues: true },
    { mode: "row limit", largeValues: false, inactiveCount: MAX_CHAT_CORE_METADATA_ROWS + 1 },
    { mode: "byte limit", largeValues: true },
    { mode: "ordinary core", largeValues: false },
    { mode: "null timestamp", largeValues: false },
  ])("keeps the fuller published core when local bubbles shrink during $mode capture", async ({ mode, largeValues, inactiveCount }) => {
    const f = await fixture(largeValues, null, inactiveCount);
    const legacy = mode.includes("legacy");
    if (legacy) await publishIncompletePeerOverLegacyCore(f);
    mutate(f, database => {
      database.prepare("DELETE FROM cursorDiskKV WHERE key=?").run(`bubbleId:${COMPOSER}:inactive-0`);
      if (mode === "null timestamp") database.prepare("UPDATE composerHeaders SET lastUpdatedAt=NULL WHERE composerId=?").run(COMPOSER);
    });
    const projection = structuredClone(f.repository.state.projections[RESOURCE]);
    const tips = structuredClone(f.repository.state.tips[RESOURCE]);
    const events = (await f.repository.listEvents()).length;
    const writeChunk = vi.spyOn(f.repository, "writeChatChunk");
    const adapter = new StateVscdbChatAdapter(f.request.paths, {
      offline: true, periodicDeepVerification: false,
      ...(legacy ? {} : { forceCoreVerificationResourceIds: [RESOURCE] }),
    });
    adapter.setMaxPayloadBytes(largeValues && legacy ? 128 * 1024 * 1024 : MAX_PAYLOAD_BYTES);
    adapter.setChatChunkStore(f.repository);
    for (let repeat = 0; repeat < 2; repeat += 1) {
      const result = await adapter.scan(f.repository.state.projections);
      expect(result.snapshots).toEqual([]);
      expect(result.deletions).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.notices).toEqual([expect.stringContaining(`(${f.manifest.bubbleCount} -> ${f.manifest.bubbleCount - 1})`)]);
      expect(f.repository.state.projections[RESOURCE]).toEqual(projection);
      expect(f.repository.state.tips[RESOURCE]).toEqual(tips);
      expect((await f.repository.listEvents()).length).toBe(events);
    }
    expect(writeChunk).not.toHaveBeenCalled();
  }, 30_000);

  it("does not mistake an overflow count probe for a smaller exact history", async () => {
    const f = await fixture(false, null, MAX_CHAT_CORE_METADATA_ROWS + 1);
    const adapter = new StateVscdbChatAdapter(f.request.paths, {
      offline: true, periodicDeepVerification: false, forceCoreVerificationResourceIds: [RESOURCE],
    });
    adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
    const result = await adapter.scan(f.repository.state.projections);
    expect(result.snapshots).toEqual([]);
    expect(result.notices ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("lost messages")]));
    expect(adapter.oversizedSnapshotSettlements(MAX_PAYLOAD_BYTES)).toHaveLength(1);
    expect(f.repository.state.projections[RESOURCE]?.sourceBubbleCount).toBe(f.manifest.bubbleCount);
  });

  it.each([false, true])("preserves an authenticated full source through final export and restores the incoming full graph (byte-chunked: %s)", async largeValues => {
    const f = await fixture(largeValues);
    const peer = await SyncRepository.open(f.repository.root, join(f.request.storageRoot, "peer"),
      PASSPHRASE, MAX_PAYLOAD_BYTES, f.original.producer!);
    const source = new DatabaseSync(f.request.paths.globalDatabase, { readOnly: true });
    let completeIncoming;
    try { completeIncoming = await captureChunkedChat(source, f.manifest.header, peer); }
    finally { source.close(); }
    const content = canonicalBytes(completeIncoming);
    const incoming = await peer.publish([{ resourceId: RESOURCE, kind: "chat", content,
      semanticHash: sha256(content), parents: [f.original.versionId],
      metadata: { ...chunkedChatMetadata(completeIncoming), headerFingerprint: f.baseline.metadata!.headerFingerprint! } }], []);
    pruneLeaf(f);
    f.repository.invalidateSharedGraphObservation();
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    const tip = f.repository.state.tips[RESOURCE]![0]!;
    expect(tip.versionId).toBe(`${incoming.eventHash}#0`);
    f.repository.state.pendingDatabaseChanges = [{ resourceId: RESOURCE, kind: "chat",
      eventHash: tip.eventHash, changeIndex: tip.changeIndex }];
    const head = f.repository.state.ownStreamHead;
    const events = (await f.repository.listEvents()).length;
    const exported = await helperMainTesting.exportFinalChanges(f.request, f.repository, () => {}, true, async () => {});
    expect(exported.warnings).toContain(chunkedCoreObservationWarning(RESOURCE));
    expect(exported.protectedLocalResourceIds).not.toContain(RESOURCE);
    expect(exported.incompleteKinds).toEqual([]);
    expect(exported.verifiedApplyVersionIds).toContain(tip.versionId);
    expect(f.repository.state.projections[RESOURCE]?.versionId).toBe(f.original.versionId);
    expect(f.repository.state.ownStreamHead).toBe(head);
    expect((await f.repository.listEvents()).length).toBe(events);
    const change = helperChange(tip);
    const prepared = await prepareChanges(f.repository, [change]);
    expect(prepared.skipped).toEqual([]);
    expect(prepared.prepared[0]?.chunkedChat?.manifest.continuationComplete).toBe(true);
    try {
      const applied = await applyGlobalDatabaseChanges(f.request, prepared.prepared);
      expect(applied.applied).toEqual([RESOURCE]);
      expect(applied.failureByResourceId).toEqual({});
      markAppliedProjections(f.repository, [change], applied.applied, new Set(applied.retainedLocal),
        applied.retainedLocalHashes, applied.localChatCoreHashes);
      const unrelated = "Another source's missing continuation remains protected.";
      const warnings = [...exported.warnings, unrelated];
      const cleared = await revalidateAppliedChunkedContinuations(f.request, f.repository, [change],
        warnings, async () => {}, () => {});
      expect(cleared).toEqual(new Set([chunkedCoreObservationWarning(RESOURCE)]));
      expect(warnings.filter(warning => !cleared.has(warning))).toEqual([unrelated]);
    } finally {
      for (const row of prepared.prepared) await row.chunkedChat?.dispose();
    }
    const actual = new DatabaseSync(f.request.paths.globalDatabase, { readOnly: true });
    try {
      const leaf = actual.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(`agentKv:blob:${f.leafId}`)?.value;
      expect(sha256(Buffer.from(leaf as Uint8Array))).toBe(f.leafId);
      const restored = await captureChunkedChat(actual, completeIncoming.header, f.repository);
      expect(restored.continuationComplete).toBe(true);
      expect(restored.agentKvMissingCount).toBe(0);
      expect(restored.chatCoreHash).toBe(completeIncoming.chatCoreHash);
    } finally { actual.close(); }
    const settled = await helperMainTesting.exportFinalChanges(f.request, f.repository, () => {}, true, async () => {});
    expect(settled.warnings).toEqual([]);
    expect(f.repository.state.pendingDatabaseChanges).toEqual([]);
    expect((await f.repository.listEvents()).length).toBe(events);
  }, 30_000);

  it("clears a restored mapped-workspace graph only against the exact core returned by its successful apply", async () => {
    const f = await fixture(false, "source-workspace");
    f.request.workspaceMappings = { "source-workspace": "local-workspace" };
    const workspaceRoot = join(f.request.paths.workspaceStorageRoot, "local-workspace");
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(workspaceRoot, "workspace.json"), JSON.stringify({ folder: "file:///mapped-project" }));
    pruneLeaf(f);
    const exported = await helperMainTesting.exportFinalChanges(f.request, f.repository, () => {}, true, async () => {});
    expect(exported.warnings).toContain(chunkedCoreObservationWarning(RESOURCE));
    expect(f.repository.state.tips[RESOURCE]).toEqual([f.original]);
    const change = helperChange(f.original);
    const prepared = await prepareChanges(f.repository, [change]);
    expect(prepared.skipped).toEqual([]);
    try {
      const applied = await applyGlobalDatabaseChanges(f.request, prepared.prepared);
      expect(applied.applied).toEqual([RESOURCE]);
      expect(applied.failureByResourceId).toEqual({});
      const appliedCoreHash = applied.localChatCoreHashes[RESOURCE];
      expect(typeof appliedCoreHash).toBe("string");
      expect(appliedCoreHash).not.toBe(f.manifest.chatCoreHash);
      markAppliedProjections(f.repository, [change], applied.applied, new Set(applied.retainedLocal),
        applied.retainedLocalHashes, applied.localChatCoreHashes);
      const actual = new DatabaseSync(f.request.paths.globalDatabase, { readOnly: true });
      try {
        expect(actual.prepare("SELECT workspaceId FROM composerHeaders WHERE composerId=?").get(COMPOSER)?.workspaceId).toBe("local-workspace");
        const restored = await captureChunkedChat(actual, { ...f.manifest.header, workspaceId: "local-workspace",
          value: JSON.stringify({ workspaceIdentifier: { id: "local-workspace" } }) }, f.repository);
        expect(restored.chatCoreHash).toBe(appliedCoreHash);
        expect(restored.continuationComplete).toBe(true);
        expect(restored.agentKvMissingCount).toBe(0);
      } finally { actual.close(); }
      const unrelated = "Another source's missing continuation remains protected.";
      const warnings = [...exported.warnings, unrelated];
      expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change], warnings,
        async () => {}, () => {})).toEqual(new Set());
      const hashes = new Map([[f.original.versionId, appliedCoreHash as string]]);
      const cleared = await revalidateAppliedChunkedContinuations(f.request, f.repository, [change], warnings,
        async () => {}, () => {}, hashes);
      expect(cleared).toEqual(new Set([chunkedCoreObservationWarning(RESOURCE)]));
      expect(warnings.filter(warning => !cleared.has(warning))).toEqual([unrelated]);
      expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change], warnings,
        async () => {}, () => {}, new Map([[f.original.versionId, "a".repeat(64)]]))).toEqual(new Set());
      pruneLeaf(f);
      expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change], warnings,
        async () => {}, () => {}, hashes)).toEqual(new Set());
      mutate(f, database => {
        database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf);
        database.prepare("UPDATE cursorDiskKV SET value=? WHERE key=?").run('{"postApplyEdit":true}', `bubbleId:${COMPOSER}:inactive-0`);
      });
      expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change], warnings,
        async () => {}, () => {}, hashes)).toEqual(new Set());
    } finally { for (const row of prepared.prepared) await row.chunkedChat?.dispose(); }
  }, 20_000);

  it("keeps a real missing-graph warning on idle scans and clears it only after rechecking restored rows", async () => {
    const f = await fixture();
    pruneLeaf(f);
    const open = vi.fn();
    const adapter = forcedAdapter(f, open);
    const before = await readFile(f.request.paths.globalDatabase);
    const first = await adapter.scan(f.repository.state.projections);
    expect(first.snapshots).toEqual([]);
    expect(first.warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    expect(adapter.scanStatus().complete).toBe(true);
    const opens = open.mock.calls.length;
    const idle = await adapter.scan(f.repository.state.projections);
    expect(idle.warnings).toEqual(first.warnings);
    expect(idle.snapshots).toEqual([]);
    expect(open).toHaveBeenCalledTimes(opens);
    expect(await readFile(f.request.paths.globalDatabase)).toEqual(before);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const restored = await adapter.scan(f.repository.state.projections);
    expect(restored.snapshots).toEqual([]);
    expect(restored.warnings).toEqual([]);
    expect(adapter.scanStatus().complete).toBe(true);
    expect(open.mock.calls.length).toBeGreaterThan(opens);
  }, 20_000);

  it.each(["database-generation", "tip-version", "conflict"] as const)("keeps the graph warning when %s changes at the final verification guard", async race => {
    const f = await fixture();
    const change = helperChange(f.original);
    const finalGuard = await verifiedFinalGuardCount(f, change);
    let guards = 0;
    const cleared = await revalidateAppliedChunkedContinuations(f.request, f.repository, [change],
      [chunkedCoreObservationWarning(RESOURCE)], async () => {
        guards += 1;
        if (guards !== finalGuard) return;
        if (race === "database-generation") pruneLeaf(f);
        if (race === "tip-version") f.repository.state.tips[RESOURCE]![0]!.versionId = `${"0".repeat(64)}#0`;
        if (race === "conflict") f.repository.state.conflicts.push({
          conflictId: "synthetic-graph-proof-conflict", resourceId: RESOURCE, kind: "chat",
          baseVersionId: null, tipVersionIds: [f.original.versionId], createdAt: new Date().toISOString(),
        });
      }, () => {});
    expect(guards).toBe(finalGuard);
    expect(cleared).toEqual(new Set());
  });

  it.each(["header", "body"] as const)("retains the missing graph warning after local %s pruning without deleting the complete source", async pruning => {
    const f = await fixture();
    pruneLeaf(f);
    const adapter = forcedAdapter(f);
    expect((await adapter.scan(f.repository.state.projections)).warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    const events = (await f.repository.listEvents()).length;
    mutate(f, database => {
      if (pruning === "header") database.prepare("DELETE FROM composerHeaders WHERE composerId=?").run(COMPOSER);
      else database.prepare("DELETE FROM cursorDiskKV WHERE key=?").run(`composerData:${COMPOSER}`);
    });
    const pruned = await adapter.scan(f.repository.state.projections);
    expect(pruned.snapshots).toEqual([]);
    expect(pruned.deletions).toEqual([]);
    expect(pruned.warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    expect(adapter.scanStatus().complete).toBe(true);
    expect(f.repository.state.tips[RESOURCE]?.[0]?.versionId).toBe(f.original.versionId);
    expect(f.repository.state.projections[RESOURCE]?.versionId).toBe(f.original.versionId);
    expect((await f.repository.listEvents()).length).toBe(events);
    if (pruning === "body") expect(pruned.notices?.length).toBeGreaterThan(0);
  });

  it("keeps a present malformed header protected without clearing its last real missing-graph warning", async () => {
    const f = await fixture();
    pruneLeaf(f);
    const adapter = forcedAdapter(f);
    expect((await adapter.scan(f.repository.state.projections)).warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    mutate(f, database => database.prepare("UPDATE composerHeaders SET checkpointAt=? WHERE composerId=?")
      .run(Buffer.from("invalid numeric header"), COMPOSER));
    const malformed = await adapter.scan(f.repository.state.projections);
    expect(malformed.snapshots).toEqual([]);
    expect(malformed.deletions).toEqual([]);
    expect(malformed.warnings).toContain(chunkedCoreObservationWarning(RESOURCE));
    expect(adapter.scanStatus().deferredResourceIds).toContain(RESOURCE);
    expect(f.repository.state.tips[RESOURCE]?.[0]?.versionId).toBe(f.original.versionId);
  });

  it("propagates a typed Cursor reopen at the final verification guard", async () => {
    const f = await fixture();
    const change = helperChange(f.original);
    const finalGuard = await verifiedFinalGuardCount(f, change);
    let guards = 0;
    const reopened = new CursorReopenedError("Cursor reopened during the final graph verification.");
    await expect(revalidateAppliedChunkedContinuations(f.request, f.repository,
      [change], [chunkedCoreObservationWarning(RESOURCE)], async () => {
        guards += 1;
        if (guards === finalGuard) throw reopened;
      }, () => {})).rejects.toBe(reopened);
    expect(guards).toBe(finalGuard);
  });

  it.each(["payload", "metadata"] as const)("refuses to clear a graph warning for an unauthenticated %s candidate", async tampering => {
    const f = await fixture();
    const change = helperChange(f.original);
    if (tampering === "payload") change.payload = { ...change.payload!, objectId: "0".repeat(64) };
    else change.metadata = { ...change.metadata, chatCoreHash: "0".repeat(64) };
    const access = vi.fn(async () => {});
    expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [change],
      [chunkedCoreObservationWarning(RESOURCE)], access, () => {})).toEqual(new Set());
    expect(access).not.toHaveBeenCalled();
  });

  it("keeps the graph warning when the authenticated full source still has a missing local leaf", async () => {
    const f = await fixture();
    pruneLeaf(f);
    expect(await revalidateAppliedChunkedContinuations(f.request, f.repository, [helperChange(f.original)],
      [chunkedCoreObservationWarning(RESOURCE)], async () => {}, () => {})).toEqual(new Set());
  });

  it("retains an authenticated incomplete v3 recapture request until a real complete child is published", async () => {
    const f = await fixture();
    pruneLeaf(f);
    f.repository.state.projections[RESOURCE]!.requiresAgentKvRecapture = true;
    const incomplete = await helperMainTesting.exportFinalChanges(f.request, f.repository, () => {}, true, async () => {});
    const partial = f.repository.state.tips[RESOURCE]![0]!;
    expect(partial.versionId).not.toBe(f.original.versionId);
    expect(partial.metadata?.continuationComplete).toBe(false);
    expect(incomplete.warnings).toEqual(expect.arrayContaining([expect.stringContaining("cannot yet be applied")]));
    expect(f.repository.state.projections[RESOURCE]?.requiresAgentKvRecapture).toBe(true);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const recovered = await helperMainTesting.exportFinalChanges(f.request, f.repository, () => {}, true, async () => {});
    const complete = f.repository.state.tips[RESOURCE]![0]!;
    expect(complete.versionId).not.toBe(partial.versionId);
    expect(complete.parents).toContain(partial.versionId);
    expect(complete.metadata?.continuationComplete).toBe(true);
    expect(complete.metadata?.chatCoreHash).toBe(f.manifest.chatCoreHash);
    expect(recovered.warnings).toEqual([]);
    expect(f.repository.state.projections[RESOURCE]?.requiresAgentKvRecapture).not.toBe(true);
    expect(parseChunkedChat((await f.repository.readVersion(complete.versionId)).content!).continuationComplete).toBe(true);
  }, 20_000);

  it("settles an exact incomplete snapshot ACK while retaining recapture after the database changes", async () => {
    const f = await fixture();
    pruneLeaf(f);
    f.repository.state.projections[RESOURCE]!.requiresAgentKvRecapture = true;
    const adapter = forcedAdapter(f);
    const incomplete = await adapter.scan(f.repository.state.projections);
    expect(incomplete.snapshots).toHaveLength(1);
    expect(parseChunkedChat(incomplete.snapshots[0]!.content).continuationComplete).toBe(false);
    await f.repository.publish(incomplete.snapshots, []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    await acknowledgeObservedLocalChats(f.repository, incomplete.snapshots);
    expect(f.repository.state.projections[RESOURCE]?.requiresAgentKvRecapture).toBe(true);
    const acknowledged = await adapter.scan(f.repository.state.projections);
    expect(acknowledged.snapshots).toEqual([]);
    expect(adapter.scanStatus().complete).toBe(true);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const complete = await adapter.scan(f.repository.state.projections);
    expect(complete.snapshots).toHaveLength(1);
    expect(parseChunkedChat(complete.snapshots[0]!.content).continuationComplete).toBe(true);
    expect(complete.warnings).toEqual([]);
    expect(f.repository.state.projections[RESOURCE]?.requiresAgentKvRecapture).toBe(true);
  });

  it.each(["core", "header"] as const)("publishes a real %s change with its incomplete graph instead of classifying it unchanged", async mode => {
    const f = await fixture();
    pruneLeaf(f);
    mutate(f, database => {
      if (mode === "core") database.prepare("UPDATE cursorDiskKV SET value=? WHERE key=?").run('{"localEdit":true}', `bubbleId:${COMPOSER}:inactive-0`);
      else database.prepare("UPDATE composerHeaders SET value=? WHERE composerId=?").run('{"name":"New local title"}', COMPOSER);
    });
    const captured = await forcedAdapter(f).scan(f.repository.state.projections);
    expect(captured.snapshots).toHaveLength(1);
    const changed = parseChunkedChat(captured.snapshots[0]!.content);
    expect(changed.chatCoreHash).not.toBe(f.manifest.chatCoreHash);
    expect(changed.continuationComplete).toBe(false);
    expect(changed.agentKvMissingCount).toBe(1);
    expect(captured.warnings).toEqual(expect.arrayContaining([expect.stringContaining("cannot yet be applied")]));
    expect(captured.warnings).not.toContain(chunkedCoreObservationWarning(RESOURCE));
  });

  it.each(["unpublished", "unknown-core", "different-count", "different-header", "recapture"] as const)("retains incomplete captures and missing warnings for %s baselines", async mode => {
    const f = await fixture();
    pruneLeaf(f);
    const projection = f.repository.state.projections[RESOURCE]!;
    if (mode === "unpublished") projection.versionId = null;
    if (mode === "unknown-core") delete projection.sourceChatCoreHash;
    if (mode === "different-count") projection.sourceBubbleCount = 1;
    if (mode === "different-header") projection.sourceHeaderFingerprint = "0".repeat(64);
    if (mode === "recapture") projection.requiresAgentKvRecapture = true;
    const result = await forcedAdapter(f).scan(f.repository.state.projections);
    expect(result.snapshots).toHaveLength(1);
    expect(parseChunkedChat(result.snapshots[0]!.content).continuationComplete).toBe(false);
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("cannot yet be applied")]));
    expect(result.warnings).not.toContain(chunkedCoreObservationWarning(RESOURCE));
    if (mode === "recapture") {
      expect(projection.requiresAgentKvRecapture).toBe(true);
      const retried = await forcedAdapter(f).scan(f.repository.state.projections);
      expect(retried.snapshots).toHaveLength(1);
      expect(retried.warnings).toEqual(expect.arrayContaining([expect.stringContaining("cannot yet be applied")]));
      expect(projection.requiresAgentKvRecapture).toBe(true);
    }
  });

  it("rechecks a durable recapture set after a cached exact-core observation", async () => {
    const f = await fixture();
    pruneLeaf(f);
    const adapter = forcedAdapter(f);
    expect((await adapter.scan(f.repository.state.projections)).snapshots).toEqual([]);
    f.repository.state.projections[RESOURCE]!.requiresAgentKvRecapture = true;
    const requested = await adapter.scan(f.repository.state.projections);
    expect(requested.snapshots).toHaveLength(1);
    expect(requested.warnings).toEqual(expect.arrayContaining([expect.stringContaining("cannot yet be applied")]));
    expect(requested.warnings).toContain(chunkedCoreObservationWarning(RESOURCE));
    expect(f.repository.state.projections[RESOURCE]!.requiresAgentKvRecapture).toBe(true);
  });

  it("clears tracked overflow after both graphs recover even with an unrelated ordinary v2 chat", async () => {
    const f = await fixture();
    const sibling = "11111111-2222-4333-8444-666666666666";
    const siblingResource = `chat/${sibling}`;
    const ordinary = "11111111-2222-4333-8444-777777777777";
    const ordinaryResource = `chat/${ordinary}`;
    mutate(f, database => {
      database.prepare("INSERT INTO composerHeaders SELECT ?,workspaceId,createdAt,lastUpdatedAt,isArchived,isSubagent,recency,checkpointAt,value FROM composerHeaders WHERE composerId=?")
        .run(sibling, COMPOSER);
      database.prepare("INSERT INTO cursorDiskKV SELECT replace(key,?1,?2),value FROM cursorDiskKV WHERE key=?3 OR (key>=?4 AND key<?5)")
        .run(COMPOSER, sibling, `composerData:${COMPOSER}`, `bubbleId:${COMPOSER}:`, `bubbleId:${COMPOSER};`);
      database.prepare("INSERT INTO composerHeaders SELECT ?,workspaceId,createdAt,lastUpdatedAt,isArchived,isSubagent,recency,checkpointAt,value FROM composerHeaders WHERE composerId=?")
        .run(ordinary, COMPOSER);
      database.prepare("INSERT INTO cursorDiskKV SELECT replace(key,?1,?2),value FROM cursorDiskKV WHERE key=?3 OR key=?4")
        .run(COMPOSER, ordinary, `composerData:${COMPOSER}`, `bubbleId:${COMPOSER}:active`);
    });
    const full = forcedAdapter(f);
    const siblingCapture = await full.scan(f.repository.state.projections);
    expect(siblingCapture.snapshots.map(snapshot => snapshot.resourceId).sort()).toEqual([siblingResource, ordinaryResource].sort());
    const ordinarySnapshot = JSON.parse(siblingCapture.snapshots.find(snapshot => snapshot.resourceId === ordinaryResource)!.content.toString()) as { schemaVersion: unknown };
    expect(ordinarySnapshot.schemaVersion).toBe(2);
    await f.repository.publish(siblingCapture.snapshots, []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    await acknowledgeObservedLocalChats(f.repository, siblingCapture.snapshots);
    pruneLeaf(f);
    const adapter = new StateVscdbChatAdapter(f.request.paths, { offline: true, periodicDeepVerification: false,
      forceCoreVerificationResourceIds: [RESOURCE, siblingResource], maxIncompleteCoreObservations: 1 });
    adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
    adapter.setChatChunkStore(f.repository);
    const first = await adapter.scan(f.repository.state.projections);
    expect(first.snapshots).toEqual([]);
    expect(first.warnings).toHaveLength(2);
    expect(first.warnings).toEqual(expect.arrayContaining([expect.stringContaining("bounded observation cache")]));
    expect(adapter.scanStatus().complete).toBe(true);
    expect((await adapter.scan(f.repository.state.projections)).warnings).toEqual(first.warnings);
    mutate(f, database => {
      database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf);
      database.prepare("UPDATE cursorDiskKV SET value=? WHERE key=?").run(1, `composerData:${sibling}`);
    });
    const unreadable = await adapter.scan(f.repository.state.projections);
    expect(unreadable.snapshots).toEqual([]);
    expect(unreadable.warnings).toEqual(expect.arrayContaining([expect.stringContaining("bounded observation cache")]));
    expect((await adapter.scan(f.repository.state.projections)).warnings)
      .toEqual(expect.arrayContaining([expect.stringContaining("bounded observation cache")]));
    mutate(f, database => database.prepare("UPDATE cursorDiskKV SET value=? WHERE key=?")
      .run(JSON.stringify({ fullConversationHeadersOnly: [{ bubbleId: "active" }] }), `composerData:${sibling}`));
    const restored = await adapter.scan(f.repository.state.projections);
    expect(restored.snapshots).toEqual([]);
    expect(restored.warnings).toEqual([]);
    expect(adapter.scanStatus().complete).toBe(true);
  });

  it("protects a byte-chunked unchanged core with fewer than the row threshold", async () => {
    const f = await fixture(true);
    expect(f.manifest.bubbleCount).toBeLessThan(MAX_CHAT_CORE_METADATA_ROWS);
    pruneLeaf(f);
    const adapter = forcedAdapter(f);
    const result = await adapter.scan(f.repository.state.projections);
    expect(result.snapshots).toEqual([]);
    expect(result.warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    expect(f.repository.state.projections[RESOURCE]?.semanticHash).toBe(f.baseline.semanticHash);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const restored = await adapter.scan(f.repository.state.projections);
    expect(restored.snapshots).toEqual([]);
    expect(restored.warnings).toEqual([]);
    expect(adapter.scanStatus().complete).toBe(true);
  }, 30_000);

  it("keeps a historical unknown warning after missing observations exceed both fixed cache bounds", async () => {
    const f = await fixture();
    const siblings = ["11111111-2222-4333-8444-666666666666", "11111111-2222-4333-8444-777777777777"];
    mutate(f, database => {
      for (const sibling of siblings) {
        database.prepare("INSERT INTO composerHeaders SELECT ?,workspaceId,createdAt,lastUpdatedAt,isArchived,isSubagent,recency,checkpointAt,value FROM composerHeaders WHERE composerId=?")
          .run(sibling, COMPOSER);
        database.prepare("INSERT INTO cursorDiskKV SELECT replace(key,?1,?2),value FROM cursorDiskKV WHERE key=?3 OR (key>=?4 AND key<?5)")
          .run(COMPOSER, sibling, `composerData:${COMPOSER}`, `bubbleId:${COMPOSER}:`, `bubbleId:${COMPOSER};`);
      }
    });
    const full = await forcedAdapter(f).scan(f.repository.state.projections);
    expect(full.snapshots).toHaveLength(2);
    await f.repository.publish(full.snapshots, []);
    new EventReconciler().reconcile(await f.repository.listEvents(), f.repository.state, null);
    await acknowledgeObservedLocalChats(f.repository, full.snapshots);
    pruneLeaf(f);
    const adapter = new StateVscdbChatAdapter(f.request.paths, { offline: true, periodicDeepVerification: false,
      forceCoreVerificationResourceIds: [RESOURCE, ...siblings.map(id => `chat/${id}`)], maxIncompleteCoreObservations: 1 });
    adapter.setChatChunkStore(f.repository);
    adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
    const missing = await adapter.scan(f.repository.state.projections);
    expect(missing.snapshots).toEqual([]);
    expect(missing.warnings).toHaveLength(3);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const restored = await adapter.scan(f.repository.state.projections);
    expect(restored.snapshots).toEqual([]);
    expect(restored.warnings).toEqual([expect.stringContaining("those historical observations still need verification")]);
    expect(adapter.scanStatus().complete).toBe(true);
    expect((await adapter.scan(f.repository.state.projections)).warnings).toEqual(restored.warnings);
  });

  it("rechecks the actual missing graph when the payload ceiling increases from 8 to 128 MiB", async () => {
    const f = await fixture(true);
    pruneLeaf(f);
    const adapter = new StateVscdbChatAdapter(f.request.paths, { offline: true, periodicDeepVerification: false,
      forceCoreVerificationResourceIds: [RESOURCE], observeUnchangedCoreResourceIds: [RESOURCE] });
    adapter.setChatChunkStore(f.repository);
    adapter.setMaxPayloadBytes(MAX_PAYLOAD_BYTES);
    const missing = await adapter.scan(f.repository.state.projections);
    expect(missing.snapshots).toEqual([]);
    expect(missing.warnings).toEqual([chunkedCoreObservationWarning(RESOURCE)]);
    adapter.setMaxPayloadBytes(128 * 1024 * 1024);
    const stillMissing = await adapter.scan(f.repository.state.projections);
    expect(stillMissing.snapshots).toEqual([]);
    expect(stillMissing.warnings).toEqual(missing.warnings);
    expect(adapter.scanStatus().complete).toBe(true);
    expect(f.repository.state.tips[RESOURCE]).toEqual([f.original]);
    mutate(f, database => database.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run(`agentKv:blob:${f.leafId}`, f.leaf));
    const restored = await adapter.scan(f.repository.state.projections);
    expect(restored.snapshots).toEqual([]);
    expect(restored.warnings).toEqual([]);
    expect(adapter.scanStatus().complete).toBe(true);
  }, 30_000);
});
