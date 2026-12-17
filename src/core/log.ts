// Daemon log: one redacted line per event in logs/daemon.log. Logging never throws.
// Past maxBytes the file moves to daemon.log.1 (one older file is kept) and a new one starts.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Redactor } from "./redact.js";

type Level = "INFO" | "WARN" | "ERROR";

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
/** The size is checked on the first write and then every this many writes. */
const CHECK_EVERY = 200;

export class Logger {
  private ready = false;
  private writes = 0;

  constructor(private readonly file: string, private readonly redactor: Redactor, private readonly maxBytes = LOG_MAX_BYTES) {}

  info(msg: string): void { this.write("INFO", msg); }
  warn(msg: string): void { this.write("WARN", msg); }
  error(msg: string): void { this.write("ERROR", msg); }

  private write(level: Level, msg: string): void {
    try {
      const text = this.redactor.redact(String(msg)).replace(/\r?\n/g, "\n    ");
      if (!this.ready) { mkdirSync(dirname(this.file), { recursive: true }); this.ready = true; }
      if (this.writes++ % CHECK_EVERY === 0) this.rotate();
      appendFileSync(this.file, `${new Date().toISOString()} ${level} ${text}\n`, "utf8");
    } catch {
      // a log that cannot be written must not break the call that logs
    }
  }

  private rotate(): void {
    try {
      if (statSync(this.file).size < this.maxBytes) return;
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // no file yet, or another process holds it: keep appending
    }
  }
}
