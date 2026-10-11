import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { parseTree, type Node as JsonNode, type ParseError } from "jsonc-parser";
import { writeJsonAtomic } from "../platform/files";
import { openDatabase, type DatabaseSync, type SqliteStorageValue } from "../platform/sqlite";
import { buffersFitJsonStructureBudget } from "../protocol/jsonStructure";

const EDITOR_MEMENTO = "memento/workbench.parts.editor";
const INDEX = "sqlite_autoindex_ItemTable_1";
const STAGE_PREFIX = ".cursor-sync-workspace-repair-";
const SUFFIXES = ["", "-wal", "-shm", "-journal", "workspace.json"] as const;
type Suffix = typeof SUFFIXES[number];
type Bundle = Record<Suffix, string | null>;
type Guard = () => Promise<void>;

export interface WorkspaceDatabaseRepairOptions {
  databasePath: string;
  backupRoot: string;
  assertOffline: Guard;
  heartbeat?: () => void;
  workspaceStorageRoot?: string;
  expectedWorkspaceJsonSha256?: string;
  limits?: { maxDatabaseBytes?: number; maxRows?: number; maxValueBytes?: number };
}

export interface WorkspaceDatabaseRepairResult {
  status: "healthy" | "repaired" | "refused";
  reason?: string;
  backupPath?: string;
  journalPath?: string;
  counts?: { sourceRows: number; candidateRows: number; consolidatedRows: number };
  recoveryRequired?: boolean;
}

export interface WorkspaceDatabaseRepairReplayOptions {
  backupRoot: string;
  workspaceStorageRoot: string;
  assertOffline: Guard;
  heartbeat?: () => void;
}

export interface WorkspaceDatabaseRepairReplayResult {
  results: Array<{
    databasePath: string;
    status: "recovered" | "completed" | "refused";
    reason?: string;
    backupPath: string;
    journalPath: string;
  }>;
}

interface Journal {
  version: 1;
  databasePath: string;
  stagePath: string;
  backupPath: string;
  source: Bundle;
  candidateSha256: string;
  phase: "prepared" | "parked" | "displaced" | "published" | "complete" | "recovered";
}
interface SchemaEntry { type: string; name: string; tbl_name: string; sql: string | null }
interface Cell { type: string; value: SqliteStorageValue }
interface Row { rowid: bigint; cells: Cell[] }
interface Table { name: string; columns: string[]; rows: Row[]; layout: string }
interface Image {
  schema: SchemaEntry[];
  tables: Table[];
  meta: { userVersion: number; applicationId: number; pageSize: number; autoVacuum: number };
}
class Refusal extends Error { constructor(readonly code: string) { super(code); } }
function refuse(code: string): never { throw new Refusal(code); }
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const fileFor = (path: string, suffix: Suffix): string => suffix === "workspace.json" ? join(dirname(path), suffix) : `${path}${suffix}`;

