import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as sqlite from "node:sqlite";
import type { CursorPaths } from "../src/platform/paths";
import type { JsonValue, LocalProjection, ResourceSnapshot } from "../src/types";
import type { SyncRepository } from "../src/protocol/repository";
import type { PreparedHelperChange } from "../src/helper/database";
import type { HelperBackup, HelperRequest } from "../src/helper/types";
import { backupDatabase } from "../src/platform/sqlite";
import {
  applyNonGlobalChanges,
  CursorReopenedError,
} from "../src/helper/resourceApply";
import { readStoreSnapshot } from "../src/chat/storeDb";
import { canonicalBytes, sha256 } from "../src/protocol/canonical";
import {
  captureWorkspaceDatabaseSnapshot,
  serializeWorkspaceDatabaseSnapshot,
} from "../src/helper/workspaceDatabaseMerge";
import { WorkspaceStorageAdapter, workspaceStorageResourceId } from "../src/resources/workspaceStorage";
import { createExtensionIgnoreMatcher, ExtensionsAdapter } from "../src/resources/extensions";
import { filterPortableWorkspaceRows } from "../src/resources/workspaceStatePolicy";
import { EMPTY_IGNORE_MATCHER } from "../src/resources/ignorePatterns";
import { shouldPublishSnapshot } from "../src/sync/versionPolicy";
import { markAppliedProjections } from "../src/helper/main";

vi.mock("vscode", () => ({ window: {}, extensions: { all: [] } }));

