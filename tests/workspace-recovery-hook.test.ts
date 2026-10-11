import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as workspaceDatabaseMerge from "../src/helper/workspaceDatabaseMerge";
import type { CursorPaths } from "../src/platform/paths";
import { createIgnoreMatcher, EMPTY_IGNORE_MATCHER } from "../src/resources/ignorePatterns";
import {
  WorkspaceDatabaseRecoveryRequiredError,
  WorkspaceStorageAdapter,
  workspaceStorageResourceId,
} from "../src/resources/workspaceStorage";
import type { WorkspaceDatabaseRecoveryCandidate } from "../src/resources/workspaceStorage";

const URI = "vscode-remote://ssh-remote+test/project";
const QUICK_CHECK_FAILURE = "SQLite quick_check failed: row 2 missing from index sqlite_autoindex_ItemTable_1";
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("the workspace adapter's offline recovery boundary", () => {
  it.each(["ignored", "folderless", "imagesOnly"] as const)("does not inspect or repair a database excluded by %s", async mode => {
    const f = await createFixture("actual", mode === "folderless" ? null : URI);
    const before = await readFile(f.databasePath);
    const capture = vi.spyOn(workspaceDatabaseMerge, "captureWorkspaceDatabaseSnapshot").mockImplementation(() => { throw new Error(QUICK_CHECK_FAILURE); });
    const recover = vi.fn(async () => ({ retry: true }));
    const adapter = new WorkspaceStorageAdapter(f.paths, {}, undefined,
      mode === "ignored" ? createIgnoreMatcher([URI]) : EMPTY_IGNORE_MATCHER,
      mode === "imagesOnly", { recoverDatabase: recover });
    try {
      const scan = await adapter.scan({});
      expect(capture).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
      expect(await readFile(f.databasePath)).toEqual(before);
      expect(scan.snapshots.some(snapshot => snapshot.metadata?.relativePath === "actual/state.vscdb")).toBe(false);
      expect(scan.warnings).toEqual([]);
      if (mode === "imagesOnly") {
        expect(scan.snapshots.map(snapshot => snapshot.metadata?.relativePath)).toEqual(["actual/images/keep.png"]);
      }
    } finally { await adapter.dispose(); }
  });

  it("repairs the mapped actual directory while retaining the canonical resource identity", async () => {
    const f = await createFixture("mapped-b");
    const capture = vi.spyOn(workspaceDatabaseMerge, "captureWorkspaceDatabaseSnapshot")
      .mockImplementationOnce(() => { throw new Error(QUICK_CHECK_FAILURE); })
      .mockReturnValue(healthyCapture("canonical-a"));
    const notice = "Safely repaired the local workspace database.";
    const recover = vi.fn(async (candidate: WorkspaceDatabaseRecoveryCandidate) => {
      await writeFile(candidate.path, "repaired actual generation");
      return { retry: true, notice };
    });
    const adapter = new WorkspaceStorageAdapter(f.paths, { "canonical-a": "mapped-b" }, undefined,
      EMPTY_IGNORE_MATCHER, false, { recoverDatabase: recover });
    try {
      const scan = await adapter.scan({});
      expect(recover).toHaveBeenCalledExactlyOnceWith({ path: f.databasePath, actualWorkspaceId: "mapped-b",
        actualRelativePath: "mapped-b/state.vscdb", resourceId: workspaceStorageResourceId("canonical-a/state.vscdb"), workspaceUri: URI });
      expect(capture).toHaveBeenCalledTimes(2);
      expect(capture).toHaveBeenLastCalledWith(f.databasePath, expect.objectContaining({ workspaceId: "canonical-a", databaseWorkspaceId: "mapped-b" }));
      const snapshot = scan.snapshots.find(snapshot => snapshot.resourceId === workspaceStorageResourceId("canonical-a/state.vscdb"))!;
      expect(snapshot.metadata).toMatchObject({ relativePath: "canonical-a/state.vscdb", workspaceId: "canonical-a", workspaceUri: URI });
      expect(workspaceDatabaseMerge.parseWorkspaceDatabaseSnapshot(snapshot.content).workspaceId).toBe("canonical-a");
      expect(scan.warnings).toEqual([]);
      expect(scan.notices).toContain(notice);
      expect(await readFile(f.databasePath, "utf8")).toBe("repaired actual generation");
    } finally { await adapter.dispose(); }
  });

  it("attempts a failed generation once but admits a later database generation", async () => {
    const f = await createFixture();
    vi.spyOn(workspaceDatabaseMerge, "captureWorkspaceDatabaseSnapshot").mockImplementation(() => { throw new Error(QUICK_CHECK_FAILURE); });
    const recover = vi.fn(async () => ({ retry: false, reason: "overlapping-memento-fields" }));
    const adapter = new WorkspaceStorageAdapter(f.paths, {}, undefined, EMPTY_IGNORE_MATCHER, false, { recoverDatabase: recover });
    try {
      for (let pass = 0; pass < 4; pass += 1) {
        const scan = await adapter.scan({});
        expect(scan.snapshots.some(snapshot => snapshot.resourceId === f.resourceId)).toBe(false);
        expect(scan.warnings.some(warning => warning.includes("SQLite quick_check failed:"))).toBe(true);
        expect(adapter.scanStatus().deferredResourceIds).toContain(f.resourceId);
      }
      expect(recover).toHaveBeenCalledTimes(1);
      await writeFile(f.databasePath, "a different and longer failed database generation");
      const next = await adapter.scan({});
      expect(next.warnings.some(warning => warning.includes("overlapping-memento-fields"))).toBe(true);
      expect(recover).toHaveBeenCalledTimes(2);
    } finally { await adapter.dispose(); }
  });

  it("keeps a failed recapture as a warning despite a successful recovery callback", async () => {
    const f = await createFixture();
    const capture = vi.spyOn(workspaceDatabaseMerge, "captureWorkspaceDatabaseSnapshot").mockImplementation(() => { throw new Error(QUICK_CHECK_FAILURE); });
    const notice = "A recovery callback reported success.";
    const recover = vi.fn(async () => ({ retry: true, notice }));
    const adapter = new WorkspaceStorageAdapter(f.paths, {}, undefined, EMPTY_IGNORE_MATCHER, false, { recoverDatabase: recover });
    try {
      const scan = await adapter.scan({});
      expect(capture).toHaveBeenCalledTimes(2);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(scan.warnings.some(warning => warning.includes("SQLite quick_check failed:"))).toBe(true);
      expect(scan.notices ?? []).not.toContain(notice);
      expect(scan.snapshots.some(snapshot => snapshot.resourceId === f.resourceId)).toBe(false);
      expect(adapter.scanStatus().complete).toBe(false);
      expect(adapter.scanStatus().deferredResourceIds).toContain(f.resourceId);
      await adapter.scan({});
      expect(recover).toHaveBeenCalledTimes(1);
    } finally { await adapter.dispose(); }
  });

  it("propagates unresolved recovery instead of converting a fatal interruption to a scan warning", async () => {
    const f = await createFixture();
    const before = await readFile(f.databasePath);
    vi.spyOn(workspaceDatabaseMerge, "captureWorkspaceDatabaseSnapshot").mockImplementation(() => { throw new Error(QUICK_CHECK_FAILURE); });
    const failure = new WorkspaceDatabaseRecoveryRequiredError("The original database is still displaced; recovery is required.");
    const recover = vi.fn(async () => { throw failure; });
    const adapter = new WorkspaceStorageAdapter(f.paths, {}, undefined, EMPTY_IGNORE_MATCHER, false, { recoverDatabase: recover });
    try {
      await expect(adapter.scan({})).rejects.toBe(failure);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(await readFile(f.databasePath)).toEqual(before);
    } finally { await adapter.dispose(); }
  });
});