/** Repairs only a completely readable rowid database with the known ItemTable index fault. */
export async function repairWorkspaceDatabaseIfSafe(options: WorkspaceDatabaseRepairOptions): Promise<WorkspaceDatabaseRepairResult> {
  const originalGuard = options.assertOffline;
  let offlineFailure: unknown;
  options = { ...options, assertOffline: async () => {
    try { await originalGuard(); } catch (error) { offlineFailure = error; throw error; }
  } };
  const databasePath = resolve(options.databasePath);
  let backupPath: string | undefined;
  let journalPath: string | undefined;
  let stagePath: string | undefined;
  let activeJournal: Journal | undefined;
  let liveMutationStarted = false;
  try {
    if (basename(databasePath) !== "state.vscdb") refuse("unsupported-database-path");
    if (options.workspaceStorageRoot !== undefined) assertScope(databasePath, options.workspaceStorageRoot);
    await plainPath(databasePath);
    await options.assertOffline();
    const source = await bundle(databasePath, options.limits?.maxDatabaseBytes ?? 32 * 1024 * 1024);
    if (source[""] === null) refuse("missing-database");
    if (options.expectedWorkspaceJsonSha256 !== undefined && source["workspace.json"] !== options.expectedWorkspaceJsonSha256) refuse("workspace-identity-changed");
    await requireSpentSidecars(databasePath);
    const repairId = randomUUID();
    stagePath = join(dirname(databasePath), `${STAGE_PREFIX}${repairId}`);
    if (process.platform === "win32" && join(stagePath, "candidate.vscdb").length > 250) refuse("repair-path-too-long");
    await mkdir(stagePath, { mode: 0o700 });
    await plainPath(stagePath);
    const inspectPath = join(stagePath, "inspect.vscdb");
    await copyFile(databasePath, inspectPath);
    await assertBundle(databasePath, source, options.assertOffline);
    const inspection = inspect(inspectPath, options);
    if (inspection.errors.length === 1 && inspection.errors[0] === "ok") return { status: "healthy" };
    if (inspection.errors.length === 0 || inspection.errors.length >= 1000 || !inspection.errors.every(allowedIndexError)) refuse("unsupported-integrity-failure");
    const image = readImage(inspectPath, options);
    const expected = consolidate(image);
    options.heartbeat?.();
    const candidatePath = join(stagePath, "candidate.vscdb");
    rebuild(candidatePath, expected, options);
    verifyCandidate(candidatePath, expected, options);
    await syncFile(candidatePath);
    const candidateSha256 = await fileHash(candidatePath);
    if (candidateSha256 === null) refuse("missing-candidate");
    const publicationPath = join(stagePath, "publish.vscdb");
    await copyFile(candidatePath, publicationPath);
    await syncFile(publicationPath);
    if (await fileHash(publicationPath) !== candidateSha256) refuse("publication-copy-mismatch");
    await assertBundle(databasePath, source, options.assertOffline);
    const probePath = join(stagePath, "link-probe.vscdb");
    await link(publicationPath, probePath);
    await unlink(probePath);
    if ((await lstat(publicationPath)).nlink !== 1) refuse("publication-copy-linked");
    await assertBundle(databasePath, source, options.assertOffline);
    const roots = await repairDirectories(options.backupRoot);
    backupPath = join(roots.backups, repairId);
    await mkdir(backupPath, { mode: 0o700 });
    await plainPath(backupPath);
    await assertBundle(databasePath, source, options.assertOffline);
    for (const suffix of SUFFIXES) {
      if (source[suffix] !== null) {
        await copyFile(fileFor(databasePath, suffix), backupFile(backupPath, suffix));
        await syncFile(backupFile(backupPath, suffix));
      }
    }
    await assertBundle(databasePath, source, options.assertOffline);
    for (const suffix of SUFFIXES) {
      if (await fileHash(backupFile(backupPath, suffix)) !== source[suffix]) refuse("raw-backup-mismatch");
    }
    journalPath = join(roots.journals, `${repairId}.json`);
    const journal: Journal = { version: 1, databasePath, stagePath, backupPath, source, candidateSha256, phase: "prepared" };
    activeJournal = journal;
    await writeJsonAtomic(journalPath, journal);
    const live = { ...source };
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      if (live[suffix] === null) continue;
      await assertBundle(databasePath, live, options.assertOffline);
      liveMutationStarted = true;
      await rename(fileFor(databasePath, suffix), parkedFile(stagePath, suffix));
      if (await fileHash(parkedFile(stagePath, suffix)) !== source[suffix]) refuse("displaced-sidecar-changed");
      live[suffix] = null;
      journal.phase = "parked";
      await writeJsonAtomic(journalPath, journal);
    }
    await assertBundle(databasePath, live, options.assertOffline);
    liveMutationStarted = true;
    await rename(databasePath, join(stagePath, "displaced.vscdb"));
    if (await fileHash(join(stagePath, "displaced.vscdb")) !== source[""]) refuse("displaced-database-changed");
    live[""] = null;
    journal.phase = "displaced";
    await writeJsonAtomic(journalPath, journal);
    await assertBundle(databasePath, live, options.assertOffline);
    // Exclusive publication cannot overwrite a generation that appeared after the final guard.
    await link(publicationPath, databasePath);
    await unlink(publicationPath);
    live[""] = candidateSha256;
    journal.phase = "published";
    await writeJsonAtomic(journalPath, journal);
    await assertBundle(databasePath, live, options.assertOffline);
    verifyCandidate(databasePath, expected, options);
    await assertBundle(databasePath, live, options.assertOffline);
    journal.phase = "complete";
    await writeJsonAtomic(journalPath, journal);
    const sourceRows = image.tables.reduce((n, t) => n + t.rows.length, 0);
    const candidateRows = expected.tables.reduce((n, t) => n + t.rows.length, 0);
    return { status: "repaired", backupPath, journalPath, counts: { sourceRows, candidateRows, consolidatedRows: sourceRows - candidateRows } };
  } catch (error) {
    let recoveredOriginal = false;
    if (activeJournal !== undefined && journalPath !== undefined) {
      try {
        const recovered = await replay(activeJournal, journalPath, {
          backupRoot: options.backupRoot,
          workspaceStorageRoot: options.workspaceStorageRoot ?? dirname(dirname(databasePath)),
          assertOffline: options.assertOffline,
          ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
        });
        if (recovered === "completed") return { status: "repaired", backupPath: activeJournal.backupPath, journalPath };
        recoveredOriginal = true;
      } catch { /* A reopened or changed generation must stay untouched for journal replay. */ }
    }
    if (!liveMutationStarted && offlineFailure !== undefined) throw offlineFailure instanceof Error ? offlineFailure : new Error("offline-guard-failed");
    return { status: "refused", reason: error instanceof Refusal ? error.code : "repair-operation-failed", ...(liveMutationStarted && !recoveredOriginal ? { recoveryRequired: true } : {}), ...(backupPath === undefined ? {} : { backupPath }), ...(journalPath === undefined ? {} : { journalPath }) };
  } finally {
    if (journalPath === undefined && stagePath !== undefined) await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function replayInterruptedWorkspaceDatabaseRepairs(options: WorkspaceDatabaseRepairReplayOptions): Promise<WorkspaceDatabaseRepairReplayResult> {
  const results: WorkspaceDatabaseRepairReplayResult["results"] = [];
  const journalRoot = join(resolve(options.backupRoot), "workspace-repair-journals");
  if (!await exists(journalRoot)) return { results };
  await plainPath(journalRoot);
  for (const name of (await readdir(journalRoot)).sort()) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
    const journalPath = join(journalRoot, name);
    let journal: Journal | undefined;
    try {
      await plainPath(journalPath);
      const bytes = await boundedRead(journalPath, 32 * 1024);
      journal = validateJournal(JSON.parse(bytes.toString("utf8")) as unknown, options, name);
      if (journal.phase === "complete" || journal.phase === "recovered") continue;
      await plainPath(dirname(journal.databasePath));
      await plainPath(journal.stagePath);
      await plainPath(journal.backupPath);
      const status = await replay(journal, journalPath, options);
      results.push({ databasePath: journal.databasePath, status, backupPath: journal.backupPath, journalPath });
    } catch (error) {
      results.push({ databasePath: journal?.databasePath ?? "", status: "refused", reason: error instanceof Refusal ? error.code : "repair-replay-failed", backupPath: journal?.backupPath ?? "", journalPath });
    }
  }
  return { results };
}

