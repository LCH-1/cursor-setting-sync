import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { inertCursorProcessIds, recheckCursorProcessIds, survivingCursorProcessIds } from "../src/helper/processClassification";

const rows = (command: string) => JSON.stringify({ ProcessId: 11, CommandLine: command });

describe("fresh, exact crashpad process classification", () => {
  it.each([
    '"C:\\Cursor\\Cursor.exe"',
    '"C:\\Cursor\\Cursor.exe" --type=renderer',
    '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler-extra',
    '"C:\\Cursor\\Cursor.exe" --user-data-dir="C:\\ --type=crashpad-handler "',
    '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler --type=renderer',
    '"C:\\Cursor\\Cursor.exe --type=crashpad-handler',
    '"C:\\Other\\Other.exe" --type=crashpad-handler',
  ])("keeps a possible editor process: %s", command => {
    expect(survivingCursorProcessIds([11], rows(command))).toEqual([11]);
  });

  it("does not reuse a cached crashpad identity when the PID belongs to a new editor", async () => {
    const inspect = vi.fn().mockResolvedValueOnce(rows('"C:\\Cursor\\Cursor.exe" --type=crashpad-handler'))
      .mockResolvedValueOnce(rows('"C:\\Cursor\\Cursor.exe" --type=renderer'));
    expect(await inertCursorProcessIds([11], "win32", inspect)).toEqual(new Set([11]));
    expect(await inertCursorProcessIds([11], "win32", inspect)).toEqual(new Set());
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("keeps unknown, duplicate and newly unlisted processes", () => {
    const classification = JSON.stringify([{ ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler' },
      { ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=renderer' }, { ProcessId: 12, CommandLine: null }]);
    expect(survivingCursorProcessIds([11, 12, 13], classification)).toEqual([11, 12, 13]);
    expect(survivingCursorProcessIds([11], "not JSON")).toEqual([11]);
  });

  it("keeps every survivor when process inspection fails", async () => {
    const inspect = vi.fn().mockRejectedValue(new Error("fixture process inspection failure"));
    expect(await inertCursorProcessIds([11], "win32", inspect)).toEqual(new Set());
    expect(survivingCursorProcessIds([11], null)).toEqual([11]);
  });

  it("performs no inspection without possible Cursor processes", async () => {
    const inspect = vi.fn();
    expect(await inertCursorProcessIds([], "win32", inspect)).toEqual(new Set());
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each(["linux", "darwin"] as const)("handles exact quoted POSIX crashpad commands conservatively on %s", platform => {
    const command = platform === "darwin" ? '"/Applications/Cursor.app/Contents/MacOS/Cursor Helper"' : "/opt/cursor/cursor";
    expect(survivingCursorProcessIds([11, 12, 13], `11 ${command} --type=crashpad-handler\n12 ${command} --type=renderer\n13 ${command} --user-data-dir="--type=crashpad-handler"`, platform)).toEqual([12, 13]);
  });
});

describe("conservative process recheck after command classification", () => {
  it("removes only an explicit ESRCH and keeps success, EPERM and uncertain probe failures", () => {
    const failures = new Map<number, unknown>([
      [12, Object.assign(new Error("definitely absent"), { code: "ESRCH" })],
      [13, Object.assign(new Error("permission denied"), { code: "EPERM" })],
      [14, new Error("probe unavailable")], [15, null], [16, "ESRCH"],
      [17, { code: "esrch" }], [18, { code: 3 }],
    ]);
    const probe = vi.fn((pid: number) => { if (failures.has(pid)) throw failures.get(pid); });
    expect(recheckCursorProcessIds([11, 12, 13, 14, 15, 16, 17, 18], probe)).toEqual([11, 13, 14, 15, 16, 17, 18]);
    expect(probe).toHaveBeenCalledTimes(8);
  });

  it("handles a process that exited between tasklist and CIM without assuming another unclassified PID exited", async () => {
    const tasklist = [11, 12, 13];
    const inspect = vi.fn(async () => JSON.stringify([{ ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=renderer' }]));
    const inert = await inertCursorProcessIds(tasklist, "win32", inspect);
    expect(inert).toEqual(new Set());
    const probe = vi.fn((pid: number) => {
      if (pid === 12) throw Object.assign(new Error("exited during classification"), { code: "ESRCH" });
      if (pid === 13) throw Object.assign(new Error("unknown permission state"), { code: "EPERM" });
    });
    expect(recheckCursorProcessIds(tasklist.filter(pid => !inert.has(pid)), probe)).toEqual([11, 13]);
  });

  it("retains a live recycled PID and does not reuse prior probe or command metadata", async () => {
    const inspect = vi.fn().mockResolvedValueOnce(rows('"C:\\Cursor\\Cursor.exe" --type=crashpad-handler'))
      .mockResolvedValueOnce("[]");
    const first = await inertCursorProcessIds([11], "win32", inspect);
    expect(first).toEqual(new Set([11]));
    const second = await inertCursorProcessIds([11], "win32", inspect);
    const liveProbe = vi.fn(() => {});
    expect(recheckCursorProcessIds([11].filter(pid => !second.has(pid)), liveProbe)).toEqual([11]);
    expect(liveProbe).toHaveBeenCalledWith(11);
  });

  it("deduplicates probes within one observation but refreshes every later observation", () => {
    const probe = vi.fn<(pid: number) => void>()
      .mockImplementationOnce(() => { throw Object.assign(new Error("absent"), { code: "ESRCH" }); })
      .mockImplementationOnce(() => {});
    expect(recheckCursorProcessIds([11, 11], probe)).toEqual([]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(recheckCursorProcessIds([11, 11], probe)).toEqual([11, 11]);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("keeps duplicate or unreadable classification metadata unless absence is positively proved", async () => {
    const duplicate = JSON.stringify([{ ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=crashpad-handler' },
      { ProcessId: 11, CommandLine: '"C:\\Cursor\\Cursor.exe" --type=renderer' }]);
    const remaining = survivingCursorProcessIds([11, 12], duplicate);
    expect(remaining).toEqual([11, 12]);
    const uncertain = vi.fn(() => { throw new Error("classification and probe uncertain"); });
    expect(recheckCursorProcessIds(remaining, uncertain)).toEqual([11, 12]);
    const inert = await inertCursorProcessIds([11], "win32", async () => { throw new Error("CIM unavailable"); });
    expect(recheckCursorProcessIds([11].filter(pid => !inert.has(pid)), () => {})).toEqual([11]);
  });

  it("does not invoke a process probe when no candidate remains", () => {
    const probe = vi.fn();
    expect(recheckCursorProcessIds([], probe)).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("proves ESRCH using an actual child that exits after the initial process observation", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
    const exited = once(child, "exit");
    try {
      await once(child, "spawn");
      const pid = child.pid!;
      const probe = (pid: number) => { process.kill(pid, 0); };
      expect(recheckCursorProcessIds([pid], probe)).toEqual([pid]);
      child.kill();
      await exited;
      let code: unknown;
      try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
      expect(code).toBe("ESRCH");
      expect(recheckCursorProcessIds([pid], probe)).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited.catch(() => {});
    }
  }, 10_000);
});
