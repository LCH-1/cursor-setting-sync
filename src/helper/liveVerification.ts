import { createHash } from "node:crypto";
import { readPortableChatSnapshotBounded } from "../chat/repair";
import { isSyncableComposerId, parsePortableChatSnapshot, portableChatCoreHash, type PortableChatSnapshot } from "../chat/stateVscdb";
import { crossVersionChatBlockReason, requiresCrossVersionInspection } from "../chat/dataCompatibility";
import { updatePortableComposerHeaderHash } from "../chat/headerCanonical";
import { MAX_PARENTS_PER_CHANGE } from "../constants";
import { openDatabase, type DatabaseSync } from "../platform/sqlite";
import { canonicalBytes, sha256 } from "../protocol/canonical";
import type { SyncRepository } from "../protocol/repository";
import { acknowledgePublishedLocalChats, effectiveSyncOrigin, effectiveTipProducer } from "../sync/versionPolicy";
import type { LocalProjection, LocalSyncState, ResourceChange, ResourceSnapshot, ResourceTip } from "../types";
import { helperAcceptsChatProducer } from "./chatMigration";
import type { HelperRequest } from "./types";

const MAX_LIVE_VERIFICATION_BYTES = 128 * 1024 * 1024;
const MAX_LIVE_CORE_BYTES = 128 * 1024 * 1024;
export const MAX_LIVE_VERIFICATION_CHANGES = 8;

export function selectEquivalentLiveVerificationTip(
  state: Pick<LocalSyncState, "tips" | "conflicts" | "pendingDatabaseChanges">,
  resourceId: string,
  versionId: string,
): ResourceTip | null {
  const tips = state.tips[resourceId] ?? [];
  const selected = tips.filter(tip => tip.versionId === versionId);
  if (!resourceId.startsWith("chat/") || !isSyncableComposerId(resourceId.slice(5)) ||
      tips.length === 0 || tips.length > MAX_PARENTS_PER_CHANGE || selected.length !== 1 ||
      new Set(tips.map(tip => tip.versionId)).size !== tips.length ||
      state.conflicts.some(conflict => conflict.resourceId === resourceId && conflict.resolvedAt === undefined) ||
      state.pendingDatabaseChanges.filter(pending => pending.resourceId === resourceId &&
        `${pending.eventHash}#${pending.changeIndex}` === versionId).length !== 1) return null;
  const tip = selected[0]!;
  return tips.every(current => current.kind === "chat" && current.operation === "put" &&
    current.semanticHash === tip.semanticHash && current.versionId === `${current.eventHash}#${current.changeIndex}`)
    ? tip : null;
}

export function isLiveVerificationCandidate(
  change: Pick<ResourceChange, "kind" | "operation" | "metadata" | "semanticHash" | "payload">,
  previous?: LocalProjection,
): boolean {
  return change.kind === "chat" && change.operation === "put" &&
    (change.metadata?.chatSnapshotSchemaVersion === 1 ||
      effectiveSyncOrigin(change.metadata) === "agent-kv-enrichment" ||
      (change.metadata?.chatSnapshotSchemaVersion === 2 && previous?.versionId != null &&
        previous.semanticHash === change.semanticHash && change.payload !== undefined &&
        previous.payloadObjectId === change.payload.objectId));
}