async function replay(journal: Journal, journalPath: string, options: WorkspaceDatabaseRepairReplayOptions): Promise<"recovered" | "completed"> {
  const path = journal.databasePath;
  await options.assertOffline();
  for (const suffix of SUFFIXES) if (await fileHash(backupFile(journal.backupPath, suffix)) !== journal.source[suffix]) refuse("raw-backup-mismatch");
  const current = await bundle(path);
  if (current["workspace.json"] !== journal.source["workspace.json"]) refuse("workspace-identity-changed");
  const displaced = await fileHash(join(journal.stagePath, "displaced.vscdb"));
  if (displaced !== null && displaced !== journal.source[""]) refuse("displaced-database-changed");
  const candidate = await fileHash(join(journal.stagePath, "candidate.vscdb"));
  if (candidate !== journal.candidateSha256) refuse("candidate-changed");
  if (current[""] === journal.candidateSha256) {
    if (displaced !== journal.source[""]) refuse("missing-displaced-database");
    for (const suffix of ["-wal", "-shm", "-journal"] as const) if (current[suffix] !== null) refuse("new-sidecar-after-publication");
    const publicationPath = join(journal.stagePath, "publish.vscdb");
    if (await exists(publicationPath)) {
      if (await fileHash(publicationPath) !== journal.candidateSha256) refuse("publication-copy-changed");
      await assertBundle(path, current, options.assertOffline);
      await unlink(publicationPath);
    }
    const checked = inspect(join(journal.stagePath, "candidate.vscdb"), options);
    if (checked.errors.length !== 1 || checked.errors[0] !== "ok") refuse("candidate-integrity-failure");
    const validationOptions: WorkspaceDatabaseRepairOptions = { databasePath: path, backupRoot: options.backupRoot, assertOffline: options.assertOffline, ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }) };
    await assertBundle(path, current, options.assertOffline);
    verifyCandidate(path, readImage(join(journal.stagePath, "candidate.vscdb"), validationOptions), validationOptions);
    await assertBundle(path, current, options.assertOffline);
    journal.phase = "complete";
    await writeJsonAtomic(journalPath, journal);
    return "completed";
  }
  if (current[""] !== null && current[""] !== journal.source[""]) refuse("database-generation-changed");
  if (current[""] === null) {
    if (displaced !== journal.source[""]) refuse("missing-displaced-database");
    for (const suffix of ["-wal", "-shm", "-journal"] as const) if (current[suffix] !== null) refuse("new-sidecar-before-restoration");
    await assertBundle(path, current, options.assertOffline);
    await link(join(journal.stagePath, "displaced.vscdb"), path);
    await unlink(join(journal.stagePath, "displaced.vscdb"));
    current[""] = journal.source[""];
  }
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    const parked = await fileHash(parkedFile(journal.stagePath, suffix));
    if (parked === null) { if (current[suffix] !== journal.source[suffix]) refuse("missing-original-sidecar"); continue; }
    if (parked !== journal.source[suffix]) refuse("parked-sidecar-changed");
    if (current[suffix] !== null) {
      const a = await lstat(parkedFile(journal.stagePath, suffix));
      const b = await lstat(fileFor(path, suffix));
      if (current[suffix] !== parked || a.ino !== b.ino || a.dev !== b.dev) refuse("new-sidecar-before-restoration");
      await assertBundle(path, current, options.assertOffline);
      await unlink(parkedFile(journal.stagePath, suffix));
      continue;
    }
    await assertBundle(path, current, options.assertOffline);
    await link(parkedFile(journal.stagePath, suffix), fileFor(path, suffix));
    await unlink(parkedFile(journal.stagePath, suffix));
    current[suffix] = parked;
  }
  await assertBundle(path, journal.source, options.assertOffline);
  if (await exists(join(journal.stagePath, "displaced.vscdb"))) {
    if (await fileHash(join(journal.stagePath, "displaced.vscdb")) !== journal.source[""]) refuse("displaced-database-changed");
    await unlink(join(journal.stagePath, "displaced.vscdb"));
  }
  journal.phase = "recovered";
  await writeJsonAtomic(journalPath, journal);
  return "recovered";
}

