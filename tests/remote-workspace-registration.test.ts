import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canRegisterRemoteWorkspaceIdentity,
  MAX_REMOTE_WORKSPACE_URI_BYTES,
  readApprovedRemoteWorkspaceRegistration,
  registerRemoteWorkspaceIdentity,
} from "../src/chat/remoteWorkspaceRegistration";

vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal<typeof fs>() }));

const roots: string[] = [];
const URI = "vscode-remote://ssh-remote+synthetic-server/home/user/project";
const md5 = (value: string) => createHash("md5").update(value, "utf8").digest("hex");
const sourceFor = (uri = URI) => ({ sourceWorkspaceId: md5(uri), sourceWorkspaceUri: uri });
const approvedMetadata = (source = sourceFor()) => ({ folder: source.sourceWorkspaceUri,
  cursorSettingSync: {remoteRegistration: 1, workspaceId: source.sourceWorkspaceId} });

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "cursor-remote-registration-"));
  roots.push(root);
  const paths = { workspaceStorageRoot: join(root, "workspaceStorage"), extensionStorage: join(root, "extensionStorage") };
  await Promise.all([fs.mkdir(paths.workspaceStorageRoot), fs.mkdir(paths.extensionStorage)]);
  const source = sourceFor();
  const target = join(paths.workspaceStorageRoot, source.sourceWorkspaceId);
  return { root, paths, source, target, metadata: join(target, "workspace.json") };
}

