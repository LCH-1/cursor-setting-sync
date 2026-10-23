import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const documents = vi.hoisted(() => ({ opened: vi.fn(async (input: unknown) => input), shown: vi.fn() }));
vi.mock("vscode", () => ({ workspace: { openTextDocument: documents.opened }, window: { showTextDocument: documents.shown }, extensions: { all: [] } }));

import { SyncManager } from "../src/sync/manager";
import { StandingWarningRegistry } from "../src/sync/warningLog";
import { RuntimeCursorSchemaMonitor } from "../src/monitor/runtimeSchema";
import type { HelperResult } from "../src/helper/types";
import type { DiagnosticSnapshot } from "../src/types";

const roots: string[] = [];
const completedAt = "2026-10-23T09:00:00.000Z";
afterEach(async () => { documents.opened.mockClear(); documents.shown.mockClear(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const extensionStorage = await mkdtemp(join(tmpdir(), "cursor-runtime-schema-diagnostics-")); roots.push(extensionStorage);
  const values = new Map<string, unknown>();
  const monitor = new RuntimeCursorSchemaMonitor(); monitor.observe("conversation-state", 48, 0, "unknown-field");
  const report = monitor.report({ cursorVersion: "3.27.6", extensionVersion: "1.1.0" });
  const update = vi.fn(async (key: string, value: unknown) => { values.set(key, value); });
  const warnings = new StandingWarningRegistry();
  const manager = Object.assign(Object.create(SyncManager.prototype) as object, {
    paths: { extensionStorage }, context: { globalState: { get: (key: string) => values.get(key), update } },
    compatibility: { compatible: true, cursorVersion: "3.27.6", extensionVersion: "1.1.0" },
    configuration: { enabled: true, ignoredSettings: [], ignoredExtensions: [], ignoredUserFiles: [], ignoredUiStateKeys: [] },
    repository: null, adapters: [], backgroundCoordinator: { active: false }, warnings, notices: new StandingWarningRegistry(),
    helperFailure: null, status: { log: vi.fn(), show: vi.fn() },
    ensureRepositoryInitializedForRead: vi.fn(async () => undefined), machineSpecificSettingPatterns: () => [],
    recordHelperBackups: vi.fn(async () => undefined), reportAbandonedHelpers: vi.fn(async () => undefined),
  }) as unknown as { consumeHelperResults(options: { atStartup: boolean }): Promise<void>; showDiagnostics(): Promise<void> };
  let sequence = 0;
  const consume = async (overrides: Record<string, unknown> = {}) => {
    const requestId = `11111111-1111-4111-8111-${String(++sequence).padStart(12, "0")}`;
    const result: HelperResult = { requestId, mode: "final-export", success: true, completedAt, applied: [], skipped: [], warnings: [], backupPath: null, error: null, runtimeCursorSchema: report, ...overrides };
    await writeFile(join(extensionStorage, `helper-result-${requestId}.json`), JSON.stringify(result));
    await manager.consumeHelperResults({ atStartup: false });
    expect(await readdir(extensionStorage)).toEqual([]);
  };
  const diagnostics = async () => {
    await manager.showDiagnostics();
    const document = documents.opened.mock.calls.at(-1)![0] as { content: string };
    return JSON.parse(document.content) as DiagnosticSnapshot;
  };
  return { manager, values, update, report, consume, diagnostics, warnings };
}

describe("runtime schema diagnostics lifecycle", () => {
  it("preserves safe helper evidence after result consumption and exposes it through existing diagnostics", async () => {
    const f = await fixture();
    await f.consume();
    expect(f.update).toHaveBeenCalledOnce();
    expect((await f.diagnostics()).runtimeCursorSchema).toMatchObject({ previousHelper: { completedAt, report: f.report }, currentSession: { scope: "observed-protobuf-fields" } });
    expect(f.warnings.standing()).toEqual([]);
    await f.consume({ completedAt: "2026-10-22T09:00:00.000Z" });
    expect(f.update).toHaveBeenCalledOnce();
    await f.consume({ mode: "verify-live", completedAt: "2026-10-23T09:01:00.000Z" });
    expect(f.update).toHaveBeenCalledTimes(2);
    expect((await f.diagnostics()).runtimeCursorSchema?.previousHelper?.completedAt).toBe("2026-10-23T09:01:00.000Z");
  });

  it("ignores older helper formats and rejects altered helper metadata without disrupting result consumption", async () => {
    const f = await fixture();
    await f.consume({ runtimeCursorSchema: undefined });
    await f.consume({ runtimeCursorSchema: { ...f.report, payload: "DO-NOT-EXPORT" } });
    await f.consume({ runtimeCursorSchema: { ...f.report, findings: [{ message: "DO-NOT-EXPORT", field: 48, wire: 0, reason: "unsupported-parser-field" }] } });
    expect(f.update).not.toHaveBeenCalled();
    const result = await f.diagnostics();
    expect(result.runtimeCursorSchema?.previousHelper).toBeNull();
    expect(JSON.stringify(result.runtimeCursorSchema)).not.toContain("DO-NOT-EXPORT");
    expect(f.warnings.standing()).toEqual([]);
  });

  it("revalidates persisted metadata before rendering diagnostics", async () => {
    const f = await fixture();
    f.values.set("lastRuntimeCursorSchema", { completedAt, report: { ...f.report, findings: [{ message: "DO-NOT-EXPORT", field: 48, wire: 0, reason: "unsupported-parser-field" }] } });
    expect((await f.diagnostics()).runtimeCursorSchema?.previousHelper).toBeNull();
    await f.consume();
    expect((await f.diagnostics()).runtimeCursorSchema?.previousHelper?.report).toEqual(f.report);
  });

  it("continues helper result and warning processing if optional diagnostic persistence fails", async () => {
    const f = await fixture();
    f.update.mockRejectedValueOnce(new Error("local metadata store unavailable"));
    await f.consume({ warnings: ["An export resource needs attention"] });
    expect(f.warnings.standing().map(entry => entry.warning)).toEqual(["An export resource needs attention"]);
    expect((await f.diagnostics()).runtimeCursorSchema?.previousHelper).toBeNull();
  });

  it("does not replace sampled shutdown evidence with a later helper that inspected no fields", async () => {
    const f = await fixture();
    await f.consume();
    await f.consume({ mode: "verify-live", completedAt: "2026-10-23T09:01:00.000Z",
      runtimeCursorSchema: new RuntimeCursorSchemaMonitor().report({ cursorVersion: "3.27.6", extensionVersion: "1.1.0" }) });
    expect(f.update).toHaveBeenCalledOnce();
    expect((await f.diagnostics()).runtimeCursorSchema?.previousHelper).toEqual({ completedAt, report: f.report });
  });
});
