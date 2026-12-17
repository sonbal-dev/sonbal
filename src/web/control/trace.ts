// The gate trace (B2 Task 24, design 9): with browser.trace on, every command a client sends through a browser session's
// CDP gate is kept, one JSON line per command, in <home>/logs/browser-trace/<session id>.ndjson. It is for finding out
// what a client (an engine, a user's script) did to the browser; it never goes to the audit log. Nothing here is a secret
// the user did not already see: params and errors are redacted (the vault's values, the gate secrets, the engine aliases)
// before they are cut to size, and the finished line is redacted once more. The file rotates at 50 MB, keeping one `.1`.
import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TraceInput } from "./relay.js";

export const TRACE_MAX_BYTES = 50 * 1024 * 1024;
/** The most characters of a command's params one line keeps (cut after redaction; a longer one is a string, with an ellipsis). */
export const TRACE_PARAMS_MAX = 2048;
const ERROR_MAX = 1000;
/** Trace files untouched for this long are removed when the daemon starts. */
export const TRACE_MAX_AGE_MS = 7 * 86_400_000;
const TRACE_FILE = /\.ndjson(\.1)?$/;

/** Removes the trace files in `dir` last written more than TRACE_MAX_AGE_MS before `now`. Never throws. */
export function pruneTraces(dir: string, now: number): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!TRACE_FILE.test(n)) continue;
    try {
      const f = join(dir, n);
      if (now - statSync(f).mtimeMs > TRACE_MAX_AGE_MS) rmSync(f, { force: true });
    } catch { /* one file that cannot be removed does not stop the rest */ }
  }
}

export interface TraceRecord extends Omit<TraceInput, "params"> { t: number; params: unknown }

export interface TraceOptions {
  /** `<home>/logs/browser-trace`. */
  dir: string;
  sessionId: string;
  now(): number;
  redact(text: string): string;
  /** Read at each command: browser.trace. */
  enabled(): boolean;
  warn?(message: string): void;
  /** Rotation size (tests); default TRACE_MAX_BYTES. */
  maxBytes?: number;
}

export class Trace {
  private size: number | undefined;
  private made = false;
  private failed = false;

  constructor(private readonly o: TraceOptions) {}

  get on(): boolean { return this.o.enabled(); }

  get file(): string { return join(this.o.dir, `${this.o.sessionId}.ndjson`); }

  /** Keeps one command (a no-op while the trace is off). Never throws: a trace that cannot be written says so once. */
  record(r: TraceInput): void {
    if (!this.on) return;
    try {
      const rec: TraceRecord = {
        t: this.o.now(), client: r.client, ...(r.engine !== undefined ? { engine: r.engine } : {}), route: r.route,
        ...(r.tab !== undefined ? { tab: r.tab } : {}), method: r.method, params: this.paramsOf(r.params), ms: r.ms, answer_bytes: r.answer_bytes,
        ...(r.error !== undefined ? { error: this.o.redact(r.error).slice(0, ERROR_MAX) } : {}),
      };
      this.append(this.o.redact(JSON.stringify(rec)) + "\n");
    } catch (e) {
      if (!this.failed) { this.failed = true; this.o.warn?.(`the browser trace could not be written: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }

  /** The params redacted whole, then cut: a value cut in half at the limit no longer matches the redactor. */
  private paramsOf(params: unknown): unknown {
    const text = this.o.redact(JSON.stringify(params ?? {}) ?? "{}");
    if (text.length <= TRACE_PARAMS_MAX) {
      try { return JSON.parse(text) as unknown; } catch { /* a mask the quoting could not mend: kept as text */ }
    }
    return `${text.slice(0, TRACE_PARAMS_MAX)}…`;
  }

  private append(line: string): void {
    if (!this.made) { mkdirSync(this.o.dir, { recursive: true }); this.made = true; }
    if (this.size === undefined) {
      try { this.size = statSync(this.file).size; } catch { this.size = 0; }
    }
    const bytes = Buffer.byteLength(line);
    if (this.size > 0 && this.size + bytes > (this.o.maxBytes ?? TRACE_MAX_BYTES)) {
      rmSync(`${this.file}.1`, { force: true });
      renameSync(this.file, `${this.file}.1`);
      this.size = 0;
    }
    appendFileSync(this.file, line, "utf8");
    this.size += bytes;
  }
}
