import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as files from "../src/platform/files";
import type { CursorPaths } from "../src/platform/paths";
import { discoverWorkspacesDetailed, resetWorkspaceDiscoveryCache, resolveTargetWorkspace } from "../src/chat/workspace";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat), stat: vi.fn(actual.stat) };
});

const temporaryRoots: string[] = [];
const specials = ["empty-window", "ext-dev"];
const uri = "vscode-remote://ssh-remote+fixture-host/home/fixture/project";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fs.stat).mockReset();
  vi.mocked(fs.lstat).mockReset();
  resetWorkspaceDiscoveryCache();
  await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<CursorPaths> {
  const root = await fs.mkdtemp(join(tmpdir(), "cursor-workspace-specials-"));
  temporaryRoots.push(root);
  const workspaceStorageRoot = join(root, "workspaceStorage");
  await fs.mkdir(workspaceStorageRoot);
  return { workspaceStorageRoot } as CursorPaths;
}

async function directory(paths: CursorPaths, id: string, metadata?: string): Promise<void> {
  const root = join(paths.workspaceStorageRoot, id);
  await fs.mkdir(root, { recursive: true });
  if (metadata !== undefined) await fs.writeFile(join(root, "workspace.json"), metadata, "utf8");
}

describe("discovery of Cursor's special storage directories", () => {
  it("does not count only the two metadata-absent special directories as unreadable workspaces", async () => {
    const paths = await fixture();
    await Promise.all([...specials, "ordinary-missing", "ext-dev-other", "empty-window-other"].map(id => directory(paths, id)));
    await directory(paths, "known", JSON.stringify({ folder: uri }));
    const result = await discoverWorkspacesDetailed(paths);
    expect(result.workspaces).toEqual([{ id: "known", uri, basename: "project" }]);
    expect(result.unreadableIds).toEqual(["empty-window-other", "ext-dev-other", "ordinary-missing"]);
    const again = await discoverWorkspacesDetailed(paths);
    expect(again).toEqual(result);
  });

  it("discovers real metadata created later in the same special directories", async () => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id)));
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: [] });
    await Promise.all(specials.map(id => fs.writeFile(join(paths.workspaceStorageRoot, id, "workspace.json"), JSON.stringify({ folder: uri }))));
    const result = await discoverWorkspacesDetailed(paths);
    expect(result.workspaces.map(workspace => workspace.id)).toEqual(["empty-window", "ext-dev"]);
    expect(result.unreadableIds).toEqual([]);
    expect(resolveTargetWorkspace("foreign-source", uri, result.workspaces, {})).toBeNull();
  });

  it("keeps invalid metadata in same-named directories protected as unreadable", async () => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id, "{not valid workspace metadata")));
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: specials });
  });

  it.each(["EACCES", "ENOTDIR", "EIO"])("keeps special-directory metadata stat failures protected (%s)", async code => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id)));
    vi.spyOn(files, "pathExists").mockResolvedValue(true);
    vi.mocked(fs.stat).mockRejectedValue(Object.assign(new Error("Metadata unavailable"), { code }));
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: specials });
  });

  it("keeps dangling metadata symlinks protected when stat reports ENOENT", async () => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id)));
    const entry = await fs.lstat(paths.workspaceStorageRoot);
    vi.spyOn(entry, "isSymbolicLink").mockReturnValue(true);
    vi.spyOn(files, "pathExists").mockResolvedValue(true);
    vi.mocked(fs.stat).mockRejectedValue(Object.assign(new Error("Dangling metadata link"), { code: "ENOENT" }));
    vi.mocked(fs.lstat).mockResolvedValue(entry);
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: specials });
  });

  it.each(["EACCES", "ENOTDIR", "EIO"])("keeps uncertain metadata entry absence protected (%s)", async code => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id)));
    vi.spyOn(files, "pathExists").mockResolvedValue(true);
    vi.mocked(fs.stat).mockRejectedValue(Object.assign(new Error("Metadata stat unavailable"), { code: "ENOENT" }));
    vi.mocked(fs.lstat).mockRejectedValue(Object.assign(new Error("Metadata entry unavailable"), { code }));
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: specials });
  });

  it.each(["EACCES", "ENOENT"])("keeps failures after metadata was observed protected (%s)", async code => {
    const paths = await fixture();
    await Promise.all(specials.map(id => directory(paths, id, JSON.stringify({ folder: uri }))));
    vi.spyOn(files, "readFileWithinRoot").mockRejectedValue(Object.assign(new Error("Metadata read failed"), { code }));
    expect(await discoverWorkspacesDetailed(paths)).toEqual({ workspaces: [], unreadableIds: specials });
  });
});
