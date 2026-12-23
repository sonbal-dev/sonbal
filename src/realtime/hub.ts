// The realtime hub (design 8 section 6.1): one per daemon. It keeps the upstream WebSocket connections (one per
// connector, profile and endpoint group, carrying many subscriptions), buffers events per subscription behind a
// cursor, reconnects with backoff and marks the gap, ends subscriptions nobody reads, and refuses past the provider's
// limits. Realtime only reads: nothing here needs an approval.
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import type { ConnectorContext } from "../connectors/api.js";
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";
import { SonbalError } from "../core/types.js";
import type { RealtimeAdapter, RtConnect, RtEvent, RtLink, RtPair, RtSocket } from "./types.js";

export const BUFFER_MAX = 5_000;
const TRIM_STEP = 500;

/** The index of the first event with seq > after, from `lo` on (binary search: seq ascends). */
function firstAfter(buf: ReadonlyArray<{ seq: number }>, after: number, lo: number): number {
  let hi = buf.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (buf[mid]!.seq > after) hi = mid; else lo = mid + 1; }
  return lo;
}
export const IDLE_DEFAULT_S = 1_800;
export const IDLE_MAX_S = 28_800;
export const WAIT_MAX_S = 25;
const BACKOFF_MAX_S = 60;
const OPEN_TIMEOUT_MS = 15_000;
const BOOT = randomBytes(3).toString("hex");

type SubState = "active" | "ended";

interface Sub {
  id: string; connector: string; profile: string; channel: string; keys: string[]; conn: Conn;
  buffer: RtEvent[]; nextSeq: number; cursor: number; dropped: number; delivered: number;
  idleS: number; idleTimer?: NodeJS.Timeout; state: SubState; ended?: string; errors: string[];
  waiters: Set<() => void>;
  /** The keys (upper-cased) an event came for: the others are named when a read waited for them in vain. */
  heard: Set<string>;
}

interface Conn {
  key: string; connector: string; profile: string; group: string; channel: string;
  adapter: RealtimeAdapter; ctx: ConnectorContext;
  socket?: RtSocket; state: "connecting" | "open" | "down" | "closed";
  subs: Set<Sub>; attempt: number; downSince?: number; downReason?: string;
  timers: NodeJS.Timeout[]; retry?: NodeJS.Timeout;
  memo: Record<string, unknown>;
  waiters: Array<{ accept: (t: string) => boolean; resolve: (t: string) => void }>;
  ready?: Promise<void>;
}

export interface HubOptions {
  connect?: RtConnect;
  now?: () => number;
  /** Backoff base in ms (tests shrink it). */
  backoffMs?: number;
}

const defaultConnect: RtConnect = (url, headers) => {
  const ws = new WebSocket(url, { headers, handshakeTimeout: OPEN_TIMEOUT_MS });
  return {
    send: (t) => ws.send(t),
    close: () => { try { ws.close(); } catch { ws.terminate(); } },
    on(event: string, f: (...a: never[]) => void) {
      if (event === "message") ws.on("message", (d: WebSocket.RawData) => (f as (t: string) => void)(Array.isArray(d) ? Buffer.concat(d).toString("utf8") : Buffer.from(d as ArrayBuffer).toString("utf8")));
      else if (event === "close") ws.on("close", (code: number, r: Buffer) => (f as (t: string) => void)(`closed ${code}${r.length > 0 ? ` ${r.toString("utf8")}` : ""}`));
      else ws.on(event as "open" | "error", f as () => void);
    },
  } as RtSocket;
};

const pairsOf = (subs: Iterable<Sub>): RtPair[] => {
  const seen = new Map<string, RtPair>();
  for (const s of subs) if (s.state === "active") for (const k of s.keys) seen.set(`${s.channel}\u0000${k}`, { channel: s.channel, key: k });
  return [...seen.values()];
};

export class RealtimeHub {
  private readonly conns = new Map<string, Conn>();
  private readonly subs = new Map<string, Sub>();
  private readonly connect: RtConnect;
  private readonly now: () => number;
  private readonly backoffMs: number;
  private n = 0;

  constructor(private readonly core: Core, o: HubOptions = {}) {
    this.connect = o.connect ?? defaultConnect;
    this.now = o.now ?? Date.now;
    this.backoffMs = o.backoffMs ?? 1000;
  }

  adapter(connector: string): RealtimeAdapter | undefined {
    return this.core.registry.get(connector)?.module.realtime;
  }

