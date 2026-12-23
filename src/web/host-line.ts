// The same-site line for this daemon's own web requests (ruling R1): read_url's direct fetch (each fetchRaw, its frame
// fetches and its <meta refresh> hop included) and a PC's web.fetch on the PC that sends it. One request per host is in
// flight at a time, and each starts at least WEB_HOST_GAP_MS after the previous one to that host started: a burst of
// requests to one site is what gets this network blocked there. Waiters go first come first served and are never
// rate_limited for waiting; a waiter leaves the line when its signal aborts or its deadline passes. The line is held for
// one HTTP request (with its redirects), never across a whole read, so a read's frame fetches never wait on the read.
// One line per core (Core.webLine). get and connector calls do not join it: connectors declare their own limits.
// Addresses on this machine or its own network (loopback, private IPs, PC-side names) skip it (fetchRaw).
import { timed } from "../core/phases.js";
import { SonbalError, type Clock } from "../core/types.js";

/** The least time between the starts of two requests to one host. */
export const WEB_HOST_GAP_MS = 1000;
/** Idle hosts are forgotten once the line knows more than this many. */
const PRUNE_AT = 256;

/** The line's key for a host: lowercased, trailing dots removed. */
export const lineKey = (host: string): string => host.toLowerCase().replace(/\.+$/, "");

interface Lane {
  /** A request holds the lane (in flight, or waiting out the gap before it starts). */
  busy: boolean;
  /** When the last request to this host started (clock ms). */
  lastStart: number;
  /** Waiters in arrival order; each is woken holding the lane. */
  waiters: Array<() => void>;
}

export interface LineOptions {
  signal?: AbortSignal;
  /** The time (on the clock) by which the request must have started; a waiter still in line then leaves. */
  deadline?: number;
}

const cancelled = (host: string): SonbalError => new SonbalError("unreachable", `the read was cancelled while it waited for its turn on ${host}`);
const outOfTime = (host: string): SonbalError =>
  new SonbalError("unreachable", `the read's time ran out while it waited for its turn on ${host} (one request at a time per site)`);

export class HostLine {
  private readonly lanes = new Map<string, Lane>();

  constructor(private readonly clock: Clock, private readonly gapMs = WEB_HOST_GAP_MS) {}

  /** Runs `fn` (one HTTP request) when it is this host's turn; the line is free again when `fn` settles. */
  async run<T>(host: string, fn: () => Promise<T>, o: LineOptions = {}): Promise<T> {
    const release = await timed("site_wait", () => this.enter(lineKey(host), host, o));
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private lane(key: string): Lane {
    let lane = this.lanes.get(key);
    if (lane) return lane;
    if (this.lanes.size >= PRUNE_AT) this.prune();
    lane = { busy: false, lastStart: -Infinity, waiters: [] };
    this.lanes.set(key, lane);
    return lane;
  }

  /** Drops the lanes that hold nothing and whose gap has passed. */
  private prune(): void {
    const now = this.clock.now();
    for (const [k, l] of this.lanes) if (!l.busy && l.waiters.length === 0 && l.lastStart + this.gapMs <= now) this.lanes.delete(k);
  }

  /** Waits for the lane and the gap; returns the release (once only), which hands the lane to the next waiter. */
  private async enter(key: string, host: string, o: LineOptions): Promise<() => void> {
    if (o.signal?.aborted) throw cancelled(host);
    if (o.deadline !== undefined && this.clock.now() >= o.deadline) throw outOfTime(host);
    const lane = this.lane(key);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const next = lane.waiters.shift();
      if (next) next(); else lane.busy = false;
    };
    // What makes a waiter leave: its signal, or its deadline (a real timer, as the read's own budget is).
    let onStop: (e: SonbalError) => void = () => {};
    const onAbort = (): void => onStop(cancelled(host));
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = o.deadline !== undefined ? setTimeout(() => onStop(outOfTime(host)), Math.max(0, o.deadline - this.clock.now())) : undefined;
    timer?.unref?.();
    try {
      if (lane.busy) {
        await new Promise<void>((resolve, reject) => {
          const wake = (): void => resolve();
          lane.waiters.push(wake);
          onStop = (e) => {
            const i = lane.waiters.indexOf(wake);
            if (i < 0) return;   // already woken: it holds the lane and checks again below
            lane.waiters.splice(i, 1);
            reject(e);
          };
        });
      } else {
        lane.busy = true;
      }
      // The lane is held from here: every exit below releases it.
      const wait = lane.lastStart + this.gapMs - this.clock.now();
      if (wait > 0) {
        if (o.deadline !== undefined && this.clock.now() + wait > o.deadline) { release(); throw outOfTime(host); }
        let stopped: SonbalError | undefined;
        await new Promise<void>((resolve) => {
          onStop = (e) => { stopped = e; resolve(); };
          void this.clock.sleep(wait).then(() => resolve());
        });
        if (stopped) { release(); throw stopped; }
      }
      if (o.signal?.aborted) { release(); throw cancelled(host); }
      lane.lastStart = this.clock.now();
      return release;
    } finally {
      onStop = () => {};
      o.signal?.removeEventListener("abort", onAbort);
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
