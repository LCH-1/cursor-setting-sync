import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ window: {}, extensions: { all: [] } }));

import {
  prepareWorkspaceConflictResolution,
  workspaceConflictResolutionIsCurrent,
} from "../src/helper/workspaceConflictMerge";
import {
  parseWorkspaceDatabaseSnapshot,
  serializeWorkspaceDatabaseSnapshot,
  type WorkspaceDatabaseSnapshot,
} from "../src/helper/workspaceDatabaseMerge";
import { sha256 } from "../src/protocol/canonical";
import { EventReconciler } from "../src/protocol/reconciler";
import { SyncRepository } from "../src/protocol/repository";
import { autoMergeConflicts } from "../src/sync/manager";
import type { ResourceSnapshot, SyncConflict } from "../src/types";

const RESOURCE_ID = "workspace-storage/empty-window%2Fstate.vscdb";
const HEADER_COLUMNS = ["workspaceId", "createdAt", "lastUpdatedAt", "isArchived", "isSubagent", "recency", "checkpointAt", "value"];

describe("shared multi-tip workspace conflict resolution", () => {
  it("merges the real old-two-identical/new-one shape and preserves all three parents", async () => {
    await withRepository(async repository => {
      const old = snapshot({ old: "old", shared: "old" });
      const conflict = await fork(repository, [old, old, snapshot({ new: "new", shared: "new" })]);
      const originals = repository.state.tips[RESOURCE_ID]!.map(tip => tip.versionId);
      const reads = vi.spyOn(repository, "tryReadVersion");
      expect(await autoMergeConflicts(repository, [conflict])).toBe(true);
      expect(reads).toHaveBeenCalledTimes(2);
      expect((await reconcile(repository)).conflicts).toHaveLength(0);
      const result = await repository.readVersion(repository.state.tips[RESOURCE_ID]![0]!.versionId);
      expect(new Set(result.change.parents)).toEqual(new Set(originals));
      expect(values(parseWorkspaceDatabaseSnapshot(result.content!))).toEqual({ new: "new", old: "old", shared: "new" });
      expect(result.change.metadata?.workspaceUri).toBe(null);
    });
  });

  it("unions four distinct roots and selects the replicated newest shared value and metadata", async () => {
    await withRepository(async repository => {
      const conflict = await fork(repository, [0, 1, 2, 3].map(index => snapshot({ [`key-${index}`]: `${index}`, shared: `${index}` })));
      const result = await prepareWorkspaceConflictResolution(repository, conflict);
      expect(result).not.toBeNull();
      expect(result!.parents).toHaveLength(4);
      expect(result!.metadata?.captureLabel).toBe("capture-3");
      expect(values(parseWorkspaceDatabaseSnapshot(result!.content))).toEqual({ "key-0": "0", "key-1": "1", "key-2": "2", "key-3": "3", shared: "3" });
    });
  });

  it("keeps older optional header values when the newest original contract lacks the column", async () => {
    await withRepository(async repository => {
      const oldest = headers(snapshot({ old: "old" }), true, "explorer");
      const middle = headers(snapshot({ middle: "middle" }), true, null, false);
      const newest = headers(snapshot({ new: "new" }), false, null);
      const result = await prepareWorkspaceConflictResolution(repository, await fork(repository, [oldest, middle, newest]));
      const table = parseWorkspaceDatabaseSnapshot(result!.content).tables.find(table => table.name === "composerHeaders")!;
      expect(table.rows[0]!.values.at(-1)).toEqual({ type: "text", value: "explorer" });
    });
  });

  it.each([null, ""])("honors the newest explicitly present optional value %j", async optional => {
    await withRepository(async repository => {
      const result = await prepareWorkspaceConflictResolution(repository, await fork(repository, [
        headers(snapshot({ old: "old" }), true, "explorer"),
        headers(snapshot({ middle: "middle" }), false, null),
        headers(snapshot({ new: "new" }), true, optional),
      ]));
      const row = parseWorkspaceDatabaseSnapshot(result!.content).tables.find(table => table.name === "composerHeaders")!.rows[0]!;
      expect(row.values.at(-1)).toEqual(optional === null ? { type: "null" } : { type: "text", value: optional });
    });
  });

  it("merges compatible based tips and preserves agreed deletion alongside every addition", async () => {
    await withRepository(async repository => {
      const conflict = await fork(repository, [snapshot({ a: "a" }), snapshot({ b: "b" }), snapshot({ c: "c" })], snapshot({ deleted: "base" }));
      const result = await prepareWorkspaceConflictResolution(repository, conflict);
      expect(values(parseWorkspaceDatabaseSnapshot(result!.content))).toEqual({ a: "a", b: "b", c: "c" });
      expect(result!.parents).toHaveLength(3);
    });
  });

  it("preserves based concurrent edits instead of picking a latest whole snapshot", async () => {
    await withRepository(async repository => {
      const conflict = await fork(repository, [snapshot({ key: "left" }), snapshot({ key: "right" }), snapshot({ key: "base", extra: "extra" })], snapshot({ key: "base" }));
      expect(await prepareWorkspaceConflictResolution(repository, conflict)).toBeNull();
      expect(await autoMergeConflicts(repository, [conflict])).toBe(false);
      expect(repository.state.tips[RESOURCE_ID]).toHaveLength(3);
    });
  });

  it("does not promote old-schema deletions to authoritative optional-column deletions in a based fold", async () => {
    await withRepository(async repository => {
      const base = headers(snapshot({}), true, "explorer");
      const conflict = await fork(repository, [headers(snapshot({ a: "a" }), false, null, false), headers(snapshot({ b: "b" }), false, null, false), headers(snapshot({ c: "c" }), true, "explorer")], base);
      const warnings: string[] = [];
      expect(await prepareWorkspaceConflictResolution(repository, conflict, { onWarning: warning => warnings.push(warning) })).toBeNull();
      expect(warnings[0]).toContain("different table or column contracts");
      expect(repository.state.tips[RESOURCE_ID]).toHaveLength(3);
    });
  });

  it("keeps the existing two-tip mixed-schema deletion guard", async () => {
    await withRepository(async repository => {
      const base = headers(snapshot({}), true, "explorer");
      const conflict = await fork(repository, [headers(snapshot({ a: "a" }), false, null, false), headers(snapshot({ b: "b" }), true, "explorer")], base);
      expect(await prepareWorkspaceConflictResolution(repository, conflict)).toBeNull();
    });
  });

  it.each(["version-restore", "checkpoint-marker", "agent-kv-enrichment"])("preserves the protected two-tip %s survivor", async syncOrigin => {
    await withRepository(async repository => {
      const base = snapshot({ key: "base" });
      const parent = await publish(repository, base, []);
      await publish(repository, base, [parent]);
      const restored = resource(snapshot({ key: "restored" }), [parent]);
      restored.metadata!.syncOrigin = syncOrigin;
      await repository.publish([restored], []);
      const conflict = (await reconcile(repository)).conflicts[0]!;
      expect(await prepareWorkspaceConflictResolution(repository, conflict)).toBeNull();
    });
  });

  it("does not resolve multi-tip deletes", async () => {
    await withRepository(async repository => {
      await fork(repository, [snapshot({ a: "a" }), snapshot({ b: "b" })]);
      await repository.publish([], [{ resourceId: RESOURCE_ID, kind: "workspace-storage", parents: [], semanticHash: "0".repeat(64), metadata: { relativePath: "empty-window/state.vscdb" } }]);
      const conflict = (await reconcile(repository)).conflicts[0]!;
      const reads = vi.spyOn(repository, "tryReadVersion");
      expect(await autoMergeConflicts(repository, [conflict])).toBe(false);
      expect(reads).not.toHaveBeenCalled();
    });
  });

  it.each(["version-restore", "checkpoint-marker", "agent-kv-enrichment"])("preserves a protected %s survivor beside duplicate base reassertions", async syncOrigin => {
    await withRepository(async repository => {
      const base = snapshot({ key: "base" });
      const parent = await publish(repository, base, []);
      await publish(repository, base, [parent]);
      await publish(repository, base, [parent]);
      const restored = resource(snapshot({ key: "restored" }), [parent]);
      restored.metadata!.syncOrigin = syncOrigin;
      await repository.publish([restored], []);
      const conflict = (await reconcile(repository)).conflicts[0]!;
      expect(repository.state.tips[RESOURCE_ID]).toHaveLength(3);
      expect(await prepareWorkspaceConflictResolution(repository, conflict)).toBeNull();
    });
  });

  it("retains the existing ordinary two-tip trivial survivor's exact bytes and metadata", async () => {
    await withRepository(async repository => {
      const base = snapshot({ key: "base" });
      const parent = await publish(repository, base, []);
      const survivor = snapshot({ key: "changed" });
      survivor.tables[0]!.rows.push({ key: "memento/workbench.parts.editor", values: [{ type: "text", value: "local-layout" }] });
      const captured = resource(survivor, [parent], "changed-first");
      await repository.publish([captured], []);
      await publish(repository, base, [parent], "unchanged-later");
      const conflict = (await reconcile(repository)).conflicts[0]!;
      const result = await prepareWorkspaceConflictResolution(repository, conflict);
      expect(result!.content).toEqual(captured.content);
      expect(result!.semanticHash).toBe(captured.semanticHash);
      expect(result!.metadata?.captureLabel).toBe("changed-first");
    });
  });

  it.each(["unsupported", "workspace-mismatch", "semantic-hash", "malformed", "metadata-mismatch"])("retains original tips when a %s source fails validation", async failure => {
    await withRepository(async repository => {
      await publish(repository, snapshot({ valid: "valid" }), []);
      await publish(repository, snapshot({ valid2: "valid2" }), []);
      const bad = resource(snapshot({ bad: "bad" }), []);
      if (failure === "unsupported") bad.content = Buffer.from(JSON.stringify({ ...snapshot({}), version: 2 }));
      if (failure === "workspace-mismatch") bad.content = serializeWorkspaceDatabaseSnapshot({ ...snapshot({}), workspaceId: "other" });
      if (failure === "malformed") bad.content = Buffer.from("{broken-json");
      bad.semanticHash = failure === "semantic-hash" ? "1".repeat(64) : sha256(bad.content);
      if (failure === "metadata-mismatch") bad.metadata!.relativePath = "other/state.vscdb";
      await repository.publish([bad], []);
      const conflict = (await reconcile(repository)).conflicts[0]!;
      const warnings: string[] = [];
      expect(await prepareWorkspaceConflictResolution(repository, conflict, { onWarning: warning => warnings.push(warning) })).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(repository.state.tips[RESOURCE_ID]).toHaveLength(3);
    });
  });

  it("retains original tips and reports authentication failure", async () => {
    await withRepository(async repository => {
      const conflict = await fork(repository, [snapshot({ a: "a" }), snapshot({ b: "b" }), snapshot({ c: "c" })]);
      vi.spyOn(repository, "tryReadVersionMetadata").mockRejectedValueOnce(new Error("Authentication failed"));
      const warnings: string[] = [];
      expect(await prepareWorkspaceConflictResolution(repository, conflict, { onWarning: warning => warnings.push(warning) })).toBeNull();
      expect(warnings[0]).toContain("could not be safely read or parsed");
      expect(repository.state.tips[RESOURCE_ID]).toHaveLength(3);
    });
  });

  it("rechecks local policy and the exact current tip set after asynchronous reads", async () => {
    await withRepository(async repository => {
      const conflict = await fork(repository, [snapshot({ a: "a" }), snapshot({ b: "b" }), snapshot({ c: "c" })]);
      let allowed = true;
      const originalRead = repository.tryReadVersion.bind(repository);
      const reads = vi.spyOn(repository, "tryReadVersion").mockImplementation(async id => {
        const data = await originalRead(id);
        allowed = false;
        return data;
      });
      expect(await prepareWorkspaceConflictResolution(repository, conflict, { tipsAllowed: () => allowed })).toBeNull();
      reads.mockRestore();
      const result = await prepareWorkspaceConflictResolution(repository, conflict);
      expect(workspaceConflictResolutionIsCurrent(repository, result!)).toBe(true);
      repository.state.tips[RESOURCE_ID]!.pop();
      expect(workspaceConflictResolutionIsCurrent(repository, result!)).toBe(false);
    });
  });
});

