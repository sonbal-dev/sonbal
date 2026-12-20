// Rests after a site blocked this network (ruling R3). A block answer (the wording networkBlockQuote finds), a static
// "Access Denied" page that the direct read and a browser both got, or a 429 without any wait header twice within 10
// minutes (the second to a request sent after the first arrived; read_url only: a connector's 429 is its provider's
// rate limit and only backs the connector off) makes the whole network rest on that host: read_url and
// read_image of it (by any via), and get, send and connector calls whose request goes there, fail at once before any
// request, until the rest ends by itself (the site's Retry-After when it gave one, from 60 s to 24 h, else
// web.block_rest_minutes, 30 by default). A request that only knocks again grows the block, the user's own browser's
// included. Kept in core.kv (a daemon restart keeps them) per network and host: this daemon's own network, or an
// attached PC's when the request left from that PC, so a block seen by one PC does not stop another network. The user
// turns rests off with web.block_rest_minutes: 0 and lists or clears them with `<cli> web rests [clear [<host>]]`.
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { RESET_HEADERS } from "../core/limiter.js";
import { stamp } from "../core/time.js";
import { Cooldowns } from "./cooldown.js";
import { lineKey } from "./host-line.js";

/** The kv namespace of the rests (a Cooldowns table keyed "network|host"), and the key of their reasons in it. */
export const BLOCK_NS = "web.blocked";
const WHY_KEY = "why";
/** The rest after a block without Retry-After, by default (web.block_rest_minutes). */
export const BLOCK_REST_MS = 30 * 60_000;
/** The shortest and the longest rest a site's Retry-After can ask for. */
export const BLOCK_REST_MIN_MS = 60_000;
export const BLOCK_REST_MAX_MS = 24 * 60 * 60_000;
/** Two 429 answers without a wait header within this long start a rest. */
export const TOO_MANY_WINDOW_MS = 10 * 60_000;
/** This daemon's own network; an attached PC's is pcNetwork(its id). */
export const SELF_NETWORK = "self";
export const pcNetwork = (node: string): string => `pc:${node}`;
/** The reason of a rest whose reason was not kept (an older store). */
const UNKNOWN_WHY = "an earlier block answer";
/** The reason when a site answered 429 twice without saying how long to wait. */
export const TOO_MANY_WHY = "it answered 429 twice within 10 min without Retry-After";
/** The reason when the direct read and a browser both got a static block page. */
export const STATIC_DENY_WHY = 'a static block page ("Access Denied") to the direct read and in the browser';

/** The seconds a Retry-After header gives (seconds or an HTTP date), or undefined when there is none or it is not one. */
export function retryAfterOf(headers: { get(name: string): string | null }, nowMs: number): number | undefined {
  const v = headers.get("retry-after")?.trim();
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n);
  const date = Date.parse(v);
  return Number.isFinite(date) ? Math.max(0, (date - nowMs) / 1000) : undefined;
}

/** Whether the site said how long to wait: Retry-After, or a rate-limit reset header (backoffSeconds reads the same). */
export function siteWaitGiven(headers: { get(name: string): string | null }): boolean {
  return headers.get("retry-after") !== null || RESET_HEADERS.some((h) => headers.get(h) !== null);
}

export interface Rest {
  network: string; host: string;
  /** When the rest ends (clock ms), and how long is left of it. */
  until: number; leftMs: number;
  /** Why it started, in a few words ("it answered 403: ..."). */
  why: string;
}

/** The failure's message: names the host and the reason, and says nothing more is sent before the rest ends. */
export const blockMessage = (host: string, why: string, untilText: string): string =>
  `${host} blocked this network (${why}); not requested again until ${untilText}, so the block does not grow`;
/** The message when rests are off (web.block_rest_minutes: 0): the block still fails the call. */
export const blockMessageNoRest = (host: string, why: string, minutes: number): string =>
  `${host} blocked this network (${why}); rests are off (web.block_rest_minutes: 0), so nothing holds the next request back: wait about ${minutes} min before trying it again`;
/** The step that tells the user (never the AI) how to end a rest that is wrong. */
export const clearAdvice = (host: string): string =>
  `if the site no longer blocks this network, the user can clear it with \`${BRAND.cli} web rests clear ${host}\`; do not run it yourself`;
/** The message when an attached PC holds the rest and this daemon's rests are off. */
export const blockMessagePc = (host: string, why: string, untilText: string): string =>
  `${host} blocked the PC's network (${why}); the PC holds the rest and does not request it again until ${untilText}, so the block does not grow`;
const clearAdvicePc = (host: string): string =>
  `if the site no longer blocks that PC's network, the user can clear it on that PC with \`${BRAND.cli} web rests clear ${host}\`; do not run it yourself`;
