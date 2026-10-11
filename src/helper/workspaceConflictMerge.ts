import { CHAT_AUTO_MERGE_MAX_WORK_BYTES } from "../chat/chatMerge";
import { MAX_PARENTS_PER_CHANGE } from "../constants";
import { sha256 } from "../protocol/canonical";
import { createJsonStructureBudget } from "../protocol/jsonStructure";
import { compareTips } from "../protocol/reconciler";
import type { ResourceVersionMetadata, SyncRepository } from "../protocol/repository";
import { filterPortableWorkspaceRows } from "../resources/workspaceStatePolicy";
import { effectiveSyncOrigin } from "../sync/versionPolicy";
import type { ResourceSnapshot, ResourceTip, SyncConflict } from "../types";
import {
  mergeWorkspaceDatabaseSnapshots,
  parseWorkspaceDatabaseSnapshot,
  serializeWorkspaceDatabaseSnapshot,
  unionWorkspaceDatabaseSnapshots,
  WORKSPACE_DATABASE_MAX_ROWS,
  type WorkspaceDatabaseSnapshot,
} from "./workspaceDatabaseMerge";

export interface WorkspaceConflictResolutionOptions {
  tips?: readonly ResourceTip[];
  tipsAllowed?: (tips: ResourceTip[]) => boolean;
  onWarning?: (warning: string) => void;
}

export function workspaceConflictResolutionIsCurrent(
  repository: SyncRepository,
  snapshot: ResourceSnapshot,
  tipsAllowed: (tips: ResourceTip[]) => boolean = () => true,
): boolean {
  const tips = repository.state.tips[snapshot.resourceId] ?? [];
  const parents = new Set(snapshot.parents);
  return parents.size >= 2 && parents.size === snapshot.parents?.length &&
    tips.length === parents.size && tips.every(tip => parents.has(tip.versionId)) &&
    tipsAllowed(tips);
}

