import { execFileSync } from "node:child_process";
import { parseCursorProcessIds } from "../../src/platform/compatibility";
import { survivingCursorProcessIds } from "../../src/helper/processClassification";

export function cursorIsRunning(): boolean {
  try {
    const listing = process.platform === "win32"
      ? execFileSync("tasklist", ["/FI", "IMAGENAME eq Cursor.exe", "/FO", "CSV", "/NH"],
        { windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).toString()
      : execFileSync("ps", ["-axo", "pid=,comm="], { timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).toString();
    const pids = parseCursorProcessIds(listing, process.platform);
    if (pids.length === 0) return false;
    const classification = process.platform === "win32"
      ? execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Cursor.exe'\" -ErrorAction Stop | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress"],
      { windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).toString()
      : execFileSync("ps", ["-axo", "pid=,command="], { timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).toString();
    return survivingCursorProcessIds(pids, classification, process.platform).length > 0;
  } catch {
    return true;
  }
}
