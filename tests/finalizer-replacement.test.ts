import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { build } from "esbuild";

vi.mock("vscode", () => ({
  commands: { executeCommand: () => Promise.resolve() },
  workspace: {
    saveAll: () => Promise.resolve(true),
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
  },
  window: {},
  extensions: { all: [] },
}));

import { HelperLauncher } from "../src/helper/launcher";
import { writeFinalizerCancelMarker } from "../src/helper/finalizerHandoff";
import type { CompatibilityReport } from "../src/types";
import type { CursorPaths } from "../src/platform/paths";
import type { HelperSyncOptions } from "../src/helper/launcher";

const temporaryRoots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporaryRoots.map(async root => {
    await writeFinalizerCancelMarker(root, "quit");
    await writeFile(join(root, "release-new"), "");
    await writeFile(join(root, "finish-export"), "");
  }));
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([exited, new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Synthetic helper did not exit cooperatively")), 5_000);
        })]);
      } finally { clearTimeout(timeout); }
    }
  }));
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const syncOptions: HelperSyncOptions = {
  ignoredSettings: [],
  ignoredExtensions: [],
  machineScopedSettings: [],
  syncChat: true,
  syncWorkspaceStorage: false,
  maxPayloadBytes: 128 * 1024 * 1024,
  gitSync: false,
};

async function createLauncher(
  replaceWaitMs = 30_000,
  helperSource?: string,
): Promise<{ launcher: HelperLauncher; root: string; create(failAt?: "spawn" | "key-pipe"): HelperLauncher }> {
  const root = await mkdtemp(join(tmpdir(), "cursor-finalizer-replace-"));
  temporaryRoots.push(root);
  const helperScript = join(root, "helper-stub.cjs");
  const protocol = join(root, "handoff.cjs");
  await build({ entryPoints: [join(__dirname, "..", "src", "helper", "finalizerHandoff.ts")],
    bundle: true, platform: "node", format: "cjs", outfile: protocol, logLevel: "silent" });
  await writeFile(
    helperScript,
    `const request=JSON.parse(require('node:fs').readFileSync(process.argv[2],'utf8'));
if(request.finalizerHandoff){
 const fs=require('node:fs');const path=require('node:path');const protocol=require(${JSON.stringify(protocol)});
 const chunks=[];process.stdin.on('data',chunk=>chunks.push(chunk));
 process.stdin.on('end',async()=>{let lock=null;let success=true;let error=null;let skipped=[];
  try{protocol.validateFinalizerHandoff(request,Buffer.from(Buffer.concat(chunks).toString().trim(),'base64'));
   lock=await protocol.acquireHandoffFinalizerLock(request,()=>protocol.isFinalizerCancelled(request));
   if(lock===null)skipped=['Final export was superseded.'];
   else while(!fs.existsSync(path.join(request.storageRoot,'release-new'))&&!await protocol.isFinalizerCancelled(request))await new Promise(r=>setTimeout(r,20));
  }catch(e){success=false;error=e.message;}finally{await lock?.release();}
  fs.writeFileSync(path.join(request.storageRoot,'helper-result-'+request.requestId+'.json'),JSON.stringify({requestId:request.requestId,mode:request.mode,success,error,skipped,applied:[],completedAt:new Date().toISOString()}));
 });
}else{
${helperSource ?? "process.stdin.on('data', () => {});\nprocess.stdin.on('end', () => process.exit(0));\n"}
}`,
    "utf8",
  );
  const paths = { extensionStorage: root, helperScript } as unknown as CursorPaths;
  const compatibility = {
    cursorVersion: "3.11.19",
    vscodeVersion: "1.125.0",
    extensionVersion: "0.0.32",
  } as unknown as CompatibilityReport;
  const create = (failAt?: "spawn" | "key-pipe") => new HelperLauncher(paths, compatibility, replaceWaitMs, (command, args, options) => {
      if (failAt === "spawn") throw new Error("Synthetic successor spawn failure");
      const child = spawn(command, args, options);
      children.push(child);
      if (failAt === "key-pipe" && child.stdin !== null) {
        vi.spyOn(child.stdin, "end").mockImplementation(() => { throw new Error("Synthetic successor key-pipe failure"); });
      }
      return child;
    });
  return { launcher: create(), root, create };
}

function lockFile(root: string): string {
  return join(root, "shutdown-finalizer.lock");
}

async function writeLock(
  root: string,
  pid: number,
  createdAt: string,
): Promise<void> {
  await writeFile(
    lockFile(root),
    JSON.stringify({ pid, token: "test-token", createdAt }),
    "utf8",
  );
}

async function requestFiles(root: string): Promise<string[]> {
  return (await readdir(root)).filter(
    (name) => name.startsWith("helper-request-") && name.endsWith(".json"),
  );
}

