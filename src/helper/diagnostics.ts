import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError, readFileWithinRoot } from "../platform/files";

type FileState = "present" | "missing" | "unavailable";
type PidState = "present" | "absent" | "unknown";
type HelperMode = "final-export" | "apply-and-restart" | "restore-backup" | "verify-live";
type RecordValue = Record<string, unknown>;

interface ProcessObservation {
  pid: number | null;
  pidState: PidState;
  identityVerified: false;
}

interface LockObservation extends ProcessObservation {
  fileState: FileState;
  createdAt: string | null;
}

interface RequestObservation {
  requestId: string;
  mode: HelperMode;
  createdAt: string;
  extensionVersion: string | null;
  host: ProcessObservation;
  applyOnShutdown: boolean;
  changeCount: number;
}

interface ResultObservation {
  requestId: string;
  mode: HelperMode | null;
  completedAt: string;
  success: boolean;
  interrupted: boolean;
  appliedCount: number;
  warningCount: number | null;
  skippedCount: number;
  superseded: boolean;
  hasError: boolean;
}

export interface OfflineApplyDiagnostics {
  hostPid: number;
  backgroundOwner: boolean;
  fileScanLimited: boolean;
  unreadableFiles: number;
  directoryState: FileState;
  finalizerLock: LockObservation;
  synchronizationLock: LockObservation;
  applyClaimLock: LockObservation;
  handoffLock: LockObservation;
  cancel: {
    fileState: FileState;
    stamp: string | null;
    ownerKind: "restart" | "quit" | null;
    ownerMatchesMarker: boolean | null;
    ownerSource: "current" | "previous" | "unknown";
    owner: ProcessObservation;
  };
  requests: RequestObservation[];
  results: ResultObservation[];
}

const MAX_DIRECTORY_ENTRIES = 2_048;
const MAX_HELPER_FILES = 16;
const MAX_HELPER_FILE_BYTES = 2 * 1024 * 1024;
const MODES = new Set<unknown>(["final-export", "apply-and-restart", "restore-backup", "verify-live"]);
const ID = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const HELPER_FILE = new RegExp(`^helper-(request|result)-(${ID})\\.json$`, "i");

