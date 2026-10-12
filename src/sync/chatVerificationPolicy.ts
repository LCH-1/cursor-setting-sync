import { APPLY_FAILURE_BLOCK_PREFIX, RESTART_TO_APPLY_TITLE } from "../constants";
import type { PendingDatabaseChange } from "../types";

export function finalChatScanFailureDetail(resourceId: string): string {
  return `The final local verification for ${resourceId} did not finish within the bounded scan. Retry after the current synchronization completes.`;
}

export function isTransientFinalChatScanBlock(
  pending: Pick<PendingDatabaseChange, "kind" | "resourceId" | "blockedReason">,
): boolean {
  if (pending.kind !== "chat") {
    return false;
  }
  const reason = `${APPLY_FAILURE_BLOCK_PREFIX}: ${finalChatScanFailureDetail(pending.resourceId)}`;
  return pending.blockedReason === reason ||
    pending.blockedReason === `${reason} Run "${RESTART_TO_APPLY_TITLE}" to try it again.`;
}
