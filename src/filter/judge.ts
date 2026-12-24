// Asks the decision models (OpenRouter, POST /api/v1/decisions) how likely each piece of a text fits each rule. The
// models are tried in order (design 2026-12-22): the next one gets only what the one before left unanswered. A model
// that failed rests for 1, 5, then 30 minutes; a free_only model is used only while the price list says it costs
// nothing; a model that costs money stops at filters.monthly_usd.
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";
import { FilterStats } from "./stats.js";
import { isRecord } from "../core/util.js";

export const OPENROUTER = "openrouter";
const DECISIONS = "/api/v1/decisions";
const RESTS_MS = [60_000, 300_000, 1_800_000];
const PRICE_TTL_MS = 24 * 3600_000;
/** After a failed look at the price list, the next one is this much later. */
const PRICE_RETRY_MS = 600_000;
const PRICE_TIMEOUT_MS = 10_000;
const KV_NS = "filter";

export interface Asked { state: string; questions: Record<string, string> }
export interface Judged {
  answers: Map<string, number>;
  /** The models that answered something, in the order asked. */
  models: string[];
  usd: number;
  /** Why questions stayed unanswered: what each model that was passed over or failed said. */
  why: string[];
}

/** A decision model OpenRouter offers now. usd_per_million: input tokens; some charge per call instead. free: nothing at all is charged. */
export interface FreeToday { used: number; limit: number; remaining: number; resets_at: string }
export interface ModelChoice { id: string; name: string; usd_per_million: number; usd_per_call: number; free: boolean }

/** The filter's own calls are not the token's: a personal token's deny list does not hold for them. */
const own = (s: SessionInfo): SessionInfo => { const { denies: _denies, ...rest } = s; return rest; };

export class Judge {
  private readonly rests = new Map<string, { until: number; fails: number; why: string }>();
  private prices: { at: number; free: ReadonlySet<string>; list: ModelChoice[] } | undefined;
  private pricing: Promise<void> | undefined;
  private priceTried = -Infinity;
  /** Paid spending of this month, kept in the key-value store; `spent` is what this process knows. */
  private spent: { month: string; usd: number } | undefined;

  readonly stats: FilterStats;

  constructor(private readonly core: Core) { this.stats = new FilterStats(core); }

  private month(): string { return new Date(this.core.clock.now()).toISOString().slice(0, 7); }

  /** USD the filter's paid calls cost this month. */
  spentUsd(): number {
    const month = this.month();
    if (this.spent?.month !== month) {
      let usd = 0;
      try { usd = Number(this.core.kv.get(KV_NS, month) ?? 0) || 0; } catch { /* counted from 0 in this process */ }
      this.spent = { month, usd };
    }
    return this.spent.usd;
  }

  private spend(usd: number): void {
    if (!(usd > 0)) return;
    const total = this.spentUsd() + usd;
    this.spent = { month: this.month(), usd: total };
    this.core.kv.set(KV_NS, this.month(), String(total)).catch((e: unknown) => this.core.log.warn(`filter: this month's cost was not saved: ${String(e)}`));
  }

  /** Whether the price list says the model costs nothing; undefined: not known. */
  private async isFree(model: string, session: SessionInfo): Promise<boolean | undefined> {
    await this.look(session);
    return this.prices?.free.has(model);
  }

  /** The decision models there are, free ones first; empty when the list could not be had. */
  async choices(session: SessionInfo): Promise<ModelChoice[]> {
    await this.look(session);
    return this.prices?.list ?? [];
  }

