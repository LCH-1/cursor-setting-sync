import { MAX_HELPER_SINGLE_CHAT_BYTES, MAX_PARENTS_PER_CHANGE } from "../constants";
import { canonicalBytes, compareCodeUnits, sha256 } from "../protocol/canonical";
import { compareTips } from "../protocol/reconciler";
import type { ResourceVersionMetadata, ResourceVersionOrdering, SyncRepository } from "../protocol/repository";
import { effectiveSyncOrigin, effectiveVersionProducer } from "../sync/versionPolicy";
import type { JsonValue, ResourceSnapshot, ResourceTip, SyncConflict } from "../types";
import {
  CHAT_AUTO_MERGE_MAX_WORK_BYTES,
  CHAT_OFFLINE_MERGE_MAX_WORK_BYTES,
  buildChatContinuationCandidate,
  isPortableChatCoreUsable,
  mergeChatSnapshotBuffers,
  mergeOfflineChatSnapshotBuffers,
} from "./chatMerge";
import { verifyPortableChatContinuationClosure } from "./continuationClosure";
import { parsePortableChatSnapshot, portableChatCoreHash, type PortableChatSnapshot } from "./stateVscdb";
import { chatHeaderTitle } from "./title";
import { assertChunkedChatMetadata, captureChunkedChat, CHUNKED_CHAT_MAX_BYTES, CHUNKED_CHAT_MAX_ROWS, chunkedChatMetadata, parseChunkedChat, stageChunkedChat, type StagedChunkedChat } from "./chunked";
import { chatCompatibilityFieldObserver, requiresCrossVersionInspection, type ChatCompatibilityTarget } from "./dataCompatibility";

const MAX_RESOLUTION_SOURCES = 16;
const MAX_ORIGIN_VERSIONS = 64;

interface ResolutionOptions {
  offline: boolean;
  tipsAllowed(tips: ResourceTip[]): boolean;
  onWarning?(message: string): void;
  target?: ChatCompatibilityTarget;
  beforeChunk?(): Promise<void>;
}

interface Candidate {
  tip: ResourceTip;
  data: ResourceVersionMetadata;
  origin: ResourceVersionOrdering;
  content?: Buffer;
  snapshot?: PortableChatSnapshot;
}

