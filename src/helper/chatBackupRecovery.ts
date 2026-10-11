import type { Stats } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { AGENT_KV_BLOB_PREFIX, type AgentKvBlobLookup, type AgentKvBlobLookupResult } from "../chat/agentKv";
import { agentKvDatabaseGeneration } from "../chat/enrichment";
import { BACKUP_DIRECTORY } from "../constants";
import { isMissingPathError, writeJsonAtomic } from "../platform/files";
import { openDatabase, type DatabaseSync } from "../platform/sqlite";
import { sha256 } from "../protocol/canonical";
import { withReadableBackup } from "./compressedBackups";
import type { HelperBackup } from "./types";

export const CHAT_BACKUP_RECOVERY_LIMITS = Object.freeze({
  maxCandidates: 2,
  maxInputBytes: 8 * 1024 ** 3,
  maxExtractedBytes: 8 * 1024 ** 3,
  maxValueBytes: 16 * 1024 ** 2,
  maxRecoveredBytes: 64 * 1024 ** 2,
  maxLookupNodes: 8192,
  maxDirectoryEntries: 1024,
  maxDurationMs: 90_000,
  cooldownMs: 24 * 60 * 60_000,
});
export type ChatBackupRecoveryLimits = { -readonly [K in keyof typeof CHAT_BACKUP_RECOVERY_LIMITS]: number };

export interface ChatBackupRecoveryOptions {
  storageRoot: string;
  globalDatabasePath: string;
  registeredBackups?: readonly HelperBackup[];
  beforeRead: () => Promise<void>;
  heartbeat: () => void;
  limits?: Partial<ChatBackupRecoveryLimits>;
  now?: () => number;
}

export interface ChatBackupRecoveryDiagnostics {
  candidates: number;
  opened: number;
  lookupNodes: number;
  recoveredBlobs: number;
  recoveredBytes: number;
  budgetLimited: boolean;
  sourceUnavailable: boolean;
}

export interface ChatBackupLookupSession {
  lookup: AgentKvBlobLookup;
  generation: string;
  diagnostics: ChatBackupRecoveryDiagnostics;
  shouldAttempt(sourceIdentity: string): boolean;
  remember(sourceIdentity: string): void;
  beforePublish(): Promise<void>;
}

interface Candidate {
  path: string;
  identity: string;
  inputBytes: number;
  extractedBytes: number;
  observedTime: number;
  metadataIdentity?: string;
}

interface Reader {
  candidate: Candidate;
  database: DatabaseSync;
  release: () => void;
  completion: Promise<unknown>;
}

interface RecoveryAttempt {
  afterCandidate?: string;
  progressGeneration?: string;
  checkedGeneration?: string;
  checkedAt?: number;
}

const identity = (info: Stats): string => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.birthtimeMs].join(":");
const samePath = (a: string, b: string): boolean => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const pathKey = (path: string): string => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
const candidateAnchor = (candidate: Candidate): string => sha256(`${pathKey(candidate.path)}\n${candidate.identity}\n${candidate.metadataIdentity ?? ""}`);

async function ordinaryFile(path: string): Promise<Stats | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !samePath(await realpath(path), path)) throw new Error("Backup source is not a bounded ordinary file");
    return info;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

async function sealed(path: string): Promise<void> {
  for (const suffix of ["-wal", "-journal"]) {
    const info = await ordinaryFile(`${path}${suffix}`);
    if (info !== null && info.size > 0) throw new Error("Backup source has an unsealed journal");
  }
}

