import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function recheckCursorProcessIds(
  pids: readonly number[],
  probe: (pid: number) => void,
): number[] {
  const remaining = new Map<number, boolean>();
  return pids.filter(pid => {
    if (!remaining.has(pid)) {
      let presentOrUnknown = true;
      try { probe(pid); }
      catch (error) {
        presentOrUnknown = !(error !== null && typeof error === "object" && "code" in error && error.code === "ESRCH");
      }
      remaining.set(pid, presentOrUnknown);
    }
    return remaining.get(pid)!;
  });
}

export function survivingCursorProcessIds(
  pids: readonly number[],
  classification: string | null,
  platform: NodeJS.Platform = "win32",
): number[] {
  if (classification === null) return [...pids];
  const commands = new Map<number, string | null>();
  if (platform === "win32") {
    let value: unknown;
    try { value = JSON.parse(classification); } catch { return [...pids]; }
    const rows: unknown[] = Array.isArray(value) ? value as unknown[] : [value];
    for (const row of rows) {
      if (typeof row !== "object" || row === null || Array.isArray(row) ||
          !("ProcessId" in row) || typeof row.ProcessId !== "number" ||
          !Number.isSafeInteger(row.ProcessId) || row.ProcessId <= 0) return [...pids];
      commands.set(row.ProcessId, commands.has(row.ProcessId) ? null :
        "CommandLine" in row && typeof row.CommandLine === "string" ? row.CommandLine : null);
    }
  } else {
    for (const line of classification.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (match === null) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      commands.set(pid, commands.has(pid) ? null : match[2] ?? null);
    }
  }
  return pids.filter(pid => !isExactCrashpadCommand(commands.get(pid), platform));
}

function isExactCrashpadCommand(command: string | null | undefined, platform: NodeJS.Platform): boolean {
  if (command == null || command.includes('\\"')) return false;
  const words: string[] = [];
  let quoted = false;
  let word = "";
  for (const character of command) {
    if (character === '"') quoted = !quoted;
    else if (/\s/.test(character) && !quoted) {
      if (word !== "") words.push(word);
      word = "";
    } else word += character;
  }
  if (quoted) return false;
  if (word !== "") words.push(word);
  if (words.length < 2) return false;
  const executable = words[0]!.split(/[\\/]/).at(-1) ?? "";
  if (platform === "win32" ? !/^Cursor\.exe$/i.test(executable) :
    !/^(?:cursor|Cursor Helper(?: \([^)]*\))?|[^/]+\.AppImage)$/i.test(executable)) return false;
  const types = words.slice(1).filter(argument => argument.startsWith("--type="));
  return types.length === 1 && types[0] === "--type=crashpad-handler";
}

export async function inertCursorProcessIds(
  survivors: readonly number[],
  platform: NodeJS.Platform,
  inspect: () => Promise<string> = async () => {
    const { stdout } = platform === "win32"
      ? await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Cursor.exe'\" -ErrorAction Stop | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 })
      : await execFileAsync("ps", ["-axo", "pid=,command="], { timeout: 15_000, maxBuffer: 1024 * 1024 });
    return stdout;
  },
): Promise<Set<number>> {
  if (survivors.length === 0) return new Set();
  try {
    // Every observation is fresh: an orphan crashpad PID can be recycled by a new editor.
    const remaining = new Set(survivingCursorProcessIds(survivors, await inspect(), platform));
    return new Set(survivors.filter(pid => !remaining.has(pid)));
  } catch {
    return new Set();
  }
}