/** Both execution modes use one policy; a work-limit refusal stays offline work. */
export async function prepareChatConflictResolution(
  repository: SyncRepository,
  conflict: SyncConflict,
  options: ResolutionOptions,
): Promise<ResourceSnapshot | null> {
  const tips = [...(repository.state.tips[conflict.resourceId] ?? [])].sort(compareTips);
  if (tips.length < 2 || tips.length > MAX_PARENTS_PER_CHANGE ||
    !options.tipsAllowed(tips) || tips.some(tip =>
      tip.kind !== "chat" || tip.operation !== "put" || !supportsResolution(tip.metadata))) {
    return null;
  }
  const unique = [...new Map([...tips].reverse().map(tip => [tip.semanticHash, tip])).values()]
    .sort(compareTips);
  const maxInput = Math.min(repository.maxPayloadBytes,
    options.offline ? MAX_HELPER_SINGLE_CHAT_BYTES : CHAT_AUTO_MERGE_MAX_WORK_BYTES);
  const workBytes = options.offline ? CHAT_OFFLINE_MERGE_MAX_WORK_BYTES : maxInput;
  const metadata = new Map<string, ResourceVersionMetadata | null>();
  const origins = new Map<string, ResourceVersionOrdering | null>();
  const readMetadata = async (version: string): Promise<ResourceVersionMetadata | null> => {
    if (!metadata.has(version)) {
      if (metadata.size >= MAX_ORIGIN_VERSIONS) {
        throw new Error("Chat resolution origin history exceeds its bounded lookup limit.");
      }
      metadata.set(version, await repository.tryReadVersionMetadata(version));
    }
    return metadata.get(version) ?? null;
  };
  const candidates: Candidate[] = [];
  for (const tip of unique) {
    const data = await readMetadata(tip.versionId);
    if (data === null || data.change.resourceId !== conflict.resourceId ||
      data.change.kind !== "chat" || data.change.operation !== "put" ||
      data.change.semanticHash !== tip.semanticHash) {
      return null;
    }
    const origin = await originalOrdering(data, orderingOfTip(tip), conflict.resourceId, readMetadata, new Set(), origins);
    if (origin === null) {
      options.onWarning?.(`Chat ${conflict.resourceId} is waiting for authenticated original version ordering.`);
      return null;
    }
    candidates.push({ tip, data, origin });
  }
  candidates.sort((left, right) => compareOrdering(left.origin, right.origin) || compareTips(left.tip, right.tip));
  const latest = candidates[0];
  if (latest === undefined) {
    return null;
  }
  if (latest.data.change.metadata?.chatSnapshotSchemaVersion === 3) {
    if (!options.offline) {
      options.onWarning?.(`Chat ${conflict.resourceId} requires offline chunk validation; the shutdown helper will validate its latest version while retaining the original forks.`);
      return null;
    }
    return prepareChunkedResolution(repository, conflict.resourceId, tips, latest, maxInput, options);
  }
  const baseData = conflict.baseVersionId === null ? null : await readMetadata(conflict.baseVersionId);
  const baseUsable = conflict.baseVersionId === null || (baseData !== null &&
    baseData.change.resourceId === conflict.resourceId && baseData.change.kind === "chat" &&
    baseData.change.operation === "put");
  const sourceSizes = candidates.map(candidate => candidate.data.change.payload?.plainBytes);
  const baseBytes = conflict.baseVersionId === null ? 0 : baseData?.change.payload?.plainBytes;
  const canAttemptMerge = baseUsable && candidates.length <= MAX_RESOLUTION_SOURCES &&
    declaredInputsFit([...sourceSizes, baseBytes], maxInput, workBytes);
  if (baseUsable && !canAttemptMerge && !options.offline &&
    (!declaredInputsFit([...sourceSizes, baseBytes], maxInput, workBytes) || candidates.length > MAX_RESOLUTION_SOURCES)) {
    options.onWarning?.(`Chat ${conflict.resourceId} exceeds the interactive merge work limit; the offline helper will merge it or retain its latest version.`);
    return null;
  }
  const load = async (candidate: Candidate): Promise<boolean> => {
    if (candidate.content !== undefined) {
      return true;
    }
    if (!declaredInputsFit([candidate.data.change.payload?.plainBytes], maxInput, maxInput)) {
      return false;
    }
    const data = await repository.tryReadVersion(candidate.tip.versionId).catch(() => null);
    if (data?.content === null || data?.content === undefined ||
      data.content.byteLength > maxInput || data.content.byteLength !== candidate.data.change.payload?.plainBytes ||
      sha256(data.content) !== candidate.tip.semanticHash) {
      return false;
    }
    let snapshot: PortableChatSnapshot;
    try {
      snapshot = parsePortableChatSnapshot(data.content);
    } catch {
      return false;
    }
    if (`chat/${snapshot.composerId}` !== conflict.resourceId || !isPortableChatCoreUsable(snapshot, maxInput) ||
      (candidate.data.change.metadata?.chatResolutionOrigin !== undefined &&
        candidate.data.change.metadata.chatResolutionCoreHash !== portableChatCoreHash(snapshot))) {
      return false;
    }
    if (snapshot.schemaVersion === 2) {
      const closure = await verifyPortableChatContinuationClosure(snapshot);
      if (closure.status === "invalid" || closure.status === "unknown") {
        return false;
      }
    }
    candidate.content = data.content;
    candidate.snapshot = snapshot;
    return true;
  };
  const chunkedSources = candidates.filter(candidate => candidate.data.change.metadata?.chatSnapshotSchemaVersion === 3);
  if (chunkedSources.length > 0) {
    if (!options.offline) {
      options.onWarning?.(`Chat ${conflict.resourceId} requires offline chunk validation to preserve its latest core and continuation.`);
      return null;
    }
    if (!(await load(latest))) return null;
    return prepareMixedChunkedResolution(repository, conflict.resourceId, tips, latest, chunkedSources, options);
  }
  if (canAttemptMerge) {
    let loaded = true;
    for (const candidate of candidates) {
      if (!(await load(candidate))) {
        loaded = false;
      }
    }
    let base: Buffer | null = null;
    if (loaded && conflict.baseVersionId !== null) {
      const data = await repository.tryReadVersion(conflict.baseVersionId).catch(() => null);
      if (data?.content === null || data?.content === undefined ||
        data.content.byteLength !== baseBytes || sha256(data.content) !== baseData?.change.semanticHash) {
        loaded = false;
      } else {
        base = data.content;
      }
    }
    if (loaded) {
      let content: Buffer | undefined = latest.content;
      let inherited = latest.tip.metadata;
      for (const candidate of candidates.slice(1)) {
        if (content === undefined) {
          break;
        }
        const result = options.offline
          ? mergeOfflineChatSnapshotBuffers(base, [content, candidate.content!])
          : mergeChatSnapshotBuffers(base, [content, candidate.content!], maxInput);
        content = result.content;
        if (result.winner === 1) {
          inherited = candidate.tip.metadata;
        }
      }
      if (content !== undefined && content.byteLength <= maxInput) {
        const snapshot = parsePortableChatSnapshot(content);
        const exact = candidates.find(candidate => candidate.content!.equals(content));
        const keepsContract = exact !== undefined || candidates.every(candidate =>
          effectiveSyncOrigin(candidate.tip.metadata) !== "agent-kv-enrichment" ||
          candidate.tip.metadata?.agentKvEnrichmentAppliesCore === true);
        const closure = snapshot.schemaVersion === 2 ? await verifyPortableChatContinuationClosure(snapshot) : null;
        const complete = snapshot.schemaVersion === 2 && snapshot.agentKv.missingIds.length === 0 &&
          closure?.status === "complete";
        const preservesLatestCore = exact !== undefined && snapshot.schemaVersion === 2 &&
          (closure?.status === "complete" || closure?.status === "incomplete") &&
          latest.snapshot !== undefined && portableChatCoreHash(snapshot) === portableChatCoreHash(latest.snapshot);
        if (keepsContract && (complete || preservesLatestCore) && isPortableChatCoreUsable(snapshot, maxInput)) {
          return resolutionSnapshot(conflict.resourceId, tips, content, snapshot,
            exact?.tip.metadata ?? inherited, exact?.origin ?? latest.origin, "merged", exact !== undefined);
        }
      }
    }
  }
  if (!(await load(latest))) {
    options.onWarning?.(`Chat ${conflict.resourceId} could not validate its latest version; the original forks remain available.`);
    return null;
  }
  if (canAttemptMerge && (effectiveSyncOrigin(latest.tip.metadata) !== "agent-kv-enrichment" ||
    latest.tip.metadata?.agentKvEnrichmentAppliesCore === true)) {
    const sources = candidates.flatMap(candidate => candidate.snapshot === undefined ? [] : [candidate.snapshot]);
    const content = buildChatContinuationCandidate(latest.snapshot!, sources, maxInput);
    if (content !== null) {
      const snapshot = parsePortableChatSnapshot(content);
      if (snapshot.schemaVersion === 2 && snapshot.agentKv.missingIds.length === 0 &&
        portableChatCoreHash(snapshot) === portableChatCoreHash(latest.snapshot!) &&
        (await verifyPortableChatContinuationClosure(snapshot)).status === "complete") {
        return resolutionSnapshot(conflict.resourceId, tips, content, snapshot,
          latest.tip.metadata, latest.origin, "latest", content.equals(latest.content!));
      }
    }
  }
  return resolutionSnapshot(conflict.resourceId, tips, latest.content!, latest.snapshot!,
    latest.tip.metadata, latest.origin, "latest", true);
}