export async function prepareWorkspaceConflictResolution(
  repository: SyncRepository,
  conflict: SyncConflict,
  options: WorkspaceConflictResolutionOptions = {},
): Promise<ResourceSnapshot | null> {
  const tipsAllowed = options.tipsAllowed ?? (() => true);
  const onWarning = options.onWarning ?? (() => {});
  const tips = [...(options.tips ?? repository.state.tips[conflict.resourceId] ?? [])];
  if (conflict.kind !== "workspace-storage" || conflict.resolvedAt !== undefined ||
    tips.length < 2 || tips.length > MAX_PARENTS_PER_CHANGE ||
    new Set(tips.map(tip => tip.versionId)).size !== tips.length ||
    tips.some(tip => tip.kind !== conflict.kind || tip.operation !== "put") || !tipsAllowed(tips)) {
    return null;
  }
  const relativePath = databaseRelativePath(conflict.resourceId);
  if (relativePath === null) {
    return null;
  }
  const budget = Math.min(repository.maxPayloadBytes, CHAT_AUTO_MERGE_MAX_WORK_BYTES);
  const deferred = (): null => {
    onWarning(`The automatic merge of ${conflict.resourceId} exceeded the bounded ${(budget / 1024 / 1024).toFixed(1)} MiB interactive merge budget (or lacked a trustworthy declared payload size), so no over-budget result was published.`);
    return null;
  };
  try {
    if (!declaredBytesFit(tips, budget)) {
      return deferred();
    }
    const authenticatedTips: ResourceTip[] = [];
    for (const tip of tips) {
      const metadata = await repository.tryReadVersionMetadata(tip.versionId);
      if (metadata === null || metadata.ordering === undefined || !validWorkspaceMetadata(metadata, conflict.resourceId, relativePath) ||
        metadata.change.semanticHash !== tip.semanticHash || metadata.ordering.eventHash !== tip.eventHash ||
        metadata.ordering.lamport !== tip.lamport || metadata.ordering.deviceId !== tip.deviceId ||
        !samePayload(metadata.change.payload, tip.payload)) {
        onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because an authenticated source did not match its recorded tip.`);
        return null;
      }
      const authenticatedTip: ResourceTip = { ...tip, ...metadata.ordering, metadata: metadata.change.metadata!,
        payload: metadata.change.payload!, parents: metadata.change.parents };
      if (metadata.producer === undefined) {
        delete authenticatedTip.producer;
      } else {
        authenticatedTip.producer = metadata.producer;
      }
      authenticatedTips.push(authenticatedTip);
    }
    if (!tipsAllowed(authenticatedTips)) {
      return null;
    }
    const baseMetadata = conflict.baseVersionId === null ? null :
      await repository.tryReadVersionMetadata(conflict.baseVersionId);
    if (conflict.baseVersionId !== null &&
      (baseMetadata === null || !validWorkspaceMetadata(baseMetadata, conflict.resourceId, relativePath))) {
      onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because its authenticated base was unavailable or incompatible.`);
      return null;
    }
    const ordered = authenticatedTips.sort(compareTips).reverse();
    let trivialSurvivor: ResourceTip | undefined;
    if (baseMetadata !== null) {
      const unchanged = ordered.filter(tip => tip.semanticHash === baseMetadata.change.semanticHash);
      const changed = ordered.filter(tip => tip.semanticHash !== baseMetadata.change.semanticHash);
      if (unchanged.length > 0 && new Set(changed.map(tip => tip.semanticHash)).size === 1 &&
        changed.some(tip => {
          const origin = effectiveSyncOrigin(tip.metadata);
          return tip.metadata?.syncOrigin === "checkpoint-marker" || origin === "automatic-chat-repair" ||
            origin === "agent-kv-enrichment" || origin === "version-restore";
        })) {
        return null;
      }
      if (ordered.length === 2 && unchanged.length === 1) {
        trivialSurvivor = changed[0];
      }
    }
    const sources = new Map<string, { versionId: string; metadata: ResourceVersionMetadata }>();
    if (baseMetadata !== null && conflict.baseVersionId !== null) {
      sources.set(baseMetadata.change.semanticHash, { versionId: conflict.baseVersionId, metadata: baseMetadata });
    }
    for (const tip of ordered) {
      sources.set(tip.semanticHash, { versionId: tip.versionId, metadata: {
        change: { resourceId: conflict.resourceId, kind: tip.kind, operation: tip.operation,
          parents: tip.parents, semanticHash: tip.semanticHash, payload: tip.payload!, metadata: tip.metadata! },
        ordering: { versionId: tip.versionId, eventHash: tip.eventHash, lamport: tip.lamport, deviceId: tip.deviceId },
        ...(tip.producer === undefined ? {} : { producer: tip.producer }),
      } });
    }
    if (!declaredBytesFit([...sources.values()].map(source => source.metadata.change), budget)) {
      return deferred();
    }
    const limits = { maxPlainBytes: budget, maxRows: WORKSPACE_DATABASE_MAX_ROWS };
    const structure = createJsonStructureBudget();
    const snapshots = new Map<string, WorkspaceDatabaseSnapshot>();
    let trivialContent: Buffer | undefined;
    let remainingRows = 3 * WORKSPACE_DATABASE_MAX_ROWS;
    for (const [hash, source] of sources) {
      const data = await repository.tryReadVersion(source.versionId);
      if (data === null || data.content === null ||
        !validWorkspaceMetadata(data, conflict.resourceId, relativePath) ||
        data.change.semanticHash !== hash || !samePayload(data.change.payload, source.metadata.change.payload) ||
        sha256(data.content) !== hash) {
        onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because a source payload failed integrity validation.`);
        return null;
      }
      if (!structure.consume(data.content)) {
        return deferred();
      }
      const parsed = parseWorkspaceDatabaseSnapshot(data.content, limits);
      if (parsed.workspaceId !== relativePath.split("/")[0]) {
        onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because a source belonged to another workspace.`);
        return null;
      }
      remainingRows -= parsed.tables.reduce((count, table) => count + table.rows.length, 0);
      if (remainingRows < 0) {
        return deferred();
      }
      snapshots.set(hash, parsed);
      if (trivialSurvivor?.semanticHash === hash) {
        trivialContent = data.content;
      }
    }
    const originalSnapshots = ordered.map(tip => snapshots.get(tip.semanticHash)!);
    let merged = originalSnapshots[0]!;
    if (trivialSurvivor !== undefined) {
      merged = snapshots.get(trivialSurvivor.semanticHash)!;
    } else if (baseMetadata === null) {
      for (const newer of originalSnapshots.slice(1)) {
        // The original newer contract must supply missing-column fallback;
        // an accumulated union can have synthesized explicit NULL values.
        merged = unionWorkspaceDatabaseSnapshots(newer, merged, limits);
      }
    } else {
      const base = snapshots.get(baseMetadata.change.semanticHash)!;
      if (ordered.length > 2 && !sameContracts([base, ...originalSnapshots])) {
        onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because a based multi-tip merge spans different table or column contracts.`);
        return null;
      }
      const portableBase = filterPortableWorkspaceRows(base);
      merged = filterPortableWorkspaceRows(originalSnapshots[0]!);
      for (const next of originalSnapshots.slice(1)) {
        const result = mergeWorkspaceDatabaseSnapshots(portableBase, merged, filterPortableWorkspaceRows(next), limits);
        if (result.status !== "merged" || result.snapshot === undefined) {
          return null;
        }
        merged = result.snapshot;
      }
    }
    const content = trivialContent ?? serializeWorkspaceDatabaseSnapshot(merged, limits);
    const metadataSource = trivialSurvivor ?? ordered.at(-1)!;
    const snapshot: ResourceSnapshot = {
      resourceId: conflict.resourceId, kind: "workspace-storage", content,
      semanticHash: sha256(content), parents: ordered.map(tip => tip.versionId),
      metadata: { ...metadataSource.metadata, syncOrigin: "auto-merge", plainBytes: content.byteLength },
    };
    return workspaceConflictResolutionIsCurrent(repository, snapshot, tipsAllowed) ? snapshot : null;
  } catch (error) {
    if (error instanceof Error && (error.message.includes("exceeds the row limit") ||
      error.message.includes("exceeds the payload limit") || error.message.includes("exceeds configured limits"))) {
      return deferred();
    }
    onWarning(`The automatic workspace merge of ${conflict.resourceId} was deferred because an authenticated source could not be safely read or parsed.`);
    return null;
  }
}

function databaseRelativePath(resourceId: string): string | null {
  if (!resourceId.startsWith("workspace-storage/")) {
    return null;
  }
  try {
    const path = decodeURIComponent(resourceId.slice("workspace-storage/".length));
    return /^[^/\\]+\/state\.vscdb$/i.test(path) && ![".", ".."].includes(path.split("/")[0]!) &&
      resourceId === `workspace-storage/${encodeURIComponent(path)}` ? path : null;
  } catch {
    return null;
  }
}

function validWorkspaceMetadata(data: ResourceVersionMetadata, resourceId: string, path: string): boolean {
  return data.change.resourceId === resourceId && data.change.kind === "workspace-storage" &&
    data.change.operation === "put" && data.change.payload !== undefined &&
    data.change.metadata?.relativePath === path &&
    (data.change.metadata.workspaceId === undefined || data.change.metadata.workspaceId === path.split("/")[0]);
}

function samePayload(left: ResourceTip["payload"], right: ResourceTip["payload"]): boolean {
  return left !== undefined && right !== undefined && left.deviceId === right.deviceId &&
    left.objectId === right.objectId && left.plainBytes === right.plainBytes && left.compressedBytes === right.compressedBytes;
}

function declaredBytesFit(
  tips: readonly Pick<ResourceTip, "semanticHash" | "payload">[], budget: number,
): boolean {
  let remaining = budget;
  const seen = new Set<string>();
  for (const tip of tips) {
    const bytes = tip.payload?.plainBytes;
    if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0) {
      return false;
    }
    if (!seen.has(tip.semanticHash)) {
      if (bytes > remaining) {
        return false;
      }
      remaining -= bytes;
      seen.add(tip.semanticHash);
    }
  }
  return true;
}

function sameContracts(snapshots: WorkspaceDatabaseSnapshot[]): boolean {
  const contracts = snapshots.map(snapshot => JSON.stringify(snapshot.tables.map(table => ({
    name: table.name, keyColumn: table.keyColumn, columns: table.columns,
  }))));
  return contracts.every(contract => contract === contracts[0]);
}