const temporaryRoots: string[] = [];
const { DatabaseSync } = sqlite;
const describeWithBackup =
  typeof sqlite.backup === "function" ? describe : describe.skip;

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("non-global resource apply", () => {
  it("skips a failing change and still applies the rest of the batch", async () => {
    const fixture = await createFixture();
    const badResourceId = `chat-transcript/${encodeURIComponent("a/b.txt")}`;
    const storeRelativePath = "chats/session-a/store.db";
    const storeResourceId = `chat-store/${encodeURIComponent(storeRelativePath)}`;

    const result = await applyNonGlobalChanges(fixture.request, [
      {
        change: {
          eventHash: "1".repeat(64),
          changeIndex: 0,
          resourceId: badResourceId,
          kind: "chat-transcript",
          operation: "put",
          semanticHash: "hash",
          metadata: { relativePath: "a/b.txt" },
        },
        content: Buffer.from("transcript", "utf8"),
      },
      storeChange(storeResourceId, storeRelativePath, [
        { key: "shared", value: { type: "text", value: "remote" } },
      ]),
    ]);

    expect(result.applied).toEqual([storeResourceId]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain(badResourceId);
    expect(result.skipped[0]).toContain("not allowlisted");
    const storePath = join(
      fixture.paths.cursorHome,
      ...storeRelativePath.split("/"),
    );
    expect(readMetaValue(storePath, "shared")).toBe("remote");
  });

  it("skips unsafe workspaceStorage metadata without applying or writing", async () => {
    const fixture = await createFixture();
    const relativePath = "workspace-a/../outside.json";

    const result = await applyNonGlobalChanges(fixture.request, [
      {
        change: {
          eventHash: "5".repeat(64),
          changeIndex: 0,
          resourceId: workspaceStorageResourceId(relativePath),
          kind: "workspace-storage",
          operation: "put",
          semanticHash: "hash",
          metadata: { relativePath, workspaceId: "workspace-a" },
        },
        content: Buffer.from("outside", "utf8"),
      },
    ]);

    expect(result.applied).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain("workspaceStorage metadata does not match");
    await expect(
      stat(join(fixture.paths.userDataRoot, "outside.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("aborts without swallowing the error when Cursor is reopened", async () => {
    const fixture = await createFixture();
    const storeRelativePath = "chats/session-a/store.db";
    const storeResourceId = `chat-store/${encodeURIComponent(storeRelativePath)}`;

    await expect(
      applyNonGlobalChanges(
        fixture.request,
        [
          storeChange(storeResourceId, storeRelativePath, [
            { key: "shared", value: { type: "text", value: "remote" } },
          ]),
        ],
        async () => {
          throw new CursorReopenedError("Cursor was reopened before offline changes could be applied.");
        },
      ),
    ).rejects.toThrow("Cursor was reopened");

    const storePath = join(
      fixture.paths.cursorHome,
      ...storeRelativePath.split("/"),
    );
    await expect(stat(storePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not retain a local hash when the applied store equals the snapshot", async () => {
    const fixture = await createFixture();
    const storeRelativePath = "chats/session-a/store.db";
    const storeResourceId = `chat-store/${encodeURIComponent(storeRelativePath)}`;

    const result = await applyNonGlobalChanges(fixture.request, [
      storeChange(storeResourceId, storeRelativePath, [
        { key: "alpha", value: { type: "text", value: "one" } },
        { key: "beta", value: { type: "text", value: "two" } },
      ]),
    ]);

    expect(result.applied).toEqual([storeResourceId]);
    expect(result.retainedLocal).toEqual([]);
    expect(result.retainedLocalHashes).toEqual({});
  });

  it.each([false, true])("keeps extension listing, installation, verification and removal in the active data directory (named profile %s)", async (namedProfile) => {
    const fixture = await createFixture();
    fixture.request.cursorExecutable = process.execPath;
    const cliRoot = join(fixture.paths.appRoot, "out");
    await mkdir(cliRoot, { recursive: true });
    await writeFile(join(cliRoot, "cli.js"), [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(args) + '\\n');",
      "if (args.includes('--list-extensions')) process.stdout.write('some.extension@1.2.3\\n');",
    ].join("\n"), "utf8");
    const profileId = namedProfile ? "custom-profile" : "default";
    const profileName = namedProfile ? "Custom Profile" : "Default";
    await createProfileDatabase(namedProfile
      ? join(fixture.paths.profilesRoot, profileId, "globalStorage", "state.vscdb")
      : fixture.paths.globalDatabase, "[]");
    const adapter = new ExtensionsAdapter(fixture.paths, createExtensionIgnoreMatcher([]));
    const listing = adapter as unknown as {
      listInstalledExtensions(profile: string | null): Promise<Array<{ id: string; version: string }>>;
    };
    expect(await listing.listInstalledExtensions(namedProfile ? profileName : null))
      .toEqual([{ id: "some.extension", version: "1.2.3" }]);
    const resourceId = `extension/${profileId}/some.extension`;
    const install = extensionPut(resourceId, "some.extension");
    const uninstall = extensionDelete(resourceId, "some.extension");
    for (const item of [install, uninstall]) {
      item.change.metadata = { ...item.change.metadata, profileId, profileName };
    }

    const installed = await applyNonGlobalChanges(fixture.request, [install]);
    const removed = await applyNonGlobalChanges(fixture.request, [uninstall]);

    expect(installed.applied).toEqual([resourceId]);
    expect(removed.applied).toEqual([resourceId]);
    const calls = (await readFile(join(cliRoot, "calls.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(4);
    expect(calls.filter(args => args.includes("--list-extensions"))).toHaveLength(2);
    expect(calls.some(args => args.includes("--install-extension"))).toBe(true);
    expect(calls.some(args => args.includes("--uninstall-extension"))).toBe(true);
    for (const args of calls) {
      expect(args[args.indexOf("--user-data-dir") + 1]).toBe(dirname(fixture.paths.userDataRoot));
      expect(args.includes("--profile")).toBe(namedProfile);
      if (namedProfile) {
        expect(args[args.indexOf("--profile") + 1]).toBe(profileName);
      }
    }
  });

  it("treats uninstalling an absent extension as applied and isolates other CLI failures", async () => {
    const fixture = await createFixture();
    fixture.request.cursorExecutable = process.execPath;
    await mkdir(join(fixture.paths.appRoot, "out"), { recursive: true });
    await writeFile(
      join(fixture.paths.appRoot, "out", "cli.js"),
      [
        "const args = process.argv.slice(2);",
        "const id = args[args.indexOf('--uninstall-extension') + 1];",
        "if (id === 'not.installed') {",
        "  process.stderr.write(\"Extension 'not.installed' is not installed.\\n\");",
        "  process.exit(1);",
        "}",
        "process.stderr.write('marketplace unreachable\\n');",
        "process.exit(2);",
      ].join("\n"),
      "utf8",
    );
    const absentResourceId = "extension/default/not.installed";
    const brokenResourceId = "extension/default/broken.cli";

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionDelete(absentResourceId, "not.installed"),
      extensionDelete(brokenResourceId, "broken.cli"),
    ]);

    expect(result.applied).toEqual([absentResourceId]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain(brokenResourceId);
    expect(result.skipped[0]).toContain("marketplace unreachable");
  });

  it("skips an invalid extension change and still applies the rest of the batch", async () => {
    const fixture = await createFixture();
    fixture.request.cursorExecutable = process.execPath;
    await mkdir(join(fixture.paths.appRoot, "out"), { recursive: true });
    await writeFile(
      join(fixture.paths.appRoot, "out", "cli.js"),
      [
        "process.stderr.write(\"Extension 'not.installed' is not installed.\\n\");",
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    const invalidResourceId = "extension/default/invalid..id";
    const absentResourceId = "extension/default/not.installed";

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionDelete(invalidResourceId, "invalid..id"),
      extensionDelete(absentResourceId, "not.installed"),
    ]);

    expect(result.applied).toEqual([absentResourceId]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain(invalidResourceId);
    expect(result.skipped[0]).toContain("Invalid extension identifier");
  });

  it("re-checks exclusivity before the enablement write and aborts fatally", async () => {
    const fixture = await createFixture();
    fixture.request.cursorExecutable = process.execPath;
    await mkdir(join(fixture.paths.appRoot, "out"), { recursive: true });
    await writeFile(
      join(fixture.paths.appRoot, "out", "cli.js"),
      "process.exit(0);",
      "utf8",
    );
    let exclusiveChecks = 0;

    await expect(
      applyNonGlobalChanges(
        fixture.request,
        [extensionPut("extension/default/some.extension", "some.extension")],
        async () => {
          exclusiveChecks += 1;
          if (exclusiveChecks > 1) {
            throw new CursorReopenedError(
              "Cursor was reopened before offline changes could be applied.",
            );
          }
        },
      ),
    ).rejects.toThrow("Cursor was reopened");

    expect(exclusiveChecks).toBe(2);
  });
});

describeWithBackup("extension enablement over a NULL disabled list", () => {
  it("applies enablement and leaves an untouched NULL row alone", async () => {
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);
    const resourceId = "extension/default/some.extension";

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionPut(resourceId, "some.extension"),
    ]);

    expect(result.applied).toEqual([resourceId]);
    expect(
      readItemTableType(
        fixture.paths.globalDatabase,
        "extensionsIdentifiers/disabled",
      ),
    ).toBe("null");
  });

  it("writes a real JSON array when disabling over a NULL row", async () => {
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);
    const resourceId = "extension/default/some.extension";

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionPut(resourceId, "some.extension", false),
    ]);

    expect(result.applied).toEqual([resourceId]);
    expect(
      readItemTableValue(
        fixture.paths.globalDatabase,
        "extensionsIdentifiers/disabled",
      ),
    ).toBe(JSON.stringify([{ id: "some.extension" }]));
  });

  it("takes no database backup when the row already says what is being applied", async () => {
    // `backupDatabase` copies the whole file - 1,239 MiB on a real user's
    // global database - and this ran once per extension inside the install
    // loop, before even reading the row it might change. A request touching a
    // dozen extensions therefore wrote a dozen full copies and blew the entire
    // 2 GiB retention budget, evicting the global apply's own backup with it.
    // Almost none of them protected anything: an extension arrives enabled and
    // is simply absent from the disabled list, so there was nothing to change.
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionPut("extension/default/some.extension", "some.extension"),
    ]);

    expect(result.applied).toEqual(["extension/default/some.extension"]);
    expect(result.backups).toEqual([]);
  });

  it("still takes one when the row does have to change", async () => {
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);

    const result = await applyNonGlobalChanges(fixture.request, [
      extensionPut("extension/default/some.extension", "some.extension", false),
    ]);

    expect(result.backups).toHaveLength(1);
    expect(result.backups[0]?.targetPath).toBe(fixture.paths.globalDatabase);
  });

  it("aborts after the enablement backup but before the write transaction when Cursor reopens", async () => {
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);
    const collected: HelperBackup[] = [];
    let exclusiveChecks = 0;

    await expect(
      applyNonGlobalChanges(
        fixture.request,
        [
          extensionPut(
            "extension/default/some.extension",
            "some.extension",
            false,
          ),
        ],
        async () => {
          exclusiveChecks += 1;
          if (exclusiveChecks === 3) {
            throw new CursorReopenedError(
              "Cursor was reopened before offline changes could be applied.",
            );
          }
        },
        (backup) => collected.push(backup),
      ),
    ).rejects.toBeInstanceOf(CursorReopenedError);

    expect(exclusiveChecks).toBe(3);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.contract).toBe("item-table");
    expect(
      readItemTableType(
        fixture.paths.globalDatabase,
        "extensionsIdentifiers/disabled",
      ),
    ).toBe("null");
  });

  it("reuses a supplied full global backup instead of taking a duplicate", async () => {
    const fixture = await createFixture();
    await createProfileDatabase(fixture.paths.globalDatabase, null);
    await stubCursorCli(fixture);
    const backupRoot = join(fixture.request.storageRoot, "backups");
    await mkdir(backupRoot, { recursive: true });
    const sharedBackup = join(backupRoot, "state-shared.vscdb");
    const source = new DatabaseSync(fixture.paths.globalDatabase, {
      readOnly: true,
    });
    try {
      await backupDatabase(source, sharedBackup, { rate: 100 });
    } finally {
      source.close();
    }

    const result = await applyNonGlobalChanges(
      fixture.request,
      [
        extensionPut(
          "extension/default/some.extension",
          "some.extension",
          false,
        ),
      ],
      async () => {},
      () => {},
      () => {},
      () => [sharedBackup],
      () => sharedBackup,
    );

    expect(result.applied).toEqual(["extension/default/some.extension"]);
    expect(result.backups).toEqual([]);
    expect(
      readItemTableValue(
        fixture.paths.globalDatabase,
        "extensionsIdentifiers/disabled",
      ),
    ).toBe(JSON.stringify([{ id: "some.extension" }]));
    expect(
      readItemTableType(sharedBackup, "extensionsIdentifiers/disabled"),
    ).toBe("null");
    await expect(
      stat(
        join(
          backupRoot,
          `extensions-default-${fixture.request.requestId}.vscdb`,
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describeWithBackup("non-global resource apply with backups", () => {
  it.each(["source", "target", "unmapped"] as const)("respects workspace exclusions before acknowledging a %s tombstone", async mode => {
    const fixture = await createMappedWorkspaceFixture();
    const prepared = await workspaceDatabaseChange(fixture, "workspace-a", "notepadData");
    prepared.change.operation = "delete";
    delete prepared.content;
    prepared.change.metadata = { ...prepared.change.metadata, workspaceUri: mode === "source" ?
      "vscode-remote://ssh-remote+source/home/fixture/project" : null };
    fixture.request.syncOptions.ignoredWorkspaces = mode === "source" ?
      ["vscode-remote://ssh-remote+source/*"] : ["file://*"];
    if (mode === "unmapped") fixture.request.workspaceMappings = {};
    const original = await readFile(fixture.targetPath);

    const result = await applyNonGlobalChanges(fixture.request, [prepared]);

    expect(result.applied).toEqual(mode === "unmapped" ? [prepared.change.resourceId] : []);
    expect(result.retainedLocal).toEqual(mode === "unmapped" ? [prepared.change.resourceId] : []);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain(mode === "unmapped" ? "tombstone retained" : "excluded by cursorSettingSync.ignoredWorkspaces");
    expect(result.failures).toEqual([]);
    expect(result.backups).toEqual([]);
    expect(await readFile(fixture.targetPath)).toEqual(original);
  });

  it.each(["source", "target"] as const)("preserves database and plain files when the %s workspace is now excluded", async excluded => {
    const fixture = await createMappedWorkspaceFixture();
    const sourceUri = "vscode-remote://ssh-remote+source/home/fixture/project";
    const databaseChange = await workspaceDatabaseChange(fixture, "workspace-a", "notepadData");
    databaseChange.change.metadata = { ...databaseChange.change.metadata,
      workspaceUri: excluded === "source" ? sourceUri : null };
    const relativePath = "workspace-a/notepads.json";
    const plainPath = join(dirname(fixture.targetPath), "notepads.json");
    const originalPlain = Buffer.from("fixture local notepad file");
    await writeFile(plainPath, originalPlain);
    const originalDatabase = await readFile(fixture.targetPath);
    const plainChange: PreparedHelperChange = { change: { ...databaseChange.change,
      resourceId: workspaceStorageResourceId(relativePath), metadata: {
        ...databaseChange.change.metadata, relativePath,
      } }, content: Buffer.from("fixture incoming notepad file") };
    fixture.request.syncOptions.ignoredWorkspaces = excluded === "source" ?
      ["vscode-remote://ssh-remote+source/*"] : ["file://*"];

    const result = await applyNonGlobalChanges(fixture.request, [databaseChange, plainChange]);

    expect(result.applied).toEqual([]);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped.every(reason => reason.includes("excluded by cursorSettingSync.ignoredWorkspaces"))).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.backups).toEqual([]);
    expect(await readFile(fixture.targetPath)).toEqual(originalDatabase);
    expect(await readFile(plainPath)).toEqual(originalPlain);
  });

  it("acknowledges the mapped workspace overlay across rescans while preserving new local changes", async () => {
    const fixture = await createMappedWorkspaceFixture();
    const target = new DatabaseSync(fixture.targetPath);
    target.prepare("INSERT INTO ItemTable(key,value) VALUES (?,?)").run("workbench.layout", "local-layout");
    target.prepare("INSERT INTO cursorDiskKV(key,value) VALUES (?,?)").run("local-only", "local-body");
    addComposerHeaders(target, "workspace-b", "local-header", "explorer");
    target.close();
    const prepared = await workspaceDatabaseChange(fixture, "workspace-a", "notepadData");
    const sourcePath = join(fixture.paths.extensionStorage, "incoming-workspace-a.vscdb");
    const source = new DatabaseSync(sourcePath);
    source.prepare("INSERT INTO ItemTable(key,value) VALUES (?,?)").run("workbench.layout", "remote-layout");
    addComposerHeaders(source, "workspace-a", "remote-header");
    source.close();
    prepared.content = serializeWorkspaceDatabaseSnapshot(captureWorkspaceDatabaseSnapshot(sourcePath, {
      workspaceId: "workspace-a", includeComposerHeaders: true,
    }).snapshot);
    prepared.change.semanticHash = sha256(prepared.content);

    const result = await applyNonGlobalChanges(fixture.request, [prepared]);
    expect(result.applied).toEqual([prepared.change.resourceId]);
    expect(result.failures).toEqual([]);
    const first = await scanAppliedWorkspace(fixture, {});
    expect(first.semanticHash).not.toBe(prepared.change.semanticHash);
    expect(result.retainedLocalHashes[prepared.change.resourceId]).toBe(first.semanticHash);
    expect(readItemTableValue(fixture.targetPath, "workbench.layout")).toBe("local-layout");
    const preserved = new DatabaseSync(fixture.targetPath, { readOnly: true });
    try {
      expect(preserved.prepare("SELECT workspaceId,value,subagentTypeName FROM composerHeaders").get())
        .toEqual({ workspaceId: "workspace-b", value: "remote-header", subagentTypeName: "explorer" });
      expect(preserved.prepare("SELECT value FROM cursorDiskKV WHERE key='local-only'").get()?.value).toBe("local-body");
    } finally {
      preserved.close();
    }
    const repository = { state: { projections: {}, pendingDatabaseChanges: [] } } as unknown as SyncRepository;
    markAppliedProjections(repository, [prepared.change], result.applied, new Set());
    expect(shouldPublishSnapshot(repository.state.projections[first.resourceId], first, [])).toBe(true);
    markAppliedProjections(repository, [prepared.change], result.applied,
      new Set(result.retainedLocal), result.retainedLocalHashes);
    expect(shouldPublishSnapshot(repository.state.projections[first.resourceId], first, [])).toBe(false);
    const restartedProjections = JSON.parse(JSON.stringify(repository.state.projections)) as Record<string, LocalProjection>;
    const restarted = await scanAppliedWorkspace(fixture, restartedProjections);
    expect(shouldPublishSnapshot(restartedProjections[first.resourceId], restarted, [])).toBe(false);

    const edited = new DatabaseSync(fixture.targetPath);
    edited.prepare("UPDATE ItemTable SET value=? WHERE key='workbench.layout'").run("new-local-layout");
    edited.close();
    const layoutOnly = await scanAppliedWorkspace(fixture, restartedProjections);
    expect(layoutOnly.semanticHash).toBe(first.semanticHash);
    expect(shouldPublishSnapshot(restartedProjections[first.resourceId], layoutOnly, [])).toBe(false);
    const authored = new DatabaseSync(fixture.targetPath);
    authored.prepare("UPDATE cursorDiskKV SET value=? WHERE key='local-only'").run("new-local-body");
    authored.close();
    const nextLocal = await scanAppliedWorkspace(fixture, restartedProjections);
    expect(nextLocal.semanticHash).not.toBe(first.semanticHash);
    expect(shouldPublishSnapshot(restartedProjections[first.resourceId], nextLocal, [])).toBe(true);
  });

  it.each([
    { name: "matching old eight columns", targetColumn: undefined, sourceColumn: undefined, sourceHeaders: true },
    { name: "old eight columns preserving a local optional value", targetColumn: "explorer", sourceColumn: undefined, sourceHeaders: true },
    { name: "a non-null optional value", targetColumn: "before-type", sourceColumn: "explorer", sourceHeaders: true },
    { name: "an explicit optional null clear", targetColumn: "explorer", sourceColumn: null, sourceHeaders: true },
    { name: "null optional data on an old target schema", targetColumn: undefined, sourceColumn: null, sourceHeaders: true },
    { name: "an old snapshot with no composer table", targetColumn: "explorer", sourceColumn: undefined, sourceHeaders: false },
  ])("keeps $name acknowledged after a repeated apply and fresh scan", async ({ targetColumn, sourceColumn, sourceHeaders }) => {
    const fixture = await createMappedWorkspaceFixture();
    const target = new DatabaseSync(fixture.targetPath);
    addComposerHeaders(target, "workspace-b", "before-header", targetColumn);
    target.close();
    const prepared = await workspaceDatabaseChange(fixture, "workspace-a", "notepadData");
    const sourcePath = join(fixture.paths.extensionStorage, "incoming-workspace-a.vscdb");
    if (sourceHeaders) {
      const source = new DatabaseSync(sourcePath);
      addComposerHeaders(source, "workspace-a", "remote-header", sourceColumn);
      source.close();
    }
    prepared.content = serializeWorkspaceDatabaseSnapshot(filterPortableWorkspaceRows(
      captureWorkspaceDatabaseSnapshot(sourcePath, {
        workspaceId: "workspace-a", includeComposerHeaders: true,
      }).snapshot,
    ));
    prepared.change.semanticHash = sha256(prepared.content);
    const repository = { state: { projections: {}, pendingDatabaseChanges: [] } } as unknown as SyncRepository;
    for (const requestId of ["00000000-0000-4000-8000-000000000031", "00000000-0000-4000-8000-000000000032"]) {
      fixture.request.requestId = requestId;
      const result = await applyNonGlobalChanges(fixture.request, [prepared]);
      expect(result.applied).toEqual([prepared.change.resourceId]);
      expect(result.failures).toEqual([]);
      const captured = await scanAppliedWorkspace(fixture, {});
      const differs = captured.semanticHash !== prepared.change.semanticHash;
      expect(result.retainedLocal).toEqual(differs ? [prepared.change.resourceId] : []);
      expect(result.retainedLocalHashes[prepared.change.resourceId]).toBe(differs ? captured.semanticHash : undefined);
      markAppliedProjections(repository, [prepared.change], result.applied,
        new Set(result.retainedLocal), result.retainedLocalHashes);
      const projections = JSON.parse(JSON.stringify(repository.state.projections)) as Record<string, LocalProjection>;
      const fresh = await scanAppliedWorkspace(fixture, projections);
      expect(shouldPublishSnapshot(projections[fresh.resourceId], fresh, [])).toBe(false);
    }
    if (sourceHeaders) {
      const actual = new DatabaseSync(fixture.targetPath, { readOnly: true });
      try {
        const row = actual.prepare("SELECT * FROM composerHeaders").get()!;
        expect(row.workspaceId).toBe("workspace-b");
        expect(row.value).toBe("remote-header");
        if (targetColumn !== undefined) {
          expect(row.subagentTypeName).toBe(sourceColumn === undefined ? targetColumn : sourceColumn);
        } else {
          expect(row).not.toHaveProperty("subagentTypeName");
        }
      } finally {
        actual.close();
      }
    }
  });

  it("rejects incompatible optional data without acknowledging or changing the target", async () => {
    const fixture = await createMappedWorkspaceFixture();
    const target = new DatabaseSync(fixture.targetPath);
    addComposerHeaders(target, "workspace-b", "before-header");
    target.close();
    const prepared = await workspaceDatabaseChange(fixture, "workspace-a", "notepadData");
    const sourcePath = join(fixture.paths.extensionStorage, "incoming-workspace-a.vscdb");
    const source = new DatabaseSync(sourcePath);
    addComposerHeaders(source, "workspace-a", "remote-header", "explorer");
    source.close();
    prepared.content = serializeWorkspaceDatabaseSnapshot(captureWorkspaceDatabaseSnapshot(sourcePath, {
      workspaceId: "workspace-a", includeComposerHeaders: true,
    }).snapshot);
    prepared.change.semanticHash = sha256(prepared.content);
    const result = await applyNonGlobalChanges(fixture.request, [prepared]);
    expect(result.applied).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.retainedLocalHashes).toEqual({});
    expect(result.backups).toEqual([]);
    expect(readItemTableValue(fixture.targetPath, "notepadData")).toBe("before");
    const actual = new DatabaseSync(fixture.targetPath, { readOnly: true });
    try {
      expect(actual.prepare("SELECT value FROM composerHeaders").get()?.value).toBe("before-header");
    } finally {
      actual.close();
    }
  });

  it("records the union hash when a store apply retains local-only rows", async () => {
    const fixture = await createFixture();
    const storeRelativePath = "chats/session-a/store.db";
    const storeResourceId = `chat-store/${encodeURIComponent(storeRelativePath)}`;
    const storePath = join(
      fixture.paths.cursorHome,
      ...storeRelativePath.split("/"),
    );
    await createStoreDatabase(storePath, [
      ["local-only", "preserved"],
      ["shared", "local"],
    ]);

    const result = await applyNonGlobalChanges(fixture.request, [
      storeChange(storeResourceId, storeRelativePath, [
        { key: "shared", value: { type: "text", value: "remote" } },
      ]),
    ]);

    expect(result.applied).toEqual([storeResourceId]);
    expect(result.retainedLocal).toContain(storeResourceId);
    const unionHash = sha256(
      canonicalBytes(readStoreSnapshot(storePath, storeRelativePath)),
    );
    expect(result.retainedLocalHashes[storeResourceId]).toBe(unionHash);
    expect(readMetaValue(storePath, "local-only")).toBe("preserved");
    expect(readMetaValue(storePath, "shared")).toBe("remote");
  });

  it("keeps backup names unique when two remote workspaces map to one local workspace", async () => {
    const fixture = await createFixture();
    fixture.request.workspaceMappings = {
      "remote-a": "workspace-local",
      "remote-b": "workspace-local",
    };
    const targetPath = join(
      fixture.paths.workspaceStorageRoot,
      "workspace-local",
      "state.vscdb",
    );
    await mkdir(join(targetPath, ".."), { recursive: true });
    await writeFile(
      join(fixture.paths.workspaceStorageRoot, "workspace-local", "workspace.json"),
      JSON.stringify({ folder: "file:///C:/projects/local" }),
      "utf8",
    );
    await createWorkspaceDatabase(targetPath, "local-key", "kept");

    // Portable ItemTable keys: chrome would be filtered before the write, and
    // this test needs each apply to leave a visible row behind.
    const result = await applyNonGlobalChanges(fixture.request, [
      await workspaceDatabaseChange(fixture, "remote-a", "notepadData"),
      await workspaceDatabaseChange(fixture, "remote-b", "interactive.sessions"),
    ]);

    expect(result.applied).toEqual([
      workspaceStorageResourceId("remote-a/state.vscdb"),
      workspaceStorageResourceId("remote-b/state.vscdb"),
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.backups).toHaveLength(2);
    const backupPaths = result.backups.map((backup) => backup.backupPath);
    expect(new Set(backupPaths).size).toBe(2);
    for (const backupPath of backupPaths) {
      await expect(stat(backupPath)).resolves.toBeDefined();
    }
    expect(readItemTableValue(targetPath, "local-key")).toBe("kept");
    expect(readItemTableValue(targetPath, "notepadData")).toBe("value");
    expect(readItemTableValue(targetPath, "interactive.sessions")).toBe("value");
  });

  it("aborts after the store backup but before the write transaction when Cursor reopens", async () => {
    const fixture = await createFixture();
    const relativePath = "chats/session-a/store.db";
    const resourceId = `chat-store/${encodeURIComponent(relativePath)}`;
    const storePath = join(
      fixture.paths.cursorHome,
      ...relativePath.split("/"),
    );
    await createStoreDatabase(storePath, [["shared", "local"]]);
    const collected: HelperBackup[] = [];
    let exclusiveChecks = 0;

    await expect(
      applyNonGlobalChanges(
        fixture.request,
        [
          storeChange(resourceId, relativePath, [
            { key: "shared", value: { type: "text", value: "remote" } },
          ]),
        ],
        async () => {
          exclusiveChecks += 1;
          if (exclusiveChecks === 2) {
            throw new CursorReopenedError(
              "Cursor was reopened before offline changes could be applied.",
            );
          }
        },
        (backup) => collected.push(backup),
      ),
    ).rejects.toBeInstanceOf(CursorReopenedError);

    expect(exclusiveChecks).toBe(2);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.contract).toBe("store");
    expect(collected[0]?.targetPath).toBe(storePath);
    await expect(stat(collected[0]?.backupPath ?? "")).resolves.toBeDefined();
    expect(readMetaValue(storePath, "shared")).toBe("local");
  });

  it("aborts after the workspace backup but before the write transaction when Cursor reopens", async () => {
    const fixture = await createFixture();
    fixture.request.workspaceMappings = { "remote-a": "workspace-local" };
    const targetPath = join(
      fixture.paths.workspaceStorageRoot,
      "workspace-local",
      "state.vscdb",
    );
    await mkdir(join(targetPath, ".."), { recursive: true });
    await writeFile(
      join(
        fixture.paths.workspaceStorageRoot,
        "workspace-local",
        "workspace.json",
      ),
      JSON.stringify({ folder: "file:///C:/projects/local" }),
      "utf8",
    );
    await createWorkspaceDatabase(targetPath, "local-key", "kept");
    const collected: HelperBackup[] = [];
    let exclusiveChecks = 0;

    await expect(
      applyNonGlobalChanges(
        fixture.request,
        [await workspaceDatabaseChange(fixture, "remote-a", "notepadData")],
        async () => {
          exclusiveChecks += 1;
          if (exclusiveChecks === 2) {
            throw new CursorReopenedError(
              "Cursor was reopened before offline changes could be applied.",
            );
          }
        },
        (backup) => collected.push(backup),
      ),
    ).rejects.toBeInstanceOf(CursorReopenedError);

    expect(exclusiveChecks).toBe(2);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.contract).toBe("workspace");
    expect(collected[0]?.targetPath).toBe(targetPath);
    expect(readItemTableValue(targetPath, "local-key")).toBe("kept");
    expect(readItemTableValue(targetPath, "notepadData")).toBeNull();
  });
});

interface StoreMetaRow {
  key: string;
  value: { type: "text"; value: string };
}

function storeChange(
  resourceId: string,
  relativePath: string,
  meta: StoreMetaRow[],
): PreparedHelperChange {
  const snapshot = {
    schemaVersion: 1,
    relativePath,
    meta,
    blobs: [],
  };
  const content = canonicalBytes(snapshot);
  return {
    change: {
      eventHash: "2".repeat(64),
      changeIndex: 0,
      resourceId,
      kind: "chat-store",
      operation: "put",
      semanticHash: sha256(content),
    },
    content,
  };
}

function extensionDelete(
  resourceId: string,
  extensionId: string,
): PreparedHelperChange {
  return {
    change: {
      eventHash: "3".repeat(64),
      changeIndex: 0,
      resourceId,
      kind: "extension",
      operation: "delete",
      semanticHash: "hash",
      metadata: {
        extensionId,
        profileId: "default",
        profileName: "Default",
      } satisfies Record<string, JsonValue>,
    },
  };
}

function extensionPut(
  resourceId: string,
  extensionId: string,
  enabled = true,
): PreparedHelperChange {
  return {
    change: {
      eventHash: "6".repeat(64),
      changeIndex: 0,
      resourceId,
      kind: "extension",
      operation: "put",
      semanticHash: "hash",
      metadata: {
        extensionId,
        profileId: "default",
        profileName: "Default",
      } satisfies Record<string, JsonValue>,
    },
    content: Buffer.from(
      JSON.stringify({
        id: extensionId,
        version: "latest",
        installed: true,
        enabled,
        preRelease: false,
        pinned: false,
      }),
      "utf8",
    ),
  };
}

async function workspaceDatabaseChange(
  fixture: { request: HelperRequest; paths: CursorPaths },
  workspaceId: string,
  key: string,
): Promise<PreparedHelperChange> {
  const sourcePath = join(
    fixture.paths.extensionStorage,
    `incoming-${workspaceId}.vscdb`,
  );
  await createWorkspaceDatabase(sourcePath, key, "value");
  const content = serializeWorkspaceDatabaseSnapshot(
    captureWorkspaceDatabaseSnapshot(sourcePath, { workspaceId }).snapshot,
  );
  const relativePath = `${workspaceId}/state.vscdb`;
  return {
    change: {
      eventHash: "4".repeat(64),
      changeIndex: 0,
      resourceId: workspaceStorageResourceId(relativePath),
      kind: "workspace-storage",
      operation: "put",
      semanticHash: "hash",
      metadata: { relativePath, workspaceId },
    },
    content,
  };
}

async function createMappedWorkspaceFixture() {
  const fixture = await createFixture();
  fixture.request.workspaceMappings = { "workspace-a": "workspace-b" };
  const targetPath = join(fixture.paths.workspaceStorageRoot, "workspace-b", "state.vscdb");
  await createWorkspaceDatabase(targetPath, "notepadData", "before");
  await writeFile(join(dirname(targetPath), "workspace.json"), JSON.stringify({ folder: "file:///C:/projects/local" }));
  return { ...fixture, targetPath };
}

function addComposerHeaders(database: sqlite.DatabaseSync, workspaceId: string, value: string, subagentTypeName?: string | null): void {
  database.exec(`CREATE TABLE composerHeaders (
    composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER,
    lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER,
    recency INTEGER, checkpointAt INTEGER, value TEXT
  )`);
  database.prepare("INSERT INTO composerHeaders VALUES (?,?,?,?,?,?,?,?,?)")
    .run("shared", workspaceId, 1, 2, 0, 1, 3, 4, value);
  if (subagentTypeName !== undefined) {
    database.exec("ALTER TABLE composerHeaders ADD COLUMN subagentTypeName TEXT");
    database.prepare("UPDATE composerHeaders SET subagentTypeName=?").run(subagentTypeName);
  }
}

async function scanAppliedWorkspace(
  fixture: { request: HelperRequest; paths: CursorPaths },
  projections: Record<string, LocalProjection>,
): Promise<ResourceSnapshot> {
  const resourceId = workspaceStorageResourceId("workspace-a/state.vscdb");
  const scanned = await new WorkspaceStorageAdapter(
    fixture.paths, fixture.request.workspaceMappings, fixture.request.syncOptions.maxPayloadBytes,
    EMPTY_IGNORE_MATCHER, false, { forceVerificationResourceIds: new Set([resourceId]) },
  ).scan(projections);
  expect(scanned.warnings).toEqual([]);
  expect(scanned.snapshots).toHaveLength(1);
  return scanned.snapshots[0]!;
}

async function createStoreDatabase(
  path: string,
  rows: Array<[string, string]>,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    database.exec("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
    for (const [key, value] of rows) {
      database.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run(key, value);
    }
  } finally {
    database.close();
  }
}

async function createWorkspaceDatabase(
  path: string,
  key: string,
  value: string,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    database.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)");
    database.prepare("INSERT INTO ItemTable(key, value) VALUES (?, ?)").run(key, value);
  } finally {
    database.close();
  }
}