export async function prepareHistoricalChunkedContinuationRecovery(
  repository: SyncRepository, resourceId: string, tip: ResourceTip, options: ResolutionOptions,
): Promise<ResourceSnapshot | null> {
  if (!options.offline || effectiveSyncOrigin(tip.metadata) !== "auto-merge" ||
      tip.metadata?.chatResolutionStrategy !== "latest" || tip.metadata.chatSnapshotSchemaVersion === 3 ||
      !options.tipsAllowed([tip])) return null;
  if (!declaredInputsFit([tip.payload?.plainBytes], repository.maxPayloadBytes, MAX_HELPER_SINGLE_CHAT_BYTES)) return null;
  const data = await repository.tryReadVersion(tip.versionId);
  if (data?.content === null || data?.content === undefined || data.change.resourceId !== resourceId ||
      data.change.kind !== "chat" || data.change.operation !== "put" ||
      data.content.byteLength > Math.min(repository.maxPayloadBytes, MAX_HELPER_SINGLE_CHAT_BYTES) ||
      data.content.byteLength !== tip.payload?.plainBytes || sha256(data.content) !== tip.semanticHash) return null;
  const snapshot = parsePortableChatSnapshot(data.content);
  if (`chat/${snapshot.composerId}` !== resourceId || !isPortableChatCoreUsable(snapshot, repository.maxPayloadBytes)) return null;
  if (snapshot.schemaVersion === 2) {
    const closure = await verifyPortableChatContinuationClosure(snapshot);
    if (closure.status === "complete" || closure.status === "invalid" || closure.status === "unknown") return null;
  }
  const origin = await readOriginalChatOrdering(resourceId, tip, version => repository.tryReadVersionMetadata(version));
  if (origin === null) return null;
  const pending = [...data.change.parents];
  const visited = new Set<string>([tip.versionId]);
  const sources: Candidate[] = [];
  while (pending.length > 0 && visited.size < MAX_ORIGIN_VERSIONS && sources.length < MAX_RESOLUTION_SOURCES) {
    const version = pending.shift()!;
    if (visited.has(version)) continue;
    visited.add(version);
    const parent = await repository.tryReadVersionMetadata(version);
    if (parent === null || parent.ordering?.versionId !== version || parent.change.resourceId !== resourceId ||
        parent.change.kind !== "chat" || parent.change.operation !== "put") continue;
    const sourceTip: ResourceTip = { ...parent.change, ...parent.ordering, kind: "chat",
      changeIndex: Number(version.slice(version.lastIndexOf("#") + 1)),
      ...(parent.producer === undefined ? {} : { producer: parent.producer }) };
    if (parent.change.metadata?.chatSnapshotSchemaVersion === 3 && options.tipsAllowed([sourceTip])) {
      sources.push({ tip: sourceTip, data: parent, origin: parent.ordering });
    }
    pending.push(...parent.change.parents.filter(id => !visited.has(id)));
  }
  if (sources.length === 0) return null;
  return prepareMixedChunkedResolution(repository, resourceId, [tip],
    { tip, data, origin, snapshot, content: data.content }, sources, options);
}

