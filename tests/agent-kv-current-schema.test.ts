import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { AGENT_KV_BLOB_PREFIX, AGENT_KV_SCHEMAS, extractAgentKvRootIds, walkAgentKvReachability, type AgentKvWalkOptions } from "../src/chat/agentKv";
import { CURSOR_MESSAGE_NAMES } from "../src/chat/cursorMessageNames";
import { findCursorSchemaGaps, validateCursorSnapshot, type CursorField, type CursorSchemaSnapshot } from "../src/monitor/cursorSchema";
import { sha256 } from "../src/protocol/canonical";

type Schema = "conversation-state" | "agent-turn" | "user-message" | "tool-call" | "truncated-tool-call" | "selected-context" | "subagent-state";
interface Case { schema: Schema; descriptor: CursorField }

// These are the exact public descriptors observed in official stable 3.27.6 and latest 3.27.12.
const fields: Partial<Record<Schema, CursorField[]>> = {
  "conversation-state": [
    { no: 40, name: "turn_telemetry", kind: "message", T: "agent.v1.TurnTelemetryState", opt: true },
    { no: 42, name: "mentioned_agent_ids", kind: "scalar", T: 9, repeated: true },
    { no: 43, name: "voice_call_utterances", kind: "message", T: "agent.v1.VoiceCallUtterance", repeated: true },
    { no: 44, name: "voice_call_pending_answer", kind: "message", T: "agent.v1.VoiceCallPendingAnswer", opt: true },
    { no: 45, name: "voice_call_time_task_ids", kind: "scalar", T: 9, repeated: true },
  ],
  "agent-turn": [
    { no: 7, name: "routed_model_display_name", kind: "scalar", T: 9, opt: true },
    { no: 8, name: "subagent_dispatch_steps", kind: "message", T: "agent.v1.SubagentDispatchStep", repeated: true },
    { no: 11, name: "long_reasoning_reminder", kind: "message", T: "agent.v1.LongReasoningReminderState", opt: true },
    { no: 12, name: "long_reasoning_reminder_exposure_logged", kind: "scalar", T: 8 },
    { no: 13, name: "assistant_text_step_indices", kind: "scalar", T: 13, repeated: true },
    { no: 14, name: "assistant_text_steps_recorded", kind: "scalar", T: 8, opt: true },
    { no: 15, name: "app_secrets_request_step_indices", kind: "scalar", T: 13, repeated: true },
  ],
  "user-message": [
    { no: 27, name: "sent_by_agent_id", kind: "scalar", T: 9, opt: true },
    { no: 28, name: "sent_by_voice_call", kind: "scalar", T: 8, opt: true },
    { no: 29, name: "sender", kind: "message", T: "agent.v1.MessageSender", opt: true },
    { no: 30, name: "forked_context", kind: "scalar", T: 9, opt: true },
    { no: 31, name: "reply_to", kind: "scalar", T: 9, opt: true },
    { no: 32, name: "reply_audience", kind: "enum", T: "agent.v1.ReplyAudience", opt: true },
    { no: 33, name: "reply_to_tool_call_id", kind: "scalar", T: 9, opt: true },
    { no: 34, name: "during_voice_call", kind: "scalar", T: 8, opt: true },
    { no: 35, name: "inherits_voice_call", kind: "scalar", T: 8, opt: true },
    { no: 36, name: "voice_calls_read_utterances", kind: "scalar", T: 8, opt: true },
    { no: 37, name: "summarized_tool_call_id", kind: "scalar", T: 9, opt: true },
  ],
  "tool-call": [
    { no: 79, name: "write_canvas_tool_call", kind: "message", T: "agent.v1.WriteCanvasToolCall", oneof: "tool" },
    { no: 80, name: "read_canvas_tool_call", kind: "message", T: "agent.v1.ReadCanvasToolCall", oneof: "tool" },
    { no: 81, name: "generate_video_tool_call", kind: "message", T: "agent.v1.GenerateVideoToolCall", oneof: "tool" },
    { no: 82, name: "x_search_tool_call", kind: "message", T: "agent.v1.XSearchToolCall", oneof: "tool" },
    { no: 83, name: "get_origin_pr_code_tour_tool_call", kind: "message", T: "agent.v1.GetPrCodeTourToolCall", oneof: "tool" },
    { no: 84, name: "update_origin_pr_code_tour_tool_call", kind: "message", T: "agent.v1.UpdatePrCodeTourToolCall", oneof: "tool" },
    { no: 85, name: "list_tracked_tasks_tool_call", kind: "message", T: "agent.v1.ListTrackedTasksToolCall", oneof: "tool" },
    { no: 86, name: "create_tracked_tasks_tool_call", kind: "message", T: "agent.v1.CreateTrackedTasksToolCall", oneof: "tool" },
    { no: 87, name: "update_tracked_tasks_tool_call", kind: "message", T: "agent.v1.UpdateTrackedTasksToolCall", oneof: "tool" },
    { no: 88, name: "delete_tracked_tasks_tool_call", kind: "message", T: "agent.v1.DeleteTrackedTasksToolCall", oneof: "tool" },
    { no: 89, name: "update_tracked_task_statuses_tool_call", kind: "message", T: "agent.v1.UpdateTrackedTaskStatusesToolCall", oneof: "tool" },
    { no: 90, name: "create_project_tool_call", kind: "message", T: "agent.v1.CreateProjectToolCall", oneof: "tool" },
    { no: 91, name: "update_tracked_task_tags_tool_call", kind: "message", T: "agent.v1.UpdateTrackedTaskTagsToolCall", oneof: "tool" },
  ],
  "truncated-tool-call": [
    { no: 4, name: "original_step_size_bytes", kind: "scalar", T: 13 },
    { no: 5, name: "preview", kind: "message", T: "agent.v1.ToolCall" },
  ],
};
const cases: Case[] = (Object.entries(fields) as [Schema, CursorField[]][]).flatMap(([schema, descriptors]) => descriptors.map(descriptor => ({ schema, descriptor })));

