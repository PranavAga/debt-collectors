import { execFileSync } from "node:child_process";

/** Start times from two reads of the same process should agree to within this. */
export const START_TOLERANCE_MS = 5000;

function pidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function startTimeCommand(pid: number): { file: string; args: string[] } {
  if (process.platform === "win32") {
    const script = `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`;
    return { file: "powershell", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  return { file: "ps", args: ["-o", "lstart=", "-p", String(pid)] };
}

/** When the process started (epoch ms), or undefined when the platform will not say. */
export function processStartTime(pid: number): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const { file, args } = startTimeCommand(pid);
  try {
    const out = execFileSync(file, args, {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = Date.parse(out.trim());
    return Number.isNaN(parsed) ? undefined : parsed;
  } catch {
    return undefined;
  }
}

/** This process's start time, for the crew lock. Falls back to now minus uptime. */
export function selfStartedAt(): number {
  return processStartTime(process.pid) ?? Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * Is the process that wrote a lock still the one running? A reused PID has a different start time,
 * so it counts as dead (amendment 8). When the start time cannot be read, the PID alone decides.
 */
export function systemIsAlive(pid: number, startedAt: number): boolean {
  if (!pidRunning(pid)) return false;
  const actual = processStartTime(pid);
  return actual === undefined || Math.abs(actual - startedAt) <= START_TOLERANCE_MS;
}
