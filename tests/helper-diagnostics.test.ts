import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectOfflineApplyDiagnostics } from "../src/helper/diagnostics";

const roots: string[] = [];
const id = "00000000-0000-4000-8000-000000000001";
const stamp = "2026-10-19T05:00:00.000Z";

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sync-helper-diagnostics-"));
  roots.push(root);
  return root;
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestId: id, mode: "final-export", createdAt: stamp,
    extensionVersion: "1.0.29", extensionHostPid: process.pid,
    changes: [{ payload: { secret: "DO-NOT-EXPORT" } }],
    repositoryRoot: "DO-NOT-EXPORT", cursorDataSchema: "DO-NOT-EXPORT",
    workspaceMappings: { "DO-NOT-EXPORT": "DO-NOT-EXPORT" },
    syncOptions: { applyOnShutdown: true, ignoredSettings: ["DO-NOT-EXPORT"] },
    masterKey: "DO-NOT-EXPORT", ...overrides,
  };
}

describe("read-only offline helper diagnostics", () => {
  it("reports the waiting request, cancellation owner and lock without exposing payloads or changing files", async () => {
    const root = await fixture();
    const contents = {
      [`helper-request-${id}.json`]: JSON.stringify(request()),
      "shutdown-finalizer.lock": JSON.stringify({ pid: process.pid, createdAt: stamp, token: "DO-NOT-EXPORT" }),
      "sync.lock": JSON.stringify({ pid: process.pid, createdAt: stamp, processStartId: "DO-NOT-EXPORT" }),
      "cancel-finalizers": stamp,
      "cancel-finalizers-owner": JSON.stringify({ pid: process.pid, kind: "restart", stamp }),
    };
    await Promise.all(Object.entries(contents).map(([name, value]) => writeFile(join(root, name), value)));
    const before = await Promise.all(Object.keys(contents).map(async name => [name, (await stat(join(root, name))).mtimeMs] as const));
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result).toMatchObject({
      backgroundOwner: true, directoryState: "present", fileScanLimited: false, unreadableFiles: 0,
      finalizerLock: { fileState: "present", pid: process.pid, pidState: "present", identityVerified: false },
      cancel: { stamp, ownerKind: "restart", ownerMatchesMarker: true },
      requests: [{ requestId: id, mode: "final-export", extensionVersion: "1.0.29", changeCount: 1, applyOnShutdown: true }],
    });
    expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
    expect((await readdir(root)).sort()).toEqual(Object.keys(contents).sort());
    for (const [name, mtimeMs] of before) {
      expect(await readFile(join(root, name), "utf8")).toBe(contents[name as keyof typeof contents]);
      expect((await stat(join(root, name))).mtimeMs).toBe(mtimeMs);
    }
  });

  it("keeps a mismatched cancellation owner separate from the current marker", async () => {
    const root = await fixture();
    await writeFile(join(root, "cancel-finalizers"), stamp);
    await writeFile(join(root, "cancel-finalizers-owner"), JSON.stringify({ pid: process.pid, kind: "quit", stamp: "2026-10-18T05:00:00.000Z" }));
    const result = await collectOfflineApplyDiagnostics(root, false);
    expect(result.cancel).toMatchObject({ stamp, ownerKind: "quit", ownerMatchesMarker: false });
    expect(result.backgroundOwner).toBe(false);
  });

  it("distinguishes an absent PID from an uncertain probe and never claims verified identity", async () => {
    const root = await fixture();
    await writeFile(join(root, "shutdown-finalizer.lock"), JSON.stringify({ pid: 101, createdAt: stamp }));
    await writeFile(join(root, "sync.lock"), JSON.stringify({ pid: 102, createdAt: stamp }));
    vi.spyOn(process, "kill").mockImplementation(pid => { throw Object.assign(new Error("probe"), { code: pid === 101 ? "ESRCH" : "EPERM" }); });
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.finalizerLock).toMatchObject({ pid: 101, pidState: "absent", identityVerified: false });
    expect(result.synchronizationLock).toMatchObject({ pid: 102, pidState: "unknown", identityVerified: false });
  });

  it("summarizes the bound previous owner during a partial handoff publication without exposing its proof", async () => {
    const root = await fixture();
    await writeFile(join(root, "cancel-finalizers"), stamp);
    await writeFile(join(root, "cancel-finalizers-owner"), JSON.stringify({
      pid: 123, kind: "quit", stamp: "2026-10-20T05:00:00.000Z",
      previousMarkerOwner: { pid: process.pid, kind: "restart", stamp, nonce: "DO-NOT-EXPORT" },
    }));
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.cancel).toMatchObject({ stamp, ownerKind: "restart", ownerMatchesMarker: true, ownerSource: "previous", owner: { pid: process.pid } });
    expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
  });

  it("reports result counts and supersession without exporting resource IDs, errors or backup paths", async () => {
    const root = await fixture();
    await writeFile(join(root, `helper-result-${id}.json`), JSON.stringify({
      requestId: id, mode: "final-export", completedAt: stamp, success: true,
      applied: ["DO-NOT-EXPORT"], skipped: ["Final export was superseded.", "DO-NOT-EXPORT"],
      warnings: ["DO-NOT-EXPORT"], error: "DO-NOT-EXPORT", backupPath: "DO-NOT-EXPORT",
    }));
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.results).toEqual([{
      requestId: id, mode: "final-export", completedAt: stamp, success: true,
      interrupted: false, appliedCount: 1, warningCount: 1, skippedCount: 2,
      superseded: true, hasError: true,
    }]);
    expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
  });

  it("rejects malformed and oversized records while still collecting a valid request", async () => {
    const root = await fixture();
    await writeFile(join(root, `helper-request-${id}.json`), JSON.stringify(request()));
    await writeFile(join(root, "helper-result-00000000-0000-4000-8000-000000000002.json"), " ".repeat(2 * 1024 * 1024 + 1));
    await writeFile(join(root, "helper-result-00000000-0000-4000-8000-000000000003.json"), "{");
    await writeFile(join(root, "helper-request-00000000-0000-4000-8000-000000000004.json"), JSON.stringify(request({ requestId: id })));
    await writeFile(join(root, "cancel-finalizers"), "DO-NOT-EXPORT");
    await writeFile(join(root, "shutdown-finalizer.lock"), "{}");
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.requests).toHaveLength(1);
    expect(result.unreadableFiles).toBe(3);
    expect(result.finalizerLock.fileState).toBe("unavailable");
    expect(result.cancel.fileState).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("DO-NOT-EXPORT");
  });

  it("labels capped samples instead of implying that an unlisted finalizer is absent", async () => {
    const root = await fixture();
    await Promise.all(Array.from({ length: 18 }, async (_, index) => {
      const requestId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      await writeFile(join(root, `helper-request-${requestId}.json`), JSON.stringify(request({ requestId })));
    }));
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.fileScanLimited).toBe(true);
    expect(result.requests).toHaveLength(16);
    expect(result.unreadableFiles).toBe(0);
  });

  it("does not follow a helper-file junction to another directory", async () => {
    const root = await fixture();
    const storage = join(root, "storage");
    const outside = join(root, "outside");
    await mkdir(storage);
    await mkdir(outside);
    await writeFile(join(outside, "secret.json"), "DO-NOT-EXPORT");
    await symlink(outside, join(storage, `helper-request-${id}.json`), process.platform === "win32" ? "junction" : "dir");
    const result = await collectOfflineApplyDiagnostics(storage, true);
    expect(result.requests).toEqual([]);
    expect(result.unreadableFiles).toBe(1);
    expect(await readFile(join(outside, "secret.json"), "utf8")).toBe("DO-NOT-EXPORT");
  });

  it("bounds directory traversal and identifies old two-line cancellation markers", async () => {
    const root = await fixture();
    await Promise.all(Array.from({ length: 2_050 }, (_, index) => writeFile(join(root, `unrelated-${index}`), "")));
    await writeFile(join(root, "cancel-finalizers"), `${stamp}\n${process.pid}\n`);
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.fileScanLimited).toBe(true);
    expect(result.requests).toEqual([]);
    expect(result.cancel).toMatchObject({ fileState: "present", stamp, ownerMatchesMarker: null, ownerKind: null });
  });

  it("tolerates missing storage and legacy requests without rewriting either", async () => {
    const root = await fixture();
    const missing = await collectOfflineApplyDiagnostics(join(root, "missing"), false);
    expect(missing.directoryState).toBe("missing");
    await writeFile(join(root, `helper-request-${id}.json`), JSON.stringify(request({ syncOptions: {} })));
    const result = await collectOfflineApplyDiagnostics(root, true);
    expect(result.requests[0]?.applyOnShutdown).toBe(true);
    expect(result.finalizerLock.fileState).toBe("missing");
  });
});