async function prepareMixedChunkedResolution(
  repository: SyncRepository, resourceId: string, tips: ResourceTip[], latest: Candidate,
  sources: Candidate[], options: ResolutionOptions,
): Promise<ResourceSnapshot | null> {
  if (sources.length > MAX_RESOLUTION_SOURCES || latest.snapshot === undefined) return null;
  const observerFor = (candidate: Candidate) => {
    const producer = effectiveVersionProducer(candidate.data.change.metadata, candidate.data.producer);
    if (options.target !== undefined && producer === undefined) throw new Error("Chat has no authenticated source producer.");
    return options.target !== undefined && requiresCrossVersionInspection(producer, options.target)
      ? chatCompatibilityFieldObserver(producer!, options.target) : undefined;
  };
  const store = {
    maxPayloadBytes: repository.maxPayloadBytes,
    writeChatChunk: async (content: Buffer) => { await options.beforeChunk?.(); return repository.writeChatChunk(content); },
    readObject: async (reference: Parameters<SyncRepository["readObject"]>[0]) => {
      await options.beforeChunk?.(); return repository.readObject(reference);
    },
  };
  const failures: string[] = [];
  const rememberFailure = (error: unknown) => failures.push(`Chat ${resourceId} could not preserve a chunked continuation: ${error instanceof Error ? error.message : String(error)}; its original versions remain available.`);
  const orderedSources = [...new Map(sources.map(source => [source.tip.versionId, source])).values()]
    .sort((left, right) => compareOrdering(left.origin, right.origin) || compareTips(left.tip, right.tip));
  let remainingSourceBytes = CHUNKED_CHAT_MAX_BYTES;
  let combined: StagedChunkedChat | undefined;
  let combinedRows = 0;
  try {
    for (const source of orderedSources) {
      let staged: StagedChunkedChat | undefined;
      try {
        if (!declaredInputsFit([source.data.change.payload?.plainBytes], repository.maxPayloadBytes, MAX_HELPER_SINGLE_CHAT_BYTES)) {
          throw new Error("Chat source manifest exceeds its bounded work limit.");
        }
        const data = await repository.tryReadVersion(source.tip.versionId);
        if (data?.content === null || data?.content === undefined || sha256(data.content) !== source.tip.semanticHash ||
            data.content.byteLength !== source.data.change.payload?.plainBytes) throw new Error("Chat source authentication failed.");
        const manifest = parseChunkedChat(data.content);
        const sourceBytes = manifest.parts.reduce((sum, part) => sum + part.payload.plainBytes, 0);
        if (sourceBytes > remainingSourceBytes) throw new Error("Chat continuation sources exceed the aggregate work limit.");
        remainingSourceBytes -= sourceBytes;
        if (`chat/${manifest.composerId}` !== resourceId) throw new Error("Chat source has a different composer.");
        assertChunkedChatMetadata(manifest, source.data.change.metadata);
        const sourceObserver = observerFor(source);
        staged = await stageChunkedChat(store, manifest, sourceObserver?.onField);
        if (sourceObserver?.reason()) throw new Error(sourceObserver.reason()!);
        if (combined === undefined) {
          combined = staged; staged = undefined;
          combinedRows = manifest.agentKvBlobCount;
          continue;
        }
        const insert = combined.database.prepare("INSERT OR IGNORE INTO kv(key,value,valueType,kind) VALUES(?,?,?,'agent-kv')");
        combined.database.exec("BEGIN");
        let nextRows = combinedRows;
        try {
          let copied = 0;
          for (const row of staged.database.prepare("SELECT key,value,valueType FROM kv WHERE kind='agent-kv' ORDER BY key").iterate()) {
            nextRows += Number(insert.run(row.key!, row.value!, row.valueType!).changes);
            if (nextRows > CHUNKED_CHAT_MAX_ROWS) throw new Error("Chat continuation union exceeds its bounded row limit.");
            if (++copied % 128 === 0) await options.beforeChunk?.();
          }
          combined.database.exec("COMMIT");
          combinedRows = nextRows;
        } catch (error) { combined.database.exec("ROLLBACK"); throw error; }
      } catch (error) { rememberFailure(error); }
      finally { await staged?.dispose(); }
    }
    if (combined !== undefined) {
      const snapshot = latest.snapshot;
      const insert = combined.database.prepare("INSERT OR REPLACE INTO kv(key,value,valueType,kind) VALUES(?,?,?,?)");
      combined.database.exec("BEGIN; DELETE FROM kv WHERE kind='core'");
      for (const row of [snapshot.composerData, ...snapshot.bubbles]) {
        insert.run(row.key, Buffer.from(row.valueBase64, "base64"), row.valueType ?? "text", "core");
      }
      if (snapshot.schemaVersion === 2) for (const row of snapshot.agentKv.blobs) {
        insert.run(row.key, Buffer.from(row.valueBase64, "base64"), row.valueType ?? "text", "agent-kv");
      }
      combined.database.exec("COMMIT; CREATE TEMP VIEW cursorDiskKV AS SELECT key, CASE WHEN valueType='text' THEN CAST(value AS TEXT) WHEN valueType='null' THEN NULL ELSE value END AS value FROM kv");
      const latestObserver = observerFor(latest);
      const complete = await captureChunkedChat(combined.database, snapshot.header, store, latestObserver?.onField);
      if (!complete.continuationComplete || complete.agentKvMissingCount !== 0 || latestObserver?.reason() ||
          complete.chatCoreHash !== portableChatCoreHash(snapshot)) throw new Error("Latest chat continuation could not be verified.");
      const content = canonicalBytes(complete);
      return exactResolutionSnapshot(resourceId, tips, content,
        { ...chatMetadataForExactSnapshot(latest.tip.metadata, snapshot), ...chunkedChatMetadata(complete) },
        complete.chatCoreHash, latest.tip.metadata, latest.origin, "latest", false);
    }
  } catch (error) { rememberFailure(error); }
  finally { await combined?.dispose(); }
  for (const warning of new Set(failures)) options.onWarning?.(warning);
  return null;
}

