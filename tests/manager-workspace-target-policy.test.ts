import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  extensions: { all: [] },
  workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }) },
  window: {},
}));

import { APPLY_FAILURE_BLOCK_PREFIX } from "../src/constants";
import type { SyncRepository } from "../src/protocol/repository";
import { INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON, SyncManager, WORKSPACE_MAPPING_BLOCK_REASON, pendingHelperBatch, queuePending } from "../src/sync/manager";
import { PERMANENT_EXCLUSION_REASONS, isPermanentExclusionReason } from "../src/sync/resourcePolicy";
import type { ResourceTip } from "../src/types";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(operation: "put" | "delete" = "put") {
  const root = await mkdtemp(join(tmpdir(), "cursor-manager-target-policy-"));
  roots.push(root);
  const workspaceStorageRoot = join(root, "workspaceStorage");
  const sourceId = "a".repeat(32);
  const targetId = "b".repeat(32);
  const sourceUri = "vscode-remote://ssh-remote+source/home/fixture/allowed";
  const targetUri = "vscode-remote://ssh-remote+target/home/fixture/excluded";
  const writeIdentity = async (id: string, uri: string) => {
    await mkdir(join(workspaceStorageRoot, id), { recursive: true });
    await writeFile(join(workspaceStorageRoot, id, "workspace.json"), JSON.stringify({ folder: uri }));
  };
  await writeIdentity(targetId, targetUri);
  const relativePath = `${sourceId}/state.vscdb`;
  const resourceId = `workspace-storage/${encodeURIComponent(relativePath)}`;
  const eventHash = "c".repeat(64);
  const producer = { extensionVersion: "1.0.29", cursorVersion: "3.25.9", vscodeVersion: "1.128.0" };
  const tip: ResourceTip = {
    versionId: `${eventHash}#0`, eventHash, changeIndex: 0, kind: "workspace-storage", lamport: 1,
    deviceId: "peer", operation, semanticHash: "d".repeat(64), parents: [], producer,
    metadata: { workspaceId: sourceId, workspaceUri: sourceUri, relativePath },
    ...(operation === "put" ? { payload: { deviceId: "peer", objectId: "d".repeat(64), compressedBytes: 1, plainBytes: 1 } } : {}),
  };
  const repository = { state: { pendingDatabaseChanges: [{ resourceId, kind: "workspace-storage", eventHash, changeIndex: 0 }],
    tips: { [resourceId]: [tip] }, conflicts: [] } } as unknown as SyncRepository;
  const configuration = {
    syncChat: true, syncWorkspaceStorage: true, effectiveIgnoredWorkspaces: [targetUri],
    workspaceMappings: { [sourceId]: targetId }, setWorkspaceMapping: vi.fn(),
  };
  const manager = new SyncManager({ globalState: { get: (_key: string, fallback: unknown) => fallback } } as never,
    { workspaceStorageRoot, extensionStorage: join(root, "storage"), helperScript: join(root, "helper.js") } as never,
    { ...producer, compatible: true, sqliteAvailable: true, sqliteBackupAvailable: true,
      databaseCapabilities: { "sqlite-files": { available: true, reasons: [] }, "global-chat": { available: true, reasons: [] },
        "global-item-table": { available: true, reasons: [] } }, reasons: [], warnings: [] } as never,
    configuration as never, { log: vi.fn(), setStatus: vi.fn() } as never, {} as never);
  const runtime = manager as unknown as {
    repository: SyncRepository;
    ensureWorkspaceMappings(repository: SyncRepository): Promise<unknown>;
    retryAutomaticWorkspaceMappings(repository: SyncRepository): Promise<boolean>;
  };
  runtime.repository = repository;
  return { manager, runtime, repository, configuration, resourceId, tip, sourceId, sourceUri, targetUri, writeIdentity };
}

it.each(["put", "delete"] as const)("keeps an ignored mapped target excluded across queueing and mapping passes (%s)", async operation => {
  const f = await fixture(operation);
  try {
    for (let pass = 0; pass < 2; pass++) {
      await f.runtime.ensureWorkspaceMappings(f.repository);
      const reason = f.repository.state.pendingDatabaseChanges[0]?.blockedReason;
      expect(reason).toBe(PERMANENT_EXCLUSION_REASONS[4]);
      expect(isPermanentExclusionReason(reason)).toBe(true);
      expect(pendingHelperBatch(f.repository).changes).toEqual([]);
      queuePending(f.repository, { resourceId: f.resourceId, tip: f.tip, changed: true });
      expect(f.repository.state.pendingDatabaseChanges[0]?.blockedReason).toBe(reason);
    }
    f.configuration.effectiveIgnoredWorkspaces = [f.sourceUri];
    await f.runtime.ensureWorkspaceMappings(f.repository);
    expect(f.repository.state.pendingDatabaseChanges[0]?.blockedReason).toBe(PERMANENT_EXCLUSION_REASONS[2]);
    expect(pendingHelperBatch(f.repository).changes).toEqual([]);
  } finally { await f.manager.shutdown(); }
});