/** The failure's next_steps. */
export const blockAdvice = (untilText: string, host: string): string[] => [
  `wait until ${untilText} (retry_in_s): the rest ends by itself, and fresh: true does not skip it`,
  "read the same content from another source meanwhile (say so)",
  "do not retry with another HTTP client (curl, a script) from this network: each request can extend the block",
  clearAdvice(host),
];
const noRestAdvice = (minutes: number): string[] => [
  `wait about ${minutes} min (retry_in_s) before trying this site again`,
  "read the same content from another source meanwhile (say so)",
  "do not retry with another HTTP client (curl, a script) from this network: each request can extend the block",
];
/** The step of a read the rest refused. */
export const blockSkipDetail = (leftMs: number): string => `skipped (this site blocked this network, ${Math.ceil(leftMs / 60_000)} min left)`;

/**
 * The parts of a block's failure, the same for read_url, read_image and the pipeline. `resting` false: rests are off,
 * so the message says so instead of a time nothing enforces.
 */
export function blockFailure(rest: Rest, timeZone: string, resting = true, pcHolds = false): { message: string; next_steps: string[]; retry_in_s: number } {
  const retry = Math.max(1, Math.ceil(rest.leftMs / 1000));
  // Rests are off here, but the attached PC holds its own: its time is what stands.
  if (!resting && pcHolds) {
    const untilText = stamp(rest.until, timeZone).local;
    return { message: blockMessagePc(rest.host, rest.why, untilText), next_steps: [...blockAdvice(untilText, rest.host).slice(0, 3), clearAdvicePc(rest.host)], retry_in_s: retry };
  }
  if (!resting) {
    const minutes = Math.max(1, Math.ceil(rest.leftMs / 60_000));
    return { message: blockMessageNoRest(rest.host, rest.why, minutes), next_steps: noRestAdvice(minutes), retry_in_s: retry };
  }
  const untilText = stamp(rest.until, timeZone).local;
  return { message: blockMessage(rest.host, rest.why, untilText), next_steps: blockAdvice(untilText, rest.host), retry_in_s: retry };
}

const keyOf = (network: string, host: string): string => `${network}|${lineKey(host)}`;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
type Whys = Record<string, { why: string; until: number }>;

/**
 * A block that was met: what it is, its store write (awaited before the call answers, so a restart keeps it), and
 * whether it rests (false when web.block_rest_minutes is 0: nothing was stored).
 */
export interface Started {
  rest: Rest; saved: Promise<void>; resting: boolean;
  /** The rest is an attached PC's own (mirror): with rests off here, the PC's still stands. */
  pcHolds?: true;
}

export class BlockRests {
  private static readonly perKv = new WeakMap<object, BlockRests>();

  /** One instance per kv store, shared by every read and call of that core. */
  static of(core: Pick<Core, "kv" | "clock" | "log" | "config">): BlockRests {
    let r = BlockRests.perKv.get(core.kv);
    if (!r) { r = new BlockRests(core); BlockRests.perKv.set(core.kv, r); }
    return r;
  }

  private readonly table: Cooldowns;
  /** The reasons and ends of the rests this process started, also in kv (key "why"); read back after a restart. */
  private readonly whys = new Map<string, { why: string; until: number }>();
  /** The first 429 without a wait header per network and host: when it arrived, and the send mark of that time. */
  private readonly tooMany = new Map<string, { at: number; mark: number }>();
  /** Counts requests as they are sent, so a 429 can be told apart from another one of the same burst. */
  private sends = 0;