function resolutionSnapshot(
  resourceId: string,
  tips: ResourceTip[],
  content: Buffer,
  snapshot: PortableChatSnapshot,
  inherited: Record<string, JsonValue> | undefined,
  origin: ResourceVersionOrdering,
  strategy: "merged" | "latest",
  exact: boolean,
): ResourceSnapshot {
  return exactResolutionSnapshot(resourceId, tips, content, chatMetadataForExactSnapshot(inherited, snapshot),
    portableChatCoreHash(snapshot), inherited, origin, strategy, exact);
}

async function prepareChunkedResolution(
  repository: SyncRepository,
  resourceId: string,
  tips: ResourceTip[],
  latest: Candidate,
  maxInput: number,
  options: ResolutionOptions,
): Promise<ResourceSnapshot | null> {
  if (!declaredInputsFit([latest.data.change.payload?.plainBytes], maxInput, maxInput)) {
    return null;
  }
  try {
    const data = await repository.tryReadVersion(latest.tip.versionId);
    if (data?.content === null || data?.content === undefined || data.content.byteLength > maxInput ||
      data.content.byteLength !== latest.data.change.payload?.plainBytes || sha256(data.content) !== latest.tip.semanticHash) {
      throw new Error("Chat manifest does not match its authenticated version.");
    }
    const manifest = parseChunkedChat(data.content);
    if (`chat/${manifest.composerId}` !== resourceId ||
      (latest.data.change.metadata?.chatResolutionOrigin !== undefined &&
        latest.data.change.metadata.chatResolutionCoreHash !== manifest.chatCoreHash)) {
      throw new Error("Chat manifest does not match its composer or original core.");
    }
    assertChunkedChatMetadata(manifest, latest.data.change.metadata);
    const producer = effectiveVersionProducer(latest.data.change.metadata, latest.data.producer);
    if (options.target !== undefined && producer === undefined) {
      throw new Error("Chunked chat has no authenticated source producer.");
    }
    const observer = options.target !== undefined && requiresCrossVersionInspection(producer, options.target)
      ? chatCompatibilityFieldObserver(producer!, options.target) : undefined;
    const staged = await stageChunkedChat({
      maxPayloadBytes: repository.maxPayloadBytes,
      writeChatChunk: content => repository.writeChatChunk(content),
      readObject: async reference => {
        await options.beforeChunk?.();
        return repository.readObject(reference);
      },
    }, manifest, observer?.onField);
    try {
      const reason = observer?.reason();
      if (reason !== null && reason !== undefined) {
        throw new Error(reason);
      }
    } finally {
      await staged.dispose();
    }
    const metadata = { ...latest.data.change.metadata, ...chunkedChatMetadata(manifest) };
    delete metadata.title;
    const title = chatHeaderTitle(manifest.header.value);
    if (title !== null) metadata.title = title;
    return exactResolutionSnapshot(resourceId, tips, data.content, metadata, manifest.chatCoreHash,
      latest.data.change.metadata, latest.origin, "latest", true);
  } catch (error) {
    options.onWarning?.(`Chat ${resourceId} could not validate its latest chunked version: ${error instanceof Error ? error.message : String(error)}; the original forks remain available.`);
    return null;
  }
}