function readMetaValue(path: string, key: string): string | null {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value?: Uint8Array | string } | undefined;
    return row?.value === undefined
      ? null
      : typeof row.value === "string"
        ? row.value
        : Buffer.from(row.value).toString("utf8");
  } finally {
    database.close();
  }
}

async function createProfileDatabase(
  path: string,
  disabled: string | null,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const database = new DatabaseSync(path);
  try {
    database.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
    database
      .prepare("INSERT INTO ItemTable(key, value) VALUES (?, ?)")
      .run("extensionsIdentifiers/disabled", disabled);
  } finally {
    database.close();
  }
}

async function stubCursorCli(fixture: {
  request: HelperRequest;
  paths: CursorPaths;
}): Promise<void> {
  fixture.request.cursorExecutable = process.execPath;
  await mkdir(join(fixture.paths.appRoot, "out"), { recursive: true });
  await writeFile(
    join(fixture.paths.appRoot, "out", "cli.js"),
    "process.exit(0);",
    "utf8",
  );
}

function readItemTableType(path: string, key: string): string | undefined {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database
      .prepare("SELECT typeof(value) AS type FROM ItemTable WHERE key = ?")
      .get(key) as { type?: string } | undefined;
    return row?.type;
  } finally {
    database.close();
  }
}

function readItemTableValue(path: string, key: string): string | null {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database
      .prepare("SELECT value FROM ItemTable WHERE key = ?")
      .get(key) as { value?: Uint8Array | string } | undefined;
    return row?.value === undefined
      ? null
      : typeof row.value === "string"
        ? row.value
        : Buffer.from(row.value).toString("utf8");
  } finally {
    database.close();
  }
}