function healthyCapture(workspaceId: string): workspaceDatabaseMerge.CaptureWorkspaceDatabaseResult {
  return { warnings: [], snapshot: { format: workspaceDatabaseMerge.WORKSPACE_DATABASE_SNAPSHOT_FORMAT, version: 1,
    workspaceId, sqliteUserVersion: 0, tables: [
      { name: "ItemTable", keyColumn: "key", columns: ["value"], rows: [] },
      { name: "cursorDiskKV", keyColumn: "key", columns: ["value"], rows: [{ key: "local", values: [{ type: "text", value: "preserved" }] }] },
    ] } };
}

async function createFixture(workspaceId = "actual", uri: string | null = URI) {
  const root = await mkdtemp(join(tmpdir(), "cursor-workspace-recovery-hook-"));
  roots.push(root);
  const userDataRoot = join(root, "User");
  const cursorHome = join(root, ".cursor");
  const workspaceStorageRoot = join(userDataRoot, "workspaceStorage");
  const directory = join(workspaceStorageRoot, workspaceId);
  await mkdir(join(directory, "images"), { recursive: true });
  await writeFile(join(directory, "workspace.json"), JSON.stringify(uri === null ? {} : { folder: uri }));
  const databasePath = join(directory, "state.vscdb");
  await writeFile(databasePath, "synthetic failed database generation");
  await writeFile(join(directory, "images/keep.png"), "preserved image");
  const extensionStorage = join(root, "extension-storage");
  const paths: CursorPaths = { appRoot: root, userDataRoot, globalStorageRoot: join(userDataRoot, "globalStorage"),
    globalDatabase: join(root, "global-state.vscdb"), workspaceStorageRoot, profilesRoot: join(userDataRoot, "profiles"),
    snippetsRoot: join(userDataRoot, "snippets"), promptsRoot: join(userDataRoot, "prompts"), userTasks: join(userDataRoot, "tasks.json"),
    userMcp: join(userDataRoot, "mcp.json"), cursorHome, cursorMcp: join(cursorHome, "mcp.json"), cursorCliConfig: join(cursorHome, "cli-config.json"),
    cursorCommands: join(cursorHome, "commands"), cursorSkills: join(cursorHome, "skills"), cursorRules: join(cursorHome, "rules"),
    cursorProjects: join(cursorHome, "projects"), cursorChats: join(cursorHome, "chats"), cursorAcpSessions: join(cursorHome, "acp-sessions"),
    cursorExtensionsManifest: join(cursorHome, "extensions/extensions.json"), extensionStorage, helperScript: join(root, "helper.js") };
  return { paths, databasePath, resourceId: workspaceStorageResourceId(`${workspaceId}/state.vscdb`) };
}
