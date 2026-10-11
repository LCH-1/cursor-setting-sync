import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ extensions: { all: [] }, workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }) }, window: {} }));

import { withManagedChatBackupLookup, type ChatBackupRecoveryOptions } from "../src/helper/chatBackupRecovery";
import { maintainCompressedBackups } from "../src/helper/compressedBackups";
import { validateDatabaseFile } from "../src/helper/database";
import { enrichCurrentChatTipsFromLiveDatabase } from "../src/chat/enrichment";
import { migrateOfflineChatTips } from "../src/helper/chatMigration";
import type { HelperRequest } from "../src/helper/types";
import { canonicalBytes, sha256 } from "../src/protocol/canonical";
import { SyncRepository } from "../src/protocol/repository";
import { EventReconciler } from "../src/protocol/reconciler";
import { isPortableChatSnapshotV2, parsePortableChatSnapshot, portableChatCoreHash, type PortableChatSnapshotV2 } from "../src/chat/stateVscdb";
import { INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON } from "../src/sync/chatContinuationPolicy";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cursor-chat-backup-"));
  roots.push(root);
  const storageRoot = join(root, "storage");
  const backupRoot = join(storageRoot, "backups");
  await mkdir(backupRoot, { recursive: true });
  const globalDatabasePath = join(root, "state.vscdb");
  database(globalDatabasePath, []);
  return { root, storageRoot, backupRoot, globalDatabasePath, options: { storageRoot, globalDatabasePath, beforeRead: vi.fn(async () => {}), heartbeat: vi.fn() } satisfies ChatBackupRecoveryOptions };
}

