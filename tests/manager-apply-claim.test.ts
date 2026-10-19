import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Files from "../src/platform/files";
import type * as Locks from "../src/platform/lock";
import type { FileLock } from "../src/platform/lock";
import type { SyncRepository } from "../src/protocol/repository";
import type { HelperChange } from "../src/helper/types";

const faults = vi.hoisted(() => ({ failWrite: false, failRemove: false }));
vi.mock("vscode", () => ({ window: {
  showInformationMessage: vi.fn(async () => undefined),
  showQuickPick: async (items: unknown[]) => items[0],
  showWarningMessage: async () => "Import and Restart",
}, extensions: { all: [] } }));
vi.mock("../src/platform/lock", async importOriginal => {
  const actual = await importOriginal<typeof Locks>();
  return { ...actual, acquireFileLockWithin: vi.fn(actual.acquireFileLockWithin) };
});
vi.mock("../src/platform/files", async importOriginal => {
  const actual = await importOriginal<typeof Files>();
  return { ...actual, writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
    if (faults.failWrite && args[0].endsWith("apply-in-progress.json")) throw new Error("fixture claim write failure");
    return actual.writeJsonAtomic(...args);
  } };
});
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<{ rm: typeof rm } & Record<string, unknown>>();
  return { ...actual, rm: async (...args: Parameters<typeof rm>) => {
    if (faults.failRemove && String(args[0]).endsWith("apply-in-progress.json")) throw new Error("fixture claim remove failure");
    return actual.rm(...args);
  } };
});

import { SyncManager } from "../src/sync/manager";
import { acquireFileLockWithin } from "../src/platform/lock";

interface Claims {
  activeApplyClaim: string | null;
  applyAlreadyInProgress(): Promise<boolean>;
  markApplyInProgress(nonce?: string): Promise<string | null>;
  clearApplyInProgress(nonce?: string): Promise<void>;
  clearApplyInProgressUnlessForeign(): Promise<void>;
  readApplyInProgressMarker(): Promise<{ createdAt?: string; pid?: number; nonce?: string } | null>;
  restartToApplyWithKey(repository: SyncRepository, key: Buffer): Promise<void>;
  launchApplyHelper(repository: SyncRepository, key: Buffer, changes: HelperChange[], claim: string): Promise<void>;
  restoreBackupWithKey(repository: SyncRepository, key: Buffer): Promise<void>;
}