function exactResolutionSnapshot(
  resourceId: string,
  tips: ResourceTip[],
  content: Buffer,
  metadata: Record<string, JsonValue>,
  coreHash: string,
  inherited: Record<string, JsonValue> | undefined,
  origin: ResourceVersionOrdering,
  strategy: "merged" | "latest",
  exact: boolean,
): ResourceSnapshot {
  const preserveRecipe = exact && effectiveSyncOrigin(inherited) === "agent-kv-enrichment";
  for (const key of ["checkpointedSyncOrigin", "checkpointedVersionId", "checkpointedProducer", "checkpointedSourceDeviceId"]) {
    delete metadata[key];
  }
  return {
    resourceId, kind: "chat", content, semanticHash: sha256(content),
    parents: tips.map(tip => tip.versionId).sort(),
    metadata: {
      ...metadata,
      syncOrigin: preserveRecipe ? "agent-kv-enrichment" : "auto-merge",
      chatResolutionStrategy: strategy,
      chatResolutionOrigin: { ...origin },
      chatResolutionCoreHash: coreHash,
    },
  };
}

export function chatMetadataForExactSnapshot(
  inherited: Record<string, JsonValue> | undefined,
  snapshot: PortableChatSnapshot,
): Record<string, JsonValue> {
  const metadata = { ...inherited };
  for (const key of ["composerId", "workspaceId", "lastUpdatedAt", "bubbleCount", "title",
    "chatCoreHash", "chatSnapshotSchemaVersion", "agentKvBlobCount", "agentKvReferencedCount", "agentKvMissingCount"]) {
    delete metadata[key];
  }
  Object.assign(metadata, {
    composerId: snapshot.composerId, workspaceId: snapshot.header.workspaceId,
    lastUpdatedAt: snapshot.header.lastUpdatedAt, bubbleCount: snapshot.bubbles.length,
    chatCoreHash: portableChatCoreHash(snapshot), chatSnapshotSchemaVersion: snapshot.schemaVersion,
  });
  if (snapshot.schemaVersion === 2) {
    Object.assign(metadata, { agentKvBlobCount: snapshot.agentKv.blobs.length,
      agentKvReferencedCount: snapshot.agentKv.referencedIds.length, agentKvMissingCount: snapshot.agentKv.missingIds.length });
  }
  const title = chatHeaderTitle(snapshot.header.value);
  if (title !== null) {
    metadata.title = title;
  }
  return metadata;
}

