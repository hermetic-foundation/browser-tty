import { readFileSync, readdirSync } from "node:fs";

interface SessionProcess {
  readonly pid: number;
  readonly start: string;
  readonly session: number;
}

function identity(pid: number): SessionProcess | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return { pid, session: Number(fields[3]), start: fields[19]! };
  } catch { return undefined; }
}

// A Unix PTY shell leads a session containing its foreground and background
// process groups. Keep start times so escalation cannot signal reused PIDs.
export function terminalProcesses(leaderPid: number): SessionProcess[] {
  if (process.platform !== "linux") return [];
  const leader = identity(leaderPid);
  if (leader?.session !== leaderPid) return [];
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name))
      .map((name) => identity(Number(name)))
      .filter((entry): entry is SessionProcess => entry?.session === leaderPid);
  } catch { return []; }
}

export function signalTerminalProcesses(processes: readonly SessionProcess[], signal: NodeJS.Signals): void {
  for (const entry of processes) {
    const current = identity(entry.pid);
    if (current?.start !== entry.start || current.session !== entry.session) continue;
    try { process.kill(entry.pid, signal); } catch {}
  }
}