  /** The account's calls of free models today (one count for all of them, whoever calls); undefined when OpenRouter did not say. */
  async freeToday(session: SessionInfo): Promise<FreeToday | undefined> {
    const env = await this.core.pipeline.call(
      { connector: OPENROUTER, method: "GET", path: "/api/v1/key" }, { tool: "filter", session: own(session), mode: "get", signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) },
    );
    const d = env.ok && isRecord(env.data) && isRecord(env.data.data) ? env.data.data.free_model_daily_requests : undefined;
    if (!isRecord(d) || typeof d.used !== "number" || typeof d.limit !== "number" || !(d.limit > 0)) return undefined;
    const DAY = 24 * 3600_000;   // the count starts again at 00:00 UTC
    return { used: d.used, limit: d.limit, remaining: Math.max(0, typeof d.remaining === "number" ? d.remaining : d.limit - d.used), resets_at: new Date((Math.floor(this.core.clock.now() / DAY) + 1) * DAY).toISOString() };
  }

  /** Reads the price list, once a day. */
  private async look(session: SessionInfo): Promise<void> {
    const now = this.core.clock.now();
    if ((this.prices === undefined || now - this.prices.at > PRICE_TTL_MS) && now - this.priceTried > PRICE_RETRY_MS) {
      this.pricing ??= (async () => {
        const env = await this.core.pipeline.call(
          { connector: OPENROUTER, method: "GET", path: "/api/v1/models", params: { output_modalities: "decisions", limit: 1000 } },
          { tool: "filter", session: own(session), mode: "get", signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) },
        );
        this.priceTried = now;
        const rows = env.ok && isRecord(env.data) && Array.isArray(env.data.data) ? env.data.data : undefined;
        if (rows === undefined) return;
        const free = rows.filter((r): r is Record<string, unknown> => isRecord(r) && isRecord(r.pricing) && Object.values(r.pricing).every((v) => Number(v) === 0));
        const list = rows.filter((r): r is Record<string, unknown> => isRecord(r) && typeof r.id === "string").map((r) => {
          const usd = isRecord(r.pricing) ? Number(r.pricing.prompt) * 1e6 : NaN;
          return { id: String(r.id), name: typeof r.name === "string" ? r.name : String(r.id), usd_per_million: Number.isFinite(usd) ? Math.round(usd * 1000) / 1000 : NaN, usd_per_call: isRecord(r.pricing) ? Number(r.pricing.request ?? 0) || 0 : 0, free: free.includes(r) };
        }).sort((a, b) => Number(b.free) - Number(a.free) || a.usd_per_million - b.usd_per_million || a.name.localeCompare(b.name));
        this.prices = { at: now, free: new Set(free.map((r) => String(r.id))), list };
      })().finally(() => { this.pricing = undefined; });
      // A list of yesterday serves while the new one comes: a call that costs after all is noticed (ask).
      if (this.prices === undefined || now - this.prices.at > 2 * PRICE_TTL_MS) await this.pricing;
    }
  }

  private rest(model: string, why: string, ms?: number): void {
    const before = this.rests.get(model);
    // Parts of one page fail side by side: that is one failure, not many.
    if (before !== undefined && before.until > this.core.clock.now()) return;
    const fails = (before?.fails ?? 0) + 1;
    this.rests.set(model, { until: this.core.clock.now() + (ms ?? RESTS_MS[Math.min(fails, RESTS_MS.length) - 1]!), fails, why });
  }

  async ask(q: Asked, o: { session: SessionInfo; timeoutMs: number; signal?: AbortSignal }): Promise<Judged> {
    const out: Judged = { answers: new Map(), models: [], usd: 0, why: [] };
    const { models, monthly_usd } = this.core.config.get().filters;
    let left = Object.keys(q.questions);
    for (const { id: model, free_only } of models) {
      if (left.length === 0 || o.signal?.aborted) break;
      const rest = this.rests.get(model);
      if (rest && rest.until > this.core.clock.now()) { out.why.push(`${model}: resting after a failure (${rest.why})`); continue; }
      if (free_only) {
        const free = await this.isFree(model, o.session);
        if (free !== true) { out.why.push(`${model}: ${free === false ? "not free any more (free_only)" : "its price could not be checked (free_only)"}`); continue; }
      } else if (this.spentUsd() >= monthly_usd) { out.why.push(`${model}: this month's limit of ${monthly_usd} USD is used up (filters.monthly_usd)`); continue; }
      const timeout = AbortSignal.timeout(o.timeoutMs);
      const sent = performance.now();
      const env = await this.core.pipeline.call(
        {
          connector: OPENROUTER, method: "POST", path: DECISIONS, headers: { "content-type": "application/json" },
          body: { model, state: q.state, questions: Object.fromEntries(left.map((k) => [k, { type: "noul", instructions: q.questions[k]! }])) },
        },
        { tool: "filter", session: own(o.session), mode: "get", signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout },
      );
      const data = env.ok && isRecord(env.data) ? env.data : undefined;
      if (data === undefined || !isRecord(data.answers)) {
        if (o.signal?.aborted) break;
        this.stats.call(model, { ok: false, ms: performance.now() - sent });
        const why = timeout.aborted ? `no answer in ${Math.round(o.timeoutMs / 1000)} s` : String(env.error ?? "an answer without answers").slice(0, 200);
        out.why.push(`${model}: ${why}`);
        // No key, or the connector switched off: every model fails the same way, and none of them is at fault.
        if (env.cause === "not_configured" || env.cause === "vault_locked" || env.cause === "blocked_by_policy") break;
        // Too many calls a minute (the free models): over in a minute, however often it happens.
        this.rest(model, why, env.cause === "rate_limited" ? RESTS_MS[0] : undefined);
        continue;
      }
      let got = 0;
      for (const [k, v] of Object.entries(data.answers)) {
        const p = isRecord(v) ? v.noul : undefined;
        if (typeof p === "number" && p >= 0 && p <= 1 && Object.hasOwn(q.questions, k)) { out.answers.set(k, p); got++; }
      }
      const usd = env.cached !== true && isRecord(data.usage) && typeof data.usage.cost === "number" ? data.usage.cost : 0;
      out.usd += usd;
      this.spend(usd);
      if (env.cached !== true) this.stats.call(model, { ok: got > 0, ms: performance.now() - sent, questions: got, usd });
      // A free_only model that charged after all: the price list was old. Not used again until the next look at it.
      if (free_only && usd > 0) this.rest(model, "it charged although free_only", PRICE_TTL_MS);
      else if (got > 0) this.rests.delete(model);
      if (got > 0) out.models.push(model);
      left = left.filter((k) => !out.answers.has(k));
      if (left.length > 0) out.why.push(`${model}: ${left.length} of ${left.length + got} questions left unanswered`);
    }
    return out;
  }
}