const roots: string[] = [];
afterEach(async () => {
  faults.failWrite = false;
  faults.failRemove = false;
  vi.restoreAllMocks();
  vi.mocked(acquireFileLockWithin).mockClear();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function manager(storage: string): Claims {
  return Object.assign(Object.create(SyncManager.prototype), { paths: { extensionStorage: storage }, activeApplyClaim: null }) as Claims;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cursor-manager-apply-claim-"));
  roots.push(root);
  return { root, a: manager(root), b: manager(root), marker: join(root, "apply-in-progress.json"), lock: join(root, "apply-claim.lock") };
}

async function marker(path: string): Promise<{ createdAt: string; pid: number; nonce: string }> {
  return JSON.parse(await readFile(path, "utf8")) as { createdAt: string; pid: number; nonce: string };
}

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function configureCommands(f: Awaited<ReturnType<typeof fixture>>) {
  const eventHash = "a".repeat(64), resourceId = "settings/default/fixture", versionId = `${eventHash}#0`;
  const change: HelperChange = { resourceId, kind: "settings", operation: "put", eventHash, changeIndex: 0,
    semanticHash: "b".repeat(64), payload: { deviceId: "peer", objectId: "c".repeat(64), compressedBytes: 1, plainBytes: 1 } };
  const repository = { root: f.root, state: { pendingDatabaseChanges: [{ resourceId, kind: "settings", eventHash, changeIndex: 0 }],
    tips: { [resourceId]: [{ ...change, versionId, deviceId: "peer", parents: [], lamport: 1 }] } },
    refreshState: async () => {}, saveState: async () => {} } as unknown as SyncRepository;
  const entered = barrier(), resume = barrier();
  const launch = vi.fn(async () => {
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });
  for (const subject of [f.a, f.b]) Object.assign(subject, {
    repository, masterKey: Buffer.alloc(32), disposed: false,
    compatibility: { compatible: true, databaseCapabilities: {
      "global-item-table": { available: true, reasons: [] }, "global-chat": { available: true, reasons: [] },
    } }, configuration: { repositoryPath: f.root },
    status: { log: vi.fn() }, withProgress: async (_title: string, task: (report: () => void) => Promise<unknown>) => task(() => {}),
    takeCommandLock: async () => ({ path: join(f.root, "sync.lock"), refresh: () => {}, release: async () => {} } satisfies FileLock),
    openGitWindow: async () => false, withAdapterUse: async (task: () => Promise<void>) => task(),
    applyPendingRunningResources: async () => {}, protectQueuedChatsBeforeOfflineApply: async () => {},
    ensureWorkspaceMappings: async () => {}, launchApplyHelper: launch,
    syncNow: subject === f.a ? async () => { entered.release(); await resume.promise; } : vi.fn(),
  });
  return { repository, entered, resume, launch };
}

describe("machine-wide offline apply claims", () => {
  it("admits one concurrent apply preparation and releases its short file lock", async () => {
    const f = await fixture();
    const claims = await Promise.all([f.a.markApplyInProgress(), f.b.markApplyInProgress()]);
    expect(claims.filter(value => value !== null)).toHaveLength(1);
    expect((await marker(f.marker)).nonce).toBe(claims.find(value => value !== null));
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes an old nonce clear with a successor acquisition instead of deleting the new claim", async () => {
    const f = await fixture();
    const old = await f.a.markApplyInProgress();
    const entered = barrier(), resume = barrier();
    const originalRead = f.a.readApplyInProgressMarker.bind(f.a);
    vi.spyOn(f.a, "readApplyInProgressMarker").mockImplementationOnce(async () => {
      const value = await originalRead();
      entered.release();
      await resume.promise;
      return value;
    });
    const clearing = f.a.clearApplyInProgress(old!);
    await entered.promise;
    expect((await stat(f.lock)).isFile()).toBe(true);
    const acquiring = f.b.markApplyInProgress();
    resume.release();
    await clearing;
    const successor = await acquiring;
    expect(successor).not.toBeNull();
    expect(successor).not.toBe(old);
    expect((await marker(f.marker)).nonce).toBe(successor);
    await f.a.clearApplyInProgress(old!);
    expect((await marker(f.marker)).nonce).toBe(successor);
  });

  it("preserves a foreign successor when refreshing an original claim", async () => {
    const f = await fixture();
    const original = await f.a.markApplyInProgress();
    await writeFile(f.marker, JSON.stringify({ nonce: "successor", pid: process.pid, createdAt: new Date().toISOString() }));
    const before = await readFile(f.marker);
    expect(await f.a.markApplyInProgress(original!)).toBeNull();
    await f.a.clearApplyInProgress(original!);
    expect(await readFile(f.marker)).toEqual(before);
  });

  it("serializes final lease refresh against a second window reclaiming an expired marker", async () => {
    const f = await fixture();
    const nonce = await f.a.markApplyInProgress();
    await writeFile(f.marker, JSON.stringify({ nonce, pid: process.pid, createdAt: "2020-01-01T00:00:00Z" }));
    const entered = barrier(), resume = barrier();
    const originalRead = f.a.readApplyInProgressMarker.bind(f.a);
    vi.spyOn(f.a, "readApplyInProgressMarker").mockImplementationOnce(async () => {
      const observed = await originalRead();
      entered.release();
      await resume.promise;
      return observed;
    });
    const refreshing = f.a.markApplyInProgress(nonce!);
    await entered.promise;
    const competing = f.b.markApplyInProgress();
    resume.release();
    expect(await refreshing).toBe(nonce);
    expect(await competing).toBeNull();
    expect((await marker(f.marker)).nonce).toBe(nonce);
  });

  it("refreshes the same claim and reclaims a missing marker without changing its nonce", async () => {
    const f = await fixture();
    const nonce = await f.a.markApplyInProgress();
    await writeFile(f.marker, JSON.stringify({ nonce, pid: process.pid, createdAt: "2020-01-01T00:00:00Z" }));
    expect(await f.a.markApplyInProgress(nonce!)).toBe(nonce);
    expect((await marker(f.marker)).createdAt).not.toBe("2020-01-01T00:00:00Z");
    await rm(f.marker);
    expect(await f.a.markApplyInProgress(nonce!)).toBe(nonce);
    expect(f.a.activeApplyClaim).toBe(nonce);
  });

  it("permits a fresh command to replace an expired lease and protects it from old refresh/clear", async () => {
    const f = await fixture();
    await writeFile(f.marker, JSON.stringify({ nonce: "expired", pid: process.pid, createdAt: "2020-01-01T00:00:00Z" }));
    expect(await f.a.applyAlreadyInProgress()).toBe(false);
    const next = await f.b.markApplyInProgress();
    expect(next).not.toBeNull();
    expect(await f.a.markApplyInProgress("expired")).toBeNull();
    await f.a.clearApplyInProgress("expired");
    expect((await marker(f.marker)).nonce).toBe(next);
  });

  it("keeps a fresh legacy marker without a nonce occupied", async () => {
    const f = await fixture();
    await writeFile(f.marker, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    const before = await readFile(f.marker);
    expect(await f.a.applyAlreadyInProgress()).toBe(true);
    expect(await f.a.markApplyInProgress()).toBeNull();
    expect(await f.a.markApplyInProgress("old-request")).toBeNull();
    await f.a.clearApplyInProgress("old-request");
    expect(await readFile(f.marker)).toEqual(before);
  });

  it.each(["foreign-alive", "foreign-unknown", "own-active", "foreign-dead", "own-unowned"] as const)("handles consumed stale results with %s ownership", async owner => {
    const f = await fixture();
    const nonce = await f.a.markApplyInProgress();
    if (owner.startsWith("foreign")) {
      await writeFile(f.marker, JSON.stringify({ nonce: "foreign", pid: process.pid + 100000, createdAt: new Date().toISOString() }));
      vi.spyOn(process, "kill").mockImplementation(() => {
        if (owner === "foreign-dead") throw Object.assign(new Error("fixture dead process"), { code: "ESRCH" });
        if (owner === "foreign-unknown") throw Object.assign(new Error("fixture process permission denied"), { code: "EPERM" });
        return true;
      });
    }
    if (owner === "own-unowned") f.a.activeApplyClaim = null;
    await f.a.clearApplyInProgressUnlessForeign();
    if (owner === "foreign-alive" || owner === "foreign-unknown" || owner === "own-active") {
      expect((await marker(f.marker)).nonce).toBe(owner === "own-active" ? nonce : "foreign");
    } else await expect(stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("releases the lock and does not overwrite a marker when its read fails", async () => {
    const f = await fixture();
    await f.a.markApplyInProgress();
    const before = await readFile(f.marker);
    vi.spyOn(f.b, "readApplyInProgressMarker").mockRejectedValueOnce(new Error("fixture unreadable claim"));
    await expect(f.b.markApplyInProgress()).rejects.toThrow("unreadable");
    expect(await readFile(f.marker)).toEqual(before);
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retain an active claim when its write fails", async () => {
    const f = await fixture();
    faults.failWrite = true;
    await expect(f.a.markApplyInProgress()).rejects.toThrow("write failure");
    expect(f.a.activeApplyClaim).toBeNull();
    await expect(stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
    faults.failWrite = false;
    expect(await f.b.markApplyInProgress()).not.toBeNull();
  });

  it("preserves the active claim and releases its lock when marker removal fails", async () => {
    const f = await fixture();
    const nonce = await f.a.markApplyInProgress();
    faults.failRemove = true;
    await expect(f.a.clearApplyInProgress(nonce!)).rejects.toThrow("remove failure");
    expect(f.a.activeApplyClaim).toBe(nonce);
    expect((await marker(f.marker)).nonce).toBe(nonce);
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["unavailable", "lost"] as const)("changes no marker when the dedicated claim lock is %s", async failure => {
    const f = await fixture();
    const nonce = await f.a.markApplyInProgress();
    const before = await readFile(f.marker);
    const release = vi.fn(async () => {});
    vi.mocked(acquireFileLockWithin).mockResolvedValueOnce(failure === "unavailable" ? null : {
      path: f.lock, refresh: () => { throw new Error("fixture lost lock"); }, release,
    });
    await expect(f.a.clearApplyInProgress(nonce!)).rejects.toThrow();
    expect(await readFile(f.marker)).toEqual(before);
    expect(release).toHaveBeenCalledTimes(failure === "lost" ? 1 : 0);
  });

  it("launches only one helper for two simultaneous explicit apply commands", async () => {
    const f = await fixture();
    const { repository, entered, resume, launch } = configureCommands(f);
    const first = f.a.restartToApplyWithKey(repository, Buffer.alloc(32));
    await entered.promise;
    await f.b.restartToApplyWithKey(repository, Buffer.alloc(32));
    expect(launch).not.toHaveBeenCalled();
    resume.release();
    await first;
    expect(launch).toHaveBeenCalledOnce();
    expect((await marker(f.marker)).nonce).toBe(f.a.activeApplyClaim);
  });

  it.each(["instance", "path"] as const)("abandons the helper if the repository %s changes while refreshing the claim", async changed => {
    const f = await fixture();
    const { repository, entered, resume, launch } = configureCommands(f);
    const original = f.a.markApplyInProgress.bind(f.a);
    vi.spyOn(f.a, "markApplyInProgress").mockImplementation(async nonce => {
      const claim = await original(nonce);
      if (nonce !== undefined) {
        if (changed === "instance") Object.assign(f.a, { repository: {} });
        else Object.assign(f.a, { configuration: { repositoryPath: join(f.root, "new-repository") } });
      }
      return claim;
    });
    const applying = f.a.restartToApplyWithKey(repository, Buffer.alloc(32));
    await entered.promise;
    resume.release();
    await applying;
    expect(launch).not.toHaveBeenCalled();
    expect(f.a.activeApplyClaim).toBeNull();
    await expect(stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(f.lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["lock timeout", "unreadable marker", "remove failure"])("rearms shutdown coverage after launch and claim cleanup fail: %s", async reason => {
    const f = await fixture();
    const launchError = new Error("fixture original launch failure");
    const rearm = vi.fn(async () => {}), log = vi.fn();
    Object.assign(f.a, { configuration: { repositoryPath: f.root, workspaceMappings: {} },
      status: { log }, helperSyncOptions: () => ({}), startFinalizer: rearm,
      helper: { applyAndRestart: vi.fn(async () => { throw launchError; }) } });
    vi.spyOn(f.a, "clearApplyInProgress").mockRejectedValue(new Error(reason));
    await expect(f.a.launchApplyHelper({ root: f.root } as SyncRepository, Buffer.alloc(32), [], "fixture-claim"))
      .rejects.toBe(launchError);
    expect(rearm).toHaveBeenCalledOnce();
    expect(log.mock.calls.some(([line]) => String(line).includes(reason))).toBe(true);
  });

  it("still consumes helper results and rearms when a quit-veto callback cannot clear the claim", async () => {
    const f = await fixture();
    let veto!: () => Promise<void>;
    const rearm = vi.fn(async () => {}), consume = vi.fn(async () => {}), log = vi.fn();
    Object.assign(f.a, { configuration: { repositoryPath: f.root, workspaceMappings: {} },
      status: { log }, helperSyncOptions: () => ({}), startFinalizer: rearm, consumeHelperResults: consume,
      helper: { applyAndRestart: vi.fn(async (...args: unknown[]) => { veto = args[5] as () => Promise<void>; }) } });
    vi.spyOn(f.a, "clearApplyInProgress").mockRejectedValue(new Error("fixture veto cleanup failure"));
    await f.a.launchApplyHelper({ root: f.root } as SyncRepository, Buffer.alloc(32), [], "fixture-claim");
    await expect(veto()).resolves.toBeUndefined();
    expect(consume).toHaveBeenCalledOnce();
    expect(rearm).toHaveBeenCalledOnce();
    expect(log.mock.calls.some(([line]) => String(line).includes("veto cleanup failure"))).toBe(true);
  });

  it.each(["launch", "veto"] as const)("rearms restore shutdown coverage when %s cleanup fails", async failed => {
    const f = await fixture();
    const { repository } = configureCommands(f);
    await mkdir(join(f.root, "backups"));
    await writeFile(join(f.root, "backups", "state-fixture.vscdb"), "fixture backup selected for a mocked helper");
    const original = new Error("fixture restore launch failure"), rearm = vi.fn(async () => {}), log = vi.fn();
    let veto!: () => Promise<void>;
    Object.assign(f.a, { context: { globalState: { get: (_key: string, fallback: unknown) => fallback } },
      status: { log }, helperSyncOptions: () => ({}), startFinalizer: rearm,
      helper: { restoreAndRestart: vi.fn(async (...args: unknown[]) => {
        if (failed === "launch") throw original;
        veto = args[5] as () => Promise<void>;
      }) } });
    vi.spyOn(f.a, "clearApplyInProgress").mockRejectedValue(new Error("fixture restore cleanup failure"));
    const restoring = f.a.restoreBackupWithKey(repository, Buffer.alloc(32));
    if (failed === "launch") await expect(restoring).rejects.toBe(original);
    else { await restoring; await expect(veto()).resolves.toBeUndefined(); }
    expect(rearm).toHaveBeenCalledOnce();
    expect(log.mock.calls.some(([line]) => String(line).includes("restore cleanup failure"))).toBe(true);
  });

  it("does not start a restore if the repository changes while its claim is acquired", async () => {
    const f = await fixture();
    const { repository } = configureCommands(f);
    await mkdir(join(f.root, "backups"));
    await writeFile(join(f.root, "backups", "state-fixture.vscdb"), "fixture selected backup");
    const restore = vi.fn(async () => {});
    Object.assign(f.a, { context: { globalState: { get: (_key: string, fallback: unknown) => fallback } },
      helper: { restoreAndRestart: restore } });
    const original = f.a.markApplyInProgress.bind(f.a);
    vi.spyOn(f.a, "markApplyInProgress").mockImplementation(async () => {
      const claim = await original();
      Object.assign(f.a, { configuration: { repositoryPath: join(f.root, "different-repository") } });
      return claim;
    });
    await f.a.restoreBackupWithKey(repository, Buffer.alloc(32));
    expect(restore).not.toHaveBeenCalled();
    await expect(stat(f.marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.a.activeApplyClaim).toBeNull();
  });
});