function allowedIndexError(message: string): boolean {
  return message === `wrong # of entries in index ${INDEX}` || /^row [1-9][0-9]* missing from index sqlite_autoindex_ItemTable_1$/.test(message);
}

function inspect(path: string, options: Pick<WorkspaceDatabaseRepairOptions, "heartbeat">): { errors: string[] } {
  const db = openDatabase(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    options.heartbeat?.();
    const errors = db.prepare("PRAGMA main.integrity_check(1000)").all().map(row => String(Object.values(row)[0]));
    if (db.prepare("PRAGMA main.foreign_key_check").all().length > 0) refuse("foreign-key-failure");
    return { errors };
  } finally { db.close(); }
}

function readImage(path: string, options: WorkspaceDatabaseRepairOptions): Image {
  const db = openDatabase(path, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    if (String(db.prepare("PRAGMA encoding").get()?.encoding) !== "UTF-8") refuse("unsupported-database-encoding");
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as unknown as SchemaEntry[];
    if (schema.length > 64 || schema.some(entry => entry.sql !== null && Buffer.byteLength(entry.sql) > 1024 * 1024)) refuse("schema-budget-exceeded");
    if (schema.some(entry => !["table", "index"].includes(entry.type))) refuse("unsupported-schema-object");
    const definitions = schema.filter(entry => entry.type === "table");
    if (!definitions.some(entry => entry.name === "ItemTable") || definitions.some(entry => !["ItemTable", "cursorDiskKV", "composerHeaders"].includes(entry.name))) refuse("unsupported-table");
    const tableList = db.prepare("PRAGMA table_list").all();
    if (tableList.some(row => row.name !== "sqlite_schema" && row.name !== "sqlite_temp_schema" && (row.type !== "table" || row.wr !== 0))) refuse("unsupported-table-layout");
    const tables: Table[] = [];
    let rowsRemaining = options.limits?.maxRows ?? 16_384;
    let bytesRemaining = options.limits?.maxValueBytes ?? 32 * 1024 * 1024;
    for (const definition of definitions) {
      options.heartbeat?.();
      const columns = db.prepare(`PRAGMA table_xinfo(${quote(definition.name)})`).all();
      if (columns.length === 0 || columns.length > 64 || columns.some(column => column.hidden !== 0 || typeof column.name !== "string")) refuse("unsupported-column-layout");
      const names = columns.map(column => column.name as string);
      if (names.some(name => ["rowid", "_rowid_", "oid"].includes(name.toLowerCase()))) refuse("shadowed-rowid");
      if (db.prepare(`PRAGMA foreign_key_list(${quote(definition.name)})`).all().length > 0) refuse("unsupported-foreign-key-schema");
      const indexes = db.prepare(`PRAGMA index_list(${quote(definition.name)})`).all();
      const indexLayouts = indexes.map(index => {
        if (typeof index.name !== "string") refuse("unsupported-index-layout");
        const info = db.prepare(`PRAGMA index_xinfo(${quote(index.name)})`).all();
        if (info.some(column => column.coll !== "BINARY" || (column.cid as number) < -1)) refuse("unsupported-index-layout");
        const stableIndex = { ...index }; delete stableIndex.seq;
        return { index: stableIndex, info };
      }).sort((a, b) => String(a.index.name).localeCompare(String(b.index.name)));
      if (definition.name === "ItemTable") {
        if (names.join(",") !== "key,value") refuse("unsupported-item-table");
        const unique = indexLayouts.find(item => item.index.name === INDEX);
        if (unique === undefined || unique.index.unique !== 1 || unique.index.partial !== 0 || unique.info.filter(column => column.key === 1).map(column => column.name).join(",") !== "key") refuse("unsupported-item-index");
      }
      const select = names.flatMap((name, i) => [`typeof(${quote(name)}) AS t${i}`, `CASE WHEN typeof(${quote(name)}) IN ('text','blob') THEN CAST(${quote(name)} AS BLOB) ELSE ${quote(name)} END AS v${i}`]);
      const statement = db.prepare(`SELECT rowid AS repair_rowid,${select.join(",")} FROM ${quote(definition.name)} NOT INDEXED ORDER BY rowid LIMIT ?`);
      statement.setReadBigInts(true);
      const rawRows = statement.all(rowsRemaining + 1);
      if (rawRows.length > rowsRemaining) refuse("row-budget-exceeded");
      rowsRemaining -= rawRows.length;
      const rows = rawRows.map(raw => {
        if (typeof raw.repair_rowid !== "bigint") refuse("unsupported-rowid");
        const cells = names.map((_name, i): Cell => {
          const type = raw[`t${i}`];
          const value = raw[`v${i}`];
          if (typeof type !== "string" || !["null", "integer", "real", "text", "blob"].includes(type)) refuse("unsupported-storage-class");
          if (type === "text" || type === "blob") {
            if (!(value instanceof Uint8Array)) refuse("unsupported-storage-class");
            bytesRemaining -= value.byteLength;
            if (bytesRemaining < 0) refuse("value-budget-exceeded");
            return { type, value: Buffer.from(value) };
          }
          if ((type === "integer" && typeof value !== "bigint") || (type === "real" && (typeof value !== "number" || !Number.isFinite(value))) || (type === "null" && value !== null)) refuse("unsupported-storage-class");
          return { type, value: value as SqliteStorageValue };
        });
        return { rowid: raw.repair_rowid, cells };
      });
      tables.push({ name: definition.name, columns: names, rows, layout: JSON.stringify({ columns, indexLayouts }) });
    }
    db.exec("COMMIT");
    return { schema, tables, meta: { userVersion: pragmaNumber(db, "user_version"), applicationId: pragmaNumber(db, "application_id"), pageSize: pragmaNumber(db, "page_size"), autoVacuum: pragmaNumber(db, "auto_vacuum") } };
  } finally { db.close(); }
}

