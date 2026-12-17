// state/daemon.json: how clients find the running daemon (pipe, token, admin port). Shim import set.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Paths } from "../core/paths.js";

export interface DaemonState { pid: number; version: string; protocol: number; pipe: string; httpPort: number; token: string; started: number }

/** Writes daemon.json (owner-only) through a temporary file, so a reader never sees half a file. */
export function writeState(p: Paths, s: DaemonState): void {
  const tmp = `${p.daemonJson}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, p.daemonJson);
}

/** The state file, or undefined when it is missing or malformed. */
export function readState(p: Paths): DaemonState | undefined {
  let v: unknown;
  try { v = JSON.parse(readFileSync(p.daemonJson, "utf8")); } catch { return undefined; }
  if (typeof v !== "object" || v === null) return undefined;
  const s = v as Record<string, unknown>;
  const int = (x: unknown): x is number => Number.isInteger(x);
  if (!int(s.pid) || typeof s.version !== "string" || !int(s.protocol) || typeof s.pipe !== "string" || !s.pipe
    || !int(s.httpPort) || typeof s.token !== "string" || typeof s.started !== "number") return undefined;
  return { pid: s.pid, version: s.version, protocol: s.protocol, pipe: s.pipe, httpPort: s.httpPort, token: s.token, started: s.started };
}

/** Removes daemon.json if it still describes `s` (a newer daemon's file is left alone). Never throws. */
export function removeState(p: Paths, s: DaemonState): void {
  const cur = readState(p);
  if (!cur || cur.pid !== s.pid || cur.token !== s.token) return;
  try { rmSync(p.daemonJson, { force: true }); } catch { /* already gone or busy */ }
}
