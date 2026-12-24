// What the models said about each sentence, kept for 30 days (a rule or a model that changes is another key): a page read again, another page with the same menu, or a
// screenshot of a page that was read asks only about what is new. The file holds a hash and a number per sentence and
// rule, never a word of the page.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Core } from "../core/index.js";

const TTL_MS = 30 * 24 * 3600_000;
const MAX = 150_000;
/** Written at most this often; a clean stop writes what is left. */
const SAVE_MS = 5 * 60_000;
const VERSION = 1;

export class ScoreStore {
  private kept: Map<string, { p: number; at: number }> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly file: string;

  constructor(private readonly core: Core) { this.file = join(core.paths.state, "filter-scores.json"); }

  static key(...parts: string[]): string { return createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 20); }

  private map(): Map<string, { p: number; at: number }> {
    if (this.kept !== undefined) return this.kept;
    this.kept = new Map();
    try {
      const f = JSON.parse(readFileSync(this.file, "utf8")) as { v?: unknown; scores?: unknown };
      if (f.v === VERSION && Array.isArray(f.scores)) {
        for (const x of f.scores as unknown[]) {
          if (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "number" && typeof x[2] === "number") this.kept.set(x[0], { p: x[1], at: x[2] * 1000 });
        }
      }
    } catch { /* none yet, or not readable: judged anew */ }
    return this.kept;
  }

  get(key: string): number | undefined {
    const m = this.map(), x = m.get(key);
    if (x === undefined) return undefined;
    const age = this.core.clock.now() - x.at;
    if (age > TTL_MS || age < -TTL_MS) { m.delete(key); return undefined; }
    m.delete(key); m.set(key, x);   // the one used longest ago goes first when it is full
    return x.p;
  }

  set(key: string, p: number): void {
    const m = this.map();
    m.delete(key);   // the newest last
    m.set(key, { p, at: this.core.clock.now() });
    if (m.size > MAX) m.delete(m.keys().next().value!);
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => { void this.save(); }, SAVE_MS);
    this.timer.unref();
  }

  /** What is kept, as the file has it; undefined when nothing is new. */
  private take(): string | undefined {
    if (this.timer === undefined || this.kept === undefined) return undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    const from = this.core.clock.now() - TTL_MS;
    return JSON.stringify({ v: VERSION, scores: [...this.kept].filter(([, x]) => x.at >= from).map(([k, x]) => [k, x.p, Math.round(x.at / 1000)]) });
  }
  private failed(e: unknown): void { this.core.log.warn(`filter: the judgements were not saved: ${String(e)}`); }

  /** Written beside the work, not forced to the disk: a file lost to a power cut only means asking again. */
  private async save(): Promise<void> {
    const text = this.take();
    if (text === undefined) return;
    try { await writeFile(`${this.file}.tmp`, text); await rename(`${this.file}.tmp`, this.file); } catch (e) { this.failed(e); }
  }

  /** At a stop: writes what is not on the disk yet, before this returns. */
  flush(): void {
    const text = this.take();
    if (text === undefined) return;
    try { writeFileSync(`${this.file}.new`, text); renameSync(`${this.file}.new`, this.file); } catch (e) { this.failed(e); }
  }
}