async function discover(options: ChatBackupRecoveryOptions, limits: ChatBackupRecoveryLimits): Promise<{ root: string; generation: string; candidates: Candidate[]; unavailable: boolean; budgetLimited: boolean }> {
  const root = resolve(options.storageRoot, BACKUP_DIRECTORY);
  let rootInfo: Stats;
  try { rootInfo = await lstat(root); }
  catch (error) {
    if (isMissingPathError(error)) return { root, generation: "absent", candidates: [], unavailable: false, budgetLimited: false };
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(root), join(await realpath(options.storageRoot), BACKUP_DIRECTORY))) throw new Error("Backup inventory is outside its exact managed directory");
  const names = await readdir(root);
  if (names.length > limits.maxDirectoryEntries) return { root, generation: sha256(identity(rootInfo)), candidates: [], unavailable: false, budgetLimited: true };
  const registered: readonly unknown[] = Array.isArray(options.registeredBackups) ? options.registeredBackups : [];
  const recorded = new Map<string, Pick<HelperBackup, "targetPath" | "contract">>();
  for (const entry of registered.slice(0, 50)) {
    if (typeof entry !== "object" || entry === null) continue;
    const value = entry as Record<string, unknown>;
    if (typeof value.backupPath !== "string" || typeof value.targetPath !== "string" ||
      (value.contract !== "global" && value.contract !== "item-table") || !samePath(value.targetPath, options.globalDatabasePath)) continue;
    recorded.set(pathKey(value.backupPath).replace(/\.gz$/, ""), { targetPath: value.targetPath, contract: value.contract });
  }
  const candidates: Candidate[] = [];
  const generationParts = [`${rootInfo.dev}:${rootInfo.ino}:${rootInfo.birthtimeMs}`, JSON.stringify([...recorded].map(([path, entry]) => [path, pathKey(entry.targetPath), entry.contract]).sort()), JSON.stringify(limits)];
  let unavailable = false;
  let budgetLimited = false;
  for (const name of names.sort()) {
    if (!/\.vscdb(?:\.gz)?$/.test(name)) continue;
    const path = join(root, name);
    try {
      const info = await ordinaryFile(path);
      if (info === null) continue;
      generationParts.push(`${name}:${identity(info)}`);
      const isArchive = name.endsWith(".gz");
      let sourceBytes = info.size;
      let observedTime = info.mtimeMs;
      let metadataIdentity: string | undefined;
      const conventional = /^state-.+\.vscdb$/.test(name) || /^extensions-default-[a-f0-9-]{36}\.vscdb$/.test(name);
      if (isArchive) {
        const metadataInfo = await ordinaryFile(`${path}.json`);
        if (metadataInfo === null || metadataInfo.size > 16 * 1024) { unavailable = true; continue; }
        metadataIdentity = identity(metadataInfo);
        generationParts.push(`${name}.json:${metadataIdentity}`);
        const metadata = JSON.parse(await readFile(`${path}.json`, "utf8")) as Record<string, unknown>;
        if (metadata.version !== 1 || typeof metadata.targetPath !== "string" || !samePath(metadata.targetPath, options.globalDatabasePath) ||
          (metadata.contract !== "global" && metadata.contract !== "item-table") || !Number.isSafeInteger(metadata.sourceBytes) ||
          (metadata.sourceBytes as number) < 1 || typeof metadata.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(metadata.sourceSha256) ||
          typeof metadata.sourceMtimeMs !== "number" || !Number.isFinite(metadata.sourceMtimeMs)) continue;
        sourceBytes = metadata.sourceBytes as number;
        observedTime = metadata.sourceMtimeMs;
      } else if (!conventional && !recorded.has(pathKey(path))) continue;
      await sealed(path);
      if (info.size > limits.maxInputBytes || sourceBytes > limits.maxExtractedBytes) { budgetLimited = true; continue; }
      candidates.push({ path, identity: identity(info), inputBytes: info.size, extractedBytes: sourceBytes,
        observedTime: observedTime > Date.now() + 60_000 ? 0 : observedTime, ...(metadataIdentity === undefined ? {} : { metadataIdentity }) });
    } catch { unavailable = true; }
  }
  candidates.sort((a, b) => b.observedTime - a.observedTime || basename(a.path).localeCompare(basename(b.path)));
  return { root, generation: sha256(generationParts.join("\n")), candidates, unavailable, budgetLimited };
}