function snapshot(rows: Record<string, string>): WorkspaceDatabaseSnapshot {
  return { format: "cursor-setting-sync.workspace-database", version: 1, workspaceId: "empty-window", sqliteUserVersion: 0,
    tables: [{ name: "ItemTable", keyColumn: "key", columns: ["value"], rows: [] },
      { name: "cursorDiskKV", keyColumn: "key", columns: ["value"], rows: Object.entries(rows).map(([key, value]) => ({ key, values: [{ type: "text", value }] })) }] };
}

function headers(base: WorkspaceDatabaseSnapshot, optionalColumn: boolean, optional: string | null, row = true): WorkspaceDatabaseSnapshot {
  return { ...base, tables: [...base.tables, { name: "composerHeaders", keyColumn: "composerId",
    columns: [...HEADER_COLUMNS, ...(optionalColumn ? ["subagentTypeName"] : [])],
    rows: row ? [{ key: "composer-a", values: [...HEADER_COLUMNS.map(() => ({ type: "null" } as const)),
      ...(optionalColumn ? [optional === null ? { type: "null" } as const : { type: "text", value: optional } as const] : [])] }] : [] }] };
}

function resource(value: WorkspaceDatabaseSnapshot, parents: string[], captureLabel = "capture"): ResourceSnapshot {
  const content = serializeWorkspaceDatabaseSnapshot(value);
  return { resourceId: RESOURCE_ID, kind: "workspace-storage", content, semanticHash: sha256(content), parents,
    metadata: { relativePath: "empty-window/state.vscdb", workspaceId: "empty-window", workspaceUri: null, captureLabel } };
}