describe("official Cursor 3.27 continuation fields", () => {
  it.each(["stable 3.27.6", "latest 3.27.12"])("supports every monitored descriptor in %s without dropping historical tool rules", () => {
    const value: unknown = JSON.parse(readFileSync("scripts/cursor-schema-baseline.json", "utf8"));
    validateCursorSnapshot(value);
    const snapshot: CursorSchemaSnapshot = structuredClone(value);
    for (const [schema, additions] of Object.entries(fields) as [Schema, CursorField[]][]) {
      const name = CURSOR_MESSAGE_NAMES[schema];
      const replaced = new Set(additions.map(field => field.no));
      snapshot.messages[name] = [...snapshot.messages[name]!.filter(field => !replaced.has(field.no)), ...additions];
    }
    snapshot.messages[CURSOR_MESSAGE_NAMES["conversation-state"]] = [
      ...snapshot.messages[CURSOR_MESSAGE_NAMES["conversation-state"]]!.filter(field => ![46, 47].includes(field.no)),
      { no: 46, name: "writes_voice_call_utterances", kind: "scalar", T: 8 },
      { no: 47, name: "voice_calls_read_utterances", kind: "scalar", T: 8, opt: true },
    ];
    snapshot.messages[CURSOR_MESSAGE_NAMES["tool-call"]] = snapshot.messages[CURSOR_MESSAGE_NAMES["tool-call"]]!.filter(field => ![50, 72, 78].includes(field.no));
    expect(findCursorSchemaGaps(snapshot)).toEqual([]);
    expect([50, 72, 78].every(field => AGENT_KV_SCHEMAS["tool-call"].fields[field]?.oneof === "tool")).toBe(true);
    expect(cases).toHaveLength(38);
  });

  it.each(cases)("preserves $schema#$descriptor.no and known graph edges", async ({ schema, descriptor }) => {
    const f = fixture();
    const leaf = f.add(Buffer.from("existing authenticated continuation"));
    const root = f.wrap(schema, valueField(descriptor));
    const result = await f.walk(concatRoot(root, leaf));
    expect(result.complete).toBe(true);
    expect(result.blobs.map(blob => blob.id)).toContain(leaf);
    expect(result.limitReasons).toEqual([]);
  });

  it.each(cases)("keeps wrong-wire $schema#$descriptor.no blocked", async ({ schema, descriptor }) => {
    const f = fixture();
    const wrong = isLength(descriptor) ? numeric(descriptor.no, 1) : Buffer.concat([varint(descriptor.no * 8 + 5), Buffer.alloc(4)]);
    const result = await f.walk(f.wrap(schema, wrong));
    expect(result.complete).toBe(false);
    expect(result.limitReasons).toContain("schema");
  });

  it.each(["conversation-state", "agent-turn", "user-message", "tool-call", "truncated-tool-call"] as const)("still blocks new unknown fields in %s", async schema => {
    const f = fixture();
    const result = await f.walk(f.wrap(schema, bytes(500, Buffer.alloc(0))));
    expect(result.complete).toBe(false);
    expect(result.limitReasons).toContain("schema");
  });

  it.each([13, 15])("accepts both packed and unpacked AgentTurn#%i uint32 values", async field => {
    const f = fixture();
    const result = await f.walk(f.wrap("agent-turn", Buffer.concat([numeric(field, 3), numeric(field, 5), bytes(field, Buffer.concat([varint(7), varint(9)]))])));
    expect(result.complete).toBe(true);
    expect(AGENT_KV_SCHEMAS["agent-turn"].fields[field]?.repeated).toBe(true);
  });

  it("extracts current string metadata without treating a 32-byte value as a blob ID", () => {
    const result = extractAgentKvRootIds(`~${bytes(42, Buffer.alloc(32, 97)).toString("base64")}`);
    expect(result).toMatchObject({ complete: true, roots: [], limitReasons: [] });
  });

  it.each(cases.filter(({ descriptor }) => descriptor.repeated === true))("retains repeated metadata policy for $schema#$descriptor.no", ({ schema, descriptor }) => {
    expect(AGENT_KV_SCHEMAS[schema].fields[descriptor.no]?.repeated).toBe(true);
  });

  it.each(fields["tool-call"]!)("applies oneof replacement for current tool field $no", async descriptor => {
    const f = fixture();
    const obsolete = "ab".repeat(32);
    const current = bytes(descriptor.no, bytes(1, bytes(1, Buffer.from(obsolete))));
    const replaced = await f.walk(f.wrap("tool-call", Buffer.concat([readTool(obsolete), current])));
    expect(replaced.complete).toBe(true);
    expect(replaced.missing).toEqual([]);
    expect(f.lookup.mock.calls.some(([key]) => key === `${AGENT_KV_BLOB_PREFIX}${obsolete}`)).toBe(false);
    const selected = await f.walk(f.wrap("tool-call", Buffer.concat([current, readTool(obsolete)])));
    expect(selected.complete).toBe(false);
    expect(selected.missing.map(blob => blob.id)).toContain(obsolete);
  });

  it.each([50, 72, 78])("keeps historical ToolCall#%i readable after removal from current descriptors", async field => {
    const f = fixture();
    const result = await f.walk(f.wrap("tool-call", bytes(field, bytes(1, Buffer.alloc(0)))));
    expect(result.complete).toBe(true);
    expect(result.limitReasons).toEqual([]);
  });
});