export async function collectOfflineApplyDiagnostics(
  storageRoot: string,
  backgroundOwner: boolean,
): Promise<OfflineApplyDiagnostics> {
  const read = async (name: string, limit = 8_192): Promise<{ state: FileState; bytes: Buffer | null }> => {
    try {
      await lstat(join(storageRoot, name));
      return { state: "present", bytes: await readFileWithinRoot(storageRoot, name, limit) };
    } catch (error) {
      return { state: isMissingPathError(error) ? "missing" : "unavailable", bytes: null };
    }
  };
  const lock = async (name: string): Promise<LockObservation> => {
    const file = await read(name);
    const value = parseRecord(file.bytes);
    const valid = value !== null && validPid(value.pid) && date(value.createdAt) !== null;
    return {
      fileState: file.state === "present" && !valid ? "unavailable" : file.state,
      createdAt: date(value?.createdAt),
      ...observePid(valid ? value.pid : null),
    };
  };
  const [finalizerLock, synchronizationLock, applyClaimLock, handoffLock, marker, ownerFile] = await Promise.all([
    lock("shutdown-finalizer.lock"), lock("sync.lock"), lock("apply-claim.lock"), lock("shutdown-finalizer-handoff.lock"), read("cancel-finalizers"), read("cancel-finalizers-owner"),
  ]);
  const markerStamp = marker.bytes?.toString("utf8").trim().split(/\r?\n/)[0];
  const stamp = date(markerStamp);
  const publishedOwner = parseRecord(ownerFile.bytes);
  const previousOwner = record(publishedOwner?.previousMarkerOwner);
  const usePrevious = stamp !== null && publishedOwner?.stamp !== undefined && publishedOwner.stamp !== markerStamp && previousOwner?.stamp === markerStamp;
  const owner = usePrevious ? previousOwner : publishedOwner;
  const ownerMatchesMarker = owner === null || owner.stamp === undefined || stamp === null
    ? null : owner.stamp === markerStamp;
  const ownerKind = owner?.kind === "restart" || owner?.kind === "quit" ? owner.kind : null;
  const snapshot: OfflineApplyDiagnostics = {
    hostPid: process.pid,
    backgroundOwner,
    directoryState: "present",
    fileScanLimited: false,
    unreadableFiles: 0,
    finalizerLock,
    synchronizationLock,
    applyClaimLock,
    handoffLock,
    cancel: {
      fileState: marker.state === "present" && stamp === null ? "unavailable" : marker.state,
      stamp,
      ownerKind,
      ownerMatchesMarker,
      ownerSource: owner === null ? "unknown" : usePrevious ? "previous" : "current",
      owner: observePid(owner?.pid),
    },
    requests: [],
    results: [],
  };
  const files: Array<{ name: string; type: string; id: string }> = [];
  try {
    let visited = 0;
    for await (const entry of await opendir(storageRoot)) {
      if (visited++ >= MAX_DIRECTORY_ENTRIES) {
        snapshot.fileScanLimited = true;
        break;
      }
      const match = HELPER_FILE.exec(entry.name);
      if (match === null) continue;
      if (!entry.isFile()) {
        snapshot.unreadableFiles += 1;
        continue;
      }
      files.push({ name: entry.name, type: match[1]!.toLowerCase(), id: match[2]!.toLowerCase() });
    }
  } catch (error) {
    snapshot.directoryState = isMissingPathError(error) ? "missing" : "unavailable";
  }
  // A capped sample is explicit; it never claims that an unlisted helper is absent.
  if (files.length > MAX_HELPER_FILES) snapshot.fileScanLimited = true;
  for (const file of files.slice(0, MAX_HELPER_FILES)) {
    const content = await read(file.name, MAX_HELPER_FILE_BYTES);
    const value = parseRecord(content.bytes);
    if (value === null || value.requestId !== file.id) {
      snapshot.unreadableFiles += 1;
      continue;
    }
    if (file.type === "request") {
      const createdAt = date(value.createdAt);
      if (!MODES.has(value.mode) || createdAt === null || !validPid(value.extensionHostPid) || !Array.isArray(value.changes)) {
        snapshot.unreadableFiles += 1;
        continue;
      }
      snapshot.requests.push({
        requestId: file.id,
        mode: value.mode as HelperMode,
        createdAt,
        extensionVersion: typeof value.extensionVersion === "string" && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(value.extensionVersion)
          && value.extensionVersion.length <= 64 ? value.extensionVersion : null,
        host: observePid(value.extensionHostPid),
        applyOnShutdown: record(value.syncOptions)?.applyOnShutdown !== false,
        changeCount: value.changes.length,
      });
    } else {
      const completedAt = date(value.completedAt);
      if (completedAt === null || typeof value.success !== "boolean" || !Array.isArray(value.applied) || !Array.isArray(value.skipped)) {
        snapshot.unreadableFiles += 1;
        continue;
      }
      snapshot.results.push({
        requestId: file.id,
        mode: MODES.has(value.mode) ? value.mode as HelperMode : null,
        completedAt,
        success: value.success,
        interrupted: value.interrupted === true,
        appliedCount: value.applied.length,
        warningCount: Array.isArray(value.warnings) ? value.warnings.length : null,
        skippedCount: value.skipped.length,
        superseded: value.skipped.includes("Final export was superseded."),
        hasError: value.error !== null && value.error !== undefined,
      });
    }
  }
  snapshot.requests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  snapshot.results.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  return snapshot;
}

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
}

function parseRecord(bytes: Buffer | null): RecordValue | null {
  if (bytes === null) return null;
  try { return record(JSON.parse(bytes.toString("utf8"))); } catch { return null; }
}

function date(value: unknown): string | null {
  return typeof value === "string" && value.length <= 32 && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString() : null;
}

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
}

function observePid(value: unknown): ProcessObservation {
  if (!validPid(value)) return { pid: null, pidState: "unknown", identityVerified: false };
  try {
    process.kill(value, 0);
    return { pid: value, pidState: "present", identityVerified: false };
  } catch (error) {
    return { pid: value, pidState: (error as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown", identityVerified: false };
  }
}