/** The caller owns the synchronization lock. Cursor's database is never written. */
export async function verifyLiveQueuedChats(
  request: HelperRequest,
  repository: SyncRepository,
  heartbeat: () => void = () => {},
): Promise<string[]> {
  if (!request.syncOptions.syncChat) return [];
  const verified: string[] = [];
  let workBytes = 0;
  for (const requested of request.changes.slice(0, MAX_LIVE_VERIFICATION_CHANGES)) {
    heartbeat();
    const versionId = `${requested.eventHash}#${requested.changeIndex}`;
    const selected = selectEquivalentLiveVerificationTip(repository.state, requested.resourceId, versionId);
    if (selected === null) continue;
    const tips = repository.state.tips[requested.resourceId]!;
    const tipsFingerprint = canonicalBytes(tips);
    const previous = repository.state.projections[requested.resourceId];
    const previousFingerprint = canonicalBytes(previous ?? null);
    const stillCurrent = () => selectEquivalentLiveVerificationTip(repository.state, requested.resourceId, versionId) !== null &&
      canonicalBytes(repository.state.tips[requested.resourceId]!).equals(tipsFingerprint) &&
      canonicalBytes(repository.state.projections[requested.resourceId] ?? null).equals(previousFingerprint);
    try {
      const authenticatedTips: ResourceTip[] = [];
      for (const tip of tips) {
        heartbeat();
        const data = await repository.readVersionMetadata(tip.versionId);
        if (data.change.resourceId !== requested.resourceId || data.ordering === undefined || data.ordering.versionId !== tip.versionId ||
            data.ordering.eventHash !== tip.eventHash || data.ordering.deviceId !== tip.deviceId ||
            data.ordering.lamport !== tip.lamport ||
            !canonicalBytes({ ...data.change, resourceId: undefined, producer: data.producer }).equals(canonicalBytes({
              kind: tip.kind, operation: tip.operation, parents: tip.parents, semanticHash: tip.semanticHash,
              payload: tip.payload, metadata: tip.metadata, producer: tip.producer,
            }))) break;
        if (!helperAcceptsChatProducer(tip, request)) break;
        authenticatedTips.push(tip);
      }
      if (authenticatedTips.length !== tips.length || !stillCurrent()) continue;
      const change = authenticatedTips.find(tip => tip.versionId === versionId)!;
      if (!isLiveVerificationCandidate(change, previous) ||
          change.payload === undefined || change.payload.plainBytes > request.syncOptions.maxPayloadBytes) continue;
      workBytes += change.payload.plainBytes;
      if (workBytes >= MAX_LIVE_VERIFICATION_BYTES) break;
      const enrichment = effectiveSyncOrigin(change.metadata) === "agent-kv-enrichment";
      if (previous?.requiresAgentKvRecapture === true) continue;
      let authenticatedBaseline = false;
      if (!enrichment && previous?.versionId && previous.semanticHash === change.semanticHash) {
        const baseline = (await repository.readVersionMetadata(previous.versionId)).change;
        authenticatedBaseline = baseline.resourceId === requested.resourceId && baseline.kind === "chat" &&
          baseline.operation === "put" && baseline.semanticHash === change.semanticHash;
      }
      const equivalentV2 = !enrichment && change.metadata?.chatSnapshotSchemaVersion === 2;
      if (equivalentV2 && !authenticatedBaseline) continue;
      const version = await repository.readVersion(versionId);
      if (version.content === null || sha256(version.content) !== change.semanticHash ||
          !authenticatedTips.every(tip => tip.payload?.plainBytes === version.content!.byteLength)) continue;
      const snapshot = parsePortableChatSnapshot(version.content);
      const snapshotCoreHash = portableChatCoreHash(snapshot);
      const expectedMetadata = snapshotMetadata(snapshot, snapshotCoreHash);
      if (`chat/${snapshot.composerId}` !== requested.resourceId ||
          !authenticatedTips.every(tip => Object.entries(expectedMetadata).every(([key, value]) =>
            tip.metadata?.[key] === undefined || tip.metadata[key] === value)) ||
          ((enrichment || equivalentV2) && snapshot.schemaVersion !== 2)) continue;
      const localTarget = { cursorVersion: request.expectedCursorVersion, vscodeVersion: request.expectedVscodeVersion,
        extensionVersion: request.extensionVersion, ...(request.cursorDataSchema === undefined ? {} : { cursorDataSchema: request.cursorDataSchema }) };
      let compatible = true;
      const inspectedProducers = new Set<string>();
      for (const tip of authenticatedTips) {
        const producer = effectiveTipProducer(tip)!;
        if (!requiresCrossVersionInspection(producer, localTarget)) continue;
        const fingerprint = sha256(canonicalBytes([producer, tip.metadata?.chatSnapshotSchemaVersion ?? null]));
        if (inspectedProducers.has(fingerprint)) continue;
        workBytes += version.content.byteLength;
        if (workBytes >= MAX_LIVE_VERIFICATION_BYTES) { compatible = false; break; }
        heartbeat();
        const reason = await crossVersionChatBlockReason(version.content, tip, producer, localTarget);
        heartbeat();
        if (reason !== null) { compatible = false; break; }
        inspectedProducers.add(fingerprint);
      }
      if (!compatible || !stillCurrent()) continue;
      const incoming = enrichment || equivalentV2 ? snapshot : null;
      const database = openDatabase(request.paths.globalDatabase, { readOnly: true });
      let localChange: ResourceSnapshot | null = null;
      try {
        database.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=250; BEGIN");
        const current = readPortableChatSnapshotBounded(database, requested.resourceId.slice(5),
          Math.min(MAX_LIVE_CORE_BYTES, request.syncOptions.maxPayloadBytes, MAX_LIVE_VERIFICATION_BYTES - workBytes));
        if (current.status !== "known") continue;
        const coreHash = portableChatCoreHash(current.snapshot);
        const content = canonicalBytes(current.snapshot);
        workBytes += content.byteLength;
        if (workBytes > MAX_LIVE_VERIFICATION_BYTES) continue;
        if (incoming !== null) {
          if (coreHash !== snapshotCoreHash || incoming.schemaVersion !== 2 ||
              !incoming.agentKv.blobs.every(blob => existingBlobMatches(database, blob.key, heartbeat))) continue;
        } else if (sha256(content) !== change.semanticHash || content.byteLength !== change.payload.plainBytes) {
          if (!authenticatedBaseline || typeof previous?.sourceBubbleCount !== "number" ||
              typeof change.metadata?.bubbleCount !== "number" ||
              current.snapshot.bubbles.length < Math.max(previous.sourceBubbleCount, change.metadata.bubbleCount)) continue;
          const parents = [...new Set([...tips.map(tip => tip.versionId), previous.versionId!])].sort();
          if (parents.length > MAX_PARENTS_PER_CHANGE) continue;
          // All authenticated versions describe the same starting bytes. A
          // fresh local edit can safely descend from both without replacing
          // any Cursor rows or discarding a different incoming conversation.
          localChange = {
            resourceId: requested.resourceId, kind: "chat", content, semanticHash: sha256(content),
            parents,
            metadata: {
              composerId: current.snapshot.composerId,
              workspaceId: current.snapshot.header.workspaceId,
              workspaceUri: change.metadata?.workspaceId === current.snapshot.header.workspaceId
                ? change.metadata?.workspaceUri ?? null : null,
              lastUpdatedAt: current.snapshot.header.lastUpdatedAt,
              bubbleCount: current.snapshot.bubbles.length,
              chatSnapshotSchemaVersion: 1, chatCoreHash: coreHash,
            },
          };
        }
        if (!stillCurrent()) continue;
        if (localChange === null) {
          const headerHash = createHash("sha256");
          updatePortableComposerHeaderHash(headerHash, current.snapshot.header);
          repository.state.projections[requested.resourceId] = {
            resourceId: requested.resourceId, kind: "chat", versionId, semanticHash: change.semanticHash,
            payloadObjectId: change.payload.objectId,
            sourceChatCoreHash: coreHash, sourceBubbleCount: current.snapshot.bubbles.length,
            sourceHeaderFingerprint: headerHash.digest("hex"),
            ...(current.snapshot.header.lastUpdatedAt === null ? {} : { sourceTimestamp: current.snapshot.header.lastUpdatedAt }),
            ...(incoming !== null ? { retainedLocalHash: sha256(content) } : {}),
          };
        }
      } finally {
        database.close();
      }
      if (localChange !== null) {
        const publication = await repository.publish([localChange], []);
        if (publication.eventHash === null) continue;
        await acknowledgePublishedLocalChats(repository, publication.eventHash, [localChange]);
      }
      repository.state.pendingDatabaseChanges = repository.state.pendingDatabaseChanges.filter(pending =>
        pending.resourceId !== requested.resourceId || `${pending.eventHash}#${pending.changeIndex}` !== versionId);
      verified.push(requested.resourceId);
    } catch {
      // Unavailable payloads, busy databases and failed authentication remain queued.
    }
  }
  if (verified.length > 0) await repository.saveState();
  return verified;
}

