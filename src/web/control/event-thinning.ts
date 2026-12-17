// Engines hear a page's chatty events in measure (FC-08). A page that logs to the console thousands of times a second (a
// streaming answer, a debug loop) floods an engine with events it keeps in memory: agent-browser 0.44 then loses the answer
// of the command it is running ("Invalid response: EOF"). Sonbal sits between the two, so it passes such events to an engine
// at ENGINE_EVENTS_PER_S at most (a burst of ENGINE_EVENTS_BURST first) and holds back the rest; the user's own scripts and
// Sonbal's own tools still hear every event. What was held back is reported once a THINNING_REPORT_MS window ends.

/** Events an engine only keeps for the user to read (the console, the log, the bytes of a response): none drives a command. */
export const ENGINE_THINNED_METHODS: ReadonlySet<string> = new Set(["Runtime.consoleAPICalled", "Log.entryAdded", "Network.dataReceived"]);
/**
 * What an engine hears of them per tab and second, after a burst. agent-browser 0.44 keeps the events that come while a
 * command runs in a 4,096-event buffer and loses the command's answer when it overflows: 50 a second keeps a 60 s command
 * (a wait) at 3,500 with the burst. Measured: 500 a second lost a 15 s wait's answer, 50 a second did not.
 */
export const ENGINE_EVENTS_PER_S = 50;
export const ENGINE_EVENTS_BURST = 500;
export const THINNING_REPORT_MS = 1000;

/** Held-back events of one engine on one tab, by method. */
export type ThinnedCounts = Record<string, number>;

interface Bucket { tokens: number; at: number; held: Map<string, number>; timer?: ReturnType<typeof setTimeout> }

export class EventThinning {
  private readonly buckets = new Map<string, Bucket>();

  /** `report`: what an owner (a client id, or `<client id>#<session id>`) did not hear of a tab in a window. */
  constructor(private readonly now: () => number, private readonly report: (tabId: number, owner: string, held: ThinnedCounts) => void) {}

  /** Whether the owner hears this event; false holds it back (and counts it). */
  allow(owner: string, tabId: number, method: string): boolean {
    if (!ENGINE_THINNED_METHODS.has(method)) return true;
    const key = `${owner}/${tabId}`;
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: ENGINE_EVENTS_BURST, at: t, held: new Map() }; this.buckets.set(key, b); }
    b.tokens = Math.min(ENGINE_EVENTS_BURST, b.tokens + (Math.max(0, t - b.at) * ENGINE_EVENTS_PER_S) / 1000);
    b.at = t;
    if (b.tokens >= 1) { b.tokens -= 1; return true; }
    b.held.set(method, (b.held.get(method) ?? 0) + 1);
    if (b.timer === undefined) {
      b.timer = setTimeout(() => this.flush(key, tabId, owner), THINNING_REPORT_MS);
      (b.timer as { unref?: () => void }).unref?.();
    }
    return false;
  }

  /** A client went away: its buckets go, and what they held back is reported first. */
  clientGone(clientId: string): void {
    for (const [key, b] of [...this.buckets]) {
      if (!key.startsWith(`${clientId}/`) && !key.startsWith(`${clientId}#`)) continue;
      if (b.timer !== undefined) clearTimeout(b.timer);
      const slash = key.lastIndexOf("/");
      this.buckets.delete(key);
      this.emit(Number(key.slice(slash + 1)), key.slice(0, slash), b);
    }
  }

  /** Every bucket goes (the session ends), without a report. */
  clear(): void {
    for (const b of this.buckets.values()) if (b.timer !== undefined) clearTimeout(b.timer);
    this.buckets.clear();
  }

  private flush(key: string, tabId: number, owner: string): void {
    const b = this.buckets.get(key);
    if (!b) return;
    b.timer = undefined;
    this.emit(tabId, owner, b);
  }

  private emit(tabId: number, owner: string, b: Bucket): void {
    if (b.held.size === 0) return;
    const held = Object.fromEntries(b.held);
    b.held = new Map();
    try { this.report(tabId, owner, held); } catch { /* the reporter logs its own failures */ }
  }
}

/** The hint for a call whose engine did not hear all of a page's chatty events: the totals by method. */
export function thinningHint(totals: ThinnedCounts): string | undefined {
  const parts = Object.entries(totals).filter(([, n]) => n > 0).map(([m, n]) => `${n} ${m}`);
  if (parts.length === 0) return undefined;
  return `The page sent more than ${ENGINE_EVENTS_PER_S} console, log or response-data events a second: the engine heard ${ENGINE_EVENTS_PER_S} a second ` +
    `and Sonbal held back the rest (${parts.join(", ")}), so the engine kept answering. Its console and network lists miss those; ` +
    "eval reads the page itself.";
}
