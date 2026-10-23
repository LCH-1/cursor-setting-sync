import { CURSOR_MESSAGE_NAMES } from "../chat/cursorMessageNames";
import { decodeCursorDataSchema } from "../platform/cursorDataSchema";
import type { CursorField, CursorSchemaSnapshot } from "./cursorSchema";

type SchemaName = keyof typeof CURSOR_MESSAGE_NAMES | "selected-image-with-data";
type ParserSupport = "supported" | "unknown-field" | "wrong-wire";
type FindingReason = "unsupported-parser-field" | "unsupported-parser-wire" | "missing-installed-descriptor" | "installed-wire-mismatch";

const MESSAGE_NAMES = { ...CURSOR_MESSAGE_NAMES, "selected-image-with-data": "agent.v1.SelectedImage.BlobIdWithData" } as const;
const KNOWN_MESSAGES = new Set<string>(Object.values(MESSAGE_NAMES));
const REASONS = new Set<FindingReason>(["unsupported-parser-field", "unsupported-parser-wire", "missing-installed-descriptor", "installed-wire-mismatch"]);
export const MAX_RUNTIME_SCHEMA_FIELDS = 2_048;
export const MAX_RUNTIME_SCHEMA_FINDINGS = 64;

export interface RuntimeCursorSchemaFinding {
  message: string;
  field: number;
  wire: number;
  reason: FindingReason;
}

export interface RuntimeCursorSchemaReport {
  formatVersion: 1;
  scope: "observed-protobuf-fields";
  cursorVersion: string;
  extensionVersion: string;
  descriptorStatus: "available" | "unavailable";
  sampledFieldCount: number;
  observationLimitReached: boolean;
  findingsLimited: boolean;
  findings: RuntimeCursorSchemaFinding[];
}

export interface StoredRuntimeCursorSchemaReport {
  completedAt: string;
  report: RuntimeCursorSchemaReport;
}

interface FieldObservation {
  schema: SchemaName;
  field: number;
  wire: number;
  support: ParserSupport;
}

export class RuntimeCursorSchemaMonitor {
  private readonly fields = new Map<string, FieldObservation>();
  private limited = false;

  observe(schema: SchemaName, field: number, wire: number, support: ParserSupport): void {
    if (!Object.hasOwn(MESSAGE_NAMES, schema) || !validField(field) || !validWire(wire)) return;
    const key = `${schema}:${field}:${wire}`;
    if (this.fields.has(key)) return;
    if (this.fields.size >= MAX_RUNTIME_SCHEMA_FIELDS) { this.limited = true; return; }
    this.fields.set(key, { schema, field, wire, support });
  }

  report(target: { cursorVersion: string; extensionVersion: string; cursorDataSchema?: string }): RuntimeCursorSchemaReport {
    let descriptor: CursorSchemaSnapshot | undefined;
    try { if (target.cursorDataSchema !== undefined) descriptor = decodeCursorDataSchema(target.cursorDataSchema); } catch { /* Inspection failure never changes parser policy. */ }
    const findings: RuntimeCursorSchemaFinding[] = [];
    let findingsLimited = false;
    for (const observed of this.fields.values()) {
      const message = MESSAGE_NAMES[observed.schema];
      const field = descriptor?.messages[message]?.find(entry => entry.no === observed.field);
      const reason: FindingReason | undefined = observed.support === "unknown-field" ? "unsupported-parser-field"
        : observed.support === "wrong-wire" ? "unsupported-parser-wire"
          : descriptor === undefined ? undefined : field === undefined ? "missing-installed-descriptor"
            : descriptorAcceptsWire(field, observed.wire) ? undefined : "installed-wire-mismatch";
      if (reason === undefined) continue;
      if (findings.length >= MAX_RUNTIME_SCHEMA_FINDINGS) { findingsLimited = true; continue; }
      findings.push({ message, field: observed.field, wire: observed.wire, reason });
    }
    findings.sort((a, b) => a.message.localeCompare(b.message) || a.field - b.field || a.wire - b.wire);
    return {
      formatVersion: 1, scope: "observed-protobuf-fields", cursorVersion: safeVersion(target.cursorVersion), extensionVersion: safeVersion(target.extensionVersion),
      descriptorStatus: descriptor === undefined ? "unavailable" : "available", sampledFieldCount: this.fields.size,
      observationLimitReached: this.limited, findingsLimited, findings,
    };
  }
}

