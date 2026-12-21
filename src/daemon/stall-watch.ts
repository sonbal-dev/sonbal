// Notices when the daemon's event loop was blocked: a timer that should tick every second comes late. The log line
// says how long and what the daemon was holding then (sessions, requests), so a hub that stopped answering
// (2026-12-21) leaves a trace of why.

export interface StallWatchOptions {
  now: () => number;
  /** Runs fn every intervalMs; returns a stop function. */
  every: (fn: () => void, ms: number) => () => void;
  warn: (message: string) => void;
  /** What the daemon holds now, for the log line. */
  snapshot: () => string;
  intervalMs?: number;
  thresholdMs?: number;
}

/** Starts the watch; returns a stop function. */
export function watchStalls(o: StallWatchOptions): () => void {
  const interval = o.intervalMs ?? 1000;
  const threshold = o.thresholdMs ?? 2000;
  let last = o.now();
  return o.every(() => {
    const now = o.now();
    const late = now - last - interval;
    last = now;
    if (late < threshold) return;
    let held = "";
    try { held = o.snapshot(); } catch { /* the line still says how long */ }
    o.warn(`the daemon was stalled for ${(late / 1000).toFixed(1)} s (nothing ran meanwhile)${held ? `; it holds ${held}` : ""}`);
  }, interval);
}