export async function withManagedChatBackupLookup<T>(options: ChatBackupRecoveryOptions, operation: (session: ChatBackupLookupSession) => Promise<T>): Promise<T> {
  const limits = { ...CHAT_BACKUP_RECOVERY_LIMITS, ...options.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > CHAT_BACKUP_RECOVERY_LIMITS[name as keyof typeof limits]) throw new Error("Invalid automatic backup recovery limit");
  }
  const inventory = await discover(options, limits);
  const liveGeneration = await agentKvDatabaseGeneration(options.globalDatabasePath);
  const generation = sha256(`${inventory.generation}\n${liveGeneration}`);
  const diagnostics: ChatBackupRecoveryDiagnostics = { candidates: inventory.candidates.length, opened: 0, lookupNodes: 0, recoveredBlobs: 0, recoveredBytes: 0,
    budgetLimited: inventory.budgetLimited, sourceUnavailable: inventory.unavailable };
  const now = options.now ?? Date.now;
  const cachePath = join(options.storageRoot, "chat-backup-recovery-cache.json");
  const remembered = new Map<string, RecoveryAttempt>();
  try {
    const info = await ordinaryFile(cachePath);
    if (info !== null && info.size <= 64 * 1024) {
      const cache = JSON.parse(await readFile(cachePath, "utf8")) as { version?: unknown; attempts?: unknown };
      if (cache.version === 3 && Array.isArray(cache.attempts)) for (const entry of cache.attempts.slice(-128) as unknown[]) {
        if (typeof entry !== "object" || entry === null) continue;
        const value = entry as Record<string, unknown>;
        if (typeof value.key !== "string" || !/^[a-f0-9]{64}$/.test(value.key) ||
          [value.afterCandidate, value.progressGeneration, value.checkedGeneration].some(hash => hash !== undefined && (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) ||
          (value.checkedAt !== undefined && (typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)))) continue;
        remembered.set(value.key, {
          ...(value.afterCandidate === undefined ? {} : { afterCandidate: value.afterCandidate as string }),
          ...(value.progressGeneration === undefined ? {} : { progressGeneration: value.progressGeneration as string }),
          ...(value.checkedGeneration === undefined ? {} : { checkedGeneration: value.checkedGeneration as string }),
          ...(value.checkedAt === undefined ? {} : { checkedAt: value.checkedAt }),
        });
      }
    }
  } catch { /* Cache failures never establish whether source data exists. */ }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readers: Reader[] = [];
  const memo = new Map<string, AgentKvBlobLookupResult>();
  let initialized: Promise<void> | undefined;
  let inputBytes = 0;
  let extractedBytes = 0;
  let touched = false;
  let activeSource = "";
  let openedForSource = "";
  let initialCursor = 0;
  let inspectedThrough = 0;
  let progressGeneration: string | undefined;
  let offlineCheckFailed = false;
  let offlineCheckError: unknown;
  const assertCurrent = async (candidate?: Candidate) => {
    controller.signal.throwIfAborted();
    try { await options.beforeRead(); }
    catch (error) { offlineCheckFailed = true; offlineCheckError = error; throw error; }
    options.heartbeat();
    if (candidate !== undefined) {
      const info = await ordinaryFile(candidate.path);
      if (info === null || identity(info) !== candidate.identity) throw new Error("Backup source generation changed");
      if (candidate.metadataIdentity !== undefined) {
        const metadata = await ordinaryFile(`${candidate.path}.json`);
        if (metadata === null || identity(metadata) !== candidate.metadataIdentity) throw new Error("Backup metadata generation changed");
      }
      await sealed(candidate.path);
    }
  };
  const initialize = async () => {
    openedForSource = activeSource;
    const attempt = remembered.get(activeSource);
    const anchorIndex = attempt?.afterCandidate === undefined ? -1 : inventory.candidates.findIndex(candidate => candidateAnchor(candidate) === attempt.afterCandidate);
    const cursor = anchorIndex < 0 || anchorIndex + 1 >= inventory.candidates.length ? 0 : anchorIndex + 1;
    initialCursor = cursor;
    inspectedThrough = cursor;
    progressGeneration = cursor === 0 || attempt?.progressGeneration === generation ? generation : undefined;
    timer = setTimeout(() => controller.abort(new Error("Automatic backup recovery time budget reached")), limits.maxDurationMs);
    let attemptedCandidates = 0;
    for (let candidateIndex = cursor; candidateIndex < inventory.candidates.length; candidateIndex += 1) {
      if (attemptedCandidates >= limits.maxCandidates) break;
      const candidate = inventory.candidates[candidateIndex]!;
      if (inputBytes + candidate.inputBytes > limits.maxInputBytes || extractedBytes + candidate.extractedBytes > limits.maxExtractedBytes) { diagnostics.budgetLimited = true; break; }
      inputBytes += candidate.inputBytes;
      extractedBytes += candidate.extractedBytes;
      attemptedCandidates += 1;
      inspectedThrough = candidateIndex + 1;
      let ready!: (database: DatabaseSync) => void;
      let rejectReady!: (error: unknown) => void;
      const opening = new Promise<DatabaseSync>((resolveReady, reject) => { ready = resolveReady; rejectReady = reject; });
      let release!: () => void;
      const released = new Promise<void>(resolveRelease => { release = resolveRelease; });
      const completion = withReadableBackup(candidate.path, async source => {
        await assertCurrent(candidate);
        const database = openDatabase(source, { readOnly: true });
        try {
          database.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN");
          const queryPlan = database.prepare("EXPLAIN QUERY PLAN SELECT key FROM cursorDiskKV WHERE key = ?").all("agentKv:blob:probe") as Array<{ detail?: unknown }>;
          if (!queryPlan.some(row => typeof row.detail === "string" && row.detail.startsWith("SEARCH ")) ||
            queryPlan.some(row => typeof row.detail === "string" && row.detail.startsWith("SCAN "))) throw new Error("Backup blob lookup has no bounded key index");
          ready(database);
          await released;
        } finally { database.close(); }
      }, { maxSourceBytes: limits.maxExtractedBytes, maxCompressedBytes: limits.maxInputBytes, isolatePlain: true, signal: controller.signal, beforeRead: () => assertCurrent(candidate) });
      void completion.catch(rejectReady);
      try {
        const database = await opening;
        readers.push({ candidate, database, release, completion });
        diagnostics.opened += 1;
      } catch { diagnostics.sourceUnavailable = true; }
    }
  };
  const session: ChatBackupLookupSession = {
    generation,
    diagnostics,
    shouldAttempt(sourceIdentity) {
      activeSource = sha256(`${sourceIdentity}\n${JSON.stringify(limits)}`);
      const attempt = remembered.get(activeSource);
      const stamp = attempt?.checkedGeneration === generation ? attempt.checkedAt : undefined;
      return stamp === undefined || now() < stamp || now() - stamp >= limits.cooldownMs;
    },
    remember(sourceIdentity) {
      if (offlineCheckFailed) return;
      const key = sha256(`${sourceIdentity}\n${JSON.stringify(limits)}`);
      if (initialized !== undefined && key !== openedForSource) return;
      const reachedEnd = initialized === undefined || inspectedThrough >= inventory.candidates.length;
      const completeInventory = initialized === undefined || (reachedEnd && progressGeneration === generation);
      const mayCooldown = completeInventory && !controller.signal.aborted && !diagnostics.sourceUnavailable && !diagnostics.budgetLimited;
      if (initialized !== undefined && inspectedThrough === initialCursor) return;
      remembered.set(key, mayCooldown ? { checkedGeneration: generation, checkedAt: now() } : reachedEnd ? {} : {
        afterCandidate: candidateAnchor(inventory.candidates[inspectedThrough - 1]!),
        ...(progressGeneration === undefined || controller.signal.aborted || diagnostics.sourceUnavailable ? {} : { progressGeneration }),
      });
      touched = true;
      while (remembered.size > 128) remembered.delete(remembered.keys().next().value!);
    },
    async beforePublish() {
      await assertCurrent();
      for (const { candidate } of readers) await assertCurrent(candidate);
      const currentInventory = await discover(options, limits);
      if (currentInventory.generation !== inventory.generation || await agentKvDatabaseGeneration(options.globalDatabasePath) !== liveGeneration) throw new Error("Chat recovery source generation changed before publication");
    },
    lookup: async (key, remainingBytes) => {
      if (!new RegExp(`^${AGENT_KV_BLOB_PREFIX}[a-f0-9]{64}$`).test(key)) return { status: "unreadable", reason: "invalid content address" };
      const prior = memo.get(key);
      if (prior?.status === "found") return prior.bytes.byteLength > remainingBytes ? { status: "over-budget" } : prior;
      if (prior !== undefined) return prior;
      if (diagnostics.lookupNodes >= limits.maxLookupNodes) { diagnostics.budgetLimited = true; return { status: "over-budget" }; }
      diagnostics.lookupNodes += 1;
      try {
        await (initialized ??= initialize());
        if (diagnostics.lookupNodes % 64 === 1) await assertCurrent();
        else controller.signal.throwIfAborted();
        // An indexed miss cannot prove absence from an unverified legacy backup.
        let rowOverBudget = inventory.budgetLimited || inventory.candidates.length > 0;
        let invalidRow = false;
        for (const { database } of readers) {
          const metadata = database.prepare("SELECT typeof(value) AS type, length(CAST(value AS BLOB)) AS bytes FROM cursorDiskKV WHERE key = ?").get(key) as { type?: unknown; bytes?: unknown } | undefined;
          if (metadata === undefined) continue;
          if ((metadata.type !== "text" && metadata.type !== "blob") || typeof metadata.bytes !== "number" || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 0) { invalidRow = true; continue; }
          const available = Math.min(remainingBytes, limits.maxValueBytes, limits.maxRecoveredBytes - diagnostics.recoveredBytes);
          if (metadata.bytes > available) { diagnostics.budgetLimited = true; rowOverBudget = true; continue; }
          const row = database.prepare("SELECT value FROM cursorDiskKV WHERE key = ? AND typeof(value) = ? AND length(CAST(value AS BLOB)) = ?").get(key, metadata.type, metadata.bytes) as { value?: unknown } | undefined;
          if (row === undefined || (typeof row.value !== "string" && !(row.value instanceof Uint8Array))) throw new Error("Backup exact row changed");
          const bytes = typeof row.value === "string" ? Buffer.from(row.value, "utf8") : Buffer.from(row.value);
          if (bytes.byteLength !== metadata.bytes || sha256(bytes) !== key.slice(AGENT_KV_BLOB_PREFIX.length)) { invalidRow = true; continue; }
          const result: AgentKvBlobLookupResult = { status: "found", key, bytes, valueType: metadata.type };
          diagnostics.recoveredBlobs += 1;
          diagnostics.recoveredBytes += bytes.byteLength;
          memo.set(key, result);
          return result;
        }
        if (invalidRow) diagnostics.sourceUnavailable = true;
        const result: AgentKvBlobLookupResult = diagnostics.sourceUnavailable ? { status: "unreadable", reason: "a backup source could not be inspected" } : rowOverBudget ? { status: "over-budget" } : { status: "missing" };
        memo.set(key, result);
        return result;
      } catch { diagnostics.sourceUnavailable = true; return { status: "unreadable", reason: "backup inspection was interrupted" }; }
    },
  };
  let outcome: { success: true; value: T } | { success: false; error: unknown };
  try { outcome = { success: true, value: await operation(session) }; }
  catch (error) { outcome = { success: false, error }; }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    for (const reader of readers) reader.release();
    await Promise.allSettled(readers.map(reader => reader.completion));
    if ((touched || (initialized !== undefined && !controller.signal.aborted)) && !offlineCheckFailed) {
      try {
        await ordinaryFile(cachePath);
        await writeJsonAtomic(cachePath, { version: 3, attempts: [...remembered].map(([key, value]) => ({ key, ...value })), lastCheckedAt: new Date(now()).toISOString(), diagnostics });
      } catch { /* An unavailable cache cannot authorize a data change. */ }
    }
  }
  if (offlineCheckFailed) throw offlineCheckError;
  if (!outcome.success) throw outcome.error;
  return outcome.value;
}
