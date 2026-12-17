// The dialog answering of a read tab's frames: run by the dialogs content script (dialogs.ts) at document start and
// injected by the reader on commit (chrome.scripting.executeScript, which serializes each function's source, so each
// one uses nothing from outside its own body). This module imports nothing that names the product: dialogs.js runs in
// every page's own world.

import { DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT, isDialogToken } from "../../src/web/extension/dialog-token.js";

/**
 * This install's dialog token (DIALOG_TOKEN_SLOT until the daemon installs the files). The reading tabs' responses carry
 * it as a Server-Timing metric (a session rule of those tabs adds it), so the dialogs content script knows a read's
 * frame before any of the page's scripts run. A site cannot guess it, so it cannot have its own dialogs answered in the
 * user's tabs. Scripts in a reading tab can see it (serverTiming).
 */
export const DIALOG_TOKEN: string = DIALOG_TOKEN_SLOT;
/**
 * Where a read tab's page keeps the dialogs it showed (a property of its own window, not enumerable, named from the
 * token). DIALOG_KEY_SLOT until the daemon installs the files: its own slot, so no bundler can fold a slice of the token.
 */
export const DIALOG_KEY: string = DIALOG_KEY_SLOT;

/** A dialog a page showed in a read tab, answered as a person reading it would. */
export interface DialogSeen { type: "alert" | "confirm" | "prompt"; message: string }

/**
 * Runs in the page's own world as early as the tab allows: alert, confirm and prompt answer at once (confirm OK, prompt
 * its default), as a person who came to read the page would, and are kept for dialogsSeen. Chrome otherwise cancels a
 * dialog in a window that is not in front, so a page that asks "continue?" first sent the read away. At most 50 are
 * kept (a page may show them in a loop). The list itself is out of the page's reach: `key` holds only a function that
 * returns a copy (not enumerable, not writable, not configurable), so a page cannot add entries that no dialog showed.
 */
export function answerDialogs(key: string): void {
  const w = window as unknown as Record<string, unknown>;
  if (w[key]) return;
  // Plain indexed loops and assignments only: a page can patch Array.prototype (map, push), and this runs in its world.
  const seen: { type: string; message: string }[] = [];
  Object.defineProperty(window, key, {
    value: () => {
      const copy: { type: string; message: string }[] = [];
      for (let i = 0; i < seen.length; i++) copy[i] = { type: seen[i]!.type, message: seen[i]!.message };
      return copy;
    },
    enumerable: false, writable: false, configurable: false,
  });
  const keep = (type: string, m: unknown): void => {
    if (seen.length < 50) seen[seen.length] = { type, message: (m === undefined || m === null ? "" : String(m)).slice(0, 500) };
  };
  window.alert = function alert(message?: unknown): void { keep("alert", message); };
  window.confirm = function confirm(message?: string): boolean { keep("confirm", message); return true; };
  window.prompt = function prompt(message?: string, value?: string): string { keep("prompt", message); return value === undefined ? "" : String(value); };
}

/** Whether this frame's own response carried the Server-Timing metric `mark`. */
export function readMarked(mark: string): boolean {
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const marks = nav?.serverTiming;
    if (!marks) return false;
    // A plain loop: the page's own Array.prototype is not used (it may be patched in a world shared with the page).
    for (let i = 0; i < marks.length; i++) if (marks[i]!.name === mark) return true;
    return false;
  } catch { return false; }
}

/**
 * The dialogs content script's work: answers the frame's dialogs (under `key`) only when `token` is a dialog token and
 * the frame's own response carried it. Any other mark (an old fixed name, another install's token, the unfilled slot)
 * changes nothing.
 */
export function answerIfMarked(token: string, key: string): boolean {
  if (!isDialogToken(token) || !readMarked(token)) return false;
  answerDialogs(key);
  return true;
}

/** The dialogs answerDialogs kept under `key` in this frame. */
export function dialogsSeen(key: string): { type: string; message: string }[] {
  const v = (window as unknown as Record<string, unknown>)[key];
  if (typeof v !== "function") return [];
  const got: unknown = v();
  if (!Array.isArray(got)) return [];
  const out: { type: string; message: string }[] = [];
  for (let i = 0; i < got.length && i < 50; i++) out[i] = got[i] as { type: string; message: string };
  return out;
}
