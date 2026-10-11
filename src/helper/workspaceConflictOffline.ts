import { compareVersions } from "../platform/compatibility";
import { EventReconciler } from "../protocol/reconciler";
import type { SyncRepository } from "../protocol/repository";
import { createIgnoreMatcher } from "../resources/ignorePatterns";
import { isIgnoredWorkspaceUri } from "../resources/workspaceStorage";
import { isOfflineApplyExcludedIncomingResource } from "../sync/incomingResourcePolicy";
import { absorbedCheckpointManifest, effectiveTipProducer } from "../sync/versionPolicy";
import type { ResourceKind, ResourceTip } from "../types";
import type { HelperRequest } from "./types";
import {
  prepareWorkspaceConflictResolution,
  workspaceConflictResolutionIsCurrent,
} from "./workspaceConflictMerge";

export async function mergeOfflineWorkspaceConflicts(
  repository: SyncRepository,
  request: HelperRequest,
  finalExport: { protectedLocalResourceIds: readonly string[]; incompleteKinds: readonly ResourceKind[] },
  ensureExclusiveAccess: () => Promise<void>,
  heartbeat: () => void,
): Promise<{ published: number; warnings: string[] }> {
  if (!request.syncOptions.syncWorkspaceStorage || finalExport.incompleteKinds.includes("workspace-storage")) {
    return { published: 0, warnings: [] };
  }
  const warnings: string[] = [];
  const protectedResources = new Set(finalExport.protectedLocalResourceIds);
  const ignored = createIgnoreMatcher(request.syncOptions.ignoredWorkspaces ?? []);
  const tipsAllowed = (tips: ResourceTip[]): boolean => tips.every(tip => {
    const producer = effectiveTipProducer(tip);
    return producer !== undefined && !isIgnoredWorkspaceUri(
      typeof tip.metadata?.workspaceUri === "string" ? tip.metadata.workspaceUri : null, ignored,
    ) && ([
      [producer.extensionVersion, request.extensionVersion],
      [producer.cursorVersion, request.expectedCursorVersion],
      [producer.vscodeVersion, request.expectedVscodeVersion],
    ] as const).every(([incoming, local]) => {
      const comparison = compareVersions(incoming, local);
      return comparison !== null && comparison <= 0;
    });
  });
  const checkpoint = await absorbedCheckpointManifest(repository);
  const reconciler = new EventReconciler();
  const reconciled = reconciler.reconcile(
    await repository.listReconciliationEvents(checkpoint), repository.state, checkpoint,
  );
  const publishedIds = new Set<string>();
  for (const conflict of reconciled.conflicts) {
    if (conflict.kind !== "workspace-storage" || conflict.resolvedAt !== undefined || protectedResources.has(conflict.resourceId)) {
      continue;
    }
    await ensureExclusiveAccess();
    const snapshot = await prepareWorkspaceConflictResolution(repository, conflict, {
      tipsAllowed, onWarning: message => warnings.push(message),
    }).catch((error: unknown) => {
      warnings.push(`Offline workspace merge for ${conflict.resourceId} was deferred: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    heartbeat();
    if (snapshot !== null) {
      await ensureExclusiveAccess();
      if (workspaceConflictResolutionIsCurrent(repository, snapshot, tipsAllowed)) {
        try {
          await repository.publish([snapshot], []);
          publishedIds.add(conflict.resourceId);
        } catch (error) {
          warnings.push(`Offline workspace merge for ${conflict.resourceId} could not be published: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (publishedIds.size > 0) {
    const result = reconciler.reconcile(
      await repository.listReconciliationEvents(checkpoint), repository.state, checkpoint,
    );
    const unresolved = new Set(result.conflicts.filter(conflict => conflict.resolvedAt === undefined).map(conflict => conflict.resourceId));
    for (const { resourceId, tip } of result.projections) {
      if (!publishedIds.has(resourceId) || unresolved.has(resourceId)) {
        continue;
      }
      repository.state.pendingDatabaseChanges = repository.state.pendingDatabaseChanges.filter(pending => pending.resourceId !== resourceId);
      if (!isOfflineApplyExcludedIncomingResource(resourceId, tip.kind, tip.metadata)) {
        repository.state.pendingDatabaseChanges.push({ resourceId, kind: tip.kind, eventHash: tip.eventHash, changeIndex: tip.changeIndex });
      }
    }
    await repository.saveState();
    await repository.writeAck();
  }
  return { published: publishedIds.size, warnings };
}
