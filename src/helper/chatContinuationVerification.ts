import { StateVscdbChatAdapter, chunkedCoreObservationWarning, stateVscdbFingerprint, isPortableChatSnapshotV2, parsePortableChatSnapshot, portableChatCoreHash } from "../chat/stateVscdb";
import { parseChunkedChat } from "../chat/chunked";
import { verifyPortableChatContinuationClosure } from "../chat/continuationClosure";
import { MAX_HELPER_SINGLE_CHAT_BYTES } from "../constants";
import { openDatabase } from "../platform/sqlite";
import { canonicalBytes } from "../protocol/canonical";
import type { SyncRepository } from "../protocol/repository";
import type { LocalProjection } from "../types";
import { disposeResourceAdapters } from "../resources/resource";
import type { HelperChange, HelperRequest } from "./types";

export async function revalidateAppliedChunkedContinuations(
  request: HelperRequest,
  repository: SyncRepository,
  appliedChanges: readonly HelperChange[],
  warnings: readonly string[],
  ensureExclusiveAccess: () => Promise<void>,
  heartbeat: () => void,
  appliedLocalCoreHashes: ReadonlyMap<string, string> = new Map(),
): Promise<Set<string>> {
  const candidates = new Map<string, HelperChange>();
  const expectedCoreHashes = new Map<string, unknown>();
  for (const change of appliedChanges) {
    if (change.kind !== "chat" || change.operation !== "put" ||
      change.metadata?.chatSnapshotSchemaVersion !== 3 ||
      change.metadata.continuationComplete !== true ||
      !warnings.includes(chunkedCoreObservationWarning(change.resourceId))) {
      continue;
    }
    const versionId = `${change.eventHash}#${change.changeIndex}`;
    const tips = repository.state.tips[change.resourceId] ?? [];
    if (tips.length !== 1 || tips[0]?.versionId !== versionId ||
      repository.state.conflicts.some(conflict => conflict.resourceId === change.resourceId && conflict.resolvedAt === undefined)) {
      continue;
    }
    try {
      const authenticated = await repository.readVersionMetadata(versionId);
      if (authenticated.change.resourceId !== change.resourceId || authenticated.change.kind !== "chat" ||
        authenticated.change.operation !== "put" || authenticated.change.semanticHash !== change.semanticHash ||
        !canonicalBytes(authenticated.change.payload ?? null).equals(canonicalBytes(change.payload ?? null)) ||
        !canonicalBytes(authenticated.change.metadata ?? null).equals(canonicalBytes(change.metadata ?? null))) {
        continue;
      }
    } catch {
      // A successful write alone cannot clear an unauthenticated source warning.
      continue;
    }
    candidates.set(change.resourceId, change);
    expectedCoreHashes.set(change.resourceId, appliedLocalCoreHashes.get(versionId) ?? change.metadata?.chatCoreHash);
  }
  if (candidates.size === 0) {
    return new Set();
  }
  const observed = new Set<string>();
  const verified = new Set<string>();
  const acknowledged: Record<string, LocalProjection> = Object.create(null) as Record<string, LocalProjection>;
  const known = new Proxy(acknowledged, {
    get(target, property) {
      if (typeof property !== "string") return Reflect.get(target, property) as unknown;
      if (Object.hasOwn(target, property)) return target[property];
      return candidates.has(property) ? undefined : repository.state.projections[property];
    },
  });
  const adapter = new StateVscdbChatAdapter(request.paths, {
    offline: true,
    periodicDeepVerification: false,
    maxProgressDatabaseGenerationRestarts: 1,
    forceCoreVerificationResourceIds: [...candidates.keys()],
  });
  adapter.setMaxPayloadBytes(request.syncOptions.maxPayloadBytes);
  adapter.setChatChunkStore(repository);
  let lastProgressToken: number | undefined;
  let stagnantPasses = 0;
  await ensureExclusiveAccess();
  const witness = openDatabase(request.paths.globalDatabase, { readOnly: true });
  try {
    // Pin the reader before fingerprinting: opening WAL mode may create an empty WAL.
    witness.exec("PRAGMA query_only=ON");
    witness.prepare("PRAGMA schema_version").get();
    const initialDataVersion = witness.prepare("PRAGMA data_version").get()!.data_version;
    const initialGeneration = await stateVscdbFingerprint(request.paths.globalDatabase);
    while (verified.size < candidates.size && stagnantPasses < 32) {
      await ensureExclusiveAccess();
      const result = await adapter.scan(known);
      for (const snapshot of result.snapshots) {
        acknowledged[snapshot.resourceId] = {
          resourceId: snapshot.resourceId, kind: snapshot.kind, semanticHash: snapshot.semanticHash, versionId: null,
          ...(typeof snapshot.metadata?.lastUpdatedAt === "number" ? { sourceTimestamp: snapshot.metadata.lastUpdatedAt } : {}),
          ...(typeof snapshot.metadata?.bubbleCount === "number" ? { sourceBubbleCount: snapshot.metadata.bubbleCount } : {}),
          ...(typeof snapshot.metadata?.chatCoreHash === "string" ? { sourceChatCoreHash: snapshot.metadata.chatCoreHash } : {}),
          ...(typeof snapshot.metadata?.headerFingerprint === "string" ? { sourceHeaderFingerprint: snapshot.metadata.headerFingerprint } : {}),
        };
        const change = candidates.get(snapshot.resourceId);
        if (change === undefined) continue;
        observed.delete(snapshot.resourceId);
        verified.delete(snapshot.resourceId);
        if (snapshot.metadata?.chatSnapshotSchemaVersion === 3) {
          const manifest = parseChunkedChat(snapshot.content);
          if (`chat/${manifest.composerId}` === change.resourceId && manifest.continuationComplete &&
            manifest.agentKvMissingCount === 0 && manifest.chatCoreHash === expectedCoreHashes.get(change.resourceId)) {
            observed.add(snapshot.resourceId);
          }
        } else if (snapshot.metadata?.chatSnapshotSchemaVersion === 2) {
          const portable = parsePortableChatSnapshot(snapshot.content);
          if (isPortableChatSnapshotV2(portable) && `chat/${portable.composerId}` === change.resourceId &&
            portable.agentKv.missingIds.length === 0 && portableChatCoreHash(portable) === expectedCoreHashes.get(change.resourceId)) {
            const closure = await verifyPortableChatContinuationClosure(portable, {
              limits: { maxNodes: 4_096, maxBytes: MAX_HELPER_SINGLE_CHAT_BYTES, maxDepth: 256, maxProtobufDepth: 64 },
            });
            if (closure.status === "complete") observed.add(snapshot.resourceId);
          }
        }
      }
      const status = adapter.scanStatus();
      const deferred = new Set(status.deferredResourceIds);
      for (const resourceId of verified) {
        if (deferred.has(resourceId)) verified.delete(resourceId);
      }
      for (const resourceId of observed) {
        if (!deferred.has(resourceId)) verified.add(resourceId);
        else verified.delete(resourceId);
      }
      if (status.complete) break;
      const token = status.progressToken;
      stagnantPasses = token !== undefined && (lastProgressToken === undefined || token > lastProgressToken)
        ? 0 : stagnantPasses + 1;
      lastProgressToken = token;
      heartbeat();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await ensureExclusiveAccess();
    if (await stateVscdbFingerprint(request.paths.globalDatabase) !== initialGeneration ||
      witness.prepare("PRAGMA data_version").get()!.data_version !== initialDataVersion) return new Set();
    return new Set([...verified].filter(resourceId => {
      const change = candidates.get(resourceId)!;
      const tips = repository.state.tips[resourceId] ?? [];
      const tip = tips[0];
      return tips.length === 1 && tip?.versionId === `${change.eventHash}#${change.changeIndex}` &&
        tip.kind === change.kind && tip.operation === change.operation && tip.semanticHash === change.semanticHash &&
        canonicalBytes(tip.payload ?? null).equals(canonicalBytes(change.payload ?? null)) &&
        canonicalBytes(tip.metadata ?? null).equals(canonicalBytes(change.metadata ?? null)) &&
        !repository.state.conflicts.some(conflict => conflict.resourceId === resourceId && conflict.resolvedAt === undefined);
    }).map(chunkedCoreObservationWarning));
  } finally {
    try {
      await disposeResourceAdapters([adapter]);
    } finally {
      witness.close();
    }
  }
}