function snapshotMetadata(snapshot: PortableChatSnapshot, coreHash: string): Record<string, string | number> {
  return {
    composerId: snapshot.composerId, chatSnapshotSchemaVersion: snapshot.schemaVersion,
    bubbleCount: snapshot.bubbles.length, chatCoreHash: coreHash,
    ...(snapshot.schemaVersion !== 2 ? {} : {
      agentKvBlobCount: snapshot.agentKv.blobs.length, agentKvReferencedCount: snapshot.agentKv.referencedIds.length,
      agentKvMissingCount: snapshot.agentKv.missingIds.length,
    }),
  };
}

function existingBlobMatches(database: DatabaseSync, key: string, heartbeat: () => void): boolean {
  if (!/^agentKv:blob:[0-9a-f]{64}$/.test(key)) return false;
  const metadata = database.prepare("SELECT typeof(value) AS type, length(CAST(value AS BLOB)) AS bytes FROM cursorDiskKV WHERE key=?").get(key);
  if (metadata === undefined || (metadata.type !== "text" && metadata.type !== "blob") ||
      typeof metadata.bytes !== "number" || metadata.bytes > MAX_LIVE_VERIFICATION_BYTES) return false;
  const hash = createHash("sha256");
  const chunk = database.prepare("SELECT substr(CAST(value AS BLOB), ?, ?) AS value FROM cursorDiskKV WHERE key=?");
  for (let offset = 0; offset < metadata.bytes; offset += 1024 * 1024) {
    heartbeat();
    const row = chunk.get(offset + 1, 1024 * 1024, key);
    if (!(row?.value instanceof Uint8Array)) return false;
    hash.update(row.value);
  }
  return hash.digest("hex") === key.slice("agentKv:blob:".length);
}