function declaredInputsFit(sizes: readonly (number | undefined)[], single: number, aggregate: number): boolean {
  let remaining = aggregate;
  for (const size of sizes) {
    if (size === undefined || !Number.isSafeInteger(size) || size < 0 || size > single || size > remaining) {
      return false;
    }
    remaining -= size;
  }
  return true;
}

function supportsResolution(metadata: Record<string, JsonValue> | undefined): boolean {
  const origin = effectiveSyncOrigin(metadata);
  return origin === undefined || origin === "auto-merge" || origin === "conflict-resolution" ||
    origin === "agent-kv-enrichment" || origin === "agent-kv-recapture" || origin === "checkpoint-marker";
}

function orderingOfTip(tip: ResourceTip): ResourceVersionOrdering {
  return { versionId: tip.versionId, eventHash: tip.eventHash, lamport: tip.lamport, deviceId: tip.deviceId,
    ...(tip.createdAt === undefined ? {} : { createdAt: tip.createdAt }) };
}

export async function readOriginalChatOrdering(
  resourceId: string,
  tip: ResourceTip,
  read: (version: string) => Promise<ResourceVersionMetadata | null>,
): Promise<ResourceVersionOrdering | null> {
  const metadata = new Map<string, ResourceVersionMetadata | null>();
  const boundedRead = async (version: string): Promise<ResourceVersionMetadata | null> => {
    if (!metadata.has(version)) {
      if (metadata.size >= MAX_ORIGIN_VERSIONS) {
        return null;
      }
      metadata.set(version, await read(version));
    }
    return metadata.get(version) ?? null;
  };
  const data = await boundedRead(tip.versionId);
  if (data === null || data.change.resourceId !== resourceId || data.change.kind !== "chat" ||
    data.change.operation !== "put" || data.change.semanticHash !== tip.semanticHash) {
    return null;
  }
  return originalOrdering(data, orderingOfTip(tip), resourceId, boundedRead, new Set(), new Map());
}

export function hasIndependentChatOrdering(tip: ResourceTip, coreHash: string): boolean {
  const stored = parseOrdering(tip.metadata?.chatResolutionOrigin);
  if (stored !== null) {
    return stored.lamport <= tip.lamport && tip.metadata?.chatResolutionCoreHash === coreHash;
  }
  if (tip.metadata?.chatResolutionOrigin !== undefined || tip.metadata?.syncOrigin === "checkpoint-marker") {
    return false;
  }
  const origin = effectiveSyncOrigin(tip.metadata);
  return origin !== "agent-kv-enrichment" && origin !== "auto-merge";
}