// Public descriptors from the official 3.33.23 release.
const newFields: Partial<Record<Schema, CursorField[]>> = {
  "agent-turn": [
    {kind: "scalar", name: "preference_change_step_indices", no: 16, repeated: true, T: 13},
    {kind: "message", name: "run", no: 17, opt: true, T: "agent.v1.TurnRunRecord"},
    {kind: "scalar", name: "thread_id", no: 18, opt: true, T: 9},
    {kind: "scalar", name: "unfolded_step_indices", no: 19, repeated: true, T: 13},
  ],
  "conversation-state": [
    {kind: "scalar", name: "user_time_zone", no: 49, opt: true, T: 9},
    {kind: "scalar", name: "project_coordinator_system_section", no: 50, opt: true, T: 9},
    {kind: "scalar", name: "project_coordinator_system_section_communication_rules", no: 51, opt: true, T: 8},
    {kind: "message", name: "last_run", no: 52, opt: true, T: "agent.v1.TurnRunRecord"},
    {K: 9, kind: "map", name: "thread_summaries", no: 53, V: {kind: "message", T: "agent.v1.ThreadSummary"}},
    {kind: "message", name: "recent_thread_replies", no: 54, repeated: true, T: "agent.v1.ThreadReply"},
    {kind: "scalar", name: "turns_cleared", no: 55, opt: true, T: 8},
    {kind: "scalar", name: "project_prompt_turn_count", no: 56, opt: true, T: 13},
  ],
  "selected-context": [
    {kind: "message", name: "selected_repositories", no: 35, repeated: true, T: "agent.v1.SelectedRepository"},
    {kind: "message", name: "selected_environments", no: 36, repeated: true, T: "agent.v1.SelectedEnvironment"},
  ],
  "subagent-state": [
    {kind: "message", name: "attached_video_unavailable", no: 11, opt: true, T: "agent.v1.AttachedVideoUnavailable"},
  ],
  "tool-call": [
    {kind: "message", name: "stop_project_updates_tool_call", no: 93, oneof: "tool", T: "agent.v1.StopProjectUpdatesToolCall"},
    {kind: "message", name: "start_project_updates_tool_call", no: 94, oneof: "tool", T: "agent.v1.StartProjectUpdatesToolCall"},
    {kind: "message", name: "manage_access_tool_call", no: 95, oneof: "tool", T: "agent.v1.ManageAccessToolCall"},
    {kind: "message", name: "execute_tool_call", no: 1000, oneof: "tool", T: "agent.v1.ExecuteToolCall"},
  ],
  "user-message": [
    {kind: "scalar", name: "sender_time_zone", no: 38, opt: true, T: 9},
    {kind: "scalar", name: "reply_quote", no: 39, opt: true, T: 9},
    {kind: "scalar", name: "system_written_kickoff", no: 40, opt: true, T: 8},
  ],
};
const newCases: Case[] = (Object.entries(newFields) as [Schema, CursorField[]][]).flatMap(([schema, descriptors]) => descriptors.map(descriptor => ({ schema, descriptor })));

