import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  window: {},
  extensions: { all: [] },
}));

import { helperWarningObservation, INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON, settledStatus, SyncManager, WORKSPACE_MAPPING_BLOCK_REASON } from "../src/sync/manager";
import { PERMANENT_EXCLUSION_REASONS } from "../src/sync/resourcePolicy";
import {
  HELPER_WARNING_SOURCE,
  StandingWarningRegistry,
  standingWarningDiagnostics,
} from "../src/sync/warningLog";
import { filterPublishableChanges } from "../src/sync/versionPolicy";
import { sha256 } from "../src/protocol/canonical";
import type { HelperResult } from "../src/helper/types";
import type { PendingDatabaseChange, ResourceSnapshot } from "../src/types";
import type { SyncRepository } from "../src/protocol/repository";

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-07-25T00:00:00.000Z");
const WORKSPACE_DATABASE = "workspace-storage/workspace-a%2Fstate.vscdb";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

/**
 * The exact wording the shutdown export produces when it drops a resource, so
 * the test is anchored to the real guard rather than to a made-up string.
 */
const DROPPED_BACKUP = droppedBackupWarning();

function droppedBackupWarning(): string {
  const content = Buffer.alloc(8192, 0x61);
  const snapshot: ResourceSnapshot = {
    resourceId: WORKSPACE_DATABASE,
    kind: "workspace-storage",
    content,
    semanticHash: sha256(content),
  };
  const warning = filterPublishableChanges([snapshot], [], 4096).warnings[0];
  if (warning === undefined) {
    throw new Error("The oversized-payload guard produced no warning.");
  }
  return warning;
}

function helperResult(overrides: Partial<HelperResult> = {}): HelperResult {
  return {
    requestId: "11111111-1111-4111-8111-111111111111",
    mode: "final-export",
    success: true,
    startedAt: new Date(T0 - 1_000).toISOString(),
    completedAt: new Date(T0).toISOString(),
    applied: [],
    skipped: [],
    backupPath: null,
    error: null,
    ...overrides,
  };
}

async function helperStatusFixture(pending: PendingDatabaseChange[] = []) {
  const extensionStorage = await mkdtemp(join(tmpdir(), "cursor-sync-helper-status-"));
  roots.push(extensionStorage);
  const registry = new StandingWarningRegistry(HOUR);
  const status = { log: vi.fn(), setStatus: vi.fn() };
  const repository = { state: { conflicts: [], pendingDatabaseChanges: pending } } as unknown as SyncRepository;
  const manager = Object.assign(Object.create(SyncManager.prototype) as object, {
    paths: { extensionStorage },
    warnings: registry,
    status,
    repository,
    compatibility: { compatible: true },
    configuration: { enabled: true, applyOnShutdown: true },
    disposed: false,
    helperFailure: null,
    recordHelperBackups: vi.fn().mockResolvedValue(undefined),
    reportAbandonedHelpers: vi.fn().mockResolvedValue(undefined),
    announceHelperFailure: vi.fn(),
    startFinalizer: vi.fn().mockResolvedValue(undefined),
  }) as unknown as {
    consumeHelperResults(options?: { atStartup: boolean }): Promise<void>;
    updateStatus(repository: SyncRepository): void;
    helperFailure: string | null;
  };
  let sequence = 0;
  const consume = async (overrides: Partial<HelperResult> | Partial<HelperResult>[], atStartup: boolean) => {
    for (const entry of Array.isArray(overrides) ? overrides : [overrides]) {
      const requestId = `11111111-1111-4111-8111-${String(++sequence).padStart(12, "0")}`;
      const result = helperResult({ requestId, ...entry });
      await writeFile(join(extensionStorage, `helper-result-${requestId}.json`), JSON.stringify(result));
    }
    await manager.consumeHelperResults({ atStartup });
    manager.updateStatus(repository);
    expect(await readdir(extensionStorage)).toEqual([]);
  };
  return { registry, status, repository, manager, consume };
}

