// Jobs the hub hands to an attached PC (design 6.5, "PC jobs"). The PC opens GET /node/jobs (server-sent events) and
// keeps it open; the hub writes `job` events down it and the PC answers each with POST /node/jobs/<id>. A `ping` event
// every 15 s lets both sides see a dropped link; `mirror` carries the settings copy (a later task fills it).
//
// A job that gets no answer by its deadline fails with the PC's last signal time, never with a made-up result.
// Timers and the clock are injectable so tests run without waiting.
import type { ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { SonbalError, systemClock, type Clock } from "../core/types.js";
import { jobFailureCause, jobFailureExtra, type JobKind } from "../node-link.js";
import type { NodeRecord } from "./nodes.js";

export type { JobKind };

export const PING_EVERY_MS = 15_000;
/** A PC that has been silent this long is not given jobs. */
export const SILENT_AFTER_MS = 45_000;
/** Written when a stream opens: some tunnels buffer small writes until they have seen this much. */
const PADDING = `: ${" ".repeat(2048)}\n\n`;

export interface JobTimers {
  /** Runs `fn` about every `ms`; returns the function that stops it. */
  every(fn: () => void, ms: number): () => void;
  /** Runs `fn` once after `ms`; returns the function that cancels it. */
  after(fn: () => void, ms: number): () => void;
}

/** Looks up the global timers when called, so fake timers installed later still apply. */
export const realTimers: JobTimers = {
  every(fn, ms) { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t); },
  after(fn, ms) { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
};

/** A PC that made itself known this recently and is gone may be starting again; a job for it waits this long for it. */
export const RESTART_RECENT_MS = 60_000, RESTART_WAIT_MS = 15_000;

interface Conn { node: NodeRecord; res: ServerResponse; stopPing: () => void }
interface Pending { nodeId: string; resolve(v: unknown): void; reject(e: unknown): void; cancel(): void }

export class JobHub {
  private readonly conns = new Map<string, Conn>();
  private readonly pending = new Map<string, Pending>();
  /** When each PC last made itself known (it stays after a disconnect, for the failure text). */
  private readonly signals = new Map<string, number>();
  private readonly clock: Clock;
  private readonly timers: JobTimers;
  private readonly startedAt: number;

  private readonly listeners = new Set<() => void>();

  private readonly onConnect?: (node: NodeRecord, send: (event: "mirror", data: unknown) => void) => void;

  /** `onConnect` runs when a stream has opened; it may send events to that one PC (the settings copy). */
  constructor(o: { clock?: Clock; timers?: JobTimers; onConnect?: (node: NodeRecord, send: (event: "mirror", data: unknown) => void) => void } = {}) {
    this.clock = o.clock ?? systemClock;
    this.startedAt = this.clock.now();
    this.timers = o.timers ?? realTimers;
    if (o.onConnect) this.onConnect = o.onConnect;
  }

  /** `fn` runs whenever the set of connected PCs or what they can do changed (a stream opened or closed, a capability push). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Tells the listeners that a connected PC's capabilities changed (the push route calls it). */
  announceChange(): void {
    for (const fn of [...this.listeners]) fn();
  }

  /** The PC made a request or opened its stream just now. */
  touch(nodeId: string): void {
    this.signals.set(nodeId, this.clock.now());
  }

  /** Opens the node's event stream. A second stream from the same node replaces (and ends) the first. */
  connect(node: NodeRecord, res: ServerResponse): void {
    const old = this.conns.get(node.id);
    if (old) { old.stopPing(); old.res.end(); }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write(PADDING);
    this.touch(node.id);
    const conn: Conn = { node, res, stopPing: () => {} };
    conn.stopPing = this.timers.every(() => this.write(conn, "ping", { t: this.clock.now() }), PING_EVERY_MS);
    this.conns.set(node.id, conn);
    res.once("close", () => {
      conn.stopPing();
      if (this.conns.get(node.id) === conn) { this.conns.delete(node.id); this.announceChange(); }
    });
    this.onConnect?.(node, (event, data) => this.write(conn, event, data));
    this.announceChange();
  }

  /** Ends the node's stream (the PC was revoked, or the daemon stops). Pending jobs fail at their deadline. */
  drop(nodeId: string): void {
    const c = this.conns.get(nodeId);
    if (!c) return;
    this.conns.delete(nodeId);
    c.stopPing();
    c.res.end();
    this.announceChange();
  }

  closeAll(): void {
    for (const id of [...this.conns.keys()]) this.drop(id);
  }

  connected(nodeId: string): boolean {
    return this.conns.has(nodeId);
  }

  /** The record of a connected PC (its pushed capabilities included), or undefined. */
  node(nodeId: string): NodeRecord | undefined {
    return this.conns.get(nodeId)?.node;
  }

  /** The connected PCs heard from within 45 s (the ones pick would consider), whatever they can do. */
  online(): NodeRecord[] {
    return [...this.conns.values()].filter((c) => this.recent(c.node.id)).map((c) => c.node);
  }

  private recent(nodeId: string): boolean {
    const at = this.signals.get(nodeId);
    return at !== undefined && this.clock.now() - at <= SILENT_AFTER_MS;
  }

  /** Seconds since the PC's last signal, or undefined when it never made one. */
  silentFor(nodeId: string): number | undefined {
    const at = this.signals.get(nodeId);
    return at === undefined ? undefined : Math.max(0, Math.round((this.clock.now() - at) / 1000));
  }

  /**
   * The PC to give a job: the preferred one if it can, else the one whose request came last. It must be connected,
   * list the kind among its capabilities and have signalled within 45 s. `o.favor`: among the others, PCs that also
   * list this capability come first (`browser.own`: the PC whose own browser has all the sign-ins).
   */
  pick(kind: JobKind, preferNode?: string, o: { favor?: string } = {}): NodeRecord | undefined {
    const usable = (c: Conn): boolean => c.node.capabilities.includes(kind) && this.recent(c.node.id);
    const preferred = preferNode === undefined ? undefined : this.conns.get(preferNode);
    if (preferred && usable(preferred)) return preferred.node;
    const favored = (c: Conn): boolean => o.favor !== undefined && c.node.capabilities.includes(o.favor);
    let best: Conn | undefined;
    for (const c of this.conns.values()) {
      if (!usable(c)) continue;
      const better = !best || (favored(c) !== favored(best) ? favored(c) : (c.node.last_request ?? "") > (best.node.last_request ?? ""));
      if (better) best = c;
    }
    return best?.node;
  }

  /** A PC whose stream ended moments ago is most likely starting again (an update): waits for it to come back. */
  private back(nodeId: string, maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      let off = (): void => {};
      const done = (): void => { off(); cancel(); resolve(); };
      const cancel = this.timers.after(done, maxMs);
      off = this.onChange(() => { if (this.conns.has(nodeId)) done(); });
    });
  }

  /** Sends a job and waits for the PC's answer: its data, or a rejection (its own error, or the deadline). */
  async send(nodeId: string, kind: JobKind, args: unknown, deadlineMs: number): Promise<unknown> {
    if (!this.conns.has(nodeId)) {
      const at = this.signals.get(nodeId) ?? this.startedAt;   // a hub just started knows no PC yet
      if (this.clock.now() - at <= RESTART_RECENT_MS) await this.back(nodeId, Math.min(RESTART_WAIT_MS, deadlineMs));
    }
    const conn = this.conns.get(nodeId);
    const unreachable = (): SonbalError => {
      const s = this.silentFor(nodeId);
      return new SonbalError("unreachable", `the PC did not answer (${s === undefined ? "no signal yet" : `last signal ${s} s ago`})`);
    };
    if (!conn) { const e = unreachable(); throw new SonbalError(e.cause, `${e.message}: it is not connected, so nothing was sent`, { not_sent: true }); }
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const job: Pending = {
        nodeId,
        resolve: (v) => { job.cancel(); this.pending.delete(id); resolve(v); },
        reject: (e) => { job.cancel(); this.pending.delete(id); reject(e); },
        cancel: () => {},
      };
      job.cancel = this.timers.after(() => job.reject(unreachable()), deadlineMs);
      this.pending.set(id, job);
      this.write(conn, "job", { id, kind, args, deadline: this.clock.now() + deadlineMs });
    });
  }

  /** The PC's answer to a job it was given. False when the job is unknown, already finished, or another PC's. */
  result(nodeId: string, jobId: string, body: { ok?: unknown; data?: unknown; error?: unknown; cause?: unknown; extra?: unknown }): boolean {
    const job = this.pending.get(jobId);
    if (!job || job.nodeId !== nodeId) return false;
    if (body.ok === true) { job.resolve(body.data); return true; }
    // The PC's failure keeps its cause and the extra JobFailure lists (a busy browser's retry_in_s, a refused
    // connection's unreachable). An older PC's answer, or one with an unknown cause, is a refusal: upstream_error, told
    // apart from "did not answer" (unreachable). The message always says it was the PC.
    const cause = jobFailureCause(body.cause);
    const message = `the PC could not do it: ${typeof body.error === "string" && body.error ? body.error : "no reason given"}`;
    job.reject(cause ? new SonbalError(cause, message, jobFailureExtra(body.extra)) : new SonbalError("upstream_error", message));
    return true;
  }

  broadcast(event: "mirror", data: unknown): void {
    for (const c of this.conns.values()) this.write(c, event, data);
  }

  private write(c: Conn, event: string, data: unknown): void {
    if (c.res.destroyed || c.res.writableEnded) return;
    c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