function compareOrdering(left: ResourceVersionOrdering, right: ResourceVersionOrdering): number {
  return right.lamport - left.lamport || compareCodeUnits(right.deviceId, left.deviceId) ||
    compareCodeUnits(right.eventHash, left.eventHash) || compareCodeUnits(right.versionId, left.versionId);
}

async function originalOrdering(
  data: ResourceVersionMetadata,
  own: ResourceVersionOrdering,
  resourceId: string,
  read: (version: string) => Promise<ResourceVersionMetadata | null>,
  visiting: Set<string>,
  memo: Map<string, ResourceVersionOrdering | null>,
): Promise<ResourceVersionOrdering | null> {
  if (memo.has(own.versionId)) {
    return memo.get(own.versionId) ?? null;
  }
  if (visiting.has(own.versionId)) {
    return null;
  }
  const stored = parseOrdering(data.change.metadata?.chatResolutionOrigin);
  if (stored !== null && stored.lamport <= own.lamport &&
    typeof data.change.metadata?.chatResolutionCoreHash === "string") {
    memo.set(own.versionId, stored);
    return stored;
  }
  if (data.change.metadata?.chatResolutionOrigin !== undefined) {
    return null;
  }
  const origin = effectiveSyncOrigin(data.change.metadata);
  const marker = data.change.metadata?.syncOrigin === "checkpoint-marker";
  if (!marker && origin !== "agent-kv-enrichment" && origin !== "auto-merge") {
    const result = data.ordering ?? own;
    memo.set(own.versionId, result);
    return result;
  }
  visiting.add(own.versionId);
  const enriched = data.change.metadata?.enrichedFromVersionId;
  const checkpointed = data.change.metadata?.checkpointedVersionId;
  const parents = marker
    ? typeof checkpointed === "string" ? [checkpointed] : []
    : origin === "agent-kv-enrichment" && typeof enriched === "string"
      ? [enriched] : data.change.parents;
  const originals: ResourceVersionOrdering[] = [];
  const parentData: ResourceVersionMetadata[] = [];
  for (const version of parents) {
    const parent = await read(version);
    if (parent === null || parent.change.resourceId !== resourceId || parent.change.kind !== "chat" ||
      parent.ordering === undefined) {
      return null;
    }
    parentData.push(parent);
  }
  const exactParents = origin === "auto-merge" && !marker
    ? parentData.filter(parent => parent.change.semanticHash === data.change.semanticHash)
    : [];
  const coreHash = data.change.metadata?.chatCoreHash;
  const coreParents = origin === "auto-merge" && !marker && typeof coreHash === "string" && /^[a-f0-9]{64}$/.test(coreHash)
    ? parentData.filter(parent => parent.change.metadata?.chatCoreHash === coreHash ||
      (parent.change.metadata?.chatSnapshotSchemaVersion === 1 && parent.change.semanticHash === coreHash))
    : [];
  const contributors = exactParents.length > 0 ? exactParents : coreParents.length > 0 ? coreParents : parentData;
  for (const parent of contributors) {
    const result = await originalOrdering(parent, parent.ordering!, resourceId, read, visiting, memo);
    if (result === null) {
      return null;
    }
    originals.push(result);
  }
  visiting.delete(own.versionId);
  const result = originals.sort(compareOrdering)[0] ?? null;
  memo.set(own.versionId, result);
  return result;
}

function parseOrdering(value: JsonValue | undefined): ResourceVersionOrdering | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const { versionId, eventHash, deviceId, lamport, createdAt } = value;
  if (typeof versionId !== "string" || !/^[a-f0-9]{64}#\d+$/.test(versionId) ||
    typeof eventHash !== "string" || !versionId.startsWith(`${eventHash}#`) ||
    typeof deviceId !== "string" || deviceId.length === 0 ||
    typeof lamport !== "number" || !Number.isSafeInteger(lamport) || lamport < 1 ||
    (createdAt !== undefined && (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))))) {
    return null;
  }
  return { versionId, eventHash, deviceId, lamport, ...(createdAt === undefined ? {} : { createdAt }) };
}
