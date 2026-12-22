// Captures of a tab where nothing changes. Chrome answers Page.captureScreenshot with the tab's next frame, and a tab in
// the background with nothing new to draw draws none: every other capture then hung until its time ran out (Chrome 159).
// A screencast makes the tab draw without touching the page; its own pictures are tiny and nobody uses them. (A second,
// 1 px capture also makes it draw, but the first one sometimes came back at the second one's size.)
import type { Backend } from "./types.js";

/** A capture takes about 100 ms; one still open after this waits for a frame. */
const FRAME_WAIT_MS = 250;
const CAST_TIMEOUT_MS = 5_000;

interface Casts {
  /** Tabs a client records itself: they draw anyway, and its screencast is not ended here. */
  own: Set<number>;
  /** The captures that need the screencast of a tab, and its start. */
  ours: Map<number, { users: number; started: Promise<unknown> }>;
}
const all = new WeakMap<Backend, Casts>();
function castsOf(b: Backend): Casts {
  let c = all.get(b);
  if (c === undefined) all.set(b, c = { own: new Set(), ours: new Map() });
  return c;
}

/** Sends a tab's command (`go`); a capture that waits for a frame gets one. */
export function drawn(b: Backend, tab: number, method: string, go: () => Promise<unknown>): Promise<unknown> {
  if (method === "Page.startScreencast") castsOf(b).own.add(tab);
  if (method === "Page.stopScreencast") castsOf(b).own.delete(tab);
  if (method !== "Page.captureScreenshot") return go();
  const casts = castsOf(b);
  const cast = (m: string, p: Record<string, unknown>): Promise<unknown> => b.send(tab, undefined, m, p, { timeoutMs: CAST_TIMEOUT_MS }).catch(() => undefined);
  let using = false;
  const timer = setTimeout(() => {
    if (casts.own.has(tab)) return;
    using = true;
    const now = casts.ours.get(tab);
    if (now !== undefined) now.users++;
    else casts.ours.set(tab, { users: 1, started: cast("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 }) });
  }, FRAME_WAIT_MS);
  return go().finally(() => {
    clearTimeout(timer);
    const now = using ? casts.ours.get(tab) : undefined;
    if (now === undefined || --now.users > 0) return;
    casts.ours.delete(tab);
    void now.started.then(() => { if (!casts.own.has(tab) && !casts.ours.has(tab)) return cast("Page.stopScreencast", {}); return undefined; });
  });
}
