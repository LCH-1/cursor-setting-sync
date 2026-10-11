import { afterEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { repairWorkspaceDatabaseIfSafe, replayInterruptedWorkspaceDatabaseRepairs, type WorkspaceDatabaseRepairOptions } from "../src/helper/workspaceDatabaseRepair";

const KEY = "memento/workbench.parts.editor";
const PLACEHOLDER = "zemento/workbench.parts.editor";
const roots: string[] = [];
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => Promise<void>),
  link: null as null | ((from: string, to: string) => Promise<void>),
  unlink: null as null | ((path: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof FsPromises>();
  return { ...original,
    rename: async (...args: Parameters<typeof original.rename>) => { await faults.rename?.(String(args[0]), String(args[1])); await original.rename(...args); },
    link: async (...args: Parameters<typeof original.link>) => { await faults.link?.(String(args[0]), String(args[1])); await original.link(...args); },
    unlink: async (...args: Parameters<typeof original.unlink>) => { await faults.unlink?.(String(args[0])); await original.unlink(...args); },
  };
});
afterEach(async () => {
  faults.rename = null; faults.link = null; faults.unlink = null;
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

interface Fixture { path: string; root: string; backups: string; workspaces: string; options: WorkspaceDatabaseRepairOptions }

describe("narrow offline workspace database recovery", () => {
  it("leaves a healthy main, empty WAL, SHM and workspace identity byte-for-byte untouched", async () => {
    const f = await fixture();
    await writeFile(`${f.path}-wal`, Buffer.alloc(0));
    await writeFile(`${f.path}-shm`, "a spent synthetic shared-memory file");
    const before = await liveBytes(f);
    expect(await repairWorkspaceDatabaseIfSafe(f.options)).toEqual({ status: "healthy" });
    expect(await liveBytes(f)).toEqual(before);
    expect((await readdir(dirname(f.path))).some(name => name.startsWith(".cursor-sync-workspace-repair-"))).toBe(false);
  });

  it("preserves every other rowid, storage class, raw cell, full schema and numeric JSON lexeme", async () => {
    const f = await fixture();
    const first = '{ "editorpart.state" : {"huge":900719925474099312345,"decimal":1.2300e+4,"escaped":"\\u0061"} }';
    const second = '{"added":[null,true,{"nested":"value"}],"timestamp":-0}';
    await damage(f, first, second);
    await writeFile(`${f.path}-wal`, Buffer.alloc(0));
    await writeFile(`${f.path}-shm`, "spent-shm");
    const before = await liveBytes(f);
    const source = audit(f.path);
    const result = await repairWorkspaceDatabaseIfSafe(f.options);
    expect(result.status).toBe("repaired");
    expect(result.counts).toEqual({ sourceRows: 9, candidateRows: 8, consolidatedRows: 1 });
    expect(await readFile(join(result.backupPath!, "state.vscdb"))).toEqual(before.main);
    expect(await readFile(join(result.backupPath!, "state.vscdb-shm"))).toEqual(before.shm);
    expect(await readFile(join(result.backupPath!, "workspace.json"))).toEqual(before.identity);
    const fixed = audit(f.path);
    expect(fixed.integrity).toEqual(["ok"]);
    expect(fixed.schema).toEqual(source.schema);
    expect(fixed.meta).toEqual(source.meta);
    expect(fixed.others).toEqual(source.others);
    expect(fixed.editors).toHaveLength(1);
    expect(fixed.editors[0]).toEqual({ rowid: "100", type: "text", text: '{"editorpart.state" : {"huge":900719925474099312345,"decimal":1.2300e+4,"escaped":"\\u0061"},"added":[null,true,{"nested":"value"}],"timestamp":-0}' });
    expect((await liveBytes(f)).identity).toEqual(before.identity);
    const journal = JSON.parse(await readFile(result.journalPath!, "utf8")) as { stagePath: string };
    const immutable = await readFile(join(journal.stagePath, "candidate.vscdb"));
    expect((await lstat(f.path)).nlink).toBe(1);
    expect(await repairWorkspaceDatabaseIfSafe(f.options)).toEqual({ status: "healthy" });
    const edited = new DatabaseSync(f.path); edited.prepare("UPDATE ItemTable SET value=? WHERE key='type-0'").run("new local edit"); edited.close();
    expect(await readFile(join(journal.stagePath, "candidate.vscdb"))).toEqual(immutable);
    expect(await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline })).toEqual({ results: [] });
  });

  it("rebuilds an index-only fault without changing any logical row", async () => {
    const f = await fixture();
    await damage(f, '{"keep":1}', '{"added":2}', false);
    const source = audit(f.path);
    const result = await repairWorkspaceDatabaseIfSafe(f.options);
    expect(result.status).toBe("repaired");
    expect(result.counts?.consolidatedRows).toBe(0);
    const fixed = audit(f.path);
    expect(fixed.integrity).toEqual(["ok"]);
    expect({ ...fixed, integrity: [] }).toEqual({ ...source, integrity: [] });
  });

  it.each([
    ['{"same":1}', '{"same":2}', "overlapping-memento-fields"],
    ['{"nested":{"x":1,"x":2}}', '{"added":2}', "duplicate-memento-json-field"],
    ['{"keep":1,}', '{"added":2}', "invalid-memento-json"],
    ['{/*comment*/"keep":1}', '{"added":2}', "invalid-memento-json"],
    ['{"huge":1e9999}', '{"added":2}', "nonfinite-memento-json-number"],
    ['{"keep":1}', Buffer.from('{"added":2}'), "unsupported-memento-storage"],
    ['{"keep":1}', Buffer.from([0xff]), "unsupported-memento-storage"],
  ] as const)("refuses an unsafe duplicate (%s) without mutation", async (first, second, reason) => {
    const f = await fixture();
    await damage(f, first, second);
    const before = await liveBytes(f);
    expect(await repairWorkspaceDatabaseIfSafe(f.options)).toEqual({ status: "refused", reason });
    expect(await liveBytes(f)).toEqual(before);
  });

  it.each(["-wal", "-journal"])("refuses a nonempty %s even when the main is readable", async suffix => {
    const f = await fixture(); await damage(f);
    await writeFile(`${f.path}${suffix}`, "uncommitted-data");
    const before = await liveBytes(f);
    expect((await repairWorkspaceDatabaseIfSafe(f.options)).reason).toBe("nonempty-transaction-sidecar");
    expect(await liveBytes(f)).toEqual(before);
  });

  it("refuses an unknown duplicate key and invalid UTF-8 stored as TEXT", async () => {
    const f = await fixture(); await damage(f);
    const bytes = await readFile(f.path); const sourceKey = Buffer.from(KEY); const unknownKey = Buffer.from("memento/workbench.parts.editoR");
    let offset = bytes.indexOf(sourceKey); let replacements = 0;
    while (offset >= 0) { unknownKey.copy(bytes, offset); replacements++; offset = bytes.indexOf(sourceKey, offset + sourceKey.length); }
    expect(replacements).toBe(3);
    await writeFile(f.path, bytes);
    const before = await readFile(f.path);
    expect((await repairWorkspaceDatabaseIfSafe(f.options)).reason).toBe("unsupported-duplicate-key");
    expect(await readFile(f.path)).toEqual(before);
    const g = await fixture(); await damage(g, '{"keep":1}', Buffer.from([0xff]), true, true);
    const invalid = await readFile(g.path);
    expect((await repairWorkspaceDatabaseIfSafe(g.options)).reason).toBe("invalid-memento-utf8");
    expect(await readFile(g.path)).toEqual(invalid);
  });

  it.each(["workspace.json", "-wal", "-shm"])("rejects a changed %s after inspection before any source mutation", async suffix => {
    const f = await fixture(); await damage(f);
    const main = await readFile(f.path); const changedPath = suffix === "workspace.json" ? join(dirname(f.path), suffix) : `${f.path}${suffix}`;
    let calls = 0;
    const result = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { calls++; if (calls === 3) await writeFile(changedPath, "fresh generation"); } });
    expect(result.reason).toBe("database-generation-changed"); expect(result.recoveryRequired).toBeUndefined();
    expect(await readFile(f.path)).toEqual(main); expect((await readFile(changedPath)).toString()).toBe("fresh generation");
  });

  it("rejects unsupported schema and bounded row overflow without altering the source", async () => {
    const f = await fixture();
    const db = new DatabaseSync(f.path);
    db.exec("CREATE TRIGGER preserve_unknown AFTER INSERT ON cursorDiskKV BEGIN SELECT 1; END"); db.close();
    await damage(f);
    const before = await liveBytes(f);
    expect((await repairWorkspaceDatabaseIfSafe(f.options)).reason).toBe("unsupported-schema-object");
    expect(await liveBytes(f)).toEqual(before);
    const g = await fixture(); await damage(g); const second = await liveBytes(g);
    expect((await repairWorkspaceDatabaseIfSafe({ ...g.options, limits: { maxRows: 1 } })).reason).toBe("row-budget-exceeded");
    expect(await liveBytes(g)).toEqual(second);
  });

  it("guards workspace identity and a changed main after inspection", async () => {
    const f = await fixture(); await damage(f);
    const before = await liveBytes(f);
    expect((await repairWorkspaceDatabaseIfSafe({ ...f.options, expectedWorkspaceJsonSha256: "0".repeat(64) })).reason).toBe("workspace-identity-changed");
    expect(await liveBytes(f)).toEqual(before);
    let calls = 0;
    const changed = Buffer.from(before.main); changed[60] = changed[60]! ^ 1;
    const result = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { calls++; if (calls === 3) await writeFile(f.path, changed); } });
    expect(result.reason).toBe("database-generation-changed");
    expect(await readFile(f.path)).toEqual(changed);
  });

  it("recovers an interruption with the main displaced and restores every original byte", async () => {
    const f = await fixture(); await damage(f);
    await writeFile(`${f.path}-wal`, Buffer.alloc(0)); await writeFile(`${f.path}-shm`, "spent-shm");
    const before = await liveBytes(f);
    const failed = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => {
      if (!await present(f.path)) throw new Error("Synthetic Cursor reopening.");
    } });
    expect(failed.status).toBe("refused"); expect(failed.journalPath).toBeDefined(); expect(await present(f.path)).toBe(false);
    expect(failed.recoveryRequired).toBe(true);
    const replay = await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline });
    expect(replay.results.map(result => result.status)).toEqual(["recovered"]);
    expect(await liveBytes(f)).toEqual(before);
    expect((await repairWorkspaceDatabaseIfSafe(f.options)).status).toBe("repaired");
  });

  it("rolls back an ordinary single failure in the same invocation before returning", async () => {
    const f = await fixture(); await damage(f);
    await writeFile(`${f.path}-wal`, Buffer.alloc(0)); await writeFile(`${f.path}-shm`, "spent-shm");
    const before = await liveBytes(f);
    let injected = false;
    const result = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => {
      if (!injected && !await present(f.path)) { injected = true; throw new Error("One synthetic failure"); }
    } });
    expect(result.status).toBe("refused"); expect(injected).toBe(true);
    expect(result.recoveryRequired).toBeUndefined();
    expect(await liveBytes(f)).toEqual(before);
    expect(await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline })).toEqual({ results: [] });
  });

  it("completes a published interruption and refuses an unexpected new target generation", async () => {
    const f = await fixture(); await damage(f);
    const source = await readFile(f.path);
    const failed = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => {
      if (await present(f.path) && !(await readFile(f.path)).equals(source)) throw new Error("Synthetic stop after publication.");
    } });
    expect(failed.status).toBe("refused");
    const replay = await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline });
    expect(replay.results.map(result => result.status)).toEqual(["completed"]);
    expect(audit(f.path).integrity).toEqual(["ok"]);
    const g = await fixture(); await damage(g);
    const newMain = Buffer.from("new generation must remain");
    const other = await repairWorkspaceDatabaseIfSafe({ ...g.options, assertOffline: async () => {
      if (!await present(g.path)) await writeFile(g.path, newMain);
    } });
    expect(other.status).toBe("refused");
    expect(other.recoveryRequired).toBe(true);
    const rejected = await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: g.backups, workspaceStorageRoot: g.workspaces, assertOffline: g.options.assertOffline });
    expect(rejected.results.map(result => result.reason)).toEqual(["database-generation-changed"]);
    expect(await readFile(g.path)).toEqual(newMain);
  });

  it("rejects a tampered journal outside the allowed workspace root", async () => {
    const f = await fixture(); await damage(f);
    const failed = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { if (!await present(f.path)) throw new Error("stop"); } });
    const journal = JSON.parse(await readFile(failed.journalPath!, "utf8")) as { databasePath: string };
    journal.databasePath = join(f.root, "outside", "state.vscdb");
    await writeFile(failed.journalPath!, JSON.stringify(journal));
    let guards = 0;
    const replay = await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: async () => { guards++; } });
    expect(replay.results[0]?.reason).toBe("repair-target-outside-workspaces"); expect(guards).toBe(0);
  });

  it("propagates the offline guard before mutation and refuses a changed raw backup during replay", async () => {
    const f = await fixture(); await damage(f);
    const before = await liveBytes(f); const reopened = new Error("Synthetic Cursor reopened");
    await expect(repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { throw reopened; } })).rejects.toBe(reopened);
    expect(await liveBytes(f)).toEqual(before);
    const failed = await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { if (!await present(f.path)) throw reopened; } });
    await writeFile(join(failed.backupPath!, "state.vscdb"), "changed backup");
    const replay = await replayInterruptedWorkspaceDatabaseRepairs({ backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline });
    expect(replay.results[0]?.reason).toBe("raw-backup-mismatch");
    expect(await present(f.path)).toBe(false);
  });

  it.each(["rename", "link"] as const)("preserves a generation that arrives at the final %s race", async operation => {
    const f = await fixture(); await damage(f);
    const original = await readFile(f.path); const fresh = Buffer.from(original); fresh[60] = fresh[60]! ^ 1;
    if (operation === "rename") faults.rename = async (from, to) => {
      if (from === f.path && to.endsWith("displaced.vscdb")) { faults.rename = null; await writeFile(f.path, fresh); }
    };
    else faults.link = async (from, to) => {
      if (to === f.path && from.endsWith("publish.vscdb")) { faults.link = null; await writeFile(f.path, fresh); }
    };
    const result = await repairWorkspaceDatabaseIfSafe(f.options);
    expect(result.status).toBe("refused"); expect(result.recoveryRequired).toBe(true);
    const journal = JSON.parse(await readFile(result.journalPath!, "utf8")) as { stagePath: string };
    expect(await readFile(operation === "rename" ? join(journal.stagePath, "displaced.vscdb") : f.path)).toEqual(fresh);
    expect(await readFile(join(result.backupPath!, "state.vscdb"))).toEqual(original);
  });

  it("cleans the publication hardlink after a link/unlink interruption without changing immutable evidence", async () => {
    const f = await fixture(); await damage(f);
    faults.unlink = async path => { if (path.endsWith("publish.vscdb")) { faults.unlink = null; throw new Error("One unlink failure"); } };
    const result = await repairWorkspaceDatabaseIfSafe(f.options);
    expect(result.status).toBe("repaired");
    const journal = JSON.parse(await readFile(result.journalPath!, "utf8")) as { stagePath: string };
    expect(await present(join(journal.stagePath, "publish.vscdb"))).toBe(false);
    expect((await lstat(f.path)).nlink).toBe(1);
    const immutable = await readFile(join(journal.stagePath, "candidate.vscdb"));
    const edited = new DatabaseSync(f.path); edited.prepare("UPDATE ItemTable SET value=? WHERE key='type-0'").run("local edit"); edited.close();
    expect(await readFile(join(journal.stagePath, "candidate.vscdb"))).toEqual(immutable);
  });

  it("refuses a filesystem without hardlinks before parking a sidecar or displacing the main", async () => {
    const f = await fixture(); await damage(f);
    await writeFile(`${f.path}-wal`, Buffer.alloc(0)); await writeFile(`${f.path}-shm`, "spent-shm");
    const before = await liveBytes(f);
    faults.link = async (_from, to) => { if (to.endsWith("link-probe.vscdb")) throw new Error("Synthetic filesystem does not support hardlinks"); };
    const result = await repairWorkspaceDatabaseIfSafe(f.options);
    expect(result).toEqual({ status: "refused", reason: "repair-operation-failed" });
    expect(await liveBytes(f)).toEqual(before);
    await expect(lstat(f.backups)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(dirname(f.path))).some(name => name.startsWith(".cursor-sync-workspace-repair-"))).toBe(false);
  });

  it("resumes a sidecar restore link/unlink interruption and removes every active alias", async () => {
    const f = await fixture(); await damage(f);
    await writeFile(`${f.path}-wal`, Buffer.alloc(0)); await writeFile(`${f.path}-shm`, "spent-shm");
    const before = await liveBytes(f);
    await repairWorkspaceDatabaseIfSafe({ ...f.options, assertOffline: async () => { if (!await present(f.path)) throw new Error("reopened"); } });
    faults.unlink = async path => { if (path.endsWith("parked-shm")) { faults.unlink = null; throw new Error("One unlink failure"); } };
    const options = { backupRoot: f.backups, workspaceStorageRoot: f.workspaces, assertOffline: f.options.assertOffline };
    expect((await replayInterruptedWorkspaceDatabaseRepairs(options)).results[0]?.status).toBe("refused");
    expect((await lstat(`${f.path}-shm`)).nlink).toBe(2);
    expect((await replayInterruptedWorkspaceDatabaseRepairs(options)).results[0]?.status).toBe("recovered");
    expect(await liveBytes(f)).toEqual(before);
    expect((await lstat(f.path)).nlink).toBe(1); expect((await lstat(`${f.path}-wal`)).nlink).toBe(1); expect((await lstat(`${f.path}-shm`)).nlink).toBe(1);
  });
});

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "workspace-repair-")); roots.push(root);
  const workspaces = join(root, "ws"); const directory = join(workspaces, "test-workspace");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "state.vscdb"); const backups = join(root, "storage");
  await writeFile(join(directory, "workspace.json"), '{"folder":"file:///synthetic"}');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA page_size=4096; PRAGMA user_version=7; PRAGMA application_id=123;
    CREATE TABLE ItemTable(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
    CREATE TABLE cursorDiskKV(key TEXT UNIQUE ON CONFLICT REPLACE,value BLOB);
    CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT,subagentTypeName TEXT);
    CREATE INDEX headers_created ON composerHeaders(createdAt)`);
  db.prepare("INSERT INTO ItemTable(rowid,key,value) VALUES(1,?,?)").run(KEY, '{"keep":1}');
  const values = ["ordinary", Buffer.from([0, 255, 17]), null, 9_007_199_254_740_993n, 1.25];
  for (const [index, value] of values.entries()) db.prepare("INSERT INTO ItemTable(rowid,key,value) VALUES(?,?,?)").run(index + 10, `type-${index}`, value);
  db.prepare("INSERT INTO cursorDiskKV(rowid,key,value) VALUES(55,?,?)").run("local", Buffer.from([3, 4, 5]));
  db.prepare("INSERT INTO composerHeaders(rowid,composerId,createdAt,value,subagentTypeName) VALUES(88,?,9,?,?)").run("synthetic-composer", "{}", "synthetic-subagent");
  db.close();
  return { root, path, backups, workspaces, options: { databasePath: path, backupRoot: backups, workspaceStorageRoot: workspaces, assertOffline: async () => undefined } };
}

async function damage(f: Fixture, first = '{"keep":1}', second: string | Buffer = '{"added":2}', duplicate = true, textBytes = false): Promise<void> {
  const db = new DatabaseSync(f.path);
  db.prepare("UPDATE ItemTable SET value=? WHERE key=?").run(first, KEY);
  db.prepare(`INSERT INTO ItemTable(rowid,key,value) VALUES(100,?,${textBytes ? "CAST(? AS TEXT)" : "?"})`).run(PLACEHOLDER, second);
  const tableRoot = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='ItemTable'").get()!.rootpage);
  const indexRoot = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='sqlite_autoindex_ItemTable_1'").get()!.rootpage);
  db.close();
  const bytes = await readFile(f.path); const pageSize = bytes.readUInt16BE(16);
  const table = bytes.subarray((tableRoot - 1) * pageSize, tableRoot * pageSize);
  expect(table[0]).toBe(0x0d);
  const placeholder = Buffer.from(PLACEHOLDER); const position = table.indexOf(placeholder);
  expect(position).toBeGreaterThan(0);
  if (duplicate) Buffer.from(KEY).copy(table, position);
  const index = bytes.subarray((indexRoot - 1) * pageSize, indexRoot * pageSize);
  expect(index[0]).toBe(0x0a);
  const cells: Buffer[] = []; let removed = 0;
  for (let i = 0; i < index.readUInt16BE(3); i++) {
    const offset = index.readUInt16BE(8 + i * 2); const length = varint(index, offset);
    const cell = Buffer.from(index.subarray(offset, offset + length.bytes + length.value));
    if (cell.includes(placeholder)) removed++; else cells.push(cell);
  }
  expect(removed).toBe(1);
  index.fill(0); index[0] = 0x0a; index.writeUInt16BE(cells.length, 3);
  let cursor = pageSize;
  for (const [i, cell] of cells.entries()) { cursor -= cell.length; cell.copy(index, cursor); index.writeUInt16BE(cursor, 8 + i * 2); }
  index.writeUInt16BE(cursor, 5);
  await writeFile(f.path, bytes);
  expect(audit(f.path).integrity.every(error => error === "wrong # of entries in index sqlite_autoindex_ItemTable_1" || /^row \d+ missing from index sqlite_autoindex_ItemTable_1$/.test(error))).toBe(true);
}

function varint(bytes: Buffer, start: number): { value: number; bytes: number } {
  let value = 0;
  for (let i = 0; i < 8; i++) { const byte = bytes[start + i]!; value = value * 128 + (byte & 127); if (byte < 128) return { value, bytes: i + 1 }; }
  throw new Error("Oversized synthetic cell");
}
function audit(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
    const integrity = db.prepare("PRAGMA integrity_check").all().map(row => String(row.integrity_check));
    const meta = ["user_version", "application_id", "page_size", "encoding"].map(name => db.prepare(`PRAGMA ${name}`).get());
    const others = ["ItemTable", "cursorDiskKV", "composerHeaders"].map(name => {
      const columns = db.prepare(`PRAGMA table_info(${name})`).all().map(column => String(column.name));
      const cells = columns.flatMap((column, i) => [`typeof("${column}") AS t${i}`, `hex(CAST("${column}" AS BLOB)) AS v${i}`]);
      const statement = db.prepare(`SELECT rowid AS id,${cells.join(",")} FROM ${name} NOT INDEXED ${name === "ItemTable" ? "WHERE key<>?" : ""} ORDER BY rowid`);
      statement.setReadBigInts(true);
      return statement.all(...(name === "ItemTable" ? [KEY] : [])).map(row => ({ ...row, id: String(row.id) }));
    });
    const editors = db.prepare("SELECT rowid,typeof(value) AS type,value FROM ItemTable NOT INDEXED WHERE key=? ORDER BY rowid"); editors.setReadBigInts(true);
    return { schema, integrity, meta, others, editors: editors.all(KEY).map(row => ({ rowid: String(row.rowid), type: row.type, text: row.value })) };
  } finally { db.close(); }
}
async function present(path: string): Promise<boolean> { try { await readFile(path); return true; } catch { return false; } }
async function liveBytes(f: Fixture) {
  const optional = async (path: string) => present(path).then(found => found ? readFile(path) : null);
  return { main: await readFile(f.path), wal: await optional(`${f.path}-wal`), shm: await optional(`${f.path}-shm`), journal: await optional(`${f.path}-journal`), identity: await readFile(join(dirname(f.path), "workspace.json")) };
}
