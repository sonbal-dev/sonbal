// The page hook's bridge (ISOLATED world): binds to the hook's channel by the handshake in hook-channel.ts (only as a
// synchronous reply to its own ASK, once), then takes what the hook fires on `document` under that name, checks its
// shape and sends it to the service worker, which decides what to do with it (it takes messages from its own content
// scripts only, and reports only for tabs that are attached). At most HOOK_REPORTS_MAX dialog reports and as many
// blocked pop-up reports of one document are passed on.
import { asHookReport, HOOK_ANNOUNCE, HOOK_ASK, HOOK_MESSAGE, HOOK_READY, HOOK_REPORTS_MAX, isChannelName, type HookMessage } from "./hook-channel.js";

type Doc = {
  addEventListener(type: string, listener: (e: { detail?: unknown }) => void): void;
  dispatchEvent(e: unknown): boolean;
};

/** Starts the handshake on `doc`; `send` gets each well-formed report with the frame's address. `event` makes an event of a type. */
export function startBridge(doc: Doc, frameUrl: () => string, send: (m: HookMessage) => void, event: (type: string) => unknown): void {
  let bound = false;
  let asking = false;
  const counts = { dialog: 0, popup: 0 };
  const ask = (): void => {
    if (bound || asking) return;
    asking = true;
    try { doc.dispatchEvent(event(HOOK_ASK)); } finally { asking = false; }
  };
  doc.addEventListener(HOOK_ANNOUNCE, (e) => {
    if (bound || !asking || !isChannelName(e.detail)) return;
    bound = true;
    doc.addEventListener(e.detail, (r) => {
      const detail = r.detail;
      if (typeof detail !== "string" || detail.length > 8000) return;
      let parsed: unknown;
      try { parsed = JSON.parse(detail); } catch { return; }
      const report = asHookReport(parsed);
      if (!report) return;
      const kind = report.what === "popup.blocked" ? "popup" : "dialog";
      if (counts[kind] >= HOOK_REPORTS_MAX) return;
      counts[kind]++;
      send({ type: HOOK_MESSAGE, frameUrl: frameUrl(), report });
    });
  });
  doc.addEventListener(HOOK_READY, () => { ask(); });
  ask();
}
