import { describe, expect, it, vi } from "vitest";
import { inertCursorProcessIds, survivingCursorProcessIds } from "../src/helper/processClassification";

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