describe("Cursor 3.32 and 3.33 continuation metadata", () => {
  it.each(newCases)("preserves $schema#$descriptor.no without introducing blob edges", async ({ schema, descriptor }) => {
    const f = fixture();
    const leaf = f.add(Buffer.from("existing authenticated continuation"));
    const field = descriptor.kind === "map"
      ? bytes(descriptor.no, Buffer.concat([bytes(1, Buffer.from("thread")), bytes(2, bytes(3, Buffer.alloc(32, 97)))]))
      : valueField(descriptor);
    const result = await f.walk(concatRoot(f.wrap(schema, field), leaf));
    expect(result.complete).toBe(true);
    expect(result.blobs.map(blob => blob.id)).toContain(leaf);
    expect(result.missing).toEqual([]);
    const wrongWire = isLength(descriptor) || descriptor.kind === "map" ? numeric(descriptor.no, 1) : Buffer.concat([varint(descriptor.no * 8 + 5), Buffer.alloc(4)]);
    const malformed = await f.walk(f.wrap(schema, wrongWire));
    expect(malformed.complete).toBe(false);
  });

  it.each([16, 19])("accepts packed and unpacked turn indices for field %i", async field => {
    const f = fixture();
    const root = f.wrap("agent-turn", Buffer.concat([numeric(field, 1), bytes(field, Buffer.from([2, 3]))]));
    expect((await f.walk(root)).complete).toBe(true);
  });

  it.each([61, 62, 63, 64, 65, 66, 67])("retains historical ToolCall #%i", async field => {
    const f = fixture();
    expect((await f.walk(f.wrap("tool-call", bytes(field, Buffer.alloc(0))))).complete).toBe(true);
  });
});

