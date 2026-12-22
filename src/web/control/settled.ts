/** Waits, a moment at most, until nothing on the page is sliding or folding: a click aimed at a moving element lands where it was. */
import type { ToolSession } from "./tool-session.js";

const SETTLE_MAX_MS = 700;

/** Endless motion (a spinner, a banner) and what does not move anything (a color, a fade) are not waited for. */
const SETTLED = `(async function (max) {
  if (document.hidden || !document.getAnimations) return 0;
  var t0 = performance.now(), waited = 0;
  for (;;) {
    var moving = document.getAnimations().filter(function (a) {
      if (a.playState !== "running" || !a.effect) return false;
      var t = a.effect.getComputedTiming();
      if (!isFinite(t.endTime) || t.endTime - Number(a.currentTime || 0) > max * 2) return false;
      if (a.transitionProperty) return !/color|opacity|shadow|fill|stroke|filter|outline|visibility/.test(a.transitionProperty);
      try { return a.effect.getKeyframes().some(function (k) { return Object.keys(k).some(function (p) { return /^(transform|translate|scale|top|left|right|bottom|width|height|margin|padding|max|min|inset|grid)/.test(p); }); }); } catch (e) { return false; }
    });
    var left = max - (performance.now() - t0);
    if (moving.length === 0 || left <= 0) return Math.round(performance.now() - t0);
    await Promise.race([Promise.all(moving.map(function (a) { return a.finished.catch(function () {}); })), new Promise(function (r) { setTimeout(r, left); })]);
  }
})`;

export async function settled(ts: ToolSession, tab: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  try {
    await ts.session.command(tab, "Runtime.evaluate", { expression: `${SETTLED}(${SETTLE_MAX_MS})`, returnByValue: true, awaitPromise: true }, { timeoutMs: SETTLE_MAX_MS + 800 });
  } catch { /* a page that cannot be asked (a dialog is open, it is leaving) is clicked as it is */ }
}