function protectedDeferredChanges(): PendingDatabaseChange[] {
  const entry = (kind: PendingDatabaseChange["kind"], resourceId: string, blockedReason: string, changeIndex: number): PendingDatabaseChange => ({
    eventHash: "a".repeat(64), changeIndex, resourceId, kind, blockedReason,
  });
  return [
    entry("workspace-storage", WORKSPACE_DATABASE, WORKSPACE_MAPPING_BLOCK_REASON, 0),
    entry("chat", "chat/01234567-89ab-4cde-8fab-0123456789ab", INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON, 1),
    ...Array.from({ length: 233 }, (_unused, index) => entry("workspace-storage", `workspace-storage/excluded-${index}%2Fstate.vscdb`, PERMANENT_EXCLUSION_REASONS[2], index + 2)),
  ];
}

describe("helper-reported warnings reach the user", () => {
  it("consumes actual shutdown results and checks status as well as the empty queue", async () => {
    const fixture = await helperStatusFixture();
    const { registry, status, repository, manager } = fixture;
    const observations = [
      "workspace-a/state.vscdb: Ignored 1 unknown column(s) in composerHeaders.",
      "Skipped agent blob enrichment for chat/empty-state-draft: Chat snapshot composer ID is invalid..",
    ];
    const consume = async (overrides: Partial<HelperResult> | Partial<HelperResult>[], atStartup: boolean) => {
      await fixture.consume(overrides, atStartup);
      expect(repository.state.pendingDatabaseChanges).toEqual([]);
    };

    await consume({ warnings: observations, skipped: observations }, true);
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(2);
    expect(status.setStatus).toHaveBeenLastCalledWith("partial", expect.stringContaining("2 warning(s)"));

    for (let poll = 0; poll < 5; poll += 1) manager.updateStatus(repository);
    await consume({ mode: "verify-live", warnings: [], applied: ["chat/already-present"] }, false);
    await consume({ warnings: [] }, false);
    await consume({}, true);
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(2);
    expect(status.setStatus).toHaveBeenLastCalledWith("partial", expect.any(String));

    await consume({ warnings: [] }, true);
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toEqual([]);
    expect(status.setStatus).toHaveBeenLastCalledWith("up-to-date", undefined);
    for (let poll = 0; poll < 5; poll += 1) manager.updateStatus(repository);
    await consume({ warnings: [] }, true);
    expect(status.setStatus).toHaveBeenLastCalledWith("up-to-date", undefined);

    await consume({ warnings: [DROPPED_BACKUP], skipped: [DROPPED_BACKUP] }, true);
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(1);
    expect(status.setStatus).toHaveBeenLastCalledWith("partial", expect.stringContaining("1 warning(s)"));

    await consume([
      { warnings: [DROPPED_BACKUP], completedAt: new Date(T0 + 1_000).toISOString() },
      { warnings: [], startedAt: new Date(T0 + 2_000).toISOString(), completedAt: new Date(T0 + 3_000).toISOString() },
    ], true);
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toEqual([]);
    expect(status.setStatus).toHaveBeenLastCalledWith("up-to-date", undefined);
  });

  it("keeps the repaired PC deferred until the separate mapping and complete-source requirements are met", async () => {
    const pending = protectedDeferredChanges();
    const fixture = await helperStatusFixture(structuredClone(pending));
    const { manager, repository, status, registry } = fixture;
    await fixture.consume({ warnings: [], applied: ["workspace-storage/repaired-a%2Fstate.vscdb", "workspace-storage/repaired-b%2Fstate.vscdb"] }, true);

    expect(status.setStatus).toHaveBeenLastCalledWith("deferred", expect.stringContaining("2 change(s) are deferred:"));
    const detail = status.setStatus.mock.calls.at(-1)?.[1] as string;
    expect(detail).toContain(`1 (1 workspace-storage): ${WORKSPACE_MAPPING_BLOCK_REASON}`);
    expect(detail).toContain(`1 (1 chat): ${INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON}`);
    expect(detail).toContain("233 change(s) are excluded");
    expect(detail).not.toContain("the next time you close Cursor");
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
    expect(registry.standing()).toEqual([]);

    await fixture.consume({ warnings: [DROPPED_BACKUP], skipped: [DROPPED_BACKUP] }, true);
    expect(status.setStatus).toHaveBeenLastCalledWith("deferred", expect.stringContaining("1 synchronization warning(s) also require attention"));
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(1);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);

    repository.state.pendingDatabaseChanges.push({
      eventHash: "b".repeat(64), changeIndex: 0,
      resourceId: "workspace-storage/new-incoming%2Fstate.vscdb", kind: "workspace-storage",
    });
    manager.updateStatus(repository);
    expect(status.setStatus).toHaveBeenLastCalledWith("pending-restart", expect.stringContaining("1 synchronization warning(s) also require attention"));
    expect(status.setStatus.mock.calls.at(-1)?.[1]).toContain("1 workspace-storage");
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(1);

    repository.state.pendingDatabaseChanges = pending.filter(change => change.blockedReason === PERMANENT_EXCLUSION_REASONS[2]);
    manager.updateStatus(repository);
    expect(status.setStatus).toHaveBeenLastCalledWith("partial", expect.stringContaining("1 warning(s)"));
  });

  it("keeps a real helper failure and an unresolved conflict above both deferred and ready work", async () => {
    const pending = protectedDeferredChanges();
    const fixture = await helperStatusFixture(structuredClone(pending));
    const { manager, repository, status } = fixture;
    await fixture.consume({ success: false, error: "The workspace apply could not verify its final local generation.", warnings: [] }, true);
    expect(status.setStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("final local generation"));
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);

    repository.state.conflicts.push({
      conflictId: "workspace-fork", resourceId: WORKSPACE_DATABASE, kind: "workspace-storage",
      baseVersionId: null, tipVersionIds: ["a#0", "b#0"], createdAt: new Date(T0).toISOString(),
    });
    manager.updateStatus(repository);
    expect(status.setStatus).toHaveBeenLastCalledWith("conflict", "1 synchronization conflict(s) require attention.");
    repository.state.pendingDatabaseChanges.push({
      eventHash: "b".repeat(64), changeIndex: 0,
      resourceId: "workspace-storage/new-incoming%2Fstate.vscdb", kind: "workspace-storage",
    });
    manager.updateStatus(repository);
    expect(status.setStatus).toHaveBeenLastCalledWith("conflict", expect.any(String));
    repository.state.conflicts = [];
    manager.updateStatus(repository);
    expect(status.setStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("final local generation"));
  });

  it("turns a skipped-resource warning into a standing warning and a non-green status", () => {
    // The shutdown export is the ONLY path that backs up workspaceStorage. The
    // defect-4 fix turned an oversized payload there from a hard failure into a
    // dropped snapshot, and a dropped snapshot on a success=true result used to
    // be one output-channel line under a green check mark — quieter than the
    // crash it replaced, on every shutdown, indefinitely.
    const registry = new StandingWarningRegistry(HOUR);
    const result = helperResult({
      skipped: [DROPPED_BACKUP],
      warnings: [DROPPED_BACKUP],
    });

    const logged = registry.observe({
      sources: helperWarningObservation([result]),
      now: T0,
    });

    expect(logged).toEqual([
      {
        source: HELPER_WARNING_SOURCE,
        warning: DROPPED_BACKUP,
        reason: "new",
        standingForMs: 0,
      },
    ]);
    const standing = registry.standingFor(HELPER_WARNING_SOURCE);
    expect(standing).toHaveLength(1);

    const status = settledStatus({
      streamWarnings: 0,
      publishWarnings: 0,
      helperWarnings: standing.length,
      disabledKinds: "",
    });
    expect(status.status).toBe("partial");
    expect(status.detail).toContain("offline helper");
    expect(status.detail).toContain("Show Diagnostics");
  });

  it("keeps the warning standing across cycles the helper did not run", () => {
    const registry = new StandingWarningRegistry(HOUR);
    registry.observe({
      sources: helperWarningObservation([
        helperResult({ warnings: [DROPPED_BACKUP] }),
      ]),
      now: T0,
    });

    // Ordinary sync cycles observe adapters and the reconciler; the helper
    // source is simply absent, which must not read as "cleared".
    for (let cycle = 1; cycle <= 10; cycle += 1) {
      registry.observe({
        sources: new Map([["settings", []]]),
        now: T0 + cycle * 30_000,
      });
    }

    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(1);
  });

  it("clears the warning when a later helper run reports nothing", () => {
    const registry = new StandingWarningRegistry(HOUR);
    registry.observe({
      sources: helperWarningObservation([
        helperResult({ warnings: [DROPPED_BACKUP] }),
      ]),
      now: T0,
    });

    registry.observe({
      sources: helperWarningObservation([helperResult({ warnings: [] })]),
      now: T0 + HOUR,
    });

    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toEqual([]);
    expect(
      settledStatus({
        streamWarnings: 0,
        publishWarnings: 0,
        helperWarnings: 0,
        disabledKinds: "",
      }).status,
    ).toBe("up-to-date");
  });

  it("leaves the bucket alone for a result written by a 0.0.1-0.0.3 helper", () => {
    // Those results have no structured warnings field, and their `skipped` list
    // mixes real problems with routine entries such as a retained tombstone.
    // Guessing would either invent a warning or clear one that is still true.
    const registry = new StandingWarningRegistry(HOUR);
    registry.observe({
      sources: helperWarningObservation([
        helperResult({ warnings: [DROPPED_BACKUP] }),
      ]),
      now: T0,
    });

    const legacy = helperResult({
      skipped: ["chat/composer%2Fabc: transcript tombstone retained"],
    });
    delete legacy.warnings;
    expect(helperWarningObservation([legacy]).size).toBe(0);

    registry.observe({
      sources: helperWarningObservation([legacy]),
      now: T0 + 1_000,
    });
    expect(registry.standingFor(HELPER_WARNING_SOURCE)).toHaveLength(1);
  });

  it("merges every result in one consumed batch into a single bucket", () => {
    const observation = helperWarningObservation([
      helperResult({ warnings: [DROPPED_BACKUP] }),
      helperResult({ warnings: ["git push skipped: no upstream", DROPPED_BACKUP] }),
    ]);

    expect([...observation.keys()]).toEqual([HELPER_WARNING_SOURCE]);
    expect(observation.get(HELPER_WARNING_SOURCE)).toEqual([
      DROPPED_BACKUP,
      "git push skipped: no upstream",
    ]);
  });

  it.each([false, true])("uses completed run chronology independently of file order (reversed=%s)", (reversed) => {
    const results = [
      helperResult({ warnings: [DROPPED_BACKUP] }),
      helperResult({ warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() }),
    ];
    expect(helperWarningObservation(reversed ? results.reverse() : results).get(HELPER_WARNING_SOURCE)).toEqual([]);
  });

  it("replaces earlier observations while retaining warnings from newer failed runs", () => {
    const observation = helperWarningObservation([
      helperResult({ warnings: [DROPPED_BACKUP] }),
      helperResult({ warnings: ["still incomplete"], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() }),
      helperResult({ success: false, error: "read failed", warnings: ["new read failure"], startedAt: new Date(T0 + 3_000).toISOString(), completedAt: new Date(T0 + 4_000).toISOString() }),
    ]);
    expect(observation.get(HELPER_WARNING_SOURCE)).toEqual(["still incomplete", "new read failure"]);
  });

  it.each([
    { success: false, error: "failed" },
    { interrupted: true },
    { error: "Cursor was reopened before offline changes could be applied" },
    { skipped: ["Another shutdown finalizer is already active."] },
    { skipped: ["Final export was superseded."] },
  ])("retains export warnings after an incomplete later result %j", (incomplete) => {
    const result = helperResult({
      warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString(), ...incomplete,
    });
    expect(helperWarningObservation([helperResult({ warnings: [DROPPED_BACKUP] }), result]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    expect(helperWarningObservation([result]).size).toBe(0);
  });

  it.each(["apply-and-restart", "restore-backup", "verify-live"] as const)("keeps export warnings when a later %s result succeeds", (mode) => {
    const result = helperResult({
      mode, warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString(),
    });
    expect(helperWarningObservation([helperResult({ warnings: [DROPPED_BACKUP] }), result]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    if (mode !== "apply-and-restart") expect(helperWarningObservation([result]).size).toBe(0);
  });

  it("allows a complete apply run to supersede only earlier apply warnings", () => {
    const observation = helperWarningObservation([
      helperResult({ mode: "apply-and-restart", warnings: ["old apply failure"] }),
      helperResult({ warnings: [DROPPED_BACKUP] }),
      helperResult({ mode: "apply-and-restart", warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() }),
    ]);
    expect(observation.get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
  });

  it("keeps a legacy result whose warning scope is unknown", () => {
    const legacy = helperResult({ warnings: [DROPPED_BACKUP] });
    delete legacy.mode;
    const clean = helperResult({ warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() });
    expect(helperWarningObservation([legacy, clean]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    delete clean.mode;
    expect(helperWarningObservation([clean]).size).toBe(0);
  });

  it.each([
    { startedAt: "invalid" },
    { completedAt: "invalid" },
    { completedAt: "2026-02-30T00:00:00.000Z" },
    { completedAt: "2026-07-25T00:00:02Z" },
    { startedAt: new Date(T0 + 3_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() },
  ])("preserves both directions when timing is invalid %j", (timing) => {
    const oldWarning = helperResult({ warnings: [DROPPED_BACKUP], ...timing });
    const laterClean = helperResult({ warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() });
    expect(helperWarningObservation([oldWarning, laterClean]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    const invalidClean = helperResult({ ...laterClean, ...timing });
    expect(helperWarningObservation([helperResult({ warnings: [DROPPED_BACKUP] }), invalidClean]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    expect(helperWarningObservation([invalidClean]).size).toBe(0);
  });

  it("retains missing run timing and equal completion timestamps", () => {
    const oldWarning = helperResult({ warnings: [DROPPED_BACKUP] });
    delete oldWarning.startedAt;
    const laterClean = helperResult({ warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() });
    expect(helperWarningObservation([oldWarning, laterClean]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
    delete laterClean.startedAt;
    expect(helperWarningObservation([laterClean]).size).toBe(0);
    expect(helperWarningObservation([helperResult({ warnings: [DROPPED_BACKUP] }), helperResult({ warnings: [] })]).get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP]);
  });

  it("never removes previously standing warnings during mid-session observation", () => {
    const observation = helperWarningObservation([
      helperResult({ warnings: [DROPPED_BACKUP] }),
      helperResult({ warnings: [], startedAt: new Date(T0 + 1_000).toISOString(), completedAt: new Date(T0 + 2_000).toISOString() }),
    ], [DROPPED_BACKUP, "separate warning"]);
    expect(observation.get(HELPER_WARNING_SOURCE)).toEqual([DROPPED_BACKUP, "separate warning"]);
  });

  it("reports a helper warning as publish-blocking in diagnostics", () => {
    const registry = new StandingWarningRegistry(HOUR);
    registry.observe({
      sources: helperWarningObservation([
        helperResult({ warnings: [DROPPED_BACKUP] }),
      ]),
      now: T0,
    });

    const [entry] = standingWarningDiagnostics(registry.standing(), T0 + HOUR);
    expect(entry?.source).toBe(HELPER_WARNING_SOURCE);
    expect(entry?.warning).toContain(WORKSPACE_DATABASE);
    expect(entry?.blocksPublish).toBe(true);
    expect(entry?.blocksMaintenance).toBe(false);
    expect(entry?.standingFor).toBe("1h");
  });
});