describe("truncated tool previews follow the official required-blob policy", () => {
  it.each(["read", "task", "truncated"])("keeps a preview-only %s reference optional while retaining the original step", async mode => {
    const f = fixture();
    const absent = "ba".repeat(32);
    const original = f.add(bytes(1, Buffer.alloc(0)));
    const preview = mode === "read" ? readTool(absent) : mode === "task" ? bytes(19, bytes(2, bytes(1, bytes(1, bytes(2, readTool(absent))))))
      : bytes(34, Buffer.concat([bytes(1, Buffer.from(absent, "hex")), bytes(5, readTool(absent))]));
    const root = f.wrap("truncated-tool-call", Buffer.concat([bytes(1, Buffer.from(original, "hex")), bytes(5, preview)]));
    const result = await f.walk(root);
    expect(result.complete).toBe(true);
    expect(result.blobs.map(blob => blob.id)).toContain(original);
    expect(result.missing).toEqual([]);
    expect(result.tampered).toEqual([]);
    expect(f.lookup.mock.calls.some(([key]) => key === `${AGENT_KV_BLOB_PREFIX}${absent}`)).toBe(false);
    expect(f.lookup).toHaveBeenCalledTimes(f.rows.size);
  });

  it.each(["missing-original", "tampered-original"])("still protects %s even when the optional preview is present", async mode => {
    const f = fixture();
    const original = mode === "missing-original" ? "a1".repeat(32) : f.add(bytes(1, Buffer.alloc(0)));
    const preview = "a2".repeat(32);
    if (mode === "tampered-original") f.rows.set(`${AGENT_KV_BLOB_PREFIX}${original}`, Buffer.from("different bytes"));
    const root = f.wrap("truncated-tool-call", Buffer.concat([bytes(1, Buffer.from(original, "hex")), bytes(5, readTool(preview))]));
    const result = await f.walk(root);
    expect(result.complete).toBe(false);
    if (mode === "tampered-original") expect(result.tampered.map(blob => blob.id)).toContain(original);
    else expect(result.missing.map(blob => blob.id)).toContain(original);
    expect(f.lookup.mock.calls.some(([key]) => key === `${AGENT_KV_BLOB_PREFIX}${preview}`)).toBe(false);
  });

  it("does not descend into recursive preview metadata or invent missing data at the protobuf depth bound", async () => {
    const f = fixture();
    const leaf = "a4".repeat(32);
    let tool = readTool(leaf);
    for (let depth = 0; depth < 20; depth++) tool = bytes(34, bytes(5, tool));
    const root = f.wrap("tool-call", tool);
    const bounded = await f.walk(root, { limits: { maxProtobufDepth: 8 } });
    expect(bounded.complete).toBe(true);
    expect(bounded.limitReasons).toEqual([]);
    expect(bounded.missing).toEqual([]);
    expect(bounded.blobs.some(blob => blob.id === leaf)).toBe(false);
    expect(f.lookup.mock.calls.some(([key]) => key === `${AGENT_KV_BLOB_PREFIX}${leaf}`)).toBe(false);
    const tooShallow = await f.walk(root, { limits: { maxProtobufDepth: 1 } });
    expect(tooShallow.complete).toBe(false);
    expect(tooShallow.limitReasons).toContain("protobuf-depth");
  });

  it("retains exact missing-reference discovery at the node and byte work limits", async () => {
    const f = fixture();
    const leaf = f.add(bytes(1, bytes(1, Buffer.alloc(256, 97))));
    const root = f.wrap("truncated-tool-call", bytes(1, Buffer.from(leaf, "hex")));
    expect((await f.walk(root)).complete).toBe(true);
    const nodes = await f.walk(root, { limits: { maxNodes: 1 } });
    expect(nodes.complete).toBe(false);
    expect(nodes.limitReasons).toContain("nodes");
    const bytesLimited = await f.walk(root, { limits: { maxBytes: 64 } });
    expect(bytesLimited.complete).toBe(false);
    expect(bytesLimited.limitReasons).toContain("bytes");
  });

  it("preserves preview metadata without parsing its internal fields while blocking unknown fields in the actual truncated message", async () => {
    const f = fixture();
    const absent = "a3".repeat(32);
    const replaced = await f.walk(f.wrap("truncated-tool-call", Buffer.concat([bytes(5, readTool(absent)), bytes(5, bytes(82, Buffer.alloc(0)))])));
    expect(replaced.complete).toBe(true);
    expect(replaced.missing).toEqual([]);
    const unknown = await f.walk(f.wrap("truncated-tool-call", bytes(5, bytes(500, Buffer.alloc(0)))));
    expect(unknown.complete).toBe(true);
    expect(unknown.missing).toEqual([]);
    const unknownRequired = await f.walk(f.wrap("truncated-tool-call", bytes(500, Buffer.alloc(0))));
    expect(unknownRequired.complete).toBe(false);
    expect(unknownRequired.limitReasons).toContain("schema");
  });
});