function consolidate(image: Image): Image {
  const table = image.tables.find(table => table.name === "ItemTable");
  if (table === undefined) refuse("missing-item-table");
  const groups = new Map<string, Row[]>();
  for (const row of table.rows) {
    const key = row.cells[0];
    if (key === undefined) refuse("missing-key");
    if (key.type === "null") continue;
    if (key.type !== "text" || !(key.value instanceof Uint8Array)) refuse("unsupported-item-key");
    const fingerprint = Buffer.from(key.value).toString("hex");
    const group = groups.get(fingerprint) ?? [];
    group.push(row); groups.set(fingerprint, group);
  }
  const duplicates = [...groups.values()].filter(group => group.length > 1);
  if (duplicates.length === 0) return image;
  if (duplicates.length !== 1) refuse("unsupported-duplicate-keys");
  const duplicate = duplicates[0];
  if (duplicate === undefined || duplicate.length !== 2) refuse("unsupported-duplicate-count");
  const [first, second] = duplicate;
  if (first === undefined || second === undefined || !Buffer.from(first.cells[0]?.value as Uint8Array).equals(Buffer.from(EDITOR_MEMENTO))) refuse("unsupported-duplicate-key");
  const values = duplicate.map(row => {
    const cell = row.cells[1];
    if (cell?.type !== "text" || !(cell.value instanceof Uint8Array)) refuse("unsupported-memento-storage");
    return Buffer.from(cell.value);
  });
  const merged = unionMemento(values);
  const survivor = first.rowid > second.rowid ? first : second;
  const mergedRow: Row = { rowid: survivor.rowid, cells: [survivor.cells[0]!, { type: "text", value: merged }] };
  return { ...image, tables: image.tables.map(current => current !== table ? current : { ...table, rows: [...table.rows.filter(row => row !== first && row !== second), mergedRow].sort((a, b) => a.rowid < b.rowid ? -1 : a.rowid > b.rowid ? 1 : 0) }) };
}