async function createFixture(): Promise<{
  request: HelperRequest;
  paths: CursorPaths;
}> {
  const root = await mkdtemp(join(tmpdir(), "cursor-resource-apply-test-"));
  temporaryRoots.push(root);
  const userDataRoot = join(root, "User");
  const cursorHome = join(root, ".cursor");
  const extensionStorage = join(root, "extension-storage");
  await mkdir(extensionStorage, { recursive: true });
  await mkdir(cursorHome, { recursive: true });
  const paths: CursorPaths = {
    appRoot: root,
    userDataRoot,
    globalStorageRoot: join(userDataRoot, "globalStorage"),
    globalDatabase: join(userDataRoot, "globalStorage", "state.vscdb"),
    workspaceStorageRoot: join(userDataRoot, "workspaceStorage"),
    profilesRoot: join(userDataRoot, "profiles"),
    snippetsRoot: join(userDataRoot, "snippets"),
    promptsRoot: join(userDataRoot, "prompts"),
    userTasks: join(userDataRoot, "tasks.json"),
    userMcp: join(userDataRoot, "mcp.json"),
    cursorHome,
    cursorMcp: join(cursorHome, "mcp.json"),
    cursorCliConfig: join(cursorHome, "cli-config.json"),
    cursorCommands: join(cursorHome, "commands"),
    cursorSkills: join(cursorHome, "skills"),
    cursorRules: join(cursorHome, "rules"),
    cursorProjects: join(cursorHome, "projects"),
    cursorChats: join(cursorHome, "chats"),
    cursorAcpSessions: join(cursorHome, "acp-sessions"),
    cursorExtensionsManifest: join(cursorHome, "extensions", "extensions.json"),
    extensionStorage,
    helperScript: join(root, "helper.js"),
  };
  const request: HelperRequest = {
    version: 1,
    requestId: "00000000-0000-4000-8000-000000000030",
    mode: "apply-and-restart",
    createdAt: "2026-07-21T00:00:00.000Z",
    repositoryRoot: join(root, "repository"),
    storageRoot: extensionStorage,
    cursorExecutable: "Cursor.exe",
    extensionHostPid: 1,
    restart: false,
    expectedCursorVersion: "3.11.19",
    expectedVscodeVersion: "1.125.0",
    extensionVersion: "0.0.1",
    paths,
    changes: [],
    workspaceMappings: {},
    syncOptions: {
      ignoredSettings: [],
      ignoredExtensions: [],
      machineScopedSettings: [],
      syncChat: true,
      syncWorkspaceStorage: true,
      maxPayloadBytes: 128 * 1024 * 1024,
    },
  };
  return { request, paths };
}
