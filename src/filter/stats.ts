// How the context filter's models did this month: numbers only, never a text or an address. Kept in the key-value store,
// written at most once a minute (a stop in between loses that minute).
import type { Core } from "../core/index.js";

export interface ModelStats { calls: number; failed: number; questions: number; ms: number; usd: number }
export interface MonthStats {
  /** Pages judged (not the ones answered from the cache), the time that took, and the pieces taken out. */
  pages: number; page_ms: number; removed: number;
  models: Record<string, ModelStats>;
}

const KV_NS = "filter";
const SAVE_MS = 60_000;
const empty = (): MonthStats => ({ pages: 0, page_ms: 0, removed: 0, models: {} });

export class FilterStats {
  private now: { month: string; stats: MonthStats } | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly core: Core) {}

  month(): MonthStats {
    const month = new Date(this.core.clock.now()).toISOString().slice(0, 7);
    if (this.now?.month !== month) {
      let stats = empty();
      try { stats = { ...stats, ...JSON.parse(this.core.kv.get(KV_NS, `stats:${month}`) ?? "{}") as Partial<MonthStats> }; } catch { /* counted from 0 */ }
      this.now = { month, stats };
    }
    return this.now.stats;
  }

  call(model: string, c: { ok: boolean; ms: number; questions?: number; usd?: number }): void {
    const m = this.month().models[model] ??= { calls: 0, failed: 0, questions: 0, ms: 0, usd: 0 };
    m.calls++;
    // The time is that of answered calls: a failure's is mostly the time limit.
    if (c.ok) m.ms += Math.round(c.ms); else m.failed++;
    m.questions += c.questions ?? 0;
    m.usd += c.usd ?? 0;
    this.save();
  }

  page(ms: number, removed: number): void {
    const s = this.month();
    s.pages++; s.page_ms += Math.round(ms); s.removed += removed;
    this.save();
  }

  private save(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const { month, stats } = this.now!;
      this.core.kv.set(KV_NS, `stats:${month}`, JSON.stringify(stats)).catch((e: unknown) => this.core.log.warn(`filter: the statistics were not saved: ${String(e)}`));
    }, SAVE_MS);
    this.timer.unref();
  }
}
