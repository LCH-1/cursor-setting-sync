import { createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { pathExists, readFileWithinRoot, writeFileAtomic, writeJsonAtomic } from "../platform/files";
import { acquireFileLock, acquireFileLockWithin, type FileLock } from "../platform/lock";
import type { HelperRequest } from "./types";
import { FINALIZER_EXIT_WAIT_MS } from "../constants";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const CANCEL_LOCK = "shutdown-finalizer-handoff.lock";

export interface FinalizerCancelOwner {
  pid: number;
  kind: "restart" | "quit";
  stamp?: string;
  requestId?: string;
  requestCreatedAt?: string;
  nonce?: string;
}

export interface FinalizerHandoffAck {
  version: 1;
  requestId: string;
  nonce: string;
  pid: number;
  lockCreatedAt: string;
}

export function finalizerHandoffAckName(requestId: string): string {
  if (!UUID.test(requestId)) throw new Error("Invalid finalizer handoff request ID.");
  return `helper-handoff-${requestId}.json`;
}

export function finalizerHandoffKeyProof(request: HelperRequest, key: Buffer): string {
  return createHmac("sha256", key).update(JSON.stringify([
    "cursor-setting-sync.finalizer-handoff.v1", request.requestId,
    request.createdAt, request.repositoryRoot, request.finalizerHandoff?.nonce,
  ])).digest("hex");
}

export function validateFinalizerHandoff(request: HelperRequest, key: Buffer): void {
  const handoff = request.finalizerHandoff;
  if (handoff === undefined) return;
  if (request.mode !== "final-export" || handoff.version !== 1 || !UUID.test(request.requestId) ||
      !UUID.test(handoff.nonce) || !Number.isFinite(Date.parse(request.createdAt)) ||
      !/^[a-f0-9]{64}$/.test(handoff.keyProof) || key.byteLength !== 32 ||
      !timingSafeEqual(Buffer.from(handoff.keyProof, "hex"), Buffer.from(finalizerHandoffKeyProof(request, key), "hex"))) {
    throw new Error("The finalizer handoff or its completely delivered repository key could not be verified.");
  }
}

export async function writeFinalizerCancelMarker(
  storageRoot: string,
  kind: "restart" | "quit",
  handoff?: HelperRequest,
  mayWrite: () => Promise<boolean> = async () => true,
): Promise<number | null> {
  const lock = await acquireFileLockWithin(join(storageRoot, CANCEL_LOCK), 30_000);
  if (lock === null) throw new Error("Timed out coordinating shutdown finalizer handoff.");
  try {
    if (!await mayWrite()) return null;
    let previousStamp: string | undefined;
    if (await pathExists(join(storageRoot, "cancel-finalizers"))) {
      const raw = (await readFileWithinRoot(storageRoot, "cancel-finalizers", 8_192)).toString("utf8").trim().split(/\r?\n/)[0];
      if (raw !== undefined && Number.isFinite(Date.parse(raw))) previousStamp = raw;
    }
    const previousOwner = previousStamp === undefined || !await pathExists(join(storageRoot, "cancel-finalizers-owner"))
      ? null : await readCancelOwner(storageRoot, previousStamp, true);
    const stamp = new Date(Math.max(Date.now(), previousStamp === undefined ? 0 : Date.parse(previousStamp) + 1)).toISOString();
    const owner: FinalizerCancelOwner & { previousMarkerOwner?: FinalizerCancelOwner } = { pid: process.pid, kind, stamp,
      ...(handoff?.finalizerHandoff === undefined ? {} : {
        requestId: handoff.requestId, requestCreatedAt: handoff.createdAt, nonce: handoff.finalizerHandoff.nonce,
      }),
      ...(previousOwner === null || previousStamp === undefined || (previousOwner.stamp !== undefined && previousOwner.stamp !== previousStamp) ? {} : {
        previousMarkerOwner: { ...previousOwner, stamp: previousStamp },
      }),
    };
    await writeJsonAtomic(join(storageRoot, "cancel-finalizers-owner"), owner);
    await writeFileAtomic(join(storageRoot, "cancel-finalizers"), Buffer.from(stamp));
    return Date.parse(stamp);
  } finally { await lock.release(); }
}

export function isEarlierOrOwnHandoffMarker(
  request: HelperRequest,
  owner: FinalizerCancelOwner,
  markerStamp: string,
): boolean {
  const handoff = request.finalizerHandoff;
  if (handoff === undefined || owner.kind !== "restart" || owner.stamp !== markerStamp ||
      typeof owner.requestId !== "string" || !UUID.test(owner.requestId) ||
      typeof owner.nonce !== "string" || !UUID.test(owner.nonce) ||
      typeof owner.requestCreatedAt !== "string" || !Number.isFinite(Date.parse(owner.requestCreatedAt))) return false;
  if (owner.pid === process.pid && owner.requestId === request.requestId && owner.nonce === handoff.nonce &&
      owner.requestCreatedAt === request.createdAt) return true;
  const order = Date.parse(owner.requestCreatedAt) - Date.parse(request.createdAt);
  return order < 0 || (order === 0 && owner.requestId < request.requestId);
}

export async function isFinalizerCancelled(request: HelperRequest): Promise<boolean> {
  if (!await pathExists(join(request.storageRoot, "cancel-finalizers"))) return false;
  const lines = (await readFileWithinRoot(request.storageRoot, "cancel-finalizers", 8_192)).toString("utf8").trim().split(/\r?\n/);
  const timestamp = Date.parse(lines[0] ?? "");
  if (!Number.isFinite(timestamp) || timestamp < Date.parse(request.createdAt)) return false;
  const owner = await readCancelOwner(request.storageRoot, lines[0]);
  if (owner !== null && Number.isFinite(owner.pid) && (owner.stamp === undefined || owner.stamp === lines[0])) {
    if (isEarlierOrOwnHandoffMarker(request, owner, lines[0] ?? "")) return false;
    if (processAlive(owner.pid)) return true;
    if (owner.kind === "restart") return false;
    return Date.now() - timestamp < 60_000;
  }
  const legacyPid = Number.parseInt(lines[1] ?? "", 10);
  if (Number.isFinite(legacyPid) && processAlive(legacyPid)) return true;
  return Date.now() - timestamp < 60_000;
}

async function readCancelOwner(storageRoot: string, markerStamp?: string, strictRead = false): Promise<FinalizerCancelOwner | null> {
  let content: string;
  try { content = (await readFileWithinRoot(storageRoot, "cancel-finalizers-owner", 8_192)).toString("utf8"); }
  catch (error) { if (strictRead) throw error; return null; }
  try {
    const raw: unknown = JSON.parse(content);
    const current = parseCancelOwner(raw);
    if (markerStamp === undefined || current?.stamp === undefined || current.stamp === markerStamp) return current;
    const previous = typeof raw === "object" && raw !== null && "previousMarkerOwner" in raw
      ? parseCancelOwner(raw.previousMarkerOwner) : null;
    return previous?.stamp === markerStamp ? previous : current;
  } catch { return null; }
}

function parseCancelOwner(raw: unknown): FinalizerCancelOwner | null {
  if (typeof raw !== "object" || raw === null || !("pid" in raw) || typeof raw.pid !== "number" ||
      !("kind" in raw) || (raw.kind !== "restart" && raw.kind !== "quit")) return null;
  return { pid: raw.pid, kind: raw.kind,
    ...("stamp" in raw && typeof raw.stamp === "string" ? { stamp: raw.stamp } : {}),
    ...("requestId" in raw && typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
    ...("requestCreatedAt" in raw && typeof raw.requestCreatedAt === "string" ? { requestCreatedAt: raw.requestCreatedAt } : {}),
    ...("nonce" in raw && typeof raw.nonce === "string" ? { nonce: raw.nonce } : {}),
  };
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export async function acquireHandoffFinalizerLock(
  request: HelperRequest,
  cancelled: () => Promise<boolean>,
): Promise<FileLock | null> {
  if (request.finalizerHandoff === undefined) throw new Error("A finalizer takeover requires a validated handoff.");
  const marked = await writeFinalizerCancelMarker(request.storageRoot, "restart", request, async () => !await cancelled());
  if (marked === null) return null;
  const started = Date.now();
  while (Date.now() - started < FINALIZER_EXIT_WAIT_MS) {
    if (await cancelled()) return null;
    const lock = await acquireFileLock(join(request.storageRoot, "shutdown-finalizer.lock"));
    if (lock !== null) {
      try {
        if (await cancelled()) { await lock.release(); return null; }
        const holder = await readFinalizerLock(request.storageRoot);
        if (holder?.pid !== process.pid) throw new Error("The replacement finalizer could not prove its lock ownership.");
        await writeJsonAtomic(join(request.storageRoot, finalizerHandoffAckName(request.requestId)), {
          version: 1, requestId: request.requestId, nonce: request.finalizerHandoff.nonce,
          pid: process.pid, lockCreatedAt: holder.createdAt,
        } satisfies FinalizerHandoffAck);
        return lock;
      } catch (error) { await lock.release(); throw error; }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  throw new Error("The finalizer handoff exceeded its independent wait budget; existing helpers were preserved.");
}

export async function readFinalizerLock(storageRoot: string): Promise<{ pid: number; createdAt: string } | null> {
  try {
    const value: unknown = JSON.parse((await readFileWithinRoot(storageRoot, "shutdown-finalizer.lock", 8_192)).toString("utf8"));
    if (typeof value !== "object" || value === null || !("pid" in value) || !("createdAt" in value) ||
        typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
        typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))) return null;
    return { pid: value.pid, createdAt: value.createdAt };
  } catch { return null; }
}