export const runtimeCursorSchemaMonitor = new RuntimeCursorSchemaMonitor();

export function parseRuntimeCursorSchemaReport(value: unknown): RuntimeCursorSchemaReport | null {
  const report = record(value);
  if (report === null || !exactKeys(report, ["formatVersion", "scope", "cursorVersion", "extensionVersion", "descriptorStatus", "sampledFieldCount", "observationLimitReached", "findingsLimited", "findings"]) ||
    report.formatVersion !== 1 || report.scope !== "observed-protobuf-fields" || !isVersion(report.cursorVersion) || !isVersion(report.extensionVersion) ||
    (report.descriptorStatus !== "available" && report.descriptorStatus !== "unavailable") || !Number.isSafeInteger(report.sampledFieldCount) ||
    (report.sampledFieldCount as number) < 0 || (report.sampledFieldCount as number) > MAX_RUNTIME_SCHEMA_FIELDS ||
    typeof report.observationLimitReached !== "boolean" || typeof report.findingsLimited !== "boolean" || !Array.isArray(report.findings) ||
    report.findings.length > MAX_RUNTIME_SCHEMA_FINDINGS || report.findings.length > (report.sampledFieldCount as number)) return null;
  const findings: RuntimeCursorSchemaFinding[] = [];
  const seen = new Set<string>();
  for (const value of report.findings) {
    const finding = record(value);
    if (finding === null || !exactKeys(finding, ["message", "field", "wire", "reason"]) || typeof finding.message !== "string" || !KNOWN_MESSAGES.has(finding.message) ||
      !validField(finding.field) || !validWire(finding.wire) || !REASONS.has(finding.reason as FindingReason)) return null;
    const key = `${finding.message}:${finding.field}:${finding.wire}`;
    if (seen.has(key)) return null;
    seen.add(key);
    findings.push({ message: finding.message, field: finding.field, wire: finding.wire, reason: finding.reason as FindingReason });
  }
  return {
    formatVersion: 1, scope: "observed-protobuf-fields", cursorVersion: report.cursorVersion, extensionVersion: report.extensionVersion,
    descriptorStatus: report.descriptorStatus, sampledFieldCount: report.sampledFieldCount as number,
    observationLimitReached: report.observationLimitReached, findingsLimited: report.findingsLimited, findings,
  };
}

export function parseStoredRuntimeCursorSchemaReport(value: unknown): StoredRuntimeCursorSchemaReport | null {
  const stored = record(value);
  if (stored === null || !exactKeys(stored, ["completedAt", "report"]) || typeof stored.completedAt !== "string" ||
    stored.completedAt.length > 32 || !/^\d{4}-\d\d-\d\dT/.test(stored.completedAt) || !Number.isFinite(Date.parse(stored.completedAt))) return null;
  const report = parseRuntimeCursorSchemaReport(stored.report);
  return report === null ? null : { completedAt: new Date(stored.completedAt).toISOString(), report };
}

function descriptorAcceptsWire(field: CursorField, wire: number): boolean {
  const expected = field.kind === "message" || field.kind === "map" ? 2 : field.kind === "enum" ? 0 : field.kind !== "scalar" ? null :
    [1, 6, 16].includes(Number(field.T)) ? 1 : [2, 7, 15].includes(Number(field.T)) ? 5 : [9, 12].includes(Number(field.T)) ? 2 :
      [3, 4, 5, 8, 13, 17, 18].includes(Number(field.T)) ? 0 : null;
  return expected !== null && (wire === expected || (wire === 2 && expected !== 2 && field.repeated === true));
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && (value === "unknown" || /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(value));
}
function safeVersion(value: string): string { return isVersion(value) ? value : "unknown"; }
function validField(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 0x1fff_ffff; }
function validWire(value: unknown): value is number { return value === 0 || value === 1 || value === 2 || value === 5; }
function record(value: unknown): Record<string, unknown> | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function exactKeys(value: Record<string, unknown>, keys: string[]): boolean { const actual = Object.keys(value); return actual.length === keys.length && actual.every(key => keys.includes(key)); }
