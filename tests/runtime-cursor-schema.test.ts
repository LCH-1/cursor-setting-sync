import { describe, expect, it } from "vitest";
import { extractAgentKvRootIds } from "../src/chat/agentKv";
import { CURSOR_MESSAGE_NAMES } from "../src/chat/cursorMessageNames";
import { encodeCursorDataSchema } from "../src/platform/cursorDataSchema";
import {
  MAX_RUNTIME_SCHEMA_FIELDS, MAX_RUNTIME_SCHEMA_FINDINGS, RuntimeCursorSchemaMonitor,
  parseRuntimeCursorSchemaReport, parseStoredRuntimeCursorSchemaReport, runtimeCursorSchemaMonitor,
} from "../src/monitor/runtimeSchema";
import type { CursorField, CursorSchemaSnapshot } from "../src/monitor/cursorSchema";

const versions = { cursorVersion: "3.27.6", extensionVersion: "1.1.0" };
const message = CURSOR_MESSAGE_NAMES["conversation-state"];
function target(fields: CursorField[] = []): typeof versions & { cursorDataSchema: string } {
  const snapshot: CursorSchemaSnapshot = { formatVersion: 1, messages: Object.fromEntries(Object.values(CURSOR_MESSAGE_NAMES).map(name => [name, name === message ? fields : []])) };
  return { ...versions, cursorDataSchema: encodeCursorDataSchema(snapshot) };
}