describe("approved remote workspace identity registration", () => {
  it("publishes only the exact source workspace identity and leaves DB creation to the helper", async () => {
    const f = await fixture();
    expect(canRegisterRemoteWorkspaceIdentity(f.source)).toBe(true);
    expect(await registerRemoteWorkspaceIdentity(f.paths, f.source)).toEqual({ id: f.source.sourceWorkspaceId, uri: URI, created: true });
    expect(JSON.parse(await fs.readFile(f.metadata, "utf8"))).toEqual(approvedMetadata());
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(true);
    expect(await fs.readdir(f.target)).toEqual(["workspace.json"]);
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([f.source.sourceWorkspaceId]);
    expect(await fs.readdir(f.paths.extensionStorage)).toEqual([]);
    expect((await fs.stat(f.metadata)).nlink).toBe(1);
  });

  it("hashes the raw encoded URI and preserves it without normalizing the registered folder", async () => {
    const f = await fixture();
    const descriptor = Buffer.from('{"hostName":"synthetic-server"}').toString("hex");
    const uri = `vscode-remote://ssh-remote%2B${descriptor}/home/user/project/`;
    const source = sourceFor(uri);
    expect(source.sourceWorkspaceId).not.toBe(f.source.sourceWorkspaceId);
    expect(canRegisterRemoteWorkspaceIdentity(source)).toBe(true);
    expect(canRegisterRemoteWorkspaceIdentity({ ...source, sourceWorkspaceId: md5(URI) })).toBe(false);
    expect(await registerRemoteWorkspaceIdentity(f.paths, source)).toEqual({ id: md5(uri), uri, created: true });
    expect(JSON.parse(await fs.readFile(join(f.paths.workspaceStorageRoot, md5(uri), "workspace.json"), "utf8"))).toEqual(approvedMetadata(source));
  });

  it.each([
    "file:///tmp/project",
    "vscode-remote://dev-container+synthetic/workspace",
    "vscode-remote://ssh-remote+server",
    "vscode-remote://ssh-remote+server/project?query=1",
    "vscode-remote://ssh-remote+server/project#fragment",
    "vscode-remote://ssh-remote+server/project/../other",
    "vscode-remote://ssh-remote+server/project/%2e%2e/other",
    "vscode-remote://ssh-remote+server/project/%00",
    "vscode-remote://ssh-remote+server/project/%5cother",
    "vscode-remote://ssh-remote+server/project/%ZZ",
    "vscode-remote://ssh-remote+server/project/\ud800",
    `vscode-remote://ssh-remote+server/${"a".repeat(MAX_REMOTE_WORKSPACE_URI_BYTES)}`,
    `vscode-remote://ssh-remote+server/${"한".repeat(6_000)}`,
  ])("rejects an unsafe or over-budget source without filesystem work (%#)", async uri => {
    const source = sourceFor(uri);
    expect(canRegisterRemoteWorkspaceIdentity(source)).toBe(false);
    const open = vi.spyOn(fs, "open");
    await expect(registerRemoteWorkspaceIdentity({ workspaceStorageRoot: "/unused", extensionStorage: "/unused" }, source))
      .rejects.toThrow("verified workspace identity");
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["../outside", "a".repeat(32), md5(URI).toUpperCase(), `${md5(URI)}-extra`])("rejects an unverified source ID (%s)", id => {
    expect(canRegisterRemoteWorkspaceIdentity({ sourceWorkspaceId: id, sourceWorkspaceUri: URI })).toBe(false);
  });

  it("returns an existing exact identity without touching its native database or sidecars", async () => {
    const f = await fixture();
    await fs.mkdir(f.target);
    const metadata = Buffer.from(`{\n  "folder": ${JSON.stringify(URI)}\n}\n`);
    await fs.writeFile(f.metadata, metadata);
    const databasePath = join(f.target, "state.vscdb");
    const database = new DatabaseSync(databasePath);
    try { database.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)"); database.prepare("INSERT INTO ItemTable VALUES (?,?)").run("synthetic", Buffer.from([0, 1, 255])); }
    finally { database.close(); }
    const before = await fs.readFile(databasePath);
    await fs.writeFile(`${databasePath}-wal`, "existing-wal-preserved");
    await fs.writeFile(`${databasePath}-shm`, "existing-shm-preserved");
    const beforeMetadataStat = await fs.stat(f.metadata, { bigint: true });
    const open = vi.spyOn(fs, "open");
    expect(await registerRemoteWorkspaceIdentity(f.paths, f.source)).toEqual({ id: f.source.sourceWorkspaceId, uri: URI, created: false });
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(false);
    expect(await fs.readFile(databasePath)).toEqual(before);
    expect(await fs.readFile(f.metadata)).toEqual(metadata);
    expect((await fs.stat(f.metadata, { bigint: true })).mtimeNs).toBe(beforeMetadataStat.mtimeNs);
    expect(await fs.readFile(`${databasePath}-wal`, "utf8")).toBe("existing-wal-preserved");
    expect(await fs.readFile(`${databasePath}-shm`, "utf8")).toBe("existing-shm-preserved");
    expect(open.mock.calls.every(([path]) => String(path).endsWith("workspace.json"))).toBe(true);
  });

  it.each(["empty", "database", "missing-folder"]) ("preserves an existing unknown directory instead of claiming it (%s)", async mode => {
    const f = await fixture();
    await fs.mkdir(f.target);
    if (mode === "database") await fs.writeFile(join(f.target, "state.vscdb"), "existing-database");
    if (mode === "missing-folder") await fs.writeFile(f.metadata, "{}");
    const filesBefore = await fs.readdir(f.target);
    await expect(registerRemoteWorkspaceIdentity(f.paths, f.source)).rejects.toThrow();
    expect(await fs.readdir(f.target)).toEqual(filesBefore);
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([f.source.sourceWorkspaceId]);
    if (mode === "database") expect(await fs.readFile(join(f.target, "state.vscdb"), "utf8")).toBe("existing-database");
  });

  it.each([
    JSON.stringify({ folder: "vscode-remote://ssh-remote+another-server/home/user/project" }),
    `{"folder":${JSON.stringify(URI)},"folder":${JSON.stringify(URI)}}`,
    `{"folder":${JSON.stringify(URI)},"workspace":"file:///unrelated.code-workspace"}`,
    `{"folder":${JSON.stringify(URI)},}`,
    `{"folder":${JSON.stringify(URI)}}//comment`,
    Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
    Buffer.from(`\ufeff${JSON.stringify({ folder: URI })}`, "utf8"),
    Buffer.alloc(65_537, 32),
  ])("preserves conflicting, ambiguous or invalid existing metadata (%#)", async content => {
    const f = await fixture();
    await fs.mkdir(f.target);
    await fs.writeFile(f.metadata, content);
    const before = await fs.readFile(f.metadata);
    await expect(registerRemoteWorkspaceIdentity(f.paths, f.source)).rejects.toThrow();
    expect(await fs.readFile(f.metadata)).toEqual(before);
    expect(await fs.readdir(f.target)).toEqual(["workspace.json"]);
  });

  it("is idempotent after a successful registration", async () => {
    const f = await fixture();
    const first = await registerRemoteWorkspaceIdentity(f.paths, f.source);
    const before = await fs.stat(f.metadata, { bigint: true });
    expect(first.created).toBe(true);
    expect((await registerRemoteWorkspaceIdentity(f.paths, f.source)).created).toBe(false);
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(true);
    const after = await fs.stat(f.metadata, { bigint: true });
    expect({ino:after.ino,mtime:after.mtimeNs,ctime:after.ctimeNs}).toEqual({ino:before.ino,mtime:before.mtimeNs,ctime:before.ctimeNs});
  });

  it.each(["root", "ancestor", "target", "metadata"] as const)("rejects a linked %s without modifying its destination", async linkAt => {
    const f = await fixture();
    const outside = join(f.root, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(join(outside, "sentinel"), "preserved");
    let paths = f.paths;
    if (linkAt === "root") {
      const linkedRoot = join(f.root, "linked-root");
      await fs.symlink(outside, linkedRoot, "junction");
      paths = {...paths,workspaceStorageRoot:linkedRoot};
    } else if (linkAt === "ancestor") {
      await fs.mkdir(join(outside, "workspaceStorage"));
      const linkedParent = join(f.root, "linked-parent");
      await fs.symlink(outside, linkedParent, "junction");
      paths = {...paths,workspaceStorageRoot:join(linkedParent,"workspaceStorage")};
    } else if (linkAt === "target") {
      await fs.symlink(outside, f.target, "junction");
    } else {
      await fs.mkdir(f.target);
      await fs.symlink(outside, f.metadata, "junction");
    }
    await expect(registerRemoteWorkspaceIdentity(paths, f.source)).rejects.toThrow();
    expect(await readApprovedRemoteWorkspaceRegistration(paths,f.source)).toBe(false);
    expect(await fs.readFile(join(outside,"sentinel"),"utf8")).toBe("preserved");
    expect(await fs.readdir(outside)).not.toContain("workspace.json");
  });

  it("never overwrites a metadata file concurrently created in its new directory", async () => {
    const f = await fixture();
    const originalMkdir=fs.mkdir;
    const concurrent=JSON.stringify({folder:"vscode-remote://ssh-remote+concurrent/home/other"});
    vi.spyOn(fs,"mkdir").mockImplementation(async (path,options) => {
      const result=await originalMkdir(path,options);
      if(String(path)===f.target){await fs.writeFile(f.metadata,concurrent);await fs.writeFile(join(f.target,"state.vscdb"),"new-owner-db");}
      return result;
    });
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow();
    expect(await fs.readFile(f.metadata,"utf8")).toBe(concurrent);
    expect(await fs.readFile(join(f.target,"state.vscdb"),"utf8")).toBe("new-owner-db");
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([f.source.sourceWorkspaceId]);
  });

  it("detects a post-publication metadata edit and preserves the edited file", async () => {
    const f = await fixture();
    const originalLink=fs.link;
    const concurrent=JSON.stringify({folder:"vscode-remote://ssh-remote+changed/home/changed"});
    vi.spyOn(fs,"link").mockImplementation(async (source,target) => {
      await originalLink(source,target);
      if(String(target)===f.metadata)await fs.writeFile(target,concurrent);
    });
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow("changed during publication");
    expect(await fs.readFile(f.metadata,"utf8")).toBe(concurrent);
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([f.source.sourceWorkspaceId]);
  });

  it("refuses metadata that changes after a safe existing-file read", async () => {
    const f = await fixture();
    await fs.mkdir(f.target);
    await fs.writeFile(f.metadata,JSON.stringify({folder:URI}));
    const edited=JSON.stringify({folder:"vscode-remote://ssh-remote+new-owner/home/new-project"});
    const originalOpen=fs.open;
    vi.spyOn(fs,"open").mockImplementation(async (path,flags,mode) => {
      const handle=await originalOpen(path,flags,mode);
      if(String(path)===f.metadata){
        const close=handle.close.bind(handle);
        vi.spyOn(handle,"close").mockImplementationOnce(async()=>{await close();await fs.writeFile(f.metadata,edited);});
      }
      return handle;
    });
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow("changed while it was verified");
    expect(await fs.readFile(f.metadata,"utf8")).toBe(edited);
    expect(await fs.readdir(f.target)).toEqual(["workspace.json"]);
  });

  it("cleans only its own empty directory when exclusive publication fails", async () => {
    const f = await fixture();
    vi.spyOn(fs,"link").mockRejectedValue(Object.assign(new Error("synthetic publication failure"),{code:"EIO"}));
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow("synthetic publication failure");
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([]);
    expect(await fs.readdir(f.paths.extensionStorage)).toEqual([]);
  });

  it("does not delete a foreign directory created during a failed publication", async () => {
    const f = await fixture();
    const moved=join(f.root,"our-empty-directory");
    vi.spyOn(fs,"link").mockImplementation(async () => {
      await fs.rename(f.target,moved);await fs.mkdir(f.target);await fs.writeFile(join(f.target,"foreign-data"),"preserved");
      throw new Error("directory replaced");
    });
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow("directory replaced");
    expect(await fs.readFile(join(f.target,"foreign-data"),"utf8")).toBe("preserved");
    expect(await fs.readdir(moved)).toEqual([]);
  });

  it("allows concurrent attempts to publish at most one complete identity", async () => {
    const f = await fixture();
    const results=await Promise.allSettled([registerRemoteWorkspaceIdentity(f.paths,f.source),registerRemoteWorkspaceIdentity(f.paths,f.source)]);
    expect(results.filter(result=>result.status==="fulfilled"&&result.value.created)).toHaveLength(1);
    expect(results.some(result=>result.status==="fulfilled")).toBe(true);
    expect(JSON.parse(await fs.readFile(f.metadata,"utf8"))).toEqual(approvedMetadata());
    expect(await fs.readdir(f.target)).toEqual(["workspace.json"]);
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([f.source.sourceWorkspaceId]);
    expect((await fs.stat(f.metadata)).nlink).toBe(1);
  });

  it("does not create or approve a missing local registration merely by reading it", async () => {
    const f=await fixture();
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(false);
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,{...f.source,sourceWorkspaceId:"0".repeat(32)})).toBe(false);
    expect(await fs.readdir(f.paths.workspaceStorageRoot)).toEqual([]);
  });

  it.each([
    {remoteRegistration:2,workspaceId:md5(URI)},
    {remoteRegistration:"1",workspaceId:md5(URI)},
    {remoteRegistration:1,workspaceId:"0".repeat(32)},
    {remoteRegistration:1},
    {workspaceId:md5(URI)},
    {remoteRegistration:1,workspaceId:md5(URI),unrecognized:true},
    null,
    [],
  ])("preserves and refuses an unsupported local approval marker (%#)",async marker=>{
    const f=await fixture();await fs.mkdir(f.target);
    const bytes=Buffer.from(JSON.stringify({folder:URI,cursorSettingSync:marker}));await fs.writeFile(f.metadata,bytes);
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(false);
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow();
    expect(await fs.readFile(f.metadata)).toEqual(bytes);
    expect(await fs.readdir(f.target)).toEqual(["workspace.json"]);
  });

  it("refuses duplicate JSON keys inside an otherwise matching approval marker",async()=>{
    const f=await fixture();await fs.mkdir(f.target);
    const bytes=Buffer.from(`{"folder":${JSON.stringify(URI)},"cursorSettingSync":{"remoteRegistration":1,"workspaceId":"${f.source.sourceWorkspaceId}","remoteRegistration":1}}`);
    await fs.writeFile(f.metadata,bytes);
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(false);
    await expect(registerRemoteWorkspaceIdentity(f.paths,f.source)).rejects.toThrow();
    expect(await fs.readFile(f.metadata)).toEqual(bytes);
  });

  it("does not approve a receipt modified after its safe read",async()=>{
    const f=await fixture();await registerRemoteWorkspaceIdentity(f.paths,f.source);
    const changed=JSON.stringify({folder:URI,cursorSettingSync:{remoteRegistration:2,workspaceId:f.source.sourceWorkspaceId}});
    const originalOpen=fs.open;
    vi.spyOn(fs,"open").mockImplementation(async(path,flags,mode)=>{
      const handle=await originalOpen(path,flags,mode);
      if(String(path)===f.metadata){
        const close=handle.close.bind(handle);
        vi.spyOn(handle,"close").mockImplementationOnce(async()=>{await close();await fs.writeFile(f.metadata,changed);});
      }
      return handle;
    });
    expect(await readApprovedRemoteWorkspaceRegistration(f.paths,f.source)).toBe(false);
    expect(await fs.readFile(f.metadata,"utf8")).toBe(changed);
  });
});