function unionMemento(values: Buffer[]): Buffer {
  if (!buffersFitJsonStructureBudget(values)) refuse("memento-json-budget-exceeded");
  const seen = new Set<string>();
  const properties: string[] = [];
  for (const bytes of values) {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { refuse("invalid-memento-utf8"); }
    if (!Buffer.from(text).equals(bytes)) refuse("noncanonical-memento-utf8");
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
    if (errors.length > 0 || root?.type !== "object") refuse("invalid-memento-json");
    uniqueProperties(root);
    for (const property of root.children ?? []) {
      const name: unknown = property.children?.[0]?.value;
      if (typeof name !== "string" || seen.has(name)) refuse("overlapping-memento-fields");
      seen.add(name);
      properties.push(text.slice(property.offset, property.offset + property.length));
    }
  }
  return Buffer.from(`{${properties.join(",")}}`);
}

function uniqueProperties(node: JsonNode): void {
  if (node.type === "number" && (typeof node.value !== "number" || !Number.isFinite(node.value))) refuse("nonfinite-memento-json-number");
  if (node.type === "object") {
    const names = new Set<string>();
    for (const property of node.children ?? []) {
      const name: unknown = property.children?.[0]?.value;
      if (typeof name !== "string" || names.has(name)) refuse("duplicate-memento-json-field");
      names.add(name);
    }
  }
  for (const child of node.children ?? []) uniqueProperties(child);
}

