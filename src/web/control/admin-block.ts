// browser.block_admin on a pipe backend (B2 Task 10, 9.4): the dedicated window has no declarativeNetRequest, so a control
// tab's requests to the daemon's admin origin are paused by Fetch and failed BlockedByClient. The pattern goes through the
// tab's one Fetch owner (fetch-mux.ts, P8), so a client's own Fetch.enable on the tab neither replaces it nor is replaced.
// The guards (guards.ts) are the second layer: a main frame that still lands on the admin page is sent to about:blank.
import { UNLOCK_PATH } from "../../filter/lock.js";
import type { FetchOwner } from "./fetch-mux.js";

/** The name the admin block registers under in a tab's Fetch owner. */
export const ADMIN_BLOCK_OWNER = "admin-block";

/** The Fetch owner that fails every document request (a page or a frame) to one of `origins`. */
export function adminBlockOwner(origins: readonly string[]): FetchOwner {
  return {
    patterns: origins.map((o) => ({ urlPattern: `${o}/*`, resourceType: "Document", requestStage: "Request" as const })),
    // The browser pauses only what a pattern matched: everything that gets here is the admin page's.
    onPaused: () => ({ method: "Fetch.failRequest", params: { errorReason: "BlockedByClient" } }),
  };
}

/** The name the filter's padlock registers under. */
export const FILTER_LOCK_OWNER = "filter-lock";
/**
 * In a tab browser control holds, the Filter page's "open the lock" is answered with a refusal: the user opens it in a tab
 * of their own (design 2026-12-23-filter-lock). Everything else on the page works.
 */
export function filterLockOwner(): FetchOwner {
  const body = JSON.stringify({ driven: true, error: "An assistant is using this tab, so the lock was not opened. Open it yourself in another tab." });
  return {
    patterns: [{ urlPattern: `*${UNLOCK_PATH}*`, requestStage: "Request" as const }],
    onPaused: () => ({ method: "Fetch.fulfillRequest", params: { responseCode: 403, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(body).toString("base64") } }),
  };
}