function database(path: string, rows: Array<[string, Buffer | string]>, indexed = true) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE cursorDiskKV(key TEXT ${indexed ? "PRIMARY KEY" : ""}, value BLOB)`);
    db.exec("CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, recency INTEGER, checkpointAt INTEGER, value TEXT)");
    for (const [key, bytes] of rows) db.prepare("INSERT INTO cursorDiskKV(key,value) VALUES (?,?)").run(key, bytes);
  } finally { db.close(); }
}

function blob(text: string) {
  const bytes = Buffer.from(text);
  const id = sha256(bytes);
  return { id, key: `agentKv:blob:${id}`, bytes };
}

async function archive(f: Awaited<ReturnType<typeof fixture>>, path: string, metadata: Record<string, unknown> = {}) {
  const bytes = await readFile(path);
  await writeFile(`${path}.gz`, gzipSync(bytes));
  await writeFile(`${path}.gz.json`, JSON.stringify({ version: 1, backupPath: `${path}.gz`, targetPath: f.globalDatabasePath, contract: "global", sourceBytes: bytes.length, sourceSha256: sha256(bytes), sourceMtimeMs: Date.now(), ...metadata }));
  await rm(path);
  return `${path}.gz`;
}

describe("bounded managed backup blob lookup", () => {
  it("reads exact hash-valid blobs without changing live or backup bytes", async () => {
    const f = await fixture();
    const found = blob("original backup content");
    const path = join(f.backupRoot, "state-original.vscdb");
    database(path, [[found.key, found.bytes]]);
    const before = [sha256(await readFile(f.globalDatabasePath)), sha256(await readFile(path))];
    await withManagedChatBackupLookup(f.options, async session => {
      const result = await session.lookup(found.key, 1024);
      expect(result).toMatchObject({ status: "found", key: found.key, valueType: "blob" });
      expect(result.status === "found" && sha256(result.bytes)).toBe(found.id);
      expect(session.diagnostics).toMatchObject({ opened: 1, recoveredBlobs: 1 });
      await session.beforePublish();
    });
    expect([sha256(await readFile(f.globalDatabasePath)), sha256(await readFile(path))]).toEqual(before);
  });

  it("isolates WAL-mode originals so no source sidecars or bytes are changed", async () => {
    const f = await fixture(); const found = blob("sealed WAL backup content");
    const path = join(f.backupRoot, "state-wal.vscdb"); database(path, [[found.key, found.bytes]]);
    const db = new DatabaseSync(path); try { db.exec("PRAGMA journal_mode=WAL"); } finally { db.close(); }
    expect((await readFile(path))[18]).toBe(2);
    const before = await readdir(f.backupRoot);
    const hashes = await Promise.all(before.map(async name => sha256(await readFile(join(f.backupRoot, name)))));
    await withManagedChatBackupLookup(f.options, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      await session.beforePublish();
    });
    expect(await readdir(f.backupRoot)).toEqual(before);
    expect(await Promise.all(before.map(async name => sha256(await readFile(join(f.backupRoot, name)))))).toEqual(hashes);
  });

  it("treats a malformed cache as a cache miss without blocking valid backups", async () => {
    const f = await fixture(); const found = blob("source independent of cache");
    database(join(f.backupRoot, "state-source.vscdb"), [[found.key, found.bytes]]);
    await writeFile(join(f.storageRoot, "chat-backup-recovery-cache.json"), "malformed");
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      expect(session.diagnostics.sourceUnavailable).toBe(false);
    });
  });

  it("verifies gzip metadata, cleans extraction scratch and caches unchanged no-match checks", async () => {
    const f = await fixture();
    const found = blob("gzip recovery content");
    const path = join(f.backupRoot, "state-archived.vscdb");
    database(path, [[found.key, found.bytes]]);
    const archived = await archive(f, path);
    const before = sha256(await readFile(archived));
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("source-v1")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      session.remember("source-v1");
    });
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("source-v1")).toBe(false);
      expect(session.shouldAttempt("source-v2")).toBe(true);
      expect(session.diagnostics.opened).toBe(0);
    });
    expect(sha256(await readFile(archived))).toBe(before);
    expect((await readdir(f.backupRoot)).filter(n => n.startsWith(".restore-"))).toEqual([]);
    const cache = await readFile(join(f.storageRoot, "chat-backup-recovery-cache.json"), "utf8");
    expect(cache).not.toContain(found.key);
    expect(cache).not.toContain(found.bytes.toString());
  });

  it("re-evaluates cache when a new backup or live database generation arrives", async () => {
    const f = await fixture();
    await withManagedChatBackupLookup(f.options, async session => session.remember("source"));
    await withManagedChatBackupLookup(f.options, async session => expect(session.shouldAttempt("source")).toBe(false));
    const found = blob("new generation content");
    database(join(f.backupRoot, "state-new.vscdb"), [[found.key, found.bytes]]);
    await withManagedChatBackupLookup(f.options, async session => { expect(session.shouldAttempt("source")).toBe(true); session.remember("source"); });
    const db = new DatabaseSync(f.globalDatabasePath);
    try { db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(found.key, found.bytes); } finally { db.close(); }
    await withManagedChatBackupLookup(f.options, async session => expect(session.shouldAttempt("source")).toBe(true));
  });

  it("re-evaluates eligibility after a registry entry or read policy changes", async () => {
    const f = await fixture(); const found = blob("registered pre-restore content");
    const path = join(f.backupRoot, "pre-restore-known.vscdb"); database(path, [[found.key, found.bytes]]);
    await withManagedChatBackupLookup(f.options, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("missing"); session.remember("source");
    });
    const registered = { ...f.options, registeredBackups: [{ backupPath: path, targetPath: f.globalDatabasePath, contract: "global" as const }] };
    await withManagedChatBackupLookup(registered, async session => {
      expect(session.shouldAttempt("source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found"); session.remember("source");
    });
    await withManagedChatBackupLookup({ ...registered, limits: { maxValueBytes: 4 } }, async session => expect(session.shouldAttempt("source")).toBe(true));
  });

  it("rotates across older backups before caching an exhausted inventory", async () => {
    const f = await fixture(); const found = blob("old original backup content");
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`);
      database(path, index === 2 ? [[found.key, found.bytes]] : []);
      await utimes(path, new Date(), new Date(Date.now() - index * 1000));
    }
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("old-source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("over-budget");
      expect(session.diagnostics.opened).toBe(2);
      session.remember("old-source");
    });
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("old-source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      expect(session.diagnostics.opened).toBe(1);
      session.remember("old-source");
    });
    await withManagedChatBackupLookup(f.options, async session => expect(session.shouldAttempt("old-source")).toBe(false));
  });

  it("continues older inventory progress after live changes and new newest backups are inserted", async () => {
    const f = await fixture(); const old = blob("old backup original content"); const added = blob("newly added original content");
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`); database(path, index === 2 ? [[old.key, old.bytes]] : []);
      await utimes(path, new Date(), new Date(Date.now() - 10_000 - index * 1000));
    }
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("same-source-policy")).toBe(true);
      expect((await session.lookup(old.key, 1024)).status).toBe("over-budget");
      session.remember("same-source-policy");
    });
    const live = new DatabaseSync(f.globalDatabasePath);
    try { live.prepare("INSERT INTO cursorDiskKV VALUES (?,?)").run("unrelated-key", "new live generation"); } finally { live.close(); }
    database(join(f.backupRoot, "state-newest.vscdb"), [[added.key, added.bytes]]);
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("same-source-policy")).toBe(true);
      expect((await session.lookup(old.key, 1024)).status).toBe("found");
      expect(session.diagnostics.opened).toBe(1);
      expect((await session.lookup(added.key, 1024)).status).toBe("over-budget");
      session.remember("same-source-policy");
    });
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("same-source-policy")).toBe(true);
      expect((await session.lookup(added.key, 1024)).status).toBe("found");
      session.remember("same-source-policy");
    });
  });

  it("shares bounded verified readers across sources without remembering another source's progress or cooldown", async () => {
    const f = await fixture(); const found = blob("another source's complete bytes"); const missing = blob("first source unavailable bytes");
    database(join(f.backupRoot, "state-shared.vscdb"), [[found.key, found.bytes]]);
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("first-source")).toBe(true);
      expect((await session.lookup(missing.key, 1024)).status).toBe("over-budget");
      session.remember("first-source");
      expect(session.shouldAttempt("second-source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      expect(session.diagnostics.opened).toBe(1);
      session.remember("second-source");
      await session.beforePublish();
    });
    await withManagedChatBackupLookup(f.options, async session => {
      expect(session.shouldAttempt("first-source")).toBe(false);
      expect(session.shouldAttempt("second-source")).toBe(true);
      expect(session.diagnostics.opened).toBe(0);
    });
  });

  it("retains only progress after a time-budget interruption and searches older candidates on the next run", async () => {
    const f = await fixture(); const found = blob("older content after interrupted candidate");
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`); database(path, index === 2 ? [[found.key, found.bytes]] : []);
      await utimes(path, new Date(), new Date(Date.now() - index * 1000));
    }
    let paused = false;
    const options = { ...f.options, limits: { maxDurationMs: 50 }, beforeRead: async () => {
      if (!paused) { paused = true; await new Promise(resolve => setTimeout(resolve, 150)); }
    } };
    await withManagedChatBackupLookup(options, async session => {
      expect(session.shouldAttempt("source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("unreadable");
      session.remember("source");
    });
    await withManagedChatBackupLookup(options, async session => {
      expect(session.shouldAttempt("source")).toBe(true);
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      session.remember("source");
    });
    await withManagedChatBackupLookup(options, async session => expect(session.shouldAttempt("source")).toBe(true));
  });

  it("ignores malformed registry entries without granting eligibility or blocking valid entries", async () => {
    const f = await fixture(); const found = blob("strict registry content");
    const path = join(f.backupRoot, "pre-restore-known.vscdb"); database(path, [[found.key, found.bytes]]);
    const registeredBackups = [null, 7, { backupPath: path, targetPath: f.globalDatabasePath, contract: "global" }] as unknown as NonNullable<ChatBackupRecoveryOptions["registeredBackups"]>;
    await withManagedChatBackupLookup({ ...f.options, registeredBackups }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
    });
    await withManagedChatBackupLookup({ ...f.options, registeredBackups: {} as typeof registeredBackups }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("missing");
    });
  });

  it("counts raw private copies and gzip extractions against the same aggregate scratch budget", async () => {
    const f = await fixture(); const found = blob("raw content beyond aggregate budget");
    const rawPath = join(f.backupRoot, "state-raw.vscdb"); database(rawPath, [[found.key, found.bytes]]);
    const archivedPath = join(f.backupRoot, "state-archived.vscdb"); database(archivedPath, []);
    const sourceBytes = (await readFile(archivedPath)).byteLength;
    const archived = await archive(f, archivedPath);
    await utimes(rawPath, new Date(), new Date(Date.now() - 60_000));
    const before = [sha256(await readFile(rawPath)), sha256(await readFile(archived))];
    await withManagedChatBackupLookup({ ...f.options, limits: { maxExtractedBytes: sourceBytes + 1 } }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("over-budget");
      expect(session.diagnostics).toMatchObject({ opened: 1, budgetLimited: true });
    });
    expect([sha256(await readFile(rawPath)), sha256(await readFile(archived))]).toEqual(before);
    expect((await readdir(f.backupRoot)).filter(name => name.startsWith(".restore-"))).toEqual([]);
  });

  it("rejects another target's archive and an unindexed backup without broad scans", async () => {
    const f = await fixture();
    const found = blob("foreign database content");
    const path = join(f.backupRoot, "state-foreign.vscdb");
    database(path, [[found.key, found.bytes]]);
    await archive(f, path, { targetPath: join(f.root, "other.vscdb") });
    database(join(f.backupRoot, "state-unindexed.vscdb"), [[found.key, found.bytes]], false);
    await withManagedChatBackupLookup(f.options, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("unreadable");
      expect(session.diagnostics.opened).toBe(0);
    });
  });

  it("rejects corrupted archives, preserves sources and retries instead of caching absence", async () => {
    const f = await fixture();
    const found = blob("intact original content");
    const path = join(f.backupRoot, "state-corrupted.vscdb");
    database(path, [[found.key, found.bytes]]);
    const archived = await archive(f, path);
    const bytes = await readFile(archived); bytes[bytes.length - 5] = bytes[bytes.length - 5]! ^ 255; await writeFile(archived, bytes);
    const corruptHash = sha256(bytes);
    await withManagedChatBackupLookup(f.options, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("unreadable");
      session.remember("source");
    });
    await withManagedChatBackupLookup(f.options, async session => expect(session.shouldAttempt("source")).toBe(true));
    expect(sha256(await readFile(archived))).toBe(corruptHash);
    expect((await readdir(f.backupRoot)).filter(n => n.startsWith(".restore-"))).toEqual([]);
  });

  it("keeps oversized values and extraction claims unresolved and obeys node limits", async () => {
    const f = await fixture();
    const found = blob("too large for the tiny test budget");
    database(join(f.backupRoot, "state-value.vscdb"), [[found.key, found.bytes]]);
    await withManagedChatBackupLookup({ ...f.options, limits: { maxValueBytes: 4, maxLookupNodes: 1 } }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("over-budget");
      expect((await session.lookup(`agentKv:blob:${"1".repeat(64)}`, 1024)).status).toBe("over-budget");
      expect(session.diagnostics.recoveredBytes).toBe(0);
    });
    const path = join(f.backupRoot, "state-large-archive.vscdb");
    database(path, [[found.key, found.bytes]]);
    await archive(f, path);
    await withManagedChatBackupLookup({ ...f.options, limits: { maxExtractedBytes: 1 } }, async session => {
      expect(session.diagnostics.budgetLimited).toBe(true);
      expect(session.diagnostics.opened).toBe(0);
    });
  });

  it("does not turn a changed or re-opened source into a completed lookup", async () => {
    const f = await fixture();
    const found = blob("protected original content");
    database(join(f.backupRoot, "state-protected.vscdb"), [[found.key, found.bytes]]);
    const beforeRead = vi.fn(async () => { throw new Error("Cursor reopened"); });
    await expect(withManagedChatBackupLookup({ ...f.options, beforeRead }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("unreadable");
      await expect(session.beforePublish()).rejects.toThrow("Cursor reopened");
      session.remember("source");
    })).rejects.toThrow("Cursor reopened");
    await withManagedChatBackupLookup(f.options, async session => expect(session.shouldAttempt("source")).toBe(true));
  });

  it("rethrows the original offline guard error after releasing opened copies", async () => {
    const f = await fixture(); const found = blob("original data before reopening");
    database(join(f.backupRoot, "state-guard.vscdb"), [[found.key, found.bytes]]);
    const before = await readdir(f.backupRoot);
    const guardError = new Error("Cursor reopened after backup lookup");
    let reopened = false;
    await expect(withManagedChatBackupLookup({ ...f.options, beforeRead: async () => { if (reopened) throw guardError; } }, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      reopened = true;
      await session.beforePublish();
    })).rejects.toBe(guardError);
    expect(await readdir(f.backupRoot)).toEqual(before);
  });

  it("rejects a backup generation change immediately before publication", async () => {
    const f = await fixture(); const found = blob("source before generation race");
    const path = join(f.backupRoot, "state-race.vscdb"); database(path, [[found.key, found.bytes]]);
    await withManagedChatBackupLookup(f.options, async session => {
      expect((await session.lookup(found.key, 1024)).status).toBe("found");
      const changed = new DatabaseSync(path); try { changed.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run("changed", "changed"); } finally { changed.close(); }
      await expect(session.beforePublish()).rejects.toThrow("generation changed");
    });
    expect((await readdir(f.backupRoot)).filter(name => name.startsWith(".restore-"))).toEqual([]);
  });

  it("preserves older pinned global backups while safely replacing the newest with its verified archive", async () => {
    const f = await fixture(); const found = blob("old recoverable content");
    const paths: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`); database(path, [[found.key, found.bytes]]); paths.push(path);
      await utimes(path, new Date(), new Date(Date.now() - index * 1000));
    }
    const olderHashes = await Promise.all(paths.slice(1).map(async path => sha256(await readFile(path))));
    const options = { storageRoot: f.storageRoot, paths: { globalDatabase: f.globalDatabasePath, workspaceStorageRoot: join(f.root, "workspaces"), profilesRoot: join(f.root, "profiles") }, backups: [], validate: validateDatabaseFile, beforeWork: async () => {}, heartbeat: () => {} };
    const pinned = await maintainCompressedBackups({ ...options, preserveTargets: [f.globalDatabasePath] });
    expect(pinned.warnings).toEqual([]);
    expect(pinned.backups).toHaveLength(3);
    expect(await Promise.all(paths.slice(1).map(async path => sha256(await readFile(path))))).toEqual(olderHashes);
    await expect(readFile(paths[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(`${paths[0]!}.gz`)).toBeInstanceOf(Buffer);
    const unpinned = await maintainCompressedBackups(options);
    expect(unpinned.warnings).toEqual([]);
    expect(unpinned.backups).toHaveLength(1);
    await expect(readFile(paths[2]!)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function portableChat(ids: string[]): PortableChatSnapshotV2 {
  const composerId = "00000000-0000-4000-8000-000000000001";
  const value = (key: string, text: string) => ({ key, valueBase64: Buffer.from(text).toString("base64"), valueType: "text" as const });
  const root = (id: string) => `~${Buffer.concat([Buffer.from([10, 32]), Buffer.from(id, "hex")]).toString("base64")}`;
  return { schemaVersion: 2, composerId, header: { composerId, workspaceId: null, createdAt: 1, lastUpdatedAt: 2, isArchived: 0, isSubagent: 0, recency: 3, checkpointAt: null, value: "test original core" },
    composerData: value(`composerData:${composerId}`, "{}"), bubbles: ids.map((id, index) => value(`bubbleId:${composerId}:bubble-${index}`, JSON.stringify({ conversationState: root(id) }))),
    agentKv: { blobs: [], referencedIds: [...ids].sort(), missingIds: [...ids].sort() } };
}

async function migrationFixture(f: Awaited<ReturnType<typeof fixture>>, source: PortableChatSnapshotV2) {
  const producer = { extensionVersion: "1.0.26", cursorVersion: "3.24.12", vscodeVersion: "1.128.0" };
  const repository = await SyncRepository.create(join(f.root, "repository"), f.storageRoot, "a sufficiently long test passphrase", 4 * 1024 * 1024, producer);
  const content = canonicalBytes(source);
  await repository.publish([{ resourceId: `chat/${source.composerId}`, kind: "chat", content, semanticHash: sha256(content), parents: [], metadata: { composerId: source.composerId, chatSnapshotSchemaVersion: 2, chatCoreHash: portableChatCoreHash(source), agentKvBlobCount: 0, agentKvReferencedCount: source.agentKv.referencedIds.length, agentKvMissingCount: source.agentKv.missingIds.length } }], []);
  new EventReconciler().reconcile(await repository.listEvents(), repository.state, null);
  const tip = repository.state.tips[`chat/${source.composerId}`]![0]!;
  const resourceId = `chat/${source.composerId}`;
  repository.state.pendingDatabaseChanges = [{ resourceId, kind: "chat", eventHash: tip.eventHash, changeIndex: tip.changeIndex, blockedReason: INCOMPLETE_CHAT_CONTINUATION_BLOCK_REASON }];
  const request = { paths: { globalDatabase: f.globalDatabasePath }, storageRoot: f.storageRoot, expectedCursorVersion: producer.cursorVersion, expectedVscodeVersion: producer.vscodeVersion, extensionVersion: producer.extensionVersion, syncOptions: { maxPayloadBytes: repository.maxPayloadBytes } } as HelperRequest;
  return { repository, request, tip, resourceId };
}

describe("offline complete-only backup migration", () => {
  it("uses a valid live blob without inspecting backups or replacing its value", async () => {
    const f = await fixture(); const found = blob("valid live exact blob");
    const live = new DatabaseSync(f.globalDatabasePath); try { live.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(found.key, found.bytes); } finally { live.close(); }
    database(join(f.backupRoot, "state-unneeded.vscdb"), [[found.key, Buffer.from("invalid backup value")]]);
    const { repository } = await migrationFixture(f, portableChat([found.id]));
    const before = sha256(await readFile(f.globalDatabasePath));
    await withManagedChatBackupLookup(f.options, async session => {
      const lookup = vi.fn((key: string, remainingBytes: number) => session.lookup(key, remainingBytes));
      expect(await enrichCurrentChatTipsFromLiveDatabase(repository, f.globalDatabasePath, { offline: true, requireComplete: true, cursor: { afterResourceId: null }, maxPayloadBytes: repository.maxPayloadBytes, fallbackAgentKvLookup: lookup })).toMatchObject({ published: 1 });
      expect(lookup).not.toHaveBeenCalled(); expect(session.diagnostics.opened).toBe(0);
    });
    expect(sha256(await readFile(f.globalDatabasePath))).toBe(before);
  });

  it("recovers a small exact backup blob without reading or changing an oversized invalid live value", async () => {
    const f = await fixture(); const found = blob("valid small original content");
    const live = new DatabaseSync(f.globalDatabasePath); try { live.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(found.key, Buffer.alloc(5 * 1024 * 1024, 1)); } finally { live.close(); }
    database(join(f.backupRoot, "state-valid.vscdb"), [[found.key, found.bytes]]);
    const { repository, request } = await migrationFixture(f, portableChat([found.id]));
    const before = sha256(await readFile(f.globalDatabasePath));
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toEqual({ published: 1, warnings: [] });
    expect(sha256(await readFile(f.globalDatabasePath))).toBe(before);
  });

  it("keeps an unresolved exact row with invalid backup bytes blocked instead of treating it as absence", async () => {
    const f = await fixture(); const found = blob("required original blob");
    database(join(f.backupRoot, "state-invalid-hash.vscdb"), [[found.key, Buffer.from("wrong bytes")]]);
    const source = portableChat([]); source.agentKv = { blobs: [], referencedIds: [found.id], missingIds: [found.id] };
    const { repository, request, tip, resourceId } = await migrationFixture(f, source);
    const pending = structuredClone(repository.state.pendingDatabaseChanges);
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toMatchObject({ published: 0 });
    expect(repository.state.tips[resourceId]![0]!.versionId).toBe(tip.versionId);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
  });

  it("does not prune a declared unresolved orphan merely because it is beyond the current backup window", async () => {
    const f = await fixture(); const orphan = blob("recoverable orphan bytes");
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`); database(path, index === 2 ? [[orphan.key, orphan.bytes]] : []);
      await utimes(path, new Date(), new Date(Date.now() - index * 1000));
    }
    const source = portableChat([]); source.agentKv = { blobs: [], referencedIds: [orphan.id], missingIds: [orphan.id] };
    const { repository, request, tip, resourceId } = await migrationFixture(f, source);
    const pending = structuredClone(repository.state.pendingDatabaseChanges);
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toEqual({ published: 0, warnings: [] });
    expect(repository.state.tips[resourceId]![0]!.versionId).toBe(tip.versionId);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toEqual({ published: 1, warnings: [] });
    const enrichedTip = repository.state.tips[resourceId]![0]!;
    const enriched = parsePortableChatSnapshot((await repository.readVersion(enrichedTip.versionId)).content!);
    expect(isPortableChatSnapshotV2(enriched) && enriched.agentKv.blobs.map(row => row.key)).toEqual([orphan.key]);
  });

  it("continues to older recoverable backups after earlier candidates could not be read safely", async () => {
    const f = await fixture(); const found = blob("safe old backup after invalid candidates");
    for (let index = 0; index < 3; index += 1) {
      const path = join(f.backupRoot, `state-${index}.vscdb`); database(path, index === 2 ? [[found.key, found.bytes]] : [], index === 2);
      await utimes(path, new Date(), new Date(Date.now() - index * 1000));
    }
    const { repository, request, tip, resourceId } = await migrationFixture(f, portableChat([found.id]));
    const pending = structuredClone(repository.state.pendingDatabaseChanges);
    const first = await migrateOfflineChatTips(repository, request, async () => {}, () => {});
    expect(first).toEqual({ published: 0, warnings: [] });
    expect(repository.state.tips[resourceId]![0]!.versionId).toBe(tip.versionId);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toEqual({ published: 1, warnings: [] });
  });

  it("does not prune recoverable original bytes when a corrupted backup index hides its table row", async () => {
    const f = await fixture(); const orphan = blob("unresolved original entry");
    const path = join(f.backupRoot, "state-corrupt-index.vscdb"); database(path, [[orphan.key, orphan.bytes]]);
    const db = new DatabaseSync(path);
    let indexPage: number;
    try { indexPage = (db.prepare("SELECT rootpage FROM sqlite_schema WHERE type='index' AND tbl_name='cursorDiskKV'").get() as { rootpage: number }).rootpage; }
    finally { db.close(); }
    const bytes = await readFile(path);
    const encodedPageSize = bytes.readUInt16BE(16);
    const pageStart = (indexPage - 1) * (encodedPageSize === 1 ? 65536 : encodedPageSize);
    expect(bytes[pageStart]).toBe(0x0a);
    bytes.writeUInt16BE(0, pageStart + 3);
    await writeFile(path, bytes);
    const proof = new DatabaseSync(path, { readOnly: true });
    try {
      expect(proof.prepare("SELECT value FROM cursorDiskKV WHERE key=?").get(orphan.key)).toBeUndefined();
      const row = proof.prepare("SELECT value FROM cursorDiskKV NOT INDEXED WHERE key=?").get(orphan.key) as { value: Uint8Array };
      expect(sha256(row.value)).toBe(orphan.id);
      expect(proof.prepare("PRAGMA integrity_check").all()).not.toEqual([{ integrity_check: "ok" }]);
    } finally { proof.close(); }
    const before = sha256(await readFile(path));
    const source = portableChat([]); source.agentKv = { blobs: [], referencedIds: [orphan.id], missingIds: [orphan.id] };
    const { repository, request, tip, resourceId } = await migrationFixture(f, source);
    const pending = structuredClone(repository.state.pendingDatabaseChanges);
    expect(await migrateOfflineChatTips(repository, request, async () => {}, () => {})).toEqual({ published: 0, warnings: [] });
    expect(repository.state.tips[resourceId]![0]!.versionId).toBe(tip.versionId);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
    expect(sha256(await readFile(path))).toBe(before);
  });

  it("retains the exact incomplete tip and pending core when backups only provide some blobs", async () => {
    const f = await fixture(); const first = blob("first backed-up blob"); const missing = blob("still unavailable blob");
    database(join(f.backupRoot, "state-partial.vscdb"), [[first.key, first.bytes]]);
    const { repository, request, tip, resourceId } = await migrationFixture(f, portableChat([first.id, missing.id]));
    const pending = structuredClone(repository.state.pendingDatabaseChanges);
    const events = (await repository.listEvents()).length;
    const result = await migrateOfflineChatTips(repository, request, async () => {}, () => {});
    expect(result).toEqual({ published: 0, warnings: [] });
    expect(repository.state.tips[resourceId]![0]!.versionId).toBe(tip.versionId);
    expect(repository.state.pendingDatabaseChanges).toEqual(pending);
    expect((await repository.listEvents()).length).toBe(events);
    const local = new DatabaseSync(f.globalDatabasePath, { readOnly: true });
    try { expect(local.prepare("SELECT COUNT(*) AS n FROM cursorDiskKV").get()).toMatchObject({ n: 0 }); } finally { local.close(); }
  });

  it("publishes a complete authenticated original core even if this PC has no local chat core", async () => {
    const f = await fixture(); const found = blob("complete original backup blob");
    const path = join(f.backupRoot, "state-complete.vscdb"); database(path, [[found.key, found.bytes]]); await archive(f, path);
    const source = portableChat([found.id]); const { repository, request, resourceId } = await migrationFixture(f, source);
    const liveHash = sha256(await readFile(f.globalDatabasePath));
    const result = await migrateOfflineChatTips(repository, request, async () => {}, () => {});
    expect(result).toEqual({ published: 1, warnings: [] });
    const enrichedTip = repository.state.tips[resourceId]![0]!;
    expect(enrichedTip.metadata).toMatchObject({ agentKvEnrichmentAppliesCore: true, agentKvMissingCount: 0, chatCoreHash: portableChatCoreHash(source) });
    const enriched = parsePortableChatSnapshot((await repository.readVersion(enrichedTip.versionId)).content!);
    expect(portableChatCoreHash(enriched)).toBe(portableChatCoreHash(source));
    expect(isPortableChatSnapshotV2(enriched) && enriched.agentKv.blobs).toHaveLength(1);
    expect(repository.state.pendingDatabaseChanges).toEqual([expect.objectContaining({ resourceId, eventHash: enrichedTip.eventHash, changeIndex: enrichedTip.changeIndex })]);
    expect(repository.state.pendingDatabaseChanges[0]!.blockedReason).toBeUndefined();
    expect(sha256(await readFile(f.globalDatabasePath))).toBe(liveHash);
  });
});