describe("bounded local runtime Cursor schema observations", () => {
  it("detects backend-written fields before they exist in the installed descriptor", () => {
    const monitor = new RuntimeCursorSchemaMonitor();
    monitor.observe("conversation-state", 46, 0, "supported");
    monitor.observe("conversation-state", 46, 0, "supported");
    const report = monitor.report(target());
    expect(report).toEqual({
      formatVersion: 1, scope: "observed-protobuf-fields", ...versions, descriptorStatus: "available",
      sampledFieldCount: 1, observationLimitReached: false, findingsLimited: false,
      findings: [{ message, field: 46, wire: 0, reason: "missing-installed-descriptor" }],
    });
    expect(parseRuntimeCursorSchemaReport(report)).toEqual(report);
  });

  it("reports parser gaps separately and does not claim unobserved database coverage", () => {
    const monitor = new RuntimeCursorSchemaMonitor();
    expect(monitor.report(versions)).toMatchObject({ sampledFieldCount: 0, descriptorStatus: "unavailable", findings: [] });
    monitor.observe("conversation-state", 48, 0, "unknown-field");
    monitor.observe("conversation-state", 46, 2, "wrong-wire");
    expect(monitor.report(versions).findings).toEqual([
      { message, field: 46, wire: 2, reason: "unsupported-parser-wire" },
      { message, field: 48, wire: 0, reason: "unsupported-parser-field" },
    ]);
    expect(monitor.report({ ...versions, cursorDataSchema: "corrupt" }).descriptorStatus).toBe("unavailable");
  });

  it("checks installed wire types and supports repeated packed numeric fields", () => {
    const monitor = new RuntimeCursorSchemaMonitor();
    monitor.observe("conversation-state", 46, 0, "supported");
    monitor.observe("conversation-state", 47, 2, "supported");
    expect(monitor.report(target([
      { no: 46, name: "changed_to_string", kind: "scalar", T: 9 },
      { no: 47, name: "packed_numbers", kind: "scalar", T: 5, repeated: true },
    ])).findings).toEqual([{ message, field: 46, wire: 0, reason: "installed-wire-mismatch" }]);
    expect(monitor.report(target([
      { no: 46, name: "writes_voice_call_utterances", kind: "scalar", T: 8 },
      { no: 47, name: "packed_numbers", kind: "scalar", T: 5, repeated: true },
    ])).findings).toEqual([]);
  });

  it("bounds retained metadata and reports saturation instead of dropping parser protection", () => {
    const monitor = new RuntimeCursorSchemaMonitor();
    for (let field = 1; field <= MAX_RUNTIME_SCHEMA_FIELDS + 3; field++) monitor.observe("conversation-state", field, 0, "unknown-field");
    const report = monitor.report(versions);
    expect(report).toMatchObject({ sampledFieldCount: MAX_RUNTIME_SCHEMA_FIELDS, observationLimitReached: true, findingsLimited: true });
    expect(report.findings).toHaveLength(MAX_RUNTIME_SCHEMA_FINDINGS);
    expect(parseRuntimeCursorSchemaReport(report)).toEqual(report);
    expect(JSON.stringify(report).length).toBeLessThan(12_000);
  });

  it("observes actual validated protobuf without retaining a payload or changing fail-closed parsing", () => {
    const secret = Buffer.from("DO-NOT-EXPORT-private-path-or-message");
    const field = 222;
    const tag = BigInt(field * 8 + 2);
    const bytes: number[] = [];
    let remaining = tag;
    while (remaining > 127n) { bytes.push(Number(remaining & 127n) | 128); remaining >>= 7n; }
    bytes.push(Number(remaining), secret.length);
    const result = extractAgentKvRootIds(`~${Buffer.concat([Buffer.from(bytes), secret]).toString("base64")}`);
    expect(result).toMatchObject({ complete: false, roots: [], limitReasons: ["schema"] });
    const report = runtimeCursorSchemaMonitor.report(versions);
    expect(report.findings).toContainEqual({ message, field, wire: 2, reason: "unsupported-parser-field" });
    expect(JSON.stringify(report)).not.toContain("DO-NOT-EXPORT");
  });

  it("does not collect fields from malformed protobuf", () => {
    const field = 223;
    const result = extractAgentKvRootIds(`~${Buffer.from([0xfa, 0x0d, 0xff]).toString("base64")}`);
    expect(result.complete).toBe(false);
    expect(runtimeCursorSchemaMonitor.report(versions).findings.some(finding => finding.field === field)).toBe(false);
  });

  it.each([
    { cursorVersion: "DO-NOT-EXPORT" }, { extensionVersion: "DO-NOT-EXPORT" },
    { sampledFieldCount: MAX_RUNTIME_SCHEMA_FIELDS + 1 }, { sampledFieldCount: -1 },
    { findings: Array(MAX_RUNTIME_SCHEMA_FINDINGS + 1).fill({ message, field: 48, wire: 0, reason: "unsupported-parser-field" }) },
    { scope: "full-database-audit" }, { payload: "DO-NOT-EXPORT" }, { formatVersion: 2 },
  ])("rejects unsafe or unsupported helper report properties: %j", change => {
    const monitor = new RuntimeCursorSchemaMonitor();
    const report = monitor.report(versions);
    expect(parseRuntimeCursorSchemaReport({ ...report, ...change })).toBeNull();
  });

  it.each([
    { message: "DO-NOT-EXPORT" }, { field: 0 }, { field: 0x2000_0000 }, { wire: 3 },
    { reason: "DO-NOT-EXPORT" }, { payload: "DO-NOT-EXPORT" },
  ])("rejects arbitrary helper finding strings and extra properties: %j", change => {
    const monitor = new RuntimeCursorSchemaMonitor(); monitor.observe("conversation-state", 48, 0, "unknown-field");
    const report = monitor.report(versions);
    expect(parseRuntimeCursorSchemaReport({ ...report, findings: [{ ...report.findings[0], ...change }] })).toBeNull();
  });

  it("validates persisted helper observations and copies only the safe contract", () => {
    const monitor = new RuntimeCursorSchemaMonitor(); monitor.observe("conversation-state", 48, 0, "unknown-field");
    const report = monitor.report(versions);
    const stored = { completedAt: "2026-10-23T09:00:00Z", report };
    expect(parseStoredRuntimeCursorSchemaReport(stored)).toEqual({ ...stored, completedAt: "2026-10-23T09:00:00.000Z" });
    expect(parseStoredRuntimeCursorSchemaReport({ ...stored, secret: "DO-NOT-EXPORT" })).toBeNull();
    expect(parseStoredRuntimeCursorSchemaReport({ ...stored, completedAt: "DO-NOT-EXPORT" })).toBeNull();
    expect(parseStoredRuntimeCursorSchemaReport({ ...stored, report: undefined })).toBeNull();
    expect(parseRuntimeCursorSchemaReport({ ...report, findings: [report.findings[0], report.findings[0]], sampledFieldCount: 2 })).toBeNull();
    expect(monitor.report({ cursorVersion: "DO-NOT-EXPORT", extensionVersion: "DO-NOT-EXPORT" })).toMatchObject({ cursorVersion: "unknown", extensionVersion: "unknown" });
  });

  it("keeps normal and unsupported parsing unchanged after the process observation budget is exhausted", () => {
    for (let field = 1_000; field < 1_000 + MAX_RUNTIME_SCHEMA_FIELDS; field++) runtimeCursorSchemaMonitor.observe("conversation-state", field, 0, "unknown-field");
    expect(runtimeCursorSchemaMonitor.report(versions).observationLimitReached).toBe(true);
    expect(extractAgentKvRootIds(`~${Buffer.from([0xf0, 0x02, 0x01]).toString("base64")}`)).toMatchObject({ complete: true, limitReasons: [] });
    expect(extractAgentKvRootIds(`~${Buffer.from([0x80, 0x03, 0x01]).toString("base64")}`)).toMatchObject({ complete: false, limitReasons: ["schema"] });
    expect(runtimeCursorSchemaMonitor.report(versions).sampledFieldCount).toBe(MAX_RUNTIME_SCHEMA_FIELDS);
  });
});