async function publish(repository: SyncRepository, value: WorkspaceDatabaseSnapshot, parents: string[], label = "capture"): Promise<string> {
  return `${(await repository.publish([resource(value, parents, label)], [])).eventHash}#0`;
}

async function fork(repository: SyncRepository, tips: WorkspaceDatabaseSnapshot[], base?: WorkspaceDatabaseSnapshot): Promise<SyncConflict> {
  const parents = base === undefined ? [] : [await publish(repository, base, [])];
  for (const [index, tip] of tips.entries()) await publish(repository, tip, parents, `capture-${index}`);
  return (await reconcile(repository)).conflicts[0]!;
}

async function reconcile(repository: SyncRepository) {
  return new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
}

function values(value: WorkspaceDatabaseSnapshot): Record<string, string | null> {
  return Object.fromEntries(value.tables.find(table => table.name === "cursorDiskKV")!.rows.map(row => [row.key, row.values[0]!.type === "text" ? row.values[0]!.value : null]));
}

async function withRepository(run: (repository: SyncRepository) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "cursor-ws-multi-"));
  try {
    const repository = await SyncRepository.create(join(root, "repo"), join(root, "state"), "a sufficiently long test passphrase", 64 * 1024 * 1024,
      { extensionVersion: "1.0.24", cursorVersion: "3.24.12", vscodeVersion: "1.128.0" });
    await run(repository);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