function fixture() {
  const rows = new Map<string, Buffer>();
  const add = (value: Buffer): string => { const id = sha256(value); rows.set(`${AGENT_KV_BLOB_PREFIX}${id}`, value); return id; };
  const wrap = (schema: Schema, input: Buffer): string => {
    if (schema === "subagent-state") return `~${bytes(16, Buffer.concat([bytes(1, Buffer.from("agent")), bytes(2, input)])).toString("base64")}`;
    let value = schema === "selected-context" ? bytes(3, input) : input;
    if (schema === "truncated-tool-call") value = bytes(34, value);
    if (schema === "tool-call" || schema === "truncated-tool-call") value = bytes(2, Buffer.from(add(bytes(2, value)), "hex"));
    else if (schema === "user-message" || schema === "selected-context") value = bytes(1, Buffer.from(add(value), "hex"));
    if (schema !== "conversation-state") value = bytes(8, Buffer.from(add(bytes(1, value)), "hex"));
    return `~${value.toString("base64")}`;
  };
  const lookup = vi.fn(async (key: string) => { const value = rows.get(key); return value === undefined ? { status: "missing" as const } : { status: "found" as const, key, bytes: value }; });
  return { rows, add, wrap, lookup, walk: (state: string | readonly string[], options?: AgentKvWalkOptions) => walkAgentKvReachability(state, lookup, options) };
}
function mergeStates(states: string[]): string { return `~${Buffer.concat(states.map(state => Buffer.from(state.slice(1), "base64"))).toString("base64")}`; }
function concatRoot(state: string, leaf: string): string { return mergeStates([state, `~${bytes(1, Buffer.from(leaf, "hex")).toString("base64")}`]); }
function isLength(descriptor: CursorField): boolean { return descriptor.kind === "message" || descriptor.T === 9 || descriptor.T === 12; }
function valueField(descriptor: CursorField): Buffer { return isLength(descriptor) ? bytes(descriptor.no, descriptor.kind === "message" ? bytes(1, Buffer.alloc(0)) : Buffer.alloc(32, 97)) : numeric(descriptor.no, 1); }
function readTool(id: string): Buffer { return bytes(8, bytes(2, bytes(1, bytes(10, Buffer.from(id, "hex"))))); }
function numeric(field: number, value: number): Buffer { return Buffer.concat([varint(field * 8), varint(value)]); }
function bytes(field: number, payload: Buffer): Buffer { return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]); }
function varint(value: number): Buffer { const out: number[] = []; do { out.push((value & 127) | (value > 127 ? 128 : 0)); value = Math.floor(value / 128); } while (value); return Buffer.from(out); }
