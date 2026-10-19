import type * as ChildProcess from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HelperRequest } from "../src/helper/types";

const host = vi.hoisted(() => ({ execute: vi.fn<(executable: string, ...args: unknown[]) => Promise<{ stdout: string }>>() }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof ChildProcess>();
  const { promisify } = await import("node:util");
  const execFile = vi.fn();
  Object.defineProperty(execFile, promisify.custom, { value: host.execute });
  return { ...actual, execFile };
});

import { __testing } from "../src/helper/main";

const roots: string[] = [];
const foreignPid = 424242;

beforeEach(() => {
  host.execute.mockReset();
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const storageRoot = await mkdtemp(join(tmpdir(), "cursor-finalizer-pid-reuse-"));
  roots.push(storageRoot);
  const path = join(storageRoot, "shutdown-finalizer.lock");
  const bytes = Buffer.from(JSON.stringify({ pid: foreignPid, token: "former-helper", processStartId: "win32:old-generation",
    createdAt: new Date().toISOString() }));
  await writeFile(path, bytes);
  return { request: { storageRoot } as HelperRequest, path, bytes };
}

function observe(command: string, pid = foreignPid) {
  host.execute.mockImplementation(async (executable: string) => {
    if (executable === "tasklist") return { stdout: `"Cursor.exe","${pid}","Console","1","10,000 K"\r\n` };
    if (executable === "powershell") return { stdout: JSON.stringify({ ProcessId: pid, CommandLine: command }) };
    throw new Error("Unexpected process inspection");
  });
}

describe("fresh finalizer lock PID reuse in the actual offline gate", () => {
  it.each([
    '"C:\\Cursor\\Cursor.exe"',
    '"C:\\Cursor\\Cursor.exe" --type=renderer',
    '"C:\\Cursor\\Cursor.exe" --type=extensionHost',
    '"C:\\Cursor\\Cursor.exe" helper.js helper-request.json',
  ])("waits for an unverified process despite the matching fresh lock: %s", async command => {
    const f = await fixture();
    observe(command);

    expect(await __testing.noOtherCursorProcesses(f.request)).toBe(false);

    expect(host.execute.mock.calls.map(([executable]) => executable)).toEqual(["tasklist", "powershell"]);
    expect(await readFile(f.path)).toEqual(f.bytes);
  });

  it("keeps the process when fresh command inspection is unavailable", async () => {
    const f = await fixture();
    host.execute.mockImplementation(async executable => {
      if (executable === "tasklist") return { stdout: `"Cursor.exe","${foreignPid}","Console","1","10,000 K"\r\n` };
      throw new Error("Synthetic CIM inspection unavailable");
    });
    expect(await __testing.noOtherCursorProcesses(f.request)).toBe(false);
    expect(await readFile(f.path)).toEqual(f.bytes);
  });

  it("allows only the independently observed inert crashpad process", async () => {
    const f = await fixture();
    observe('"C:\\Cursor\\Cursor.exe" --type=crashpad-handler');
    expect(await __testing.noOtherCursorProcesses(f.request)).toBe(true);
    expect(host.execute.mock.calls.map(([executable]) => executable)).toEqual(["tasklist", "powershell"]);
    expect(await readFile(f.path)).toEqual(f.bytes);
  });

  it("does not wait for its own helper PID or inspect it as a foreign process", async () => {
    const f = await fixture();
    observe('"C:\\Cursor\\Cursor.exe" helper.js helper-request.json', process.pid);
    expect(await __testing.noOtherCursorProcesses(f.request)).toBe(true);
    expect(host.execute.mock.calls.map(([executable]) => executable)).toEqual(["tasklist"]);
  });
});
