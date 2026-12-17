// What the page hook (MAIN world) and its bridge (ISOLATED world) agree on, and what the service worker accepts from
// the bridge. This module names no product: hook.js and hook-bridge.js run in every work site's pages.

/**
 * The handshake. Chrome does not order the two registered scripts, and the names below are public, so a channel name
 * is accepted only as a synchronous reply to the bridge's own request:
 * - the hook listens for ASK and answers it at most once, inside that dispatch, with ANNOUNCE (detail: the random channel name);
 * - the bridge binds only to an ANNOUNCE that arrives while its own ASK dispatch is in progress, and binds once;
 * - a bridge that starts after the hook sends ASK at its start; a hook that starts after the bridge sends READY (no name)
 *   at its start, and a bridge not yet bound answers it with ASK;
 * - once bound, every later READY, ASK or ANNOUNCE is ignored.
 * Both scripts run at document start, before the page's own scripts, so no page listener exists yet when the handshake
 * runs. Where page code runs before both scripts (an opener-written about:blank), the page can bind the bridge itself; it
 * can then report only for its own frame.
 * A page can still use up the hook's one answer by sending ASK first: then no channel opens (reports stop, none are forged).
 * Every event's detail is one string (an object would not cross worlds).
 */
export const HOOK_ASK = "b71d05e8a2c94f36";
export const HOOK_READY = "5c0e9a47d3b18f62";
export const HOOK_ANNOUNCE = "e3a9f0c47b2d1685";
/** What a channel name looks like: 32 hex characters. */
export const isChannelName = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
/** The bridge passes on at most this many dialog reports, and this many blocked pop-up reports, of one document (as W6 caps its dialog log). */
export const HOOK_REPORTS_MAX = 50;
/** bridge -> service worker: `chrome.runtime.sendMessage`'s `type`. */
export const HOOK_MESSAGE = "hook";
/** A message text is cut to this many characters (a page may show a dialog with a huge message). */
export const HOOK_TEXT_MAX = 500;
/** An address in a report is cut to this many characters. */
export const HOOK_URL_MAX = 2000;

/** What the hook saw. */
export type HookReport =
  | { what: "popup.blocked"; url: string; target: string; userGesture: boolean }
  | { what: "dialog.called"; dialog: { type: "alert" | "confirm" | "prompt"; message: string }; inPopup?: true };
/** The bridge's message to the service worker. */
export type HookMessage = { type: typeof HOOK_MESSAGE; frameUrl: string; report: HookReport };

const DIALOG_TYPES = ["alert", "confirm", "prompt"];

/** `v` as a hook report, or undefined when it is anything else. Pure data checks: it runs on what a page may have forged. */
export function asHookReport(v: unknown): HookReport | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (o.what === "popup.blocked") {
    if (typeof o.url !== "string" || typeof o.target !== "string" || typeof o.userGesture !== "boolean") return undefined;
    return { what: "popup.blocked", url: o.url.slice(0, HOOK_URL_MAX), target: o.target.slice(0, HOOK_URL_MAX), userGesture: o.userGesture };
  }
  if (o.what === "dialog.called") {
    const d = o.dialog;
    if (typeof d !== "object" || d === null) return undefined;
    const { type, message } = d as Record<string, unknown>;
    if (typeof type !== "string" || !DIALOG_TYPES.includes(type) || typeof message !== "string") return undefined;
    const dialog = { type: type as "alert" | "confirm" | "prompt", message: message.slice(0, HOOK_TEXT_MAX) };
    return o.inPopup === true ? { what: "dialog.called", dialog, inPopup: true } : { what: "dialog.called", dialog };
  }
  return undefined;
}