  private constructor(private readonly core: Pick<Core, "kv" | "clock" | "log" | "config">) {
    this.table = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m.replace("bot-check cooldown", "block rest")), { ns: BLOCK_NS, durationMs: BLOCK_REST_MS });
  }

  /** A mark taken right before a request is sent (see tooManyRequests). */
  sendMark(): number { return ++this.sends; }

  /** The rest of `network` on `host`, or undefined when there is none. */
  active(network: string, host: string): Rest | undefined {
    const left = this.table.active(network, host);
    if (left === undefined) return undefined;
    return { network, host: lineKey(host), until: this.core.clock.now() + left, leftMs: left, why: this.whyOf(keyOf(network, host)) ?? UNKNOWN_WHY };
  }

  /** Every rest still running, by host. */
  list(): Rest[] {
    const now = this.core.clock.now();
    return this.table.entries().map((e) => ({ network: e.renderer, host: e.host, until: e.until, leftMs: e.until - now, why: this.whyOf(keyOf(e.renderer, e.host)) ?? UNKNOWN_WHY }));
  }

  /** Ends the rests on `host` (every network), or every rest; returns how many ended. */
  async clear(host?: string): Promise<number> {
    const ended = this.list().filter((r) => host === undefined || r.host === lineKey(host));
    for (const r of ended) {
      await this.table.clear(r.network, r.host);
      this.whys.delete(keyOf(r.network, r.host));
    }
    if (host === undefined) this.tooMany.clear();
    else for (const k of this.tooMany.keys()) if (k.endsWith(`|${lineKey(host)}`)) this.tooMany.delete(k);
    return ended.length;
  }

  /** The rest a block without Retry-After gets now (web.block_rest_minutes); 0 when rests are off. */
  private defaultMs(): number {
    return this.core.config.get().web.block_rest_minutes * 60_000;
  }

  /**
   * A block answer: the site's Retry-After when given (60 s to 24 h), else web.block_rest_minutes. It holds at once (in
   * memory); `saved` is the store write. With rests off nothing is stored and `resting` is false.
   */
  start(network: string, host: string, why: string, retryAfterS?: number): Started {
    const ms = retryAfterS !== undefined && retryAfterS > 0
      ? Math.min(Math.max(retryAfterS * 1000, BLOCK_REST_MIN_MS), BLOCK_REST_MAX_MS)
      : this.defaultMs() || BLOCK_REST_MS;
    return this.hold(network, host, why, ms);
  }

  /** A rest an attached PC's own daemon holds on its network: kept here for `leftS` (what the PC said is left). */
  mirror(network: string, host: string, why: string, leftS: number): Started {
    return { ...this.hold(network, host, why, Math.min(Math.max(1, leftS) * 1000, BLOCK_REST_MAX_MS)), pcHolds: true };
  }

  private hold(network: string, host: string, why: string, ms: number): Started {
    const now = this.core.clock.now();
    if (this.defaultMs() === 0) {
      this.core.log.warn(`web: ${lineKey(host)} blocked this network (${network}): ${why}; rests are off (web.block_rest_minutes: 0)`);
      return { rest: { network, host: lineKey(host), until: now + ms, leftMs: ms, why }, saved: Promise.resolve(), resting: false };
    }
    const k = keyOf(network, host);
    for (const [key, w] of this.whys) if (w.until <= now) this.whys.delete(key);
    const tableSaved = this.table.start(network, host, ms);
    const rest = this.active(network, host) ?? { network, host: lineKey(host), until: now + ms, leftMs: ms, why };
    this.whys.set(k, { why, until: rest.until });
    rest.why = why;
    this.core.log.warn(`web: ${rest.host} blocked this network (${network}): ${why}; no request goes there for ${Math.ceil(rest.leftMs / 60_000)} min`);
    const saved = Promise.all([tableSaved, this.saveWhy(k, why, rest.until)]).then(() => undefined);
    return { rest, saved, resting: true };
  }

  /**
   * A 429 from `host` that did not say how long to wait. The first is noted with the send mark of its arrival; a later
   * one to a request sent after that (`sentMark` above it) within 10 minutes starts a rest. A burst's own 429s, sent
   * before the first one came back, never do.
   */
  tooManyRequests(network: string, host: string, sentMark: number): Started | undefined {
    const k = keyOf(network, host);
    const now = this.core.clock.now();
    for (const [key, e] of this.tooMany) if (now - e.at > TOO_MANY_WINDOW_MS) this.tooMany.delete(key);
    const first = this.tooMany.get(k);
    if (first === undefined) {
      this.tooMany.set(k, { at: now, mark: this.sends });
      return undefined;
    }
    if (sentMark <= first.mark) return undefined;   // sent before the first 429 arrived: the same burst
    this.tooMany.delete(k);
    return this.start(network, host, TOO_MANY_WHY);
  }

  private whyOf(k: string): string | undefined {
    const own = this.whys.get(k);
    if (own !== undefined) return own.why;
    const stored = this.readWhys()[k];
    return stored !== undefined && stored.until > this.core.clock.now() ? stored.why : undefined;
  }

  private readWhys(): Whys {
    let v: string | undefined;
    try { v = this.core.kv.get(BLOCK_NS, WHY_KEY); } catch { return {}; }
    if (v === undefined) return {};
    try {
      const t: unknown = JSON.parse(v);
      if (!t || typeof t !== "object" || Array.isArray(t)) return {};
      const out: Whys = Object.create(null) as Whys;
      for (const [k, x] of Object.entries(t as Record<string, unknown>)) {
        const e = x as { why?: unknown; until?: unknown } | null;
        if (e && typeof e.why === "string" && typeof e.until === "number" && Number.isFinite(e.until)) out[k] = { why: e.why, until: e.until };
      }
      return out;
    } catch { return {}; }
  }

  private async saveWhy(k: string, why: string, until: number): Promise<void> {
    const now = this.core.clock.now();
    const t = this.readWhys();
    t[k] = { why, until };
    for (const [key, e] of Object.entries(t)) if (e.until <= now) delete t[key];
    try {
      await this.core.kv.set(BLOCK_NS, WHY_KEY, JSON.stringify(t), { expiresAt: Math.max(now + 1, ...Object.values(t).map((e) => e.until)) });
    } catch (e) {
      this.core.log.warn(`could not record why ${k} rests (${errorText(e)}); it holds in memory until the daemon stops`);
    }
  }
}