function rebuild(path: string, image: Image, options: WorkspaceDatabaseRepairOptions): void {
  const db = openDatabase(path);
  try {
    db.exec(`PRAGMA page_size=${image.meta.pageSize}; PRAGMA auto_vacuum=${image.meta.autoVacuum}; PRAGMA journal_mode=DELETE; BEGIN`);
    for (const entry of image.schema.filter(entry => entry.type === "table")) {
      if (entry.sql === null) refuse("missing-table-ddl");
      if (!/^CREATE\s+TABLE\b/i.test(entry.sql)) refuse("unsupported-table-ddl");
      db.prepare(entry.sql).run();
    }
    for (const table of image.tables) {
      for (const row of table.rows) {
        options.heartbeat?.();
        const placeholders = row.cells.map(cell => cell.type === "text" ? "CAST(? AS TEXT)" : "?");
        const statement = db.prepare(`INSERT OR ABORT INTO ${quote(table.name)} (rowid,${table.columns.map(quote).join(",")}) VALUES (?,${placeholders.join(",")})`);
        statement.run(row.rowid, ...row.cells.map(cell => cell.value));
      }
    }
    for (const entry of image.schema.filter(entry => entry.type === "index" && entry.sql !== null)) {
      if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(entry.sql!)) refuse("unsupported-index-ddl");
      db.prepare(entry.sql!).run();
    }
    db.exec(`PRAGMA user_version=${image.meta.userVersion}; PRAGMA application_id=${image.meta.applicationId}; COMMIT`);
  } finally { db.close(); }
}

function verifyCandidate(path: string, image: Image, options: WorkspaceDatabaseRepairOptions): void {
  const inspected = inspect(path, options);
  if (inspected.errors.length !== 1 || inspected.errors[0] !== "ok") refuse("candidate-integrity-failure");
  const after = readImage(path, options);
  if (imageHash(after) !== imageHash(image)) refuse("candidate-preservation-failure");
}

function imageHash(image: Image): string {
  return sha(Buffer.from(JSON.stringify({ schema: image.schema, meta: image.meta, tables: image.tables.map(table => ({ ...table, rows: table.rows.map(row => ({ rowid: row.rowid.toString(), cells: row.cells.map(cell => ({ type: cell.type, value: cell.value instanceof Uint8Array ? Buffer.from(cell.value).toString("hex") : typeof cell.value === "bigint" ? cell.value.toString() : cell.type === "real" ? realHex(cell.value as number) : cell.value })) })) })) })));
}
function realHex(value: number): string { const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value); return bytes.toString("hex"); }
function pragmaNumber(db: DatabaseSync, name: string): number {
  const value = Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) refuse("unsupported-database-metadata");
  return value;
}

