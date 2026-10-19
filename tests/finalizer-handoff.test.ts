import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as FileModule from "../src/platform/files";

vi.mock("../src/platform/files", async importOriginal => {
  const actual = await importOriginal<typeof FileModule>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic), readFileWithinRoot: vi.fn(actual.readFileWithinRoot) };
});

import { writeFileAtomic, readFileWithinRoot } from "../src/platform/files";
import { finalizerHandoffKeyProof, isEarlierOrOwnHandoffMarker, isFinalizerCancelled, validateFinalizerHandoff, writeFinalizerCancelMarker } from "../src/helper/finalizerHandoff";
import type { HelperRequest } from "../src/helper/types";

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(writeFileAtomic).mockRestore();
  vi.mocked(readFileWithinRoot).mockRestore();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function requestFixture() {
  const storageRoot = await mkdtemp(join(tmpdir(), "cursor-finalizer-handoff-"));
  roots.push(storageRoot);
  const request = { requestId: randomUUID(), createdAt: new Date(Date.now() - 1_000).toISOString(), mode: "final-export",
    repositoryRoot: join(storageRoot, "repository"), storageRoot,
    finalizerHandoff: { version: 1, nonce: randomUUID(), keyProof: "" } } as HelperRequest;
  const key = Buffer.alloc(32, 42);
  request.finalizerHandoff!.keyProof = finalizerHandoffKeyProof(request, key);
  return { request, key, storageRoot };
}

describe("independent finalizer handoff marker publication", () => {
  it("preserves both files when existing owner evidence cannot be read", async () => {
    const { request, storageRoot } = await requestFixture();
    await writeFinalizerCancelMarker(storageRoot, "restart", request);
    const markerPath = join(storageRoot, "cancel-finalizers");
    const ownerPath = join(storageRoot, "cancel-finalizers-owner");
    const marker = await readFile(markerPath);
    const owner = await readFile(ownerPath);
    const actual = await vi.importActual<typeof FileModule>("../src/platform/files");
    vi.mocked(readFileWithinRoot).mockImplementation(async (...args) => {
      if (args[1] === "cancel-finalizers-owner") throw Object.assign(new Error("Synthetic owner read failure"), { code: "EIO" });
      return actual.readFileWithinRoot(...args);
    });
    await expect(writeFinalizerCancelMarker(storageRoot, "quit")).rejects.toThrow("Synthetic owner read failure");
    expect(await readFile(markerPath)).toEqual(marker);
    expect(await readFile(ownerPath)).toEqual(owner);
    vi.mocked(readFileWithinRoot).mockImplementation(actual.readFileWithinRoot);
    expect(await isFinalizerCancelled(request)).toBe(false);
  });

  it("ignores its own marker only with the exact live-process and request binding", async () => {
    const { request } = await requestFixture();
    const stamp = new Date().toISOString();
    const owner = { pid: process.pid, kind: "restart" as const, stamp, requestId: request.requestId,
      requestCreatedAt: request.createdAt, nonce: request.finalizerHandoff!.nonce };
    expect(isEarlierOrOwnHandoffMarker(request, owner, stamp)).toBe(true);
    for (const changed of [
      { ...owner, pid: process.pid + 1 }, { ...owner, nonce: randomUUID() },
      { ...owner, requestCreatedAt: new Date().toISOString() }, { ...owner, kind: "quit" as const },
      { ...owner, stamp: `${stamp}-other` },
    ]) expect(isEarlierOrOwnHandoffMarker(request, changed, stamp)).toBe(false);
  });

  it("keeps the old self-marker authenticated during and after repeated marker-write failures", async () => {
    const { request, storageRoot } = await requestFixture();
    await writeFinalizerCancelMarker(storageRoot, "restart", request);
    const markerPath = join(storageRoot, "cancel-finalizers");
    const previousMarker = await readFile(markerPath);
    expect(await isFinalizerCancelled(request)).toBe(false);
    vi.mocked(writeFileAtomic).mockImplementation(async path => {
      expect(basename(path)).toBe("cancel-finalizers");
      expect(await isFinalizerCancelled(request)).toBe(false);
      throw Object.assign(new Error("Synthetic marker rename failure"), { code: "EIO" });
    });
    for (let index = 0; index < 2; index++) {
      const successor = { ...request, requestId: randomUUID(), createdAt: new Date().toISOString(),
        finalizerHandoff: { version: 1 as const, nonce: randomUUID(), keyProof: "" } };
      await expect(writeFinalizerCancelMarker(storageRoot, "restart", successor)).rejects.toThrow("Synthetic marker rename failure");
      expect(await readFile(markerPath)).toEqual(previousMarker);
      expect(await isFinalizerCancelled(request)).toBe(false);
      const owner = JSON.parse(await readFile(join(storageRoot, "cancel-finalizers-owner"), "utf8")) as {previousMarkerOwner: object};
      expect(owner.previousMarkerOwner).not.toHaveProperty("previousMarkerOwner");
      expect(owner.previousMarkerOwner).toMatchObject({ requestId: request.requestId, nonce: request.finalizerHandoff!.nonce });
    }
    const actual = await vi.importActual<typeof FileModule>("../src/platform/files");
    vi.mocked(writeFileAtomic).mockImplementation(actual.writeFileAtomic);
    await writeFinalizerCancelMarker(storageRoot, "quit");
    expect(await isFinalizerCancelled(request)).toBe(true);
  });

  it("gives a later quit a strictly later marker even within the same clock millisecond", async () => {
    const { request, storageRoot } = await requestFixture();
    const clock = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(clock);
    try {
      const first = await writeFinalizerCancelMarker(storageRoot, "restart", request);
      const next = await writeFinalizerCancelMarker(storageRoot, "quit");
      expect(next).toBe(first! + 1);
      expect(await isFinalizerCancelled(request)).toBe(true);
    } finally { now.mockRestore(); }
  });

  it("authenticates every request binding and the full key before handing off", async () => {
    const { request, key } = await requestFixture();
    expect(() => validateFinalizerHandoff(request, key)).not.toThrow();
    for (const replacement of [
      { ...request, requestId: randomUUID() }, { ...request, repositoryRoot: `${request.repositoryRoot}-other` },
      { ...request, createdAt: new Date().toISOString() }, { ...request, mode: "apply-and-restart" as const },
      { ...request, finalizerHandoff: { ...request.finalizerHandoff!, nonce: randomUUID() } },
    ]) expect(() => validateFinalizerHandoff(replacement, key)).toThrow(/handoff/);
    expect(() => validateFinalizerHandoff(request, key.subarray(0, 16))).toThrow(/handoff/);
    expect(() => validateFinalizerHandoff(request, Buffer.alloc(32, 41))).toThrow(/handoff/);
  });
});