  /** Starts a subscription; it is live once the upstream connection is open and the registration sent. */
  async subscribe(o: { connector: string; channel: string; keys: string[]; account?: string; idleS?: number; session: SessionInfo }): Promise<Sub> {
    const loaded = this.core.registry.get(o.connector);
    if (!loaded) throw new SonbalError("bad_request", `No connector named "${o.connector}".`);
    const adapter = loaded.module.realtime;
    if (!adapter) {
      const streaming = this.core.registry.list().filter((c) => c.module.realtime !== undefined).map((c) => c.def.id);
      throw new SonbalError("bad_request", `${o.connector} has no realtime channels (connectors that stream: ${streaming.join(", ")}).`, { next_steps: [`describe(connector) lists a connector's channels; ${o.connector}'s own quotes can be read with get or its tools.`] });
    }
    const ch = adapter.channels.find((c) => c.name === o.channel);
    if (!ch) throw new SonbalError("bad_request", `${o.connector} has no realtime channel "${o.channel}" (channels: ${adapter.channels.map((c) => c.name).join(", ")}).`);
    if (ch.account && o.account === undefined) {
      throw new SonbalError("bad_request", `${o.connector} channel ${o.channel} streams the account's own orders: pass account=<profile> (the profile whose keys are used).`);
    }
    const keys = ch.keyless ? ["*"] : [...new Set(o.keys.map((k) => k.trim()).filter((k) => k !== ""))];
    if (keys.length === 0) throw new SonbalError("bad_request", `keys: at least one ${ch.keys}.`);
    const idleS = Math.min(Math.max(Math.round(o.idleS ?? IDLE_DEFAULT_S), 30), IDLE_MAX_S);
    // "default" is the profile used when none is named: left out, so a connector that refuses an explicit account (binance) takes it.
    const ctx = this.core.pipeline.context(o.connector, o.account === "default" ? undefined : o.account, { tool: "realtime_subscribe", session: o.session, mode: "get" });
    const named = adapter.group?.(o.channel);
    const group: string = named !== undefined ? named : await adapter.endpoint(o.channel, ctx).then((ep) => ep.group ?? ep.url);
    const connKey = `${o.connector}\u0000${ctx.profile}\u0000${group}`;
    let conn = this.conns.get(connKey);
    if (!conn || conn.state === "closed") {
      const sameProfile = [...this.conns.values()].filter((c) => c.connector === o.connector && c.profile === ctx.profile && c.state !== "closed");
      const max = adapter.limits?.sessions;
      if (max !== undefined && sameProfile.length >= max) {
        throw new SonbalError("bad_request", `${o.connector} allows ${max} realtime connection(s) per key, all in use.`, { next_steps: ["realtime_list shows the live subscriptions; realtime_stop one you no longer need, then subscribe again."] });
      }
      conn = { key: connKey, connector: o.connector, profile: ctx.profile, group, channel: o.channel, adapter, ctx, state: "connecting", subs: new Set(), attempt: 0, timers: [], waiters: [], memo: {} };
      this.conns.set(connKey, conn);
    }
    const per = adapter.limits?.perSession;
    const next = pairsOf([...conn.subs, { state: "active", channel: o.channel, keys } as Sub]);
    if (per !== undefined && next.length > per) {
      throw new SonbalError("bad_request", `${o.connector} allows ${per} registrations per connection; this would make ${next.length}.`, { next_steps: ["realtime_list shows the live subscriptions; realtime_stop one, or subscribe fewer keys."] });
    }
    const sub: Sub = {
      id: `rt_${BOOT}_${(++this.n).toString(36)}`, connector: o.connector, profile: ctx.profile, channel: o.channel, keys, conn,
      buffer: [], nextSeq: 1, cursor: 0, dropped: 0, delivered: 0, idleS, state: "active", errors: [], waiters: new Set(), heard: new Set(),
    };
    const before = pairsOf(conn.subs);
    conn.subs.add(sub);
    this.subs.set(sub.id, sub);
    this.touch(sub);
    try {
      // A new connection registers every pair it carries once open; an open one gets just the new pairs.
      const fresh = conn.ready === undefined;
      if (fresh) conn.ready = this.open(conn);
      await conn.ready;
      if (!fresh && conn.state === "open") {
        const add = pairsOf([sub]).filter((p) => !before.some((b) => b.channel === p.channel && b.key === p.key));
        if (add.length > 0) for (const m of await adapter.subscribe(add, pairsOf(conn.subs), conn.ctx)) conn.socket?.send(m);
      }
    } catch (e) {
      this.end(sub, "failed");
      throw e instanceof SonbalError ? e : new SonbalError("upstream_error", `${o.connector}: the realtime connection failed (${e instanceof Error ? e.message : String(e)}).`);
    }
    this.core.log.info(`realtime: ${sub.id} ${o.connector}/${ctx.profile} ${o.channel} ${keys.join(",")}`);
    return sub;
  }

