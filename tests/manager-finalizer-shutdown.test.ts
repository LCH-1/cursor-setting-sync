import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  extensions: { all: [] },
  workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }) },
  window: {},
}));

import type { ExtensionConfiguration } from "../src/config";
import type { HelperLauncher, FinalizerReplaceOutcome } from "../src/helper/launcher";
import * as files from "../src/platform/files";
import type { CursorPaths } from "../src/platform/paths";
import { SyncRepository } from "../src/protocol/repository";
import { SyncManager } from "../src/sync/manager";
import type { CompatibilityReport } from "../src/types";
import type { ConflictController } from "../src/ui/conflicts";
import type { StatusController } from "../src/ui/status";

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function settlement(promise: Promise<void>): Promise<"pending" | "resolved"> {
  return Promise.race([
    promise.then(() => "resolved" as const),
    new Promise<"pending">(resolve => setImmediate(() => resolve("pending"))),
  ]);
}

interface ManagerRuntime {
  helper: HelperLauncher;
  repository: SyncRepository | null;
  masterKey: Buffer | null;
  finalizerRetryTimer: NodeJS.Timeout | null;
  startFinalizer(guard?: () => boolean): Promise<void>;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cursor-finalizer-shutdown-"));
  roots.push(root);
  const producer = { extensionVersion: "1.0.29", cursorVersion: "3.25.9", vscodeVersion: "1.128.0" };
  const repository = await SyncRepository.create(join(root, "repository"), join(root, "storage"),
    "a sufficiently long finalizer shutdown passphrase", 1024 * 1024, producer);
  const paths = { extensionStorage: join(root, "storage"), helperScript: join(root, "helper.js") } as CursorPaths;
  await writeFile(paths.helperScript, "This fixture never launches a helper process.");
  const configuration = {
    enabled: true, repositoryId: repository.repository.repositoryId, repositoryPath: repository.root,
    workspaceMappings: {}, ignoredSettings: [], ignoredExtensions: [], ignoredUserFiles: [], ignoredUiStateKeys: [],
    effectiveIgnoredWorkspaces: [], useDefaultIgnoredSettings: false, syncChat: true, syncWorkspaceStorage: true,
    applyOnShutdown: true, maxPayloadBytes: repository.maxPayloadBytes, gitSync: false,
  };
  const compatibility: CompatibilityReport = { ...producer, compatible: true, nodeVersion: process.versions.node,
    sqliteAvailable: true, sqliteBackupAvailable: true, globalDatabasePath: "state.vscdb",
    databaseCapabilities: { "global-item-table": { available: true, reasons: [] },
      "global-chat": { available: true, reasons: [] }, "sqlite-files": { available: true, reasons: [] } }, reasons: [], warnings: [] };
  const manager = new SyncManager({ globalState: { get: (_key: string, fallback: unknown) => fallback } } as never,
    paths, compatibility, configuration as unknown as ExtensionConfiguration,
    { log: vi.fn(), setStatus: vi.fn() } as unknown as StatusController, {} as ConflictController);
  const runtime = manager as unknown as ManagerRuntime;
  runtime.repository = repository;
  const masterKey = Buffer.from(repository.masterKey);
  runtime.masterKey = masterKey;
  const helperDispose = vi.spyOn(runtime.helper, "dispose");
  const cancel = vi.spyOn(runtime.helper, "cancelFinalizers").mockResolvedValue(Date.now());
  return { manager, runtime, repository, paths, configuration, masterKey, helperDispose, cancel };
}

describe("shutdown during a finalizer replacement outside coordinator activation", () => {
  it.each(["armed", "adopted", "failed"] as const)("waits for the pending %s handoff before releasing the helper and key", async outcome => {
    const f = await fixture();
    const entered = deferred();
    const finish = deferred();
    const events: string[] = [];
    const expectedKey = Buffer.from(f.masterKey);
    const replace = vi.spyOn(f.runtime.helper, "restartFinalizer").mockImplementation(async (_root, key) => {
      events.push("replacement entered");
      expect(key).toEqual(expectedKey);
      entered.resolve();
      await finish.promise;
      expect(key).toEqual(expectedKey);
      events.push("replacement finished");
      if (outcome === "failed") throw new Error("Synthetic replacement launch failure");
      return outcome;
    });
    f.helperDispose.mockImplementation(() => { events.push("helper disposed"); });
    const arm = f.runtime.startFinalizer();
    await entered.promise;
    const coalesced = f.runtime.startFinalizer();
    const closing = f.manager.shutdown();
    try {
      expect(f.manager.shutdown()).toBe(closing);
      expect(await settlement(closing)).toBe("pending");
      expect(f.helperDispose).not.toHaveBeenCalled();
      expect(f.runtime.masterKey).toBe(f.masterKey);
      expect(f.masterKey).toEqual(expectedKey);
      expect(f.cancel).not.toHaveBeenCalled();
      finish.resolve();
      await Promise.all([arm, coalesced, closing]);
      expect(events).toEqual(["replacement entered", "replacement finished", "helper disposed"]);
      expect(replace).toHaveBeenCalledOnce();
      expect(f.helperDispose).toHaveBeenCalledOnce();
      expect(f.runtime.masterKey).toBeNull();
      expect(f.masterKey).toEqual(Buffer.alloc(32));
      expect(f.runtime.finalizerRetryTimer).toBeNull();
      expect(f.cancel).not.toHaveBeenCalled();
      await f.runtime.startFinalizer();
      expect(replace).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      await Promise.all([arm, coalesced, closing]);
      f.repository.masterKey.fill(0);
      expectedKey.fill(0);
    }
  });

  it.each(["shutdown", "paused", "leadership-changed"] as const)("does not cancel a healthy finalizer when %s occurs during the helper-file probe", async change => {
    const f = await fixture();
    const entered = deferred();
    const finish = deferred();
    const originalExists = files.pathExists;
    vi.spyOn(files, "pathExists").mockImplementation(async path => {
      if (path !== f.paths.helperScript) return originalExists(path);
      entered.resolve();
      await finish.promise;
      return true;
    });
    const replace = vi.spyOn(f.runtime.helper, "restartFinalizer").mockResolvedValue("armed" satisfies FinalizerReplaceOutcome);
    let current = true;
    const arm = f.runtime.startFinalizer(() => current);
    await entered.promise;
    let closing: Promise<void> | null = null;
    try {
      if (change === "shutdown") closing = f.manager.shutdown();
      else if (change === "paused") f.configuration.enabled = false;
      else current = false;
      finish.resolve();
      await arm;
      await closing;
      expect(replace).not.toHaveBeenCalled();
      expect(f.cancel).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await arm;
      await f.manager.shutdown();
      f.repository.masterKey.fill(0);
    }
  });
});