async function requireSpentSidecars(path: string): Promise<void> {
  for (const suffix of ["-wal", "-journal"] as const) {
    const target = fileFor(path, suffix);
    if (await exists(target) && (await lstat(target)).size !== 0) refuse("nonempty-transaction-sidecar");
  }
}
async function exists(path: string): Promise<boolean> { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } }
async function plainPath(path: string): Promise<void> {
  const absolute = resolve(path);
  let current = absolute;
  while (true) {
    const info = await lstat(current);
    if (info.isSymbolicLink() || (!info.isDirectory() && current !== absolute) || (!info.isDirectory() && !info.isFile())) refuse("unsafe-repair-path");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
async function boundedRead(path: string, maxBytes: number): Promise<Buffer> {
  await plainPath(path);
  if ((await lstat(path)).size > maxBytes) refuse("file-budget-exceeded");
  const bytes = await readFile(path);
  if (bytes.length > maxBytes) refuse("file-budget-exceeded");
  return bytes;
}
async function fileHash(path: string, maxBytes = 32 * 1024 * 1024): Promise<string | null> {
  if (!await exists(path)) return null;
  return sha(await boundedRead(path, maxBytes));
}
async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function bundle(path: string, maxBytes = 32 * 1024 * 1024): Promise<Bundle> {
  const result = {} as Bundle;
  for (const suffix of SUFFIXES) result[suffix] = await fileHash(fileFor(path, suffix), maxBytes);
  return result;
}
async function assertBundle(path: string, expected: Bundle, guard: Guard): Promise<void> {
  await guard();
  if (JSON.stringify(await bundle(path)) !== JSON.stringify(expected)) refuse("database-generation-changed");
}
const backupFile = (root: string, suffix: Suffix): string => join(root, suffix === "workspace.json" ? suffix : `state.vscdb${suffix}`);
const parkedFile = (root: string, suffix: Suffix): string => join(root, `parked${suffix}`);
async function repairDirectories(root: string): Promise<{ backups: string; journals: string }> {
  await mkdir(root, { recursive: true, mode: 0o700 }); await plainPath(root);
  const backups = join(resolve(root), "workspace-repair-backups");
  const journals = join(resolve(root), "workspace-repair-journals");
  await mkdir(backups, { recursive: true, mode: 0o700 }); await plainPath(backups);
  await mkdir(journals, { recursive: true, mode: 0o700 }); await plainPath(journals);
  return { backups, journals };
}
function assertScope(path: string, root: string): void {
  const within = relative(resolve(root), path);
  const pieces = within.split(sep);
  if (isAbsolute(within) || pieces.length !== 2 || pieces[1] !== "state.vscdb" || !/^[a-zA-Z0-9_-]{1,128}$/.test(pieces[0] ?? "")) refuse("repair-target-outside-workspaces");
}
function validateJournal(value: unknown, options: WorkspaceDatabaseRepairReplayOptions, name: string): Journal {
  if (typeof value !== "object" || value === null) refuse("invalid-repair-journal");
  const data = value as Partial<Journal>;
  const id = name.slice(0, -5);
  if (data.version !== 1 || typeof data.databasePath !== "string" || typeof data.stagePath !== "string" || typeof data.backupPath !== "string" || typeof data.candidateSha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.candidateSha256) || !["prepared", "parked", "displaced", "published", "complete", "recovered"].includes(data.phase ?? "") || typeof data.source !== "object" || data.source === null) refuse("invalid-repair-journal");
  assertScope(data.databasePath, options.workspaceStorageRoot);
  if (data.databasePath !== resolve(data.databasePath) || data.stagePath !== join(dirname(data.databasePath), `${STAGE_PREFIX}${id}`) || data.backupPath !== join(resolve(options.backupRoot), "workspace-repair-backups", id)) refuse("invalid-repair-journal-path");
  for (const suffix of SUFFIXES) if (data.source[suffix] !== null && (typeof data.source[suffix] !== "string" || !/^[0-9a-f]{64}$/.test(data.source[suffix]))) refuse("invalid-repair-journal-hash");
  if (data.source[""] === null) refuse("invalid-repair-journal-hash");
  return data as Journal;
}