it("resumes after exclusion or mapping changes while preserving chat completeness and apply failures", async () => {
  const f = await fixture();
  await f.runtime.ensureWorkspaceMappings(f.repository);
  f.configuration.effectiveIgnoredWorkspaces = [];
  expect(await f.runtime.retryAutomaticWorkspaceMappings(f.repository)).toBe(true);
  expect(f.repository.state.pendingDatabaseChanges[0]?.blockedReason).toBeUndefined();
  f.configuration.effectiveIgnoredWorkspaces = [f.targetUri];
  await f.runtime.retryAutomaticWorkspaceMappings(f.repository);
  const allowedId = "f".repeat(32);
  await f.writeIdentity(allowedId, "vscode-remote://ssh-remote+target/home/fixture/another");
  f.configuration.workspaceMappings[f.sourceId] = allowedId;
  expect(await f.runtime.retryAutomaticWorkspaceMappings(f.repository)).toBe(true);
  expect(f.repository.state.pendingDatabaseChanges[0]?.blockedReason).toBeUndefined();
  f.configuration.workspaceMappings[f.sourceId] = "b".repeat(32);
  const failure = `${APPLY_FAILURE_BLOCK_PREFIX}: synthetic prior write failure`;
  const failureId = `workspace-storage/${encodeURIComponent(`${f.sourceId}/notepads.json`)}`;
  const add = (resourceId: string, tip: ResourceTip, blockedReason?: string) => {
    f.repository.state.tips[resourceId] = [tip];
    f.repository.state.pendingDatabaseChanges.push({ resourceId, kind: tip.kind, eventHash: tip.eventHash, changeIndex: 0,
      ...(blockedReason === undefined ? {} : { blockedReason }) });
  };
  const failureHash = "e".repeat(64);
  add(failureId, { ...f.tip, eventHash: failureHash, versionId: `${failureHash}#0`,
    metadata: { ...f.tip.metadata, relativePath: `${f.sourceId}/notepads.json` } }, failure);
  const chatIds = ["chat/11111111-1111-4111-8111-111111111111", "chat/22222222-2222-4222-8222-222222222222"];
  chatIds.forEach((resourceId, index) => {
    const hash = String(index + 1).repeat(64);
    add(resourceId, { ...f.tip, kind: "chat", eventHash: hash, versionId: `${hash}#0`,
      metadata: { workspaceId: f.sourceId, workspaceUri: f.sourceUri, chatSnapshotSchemaVersion: 2, agentKvMissingCount: index } },
    index === 0 ? WORKSPACE_MAPPING_BLOCK_REASON : INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON);
  });
  const reason = (resourceId: string) => f.repository.state.pendingDatabaseChanges.find(pending => pending.resourceId === resourceId)?.blockedReason;
  try {
    await f.runtime.ensureWorkspaceMappings(f.repository);
    expect(reason(f.resourceId)).toBe(PERMANENT_EXCLUSION_REASONS[4]);
    expect(reason(failureId)).toBe(failure);
    expect(reason(chatIds[0]!)).toBeUndefined();
    expect(reason(chatIds[1]!)).toBe(INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON);
    f.configuration.effectiveIgnoredWorkspaces = [];
    await f.runtime.ensureWorkspaceMappings(f.repository);
    expect(reason(f.resourceId)).toBeUndefined();
    f.configuration.effectiveIgnoredWorkspaces = [f.targetUri];
    await f.runtime.ensureWorkspaceMappings(f.repository);
    expect(reason(f.resourceId)).toBe(PERMANENT_EXCLUSION_REASONS[4]);
    f.configuration.workspaceMappings[f.sourceId] = allowedId;
    await f.runtime.ensureWorkspaceMappings(f.repository);
    expect(reason(f.resourceId)).toBeUndefined();
    expect(reason(failureId)).toBe(failure);
    expect(reason(chatIds[1]!)).toBe(INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON);
    expect(pendingHelperBatch(f.repository).changes.map(change => change.resourceId).sort()).toEqual([f.resourceId, chatIds[0]!].sort());
  } finally { await f.manager.shutdown(); }
});