  /** Events after the cursor (default: after the last read), waiting up to waitS for the first. */
  async read(id: string, o: { cursor?: number; waitS?: number; max?: number; collected?: boolean } = {}): Promise<Record<string, unknown>> {
    const sub = this.subs.get(id);
    if (!sub) {
      const restarted = id.startsWith("rt_") && !id.startsWith(`rt_${BOOT}_`);
      throw new SonbalError("bad_request", restarted ? `Subscription ${id} ended: the daemon restarted (ended: daemon_restarted).` : `No subscription "${id}".`, {
        ...(restarted ? { ended: "daemon_restarted" } : {}), next_steps: ["realtime_subscribe again; realtime_list shows the live ones."],
      });
    }
    const after = o.cursor ?? sub.cursor;
    const max = Math.min(Math.max(o.max ?? 500, 1), BUFFER_MAX);
    const waitMs = Math.min(Math.max(o.waitS ?? 0, 0), WAIT_MAX_S) * 1000;
    const newest = (): number => sub.buffer[sub.buffer.length - 1]?.seq ?? 0;   // seq ascends
    if (sub.state === "active" && waitMs > 0 && newest() <= after) {
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(t); sub.waiters.delete(done); resolve(); };
        const t = setTimeout(done, waitMs);
        sub.waiters.add(done);
      });
    }
    this.touch(sub);
    // The kept events are the last BUFFER_MAX (push trims in steps, so the array may hold a few more).
    const kept = sub.buffer.length > BUFFER_MAX ? sub.buffer.length - BUFFER_MAX : 0;
    const from = firstAfter(sub.buffer, after, kept);
    const events = sub.buffer.slice(from, from + max);
    const oldest = sub.buffer[kept]?.seq ?? sub.nextSeq;
    const missed = after + 1 < oldest ? oldest - after - 1 : 0;
    const cursor = events.length > 0 ? events[events.length - 1]!.seq : Math.max(after, oldest - 1);
    sub.cursor = Math.max(sub.cursor, cursor);
    sub.delivered += events.length;
    const more = newest() > cursor;
    const silent = o.waitS !== undefined || o.collected === true ? this.silent(sub) : [];
    return {
      subscription: sub.id, connector: sub.connector, channel: sub.channel, keys: sub.keys, state: sub.state,
      ...(sub.ended ? { ended: sub.ended } : {}), connection: sub.conn.state,
      events: events.map((e) => this.view(e)), cursor, ...(more ? { more: true } : {}),
      ...(missed > 0 ? { dropped: missed } : {}),
      ...(sub.errors.length > 0 ? { errors: sub.errors.slice(-5) } : {}),
      ...(silent.length > 0 ? { no_events_for: silent, note: `Nothing has come for these keys. A provider does not refuse a name it does not know: check them (${sub.conn.adapter.channels.find((c) => c.name === sub.channel)?.keys ?? "keys"}). A quiet or closed market is silent too.` } : {}),
    };
  }

  /** The keys no event came for since the subscription began (none when its events carry no key of ours). */
  private silent(sub: Sub): string[] {
    if (sub.keys.includes("*") || (sub.heard.size === 0 && sub.buffer.some((e) => e.kind === "data"))) return [];
    return sub.keys.filter((k) => !sub.heard.has(k.toUpperCase()));
  }

  /** Collects for seconds, then ends the subscription and returns what came. */
  async collect(sub: Sub, seconds: number): Promise<Record<string, unknown>> {
    await new Promise((r) => setTimeout(r, Math.min(Math.max(seconds, 0), WAIT_MAX_S) * 1000));
    const out = await this.read(sub.id, { cursor: 0, max: BUFFER_MAX, collected: true });
    this.end(sub, "collected");
    return { ...out, state: "ended", ended: "collected" };
  }

  list(): Record<string, unknown> {
    return { subscriptions: this.listData() };
  }

  stop(id: string): number {
    const targets = id === "all" ? [...this.subs.values()] : [this.subs.get(id)].filter((s): s is Sub => s !== undefined);
    if (targets.length === 0 && id !== "all") throw new SonbalError("bad_request", `No subscription "${id}".`);
    for (const s of targets) this.end(s, "stopped");
    return targets.length;
  }

  /** Daemon shutdown. */
  close(): void {
    for (const s of [...this.subs.values()]) this.end(s, "daemon_stopping");
  }

  private listData(connector?: string): Array<Record<string, unknown>> {
    return [...this.subs.values()].filter((s) => connector === undefined || s.connector === connector).map((s) => ({
      subscription: s.id, connector: s.connector, profile: s.profile, channel: s.channel, keys: s.keys, state: s.state,
      connection: s.conn.state, buffered: s.buffer.length - firstAfter(s.buffer, s.cursor, Math.max(0, s.buffer.length - BUFFER_MAX)), idle_s: s.idleS,
    }));
  }

  private view(e: RtEvent): Record<string, unknown> {
    const at = (ms: number): string => new Date(ms).toISOString();
    if (e.kind === "gap") return { seq: e.seq, kind: "gap", from: at(e.from!), to: at(e.to!), reason: e.reason };
    if (e.kind === "error") return { seq: e.seq, kind: "error", at: at(e.at), reason: e.reason };
    return { seq: e.seq, at: at(e.at), ...(e.key !== undefined ? { key: e.key } : {}), ...this.mask(e.fields ?? {}) };
  }

  private mask(fields: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(this.core.redactor.redact(JSON.stringify(fields))) as Record<string, unknown>;
  }

  private touch(sub: Sub): void {
    if (sub.idleTimer) clearTimeout(sub.idleTimer);
    if (sub.state !== "active") return;
    sub.idleTimer = setTimeout(() => this.end(sub, "idle"), sub.idleS * 1000);
    sub.idleTimer.unref?.();
  }

  private push(sub: Sub, e: Omit<RtEvent, "seq">): void {
    sub.buffer.push({ ...e, seq: sub.nextSeq++ } as RtEvent);
    // Trimmed in steps of TRIM_STEP, not one event at a time: each trim moves the whole array.
    if (sub.buffer.length >= BUFFER_MAX + TRIM_STEP) sub.buffer.splice(0, sub.buffer.length - BUFFER_MAX);
    for (const w of [...sub.waiters]) w();
  }

  private end(sub: Sub, why: string): void {
    if (sub.state === "ended") return;
    const removed = pairsOf([sub]);   // before it is marked ended: pairsOf counts active subscriptions only
    sub.state = "ended";
    sub.ended = why;
    if (sub.idleTimer) clearTimeout(sub.idleTimer);
    for (const w of [...sub.waiters]) w();
    const conn = sub.conn;
    conn.subs.delete(sub);
    const rest = pairsOf(conn.subs);
    const gone = removed.filter((p) => !rest.some((r) => r.channel === p.channel && r.key === p.key));
    this.core.log.info(`realtime: ${sub.id} ended (${why}) after ${sub.nextSeq - 1} events, ${sub.delivered} read`);
    // Ended subscriptions stay readable for their last events until an hour after they end.
    setTimeout(() => this.subs.delete(sub.id), 3_600_000).unref?.();
    if (conn.subs.size === 0) { this.shut(conn); return; }
    if (conn.state === "open" && gone.length > 0 && conn.adapter.unsubscribe) {
      void Promise.resolve(conn.adapter.unsubscribe(gone, rest, conn.ctx)).then((ms) => { for (const m of ms) conn.socket?.send(m); }).catch(() => undefined);
    }
  }

  private shut(conn: Conn): void {
    conn.state = "closed";
    for (const t of conn.timers) clearInterval(t);
    conn.timers = [];
    if (conn.retry) clearTimeout(conn.retry);
    try { conn.socket?.close(); } catch { /* already gone */ }
    conn.socket = undefined;
    this.conns.delete(conn.key);
  }

  /** Opens the connection: socket, the adapter's login, then registers every pair the connection carries. */
  private async open(conn: Conn): Promise<void> {
    const ep = await conn.adapter.endpoint(conn.channel, conn.ctx);
    const socket = this.connect(ep.url, ep.headers ?? {});
    conn.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no answer within 15 s")), OPEN_TIMEOUT_MS);
      socket.on("open", () => { clearTimeout(t); resolve(); });
      socket.on("error", (e) => { clearTimeout(t); reject(e); });
      socket.on("close", (r) => { clearTimeout(t); reject(new Error(r)); });
    });
    socket.on("message", (text) => this.onMessage(conn, text));
    socket.on("close", (r) => this.onDown(conn, socket, r));
    socket.on("error", (e) => this.onDown(conn, socket, e.message));
    const link: RtLink = {
      send: (t) => socket.send(t),
      waitFor: (accept, ms) => new Promise<string>((resolve, reject) => {
        const w = { accept, resolve: (s: string) => { clearTimeout(timer); resolve(s); } };
        const timer = setTimeout(() => { conn.waiters = conn.waiters.filter((x) => x !== w); reject(new Error(`no answer within ${ms} ms`)); }, ms);
        conn.waiters.push(w);
      }),
    };
    if (conn.adapter.open) await conn.adapter.open(link, conn.ctx);
    if (conn.state === "closed") { try { socket.close(); } catch { /* gone */ } return; }
    conn.state = "open";
    conn.attempt = 0;
    const all = pairsOf(conn.subs);
    if (all.length > 0) for (const m of await conn.adapter.subscribe(all, all, conn.ctx)) socket.send(m);
    if (conn.adapter.ping) {
      const p = conn.adapter.ping;
      const t = setInterval(() => { try { socket.send(p.message); } catch { /* the close handler reconnects */ } }, p.everyMs);
      t.unref?.();
      conn.timers.push(t);
    }
    if (conn.adapter.keepalive && (!conn.adapter.keepalive.channels || conn.adapter.keepalive.channels.includes(conn.channel))) {
      const k = conn.adapter.keepalive;
      const t = setInterval(() => { k.run(conn.ctx).catch((e: unknown) => this.onDown(conn, socket, `keepalive failed: ${e instanceof Error ? e.message : String(e)}`)); }, k.everyMs);
      t.unref?.();
      conn.timers.push(t);
    }
  }

  private onMessage(conn: Conn, text: string): void {
    const w = conn.waiters.find((x) => x.accept(text));
    if (w) { conn.waiters = conn.waiters.filter((x) => x !== w); w.resolve(text); return; }
    let r;
    try { r = conn.adapter.parse(text, conn.memo); } catch (e) {
      this.core.log.warn(`realtime: ${conn.connector} message not understood: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    for (const m of r.reply ?? []) { try { conn.socket?.send(m); } catch { /* reconnects */ } }
    const at = this.now();
    for (const ev of r.events ?? []) {
      for (const s of conn.subs) {
        if (s.state !== "active" || s.channel !== ev.channel) continue;
        if (ev.key !== undefined && !s.keys.includes("*") && !s.keys.some((k) => k.toUpperCase() === ev.key!.toUpperCase())) continue;
        if (ev.key !== undefined) s.heard.add(ev.key.toUpperCase());
        this.push(s, { at, kind: "data", channel: ev.channel, ...(ev.key !== undefined ? { key: ev.key } : {}), fields: ev.fields });
      }
    }
    if (r.error) {
      const msg = this.core.redactor.redact(r.error.message);
      for (const s of conn.subs) {
        if (r.error.channel !== undefined && s.channel !== r.error.channel) continue;
        if (r.error.key !== undefined && !s.keys.includes(r.error.key)) continue;
        s.errors.push(msg);
        this.push(s, { at, kind: "error", reason: msg });
      }
    }
  }

  private onDown(conn: Conn, socket: RtSocket, reason: string): void {
    if (conn.socket !== socket || conn.state === "closed" || conn.state === "down") return;
    conn.state = "down";
    conn.downSince = this.now();
    conn.downReason = this.core.redactor.redact(reason);
    for (const t of conn.timers) clearInterval(t);
    conn.timers = [];
    try { socket.close(); } catch { /* gone */ }
    this.core.log.warn(`realtime: ${conn.connector}/${conn.profile} connection down (${conn.downReason}); reconnecting`);
    this.schedule(conn);
  }

  private schedule(conn: Conn): void {
    const delay = Math.min(this.backoffMs * 2 ** conn.attempt, BACKOFF_MAX_S * 1000);
    conn.attempt++;
    conn.retry = setTimeout(() => {
      if (conn.state === "closed") return;
      conn.state = "connecting";
      this.open(conn).then(() => {
        const to = this.now();
        for (const s of conn.subs) this.push(s, { at: to, kind: "gap", from: conn.downSince ?? to, to, reason: conn.downReason ?? "reconnected" });
        conn.downSince = undefined;
      }).catch((e: unknown) => {
        if (conn.state === "closed") return;
        conn.state = "down";
        conn.downReason = this.core.redactor.redact(e instanceof Error ? e.message : String(e));
        this.schedule(conn);
      });
    }, delay);
    conn.retry.unref?.();
  }
}

const hubs = new WeakMap<Core, RealtimeHub>();
/** The daemon's hub (made on first use). */
export function realtimeHub(core: Core, o?: HubOptions): RealtimeHub {
  let h = hubs.get(core);
  if (!h) { h = new RealtimeHub(core, o); hubs.set(core, h); }
  return h;
}