/** A pid that verifiably belonged to a process that has exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid ?? 0;
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return pid;
}

describe("replacing the shutdown finalizer", () => {
  it.each(["spawn", "key-pipe"] as const)("preserves the standing exporter when its successor fails at %s", async failAt => {
    const fixture = await createLauncher();
    const { root } = fixture;
    const launcher = fixture.create(failAt);
    await writeLock(root, process.pid, new Date().toISOString());
    await writeFinalizerCancelMarker(root, "restart");
    const lock = await readFile(lockFile(root));
    const marker = await readFile(join(root, "cancel-finalizers"));
    const owner = await readFile(join(root, "cancel-finalizers-owner"));
    await expect(launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions)).rejects.toThrow(`Synthetic successor ${failAt} failure`);
    expect(await readFile(lockFile(root))).toEqual(lock);
    expect(await readFile(join(root, "cancel-finalizers"))).toEqual(marker);
    expect(await readFile(join(root, "cancel-finalizers-owner"))).toEqual(owner);
    await rm(lockFile(root));
    launcher.dispose();
  });

  it("lets the newer fully keyed child own the single lock when two replacements overlap", async () => {
    const fixture = await createLauncher(5_000);
    const { launcher, root } = fixture;
    const newer = fixture.create();
    await writeLock(root, process.pid, new Date(Date.now() - 60_000).toISOString());
    const first = launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, "cancel-finalizers-owner"), "utf8"))).toMatchObject({ pid: children[0]!.pid }));
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = newer.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, "cancel-finalizers-owner"), "utf8"))).toMatchObject({ pid: children[1]!.pid }));
    await rm(lockFile(root));
    expect(await Promise.all([first, second])).toEqual(["adopted", "armed"]);
    expect(JSON.parse(await readFile(lockFile(root), "utf8"))).toMatchObject({ pid: children[1]!.pid });
    expect(children[0]!.exitCode).toBe(0);
    expect(children[1]!.exitCode).toBeNull();
    launcher.dispose();
    newer.dispose();
  });

  it("does not replace a newer quit with its own restart while waiting for an old writer", async () => {
    const { launcher, root } = await createLauncher(700);
    await writeLock(root, process.pid, new Date(Date.now() - 60_000).toISOString());
    const oldLock = await readFile(lockFile(root));
    const replacement = launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(root, "cancel-finalizers-owner"), "utf8"))).toMatchObject({ pid: children[0]!.pid }));
    await writeFinalizerCancelMarker(root, "quit");
    const marker = await readFile(join(root, "cancel-finalizers"));
    expect(await replacement).toBe("stalled");
    expect(await readFile(lockFile(root))).toEqual(oldLock);
    expect(await readFile(join(root, "cancel-finalizers"))).toEqual(marker);
    expect(JSON.parse(await readFile(join(root, "cancel-finalizers-owner"), "utf8"))).toMatchObject({ pid: process.pid, kind: "quit" });
    await vi.waitFor(() => expect(children[0]!.exitCode).toBe(0));
    await rm(lockFile(root));
    launcher.dispose();
  });

  it("reports a completed export without claiming a lock that has already been released", async () => {
    const { launcher, root } = await createLauncher();
    await writeFile(join(root, "release-new"), "");
    expect(await launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions)).toBe("completed");
    expect(await readdir(root)).not.toContain("shutdown-finalizer.lock");
    launcher.dispose();
  });

  it.each([false, true])("lets an owned booting finalizer clean up before replacement (empty lock: %s)", async (emptyLock) => {
    const { launcher, root } = await createLauncher(3_000, `
      const fs = require("node:fs");
      const path = require("node:path");
      const requestPath = process.argv[2];
      const root = path.dirname(requestPath);
      const lock = path.join(root, "shutdown-finalizer.lock");
      process.stdin.resume();
      process.stdin.on("end", () => {
        if (${emptyLock}) fs.writeFileSync(lock, "");
        fs.writeFileSync(path.join(root, "booting"), "");
        const timer = setInterval(() => {
          if (!fs.existsSync(path.join(root, "cancel-finalizers"))) return;
          clearInterval(timer);
          setTimeout(() => {
            if (${emptyLock}) fs.rmSync(lock, { force: true });
            fs.writeFileSync(path.join(root, "completed"), "cancelled");
            fs.rmSync(requestPath);
          }, 350);
        }, 20);
      });
    `);
    await launcher.startFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);
    await vi.waitFor(async () => expect(await readdir(root)).toContain("booting"));
    const original = children.at(-1)!;

    const outcome = await launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);

    await vi.waitFor(() => expect(original.exitCode).toBe(0));
    expect(await readFile(join(root, "completed"), "utf8")).toBe("cancelled");
    expect(outcome).toBe("armed");
    expect(await requestFiles(root)).toHaveLength(1);
    launcher.dispose();
  });

  it("does not claim adoption from a newer lock without an acknowledged replacement", async () => {
    const { launcher, root } = await createLauncher(400);
    // createdAt in the near future is unambiguously later than the cancel
    // marker this call writes - the seven-windows-restoring race, condensed.
    await writeLock(root, process.pid, new Date(Date.now() + 5_000).toISOString());

    const outcome = await launcher.restartFinalizer(
      "C:/nonexistent-repository",
      Buffer.alloc(32, 1),
      {},
      syncOptions,
    );

    expect(outcome).toBe("stalled");
    expect(await requestFiles(root)).toHaveLength(1);
    await rm(lockFile(root));
    launcher.dispose();
  });

  it("leaves an owned export alive when cooperative cancellation must wait for its write to finish", async () => {
    const { launcher, root } = await createLauncher(300, `
      const fs = require("node:fs");
      const path = require("node:path");
      const root = path.dirname(process.argv[2]);
      const lock = path.join(root, "shutdown-finalizer.lock");
      process.stdin.resume();
      process.stdin.on("end", () => {
        fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "export", createdAt: new Date().toISOString() }));
        const timer = setInterval(() => {
          if (!fs.existsSync(path.join(root, "finish-export"))) return;
          clearInterval(timer);
          fs.writeFileSync(path.join(root, "completed"), "exported");
          fs.rmSync(lock);
        }, 20);
      });
    `);
    await launcher.startFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions);
    await vi.waitFor(async () => expect(await readdir(root)).toContain("shutdown-finalizer.lock"));
    const original = children.at(-1)!;

    expect(await launcher.restartFinalizer("C:/nonexistent-repository", Buffer.alloc(32, 1), {}, syncOptions)).toBe("stalled");
    expect(original.exitCode).toBeNull();
    expect(original.signalCode).toBeNull();
    expect(original.killed).toBe(false);
    expect(await requestFiles(root)).toHaveLength(2);
    await writeFile(join(root, "finish-export"), "");
    await vi.waitFor(() => expect(original.exitCode).toBe(0));
    expect(await readFile(join(root, "completed"), "utf8")).toBe("exported");
    launcher.dispose();
  });

  it("breaks a crashed finalizer's lock and arms its own", async () => {
    const { launcher, root } = await createLauncher();
    // A live-looking lock whose pid is provably dead - what last night's
    // hard-crashed helper left behind, with a fresh mtime the 15-minute TTL
    // would not clear inside the 30-second wait.
    await writeLock(root, await deadPid(), new Date().toISOString());

    const outcome = await launcher.restartFinalizer(
      "C:/nonexistent-repository",
      Buffer.alloc(32, 1),
      {},
      syncOptions,
    );

    expect(outcome).toBe("armed");
    expect(await requestFiles(root)).toHaveLength(1);
    launcher.dispose();
  });

  it("does not adopt a holder that releases within the confirmation window", async () => {
    // The doomed finalizer: its lock postdates the cancel, but only because
    // its boot spanned the marker write - it reads the marker milliseconds
    // after acquiring and self-cancels. Adopt-on-first-sight would return
    // "adopted" here and leave the session with NO exporter at all; the
    // 1-second survival requirement must see the release and arm instead.
    const { launcher, root } = await createLauncher();
    await writeLock(root, process.pid, new Date(Date.now() + 5_000).toISOString());
    setTimeout(() => {
      void rm(lockFile(root), { force: true });
    }, 300);

    const outcome = await launcher.restartFinalizer(
      "C:/nonexistent-repository",
      Buffer.alloc(32, 1),
      {},
      syncOptions,
    );

    expect(outcome).toBe("armed");
    expect(await requestFiles(root)).toHaveLength(1);
    launcher.dispose();
  });

  it("writes a backward-parseable cancel marker with the owner in a sidecar", async () => {
    // A 0.0.32 finalizer parses the marker with Date.parse(content.trim());
    // the two-line format read as NaN there, so it NEVER stood down and the
    // session retried "stalled" every minute forever. The marker bytes must
    // stay a bare ISO timestamp for as long as old finalizers can be running.
    const { launcher, root } = await createLauncher(300);
    await writeLock(root, process.pid, new Date(Date.now() - 60_000).toISOString());
    await launcher.restartFinalizer(
      "C:/nonexistent-repository",
      Buffer.alloc(32, 1),
      {},
      syncOptions,
    );

    const marker = (await readFile(join(root, "cancel-finalizers"), "utf8")).trim();
    expect(Number.isFinite(Date.parse(marker))).toBe(true);
    const owner = JSON.parse(
      await readFile(join(root, "cancel-finalizers-owner"), "utf8"),
    ) as { pid?: number; kind?: string };
    expect(owner.pid).toBe(children.at(-1)!.pid);
    expect(owner.kind).toBe("restart");
    launcher.dispose();
  });

  it("reports a live but unresponsive older finalizer as stalled instead of throwing", async () => {
    const { launcher, root } = await createLauncher(600);
    // Alive (this test's own pid), created BEFORE the cancel marker, and never
    // exiting: a finalizer mid-export, which does not poll its cancel marker.
    await writeLock(root, process.pid, new Date(Date.now() - 60_000).toISOString());

    const outcome = await launcher.restartFinalizer(
      "C:/nonexistent-repository",
      Buffer.alloc(32, 1),
      {},
      syncOptions,
    );

    expect(outcome).toBe("stalled");
    expect(await requestFiles(root)).toHaveLength(1);
    // The standing lock is untouched: the holder is alive and will release it.
    const holder = JSON.parse(await readFile(lockFile(root), "utf8")) as {
      pid?: number;
    };
    expect(holder.pid).toBe(process.pid);
    await rm(lockFile(root));
    launcher.dispose();
  });
});
