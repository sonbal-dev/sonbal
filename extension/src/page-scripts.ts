// Functions the reader injects into a read tab's frames with chrome.scripting.executeScript. Chrome serializes each
// function's source and runs it in the page, so each one uses nothing from outside its own body: no imports, no helper
// functions, no constants of this module.

import { HIDDEN_ATTR, snapshot, type Snapshot } from "../../src/web/page-snapshot.js";
export { HIDDEN_ATTR, snapshot, type Snapshot };
export { answerDialogs, answerIfMarked, DIALOG_KEY, DIALOG_TOKEN, dialogsSeen, readMarked, type DialogSeen } from "./dialog-answer.js";

/**
 * Resolves true once no resource of the page has finished loading for `quietMs` (network idle), or false after
 * `maxMs`. It sees requests as they finish (PerformanceObserver on resources), not while they are in flight.
 */
export function idleProbe(quietMs: number, maxMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    let last = start;
    let observer: PerformanceObserver | undefined;
    try {
      observer = new PerformanceObserver(() => { last = Date.now(); });
      observer.observe({ type: "resource" });
    } catch { observer = undefined; }
    const tick = (): void => {
      const now = Date.now();
      const quiet = now - last >= quietMs;
      if (quiet || now - start >= maxMs) {
        if (observer) observer.disconnect();
        resolve(quiet);
        return;
      }
      setTimeout(tick, Math.max(1, Math.min(quietMs - (now - last), maxMs - (now - start))));
    };
    setTimeout(tick, Math.max(0, Math.min(quietMs, maxMs)));
  });
}
