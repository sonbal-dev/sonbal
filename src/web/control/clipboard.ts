// paste (B4 Task 4): text put on the clipboard of the PC the browser runs on, then Ctrl+V as physical keys, for what typing
// cannot do (a long text, an editor, a field that rejects typed keys). The clipboard is one thing per PC, so a daemon-wide
// lock keeps two pastes from trading texts. A secret (a `{{secret:...}}` placeholder) is written by the OS writer that keeps
// it out of the clipboard history; the earlier clipboard text is read first and put back after the paste (user decision,
// 2026-11-30), or the clipboard is cleared when it cannot be put back. A plain paste is neither told nor restored.
import type { ClipboardContent } from "../../core/clipboard.js";
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { CLIPBOARD_LOCK, lockWait, secretOnClipboard, type SecretOnClipboard } from "./clipboard-state.js";
import { sendKeys } from "./input.js";
import { CERT_SECRET_NOTE, focusedValue, focusWatch, judgeAndHold, refuseSiteOffDevice, resolveFresh, siteWhere, type FocusedField } from "./secret-input.js";
import { hasPlaceholder } from "./secret-text.js";
import { notOwned, type ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

/** How long the page gets to take the paste before the earlier clipboard content goes back (ms). */
export const RESTORE_AFTER_MS = 500;
/** One restore or clear write gets this long, whatever the call's deadline (the secret must not stay on the clipboard). */
const RESTORE_WRITE_MS = 5_000;
const CLEAR_RETRY_GAP_MS = 200;
const CLEAR_TRIES = 3;
const READ_MS = 5_000;
/** A plain Mac paste gets this long to land before the field is read back (ms). */
const PASTE_SETTLE_MS = 100;

export { CLIPBOARD_LOCK };

export interface Pasted {
  /** The characters pasted (for a secret, the placeholder text's length, not the value's). */
  length: number;
  /** The tab was not its window's active tab and was made so (no window focus). */
  activated: boolean;
  /** A secret paste: the names pasted and the origin they were judged against. */
  entered?: string[];
  origin?: string;
  /**
   * A plain Mac paste into a text field, read back: whether the field's text changed. Left out where it is not read (or not a
   * text field). A secret paste is never read back as a result: always `false`, with `readback: "none"`.
   */
  verified?: boolean;
  readback?: "none";
  /** A secret paste: the clipboard was given back its earlier text, or cleared. */
  clipboard?: "restored" | "cleared";
  hints: string[];
}

const CLEARED_HINT = "the clipboard held an image or files (or another format that is not text, or could not be read), so it was cleared after the paste instead of restored";
const NO_HISTORY_EXCLUSION = "on this system the secret could not be kept out of clipboard history: a clipboard manager may keep it";
/** A secret's write is bounded by this even when the call has more time: the secret must not wait on a stuck writer. */
const SECRET_WRITE_MS = 10_000;
const NOT_RESTORED_HINT = "the earlier clipboard text could not be put back, so the clipboard was cleared instead";
/** Every secret paste says it (final review I7): the remote desktop's clipboard sync is out of Sonbal's reach. */
export const REMOTE_CLIPBOARD_HINT = "a remote desktop client copies the clipboard to the remote PC, whose clipboard history may keep the secret; on a remote desktop prefer browser_input keys with mode physical for a secret";
const SYNC_FAILED_HINT = "the remote desktop page could not be told to copy the clipboard to the remote PC, so the paste may have put the remote PC's older clipboard text there; look at the screen (browser_shot), or type the text with browser_input keys mode physical";
const FOCUS_MOVED ="the focus moved before the paste; nothing was pasted";
const STILL_SECRET = "the paste was sent, but the clipboard could not be cleared: it may still hold the secret; copy something else to replace it";

/**
 * Remote desktop pages that copy the local clipboard to the remote PC only when the page sees a `focusin` (FC-06, 2026-12-11:
 * Chrome Remote Desktop's local clipboard monitor listens for `focusin` where `clipboardchange` is missing). A session tab
 * never gets the window's real focus, so the paste sends one itself after the write, and again after a secret's restore.
 */
export const CLIPBOARD_SYNC_HOSTS = ["remotedesktop.google.com"];
/** The `focusin` a remote desktop page takes as its cue to read the local clipboard (main world, no context: quiet tabs too). */
export const CLIPBOARD_SYNC_PROBE = "(() => { const a = document.activeElement || document.body; a.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true })); return true; })()";
/** How long the page gets to read the clipboard and send it to the remote PC before Ctrl+V (ms). */
export const CLIPBOARD_SYNC_MS = 600;

function needsSyncNudge(url: string | undefined): boolean {
  if (!url) return false;
  try { return CLIPBOARD_SYNC_HOSTS.includes(new URL(url).hostname); } catch { return false; }
}

export type Platform = "mac" | "win" | "linux";
/** The platform of the browser's PC, from its user agent (the daemon's own when the agent says nothing). */
export function platformOf(backend: { version(): { userAgent: string } }): Platform {
  const ua = backend.version().userAgent;
  if (/Macintosh|Mac OS X/i.test(ua)) return "mac";
  if (/Windows/i.test(ua)) return "win";
  if (/Linux|X11|CrOS/i.test(ua)) return "linux";
  return process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";
}

export async function pasteText(
  ts: ToolSession, tab: number, text: string,
  o: { route: string | undefined; signal?: AbortSignal; deadline: number; core: Pick<Core, "vault" | "config" | "clock"> },
): Promise<Pasted> {
  const { core } = o;
  const s = ts.session;
  const backend = s.backend;
  if (text === "") throw new SonbalError("bad_request", "there is nothing to paste: the text is empty");
  if (!s.owns(tab)) throw notOwned(tab, s.label, s.holderOf(tab));
  const write = backend.writeClipboard?.bind(backend);
  if (!write) throw new SonbalError("unreachable", "this browser backend cannot set the clipboard, so nothing can be pasted");
  const left = (): number => {
    o.signal?.throwIfAborted();
    const ms = o.deadline - core.clock.now();
    if (ms <= 0) throw new SonbalError("unreachable", "the paste was not made: the call's time ran out");
    return ms;
  };
  const hints: string[] = [];
  const platform = platformOf(backend);
  // macOS pastes with Cmd+V (Ctrl+V does nothing there); everywhere else Ctrl+V.
  const pasteCombo = platform === "mac" ? "Meta+V" : "Ctrl+V";

  // 1. A secret: refused off-device (J16), every name resolved (nothing is written yet), the origin rule judged against the
  // frame that has the focus (as the secret entry does; no frame is guessed), and the values held.
  const secret = hasPlaceholder(text);
  let value = text;
  let names: string[] = [];
  let origin: string | undefined;
  // The focus is judged once, then asked again right after the lock is taken and right before Ctrl+V (final review I1).
  const watch = secret ? focusWatch(ts, tab) : undefined;
  try {
    let field: FocusedField | undefined;
    if (secret) {
      refuseSiteOffDevice(o.route, text, siteWhere(core));
      const resolved = await resolveFresh(text, core, o.signal);
      field = await watch!.field({ ...(o.signal ? { signal: o.signal } : {}), timeoutMs: left() });
      judgeAndHold(ts, resolved, field.origin, core, hints);
      value = resolved.text();
      names = [...new Set(resolved.refs.map((r) => r.name))];
      origin = field.origin;
    }
    const focusMoved = (): SonbalError => new SonbalError("bad_request", FOCUS_MOVED, { next_steps: ["focus the field again and retry"] });
    const stillThere = async (): Promise<boolean> => watch === undefined || await watch.still(field!, Math.min(left(), READ_MS));

    // 2-5. Under the lock (so another paste cannot bring its own tab forward between this one's activation and its Ctrl+V):
    // the tab in front of its window (the window keeps its place), the write, Ctrl+V and, for a secret, the clipboard put back.
    const wait = lockWait(left(), o.signal, "the paste was not made: another paste held the clipboard until the call's time ran out");
    let activated = false;
    let landed: boolean | undefined;
    let clipboard: "restored" | "cleared" | undefined;
    try {
      await CLIPBOARD_LOCK.run(async () => {
        if (!(await stillThere())) throw focusMoved();
        const info = (await untilAborted(backend.tabs(), o.signal)).find((t) => t.tabId === tab) ?? s.owned().find((t) => t.tabId === tab);
        const syncNudge = needsSyncNudge(info?.url);
        // A failed nudge is not fatal: the paste goes on and may land the remote PC's older clipboard (the hint says so).
        const nudge = async (timeoutMs: number): Promise<void> => {
          if (!syncNudge) return;
          try {
            await s.command(tab, "Runtime.evaluate", { expression: CLIPBOARD_SYNC_PROBE, returnByValue: true }, { timeoutMs: Math.min(timeoutMs, READ_MS) });
            await core.clock.sleep(CLIPBOARD_SYNC_MS);
          } catch {
            hints.push(SYNC_FAILED_HINT);
          }
        };
        if (info && info.active !== true) {
          await untilAborted(backend.updateTab(tab, { active: true }), o.signal);
          activated = true;
          s.report("tab.activated", { tabId: tab, why: "paste" });
        }
        // On a Mac the key alone does nothing (no editing shortcut runs for synthesized keys): it carries the paste command too.
        // The lock is this call's already: the paste key does not wait for it again.
        const sendPaste = (): Promise<unknown> => sendKeys(ts, tab, { combo: pasteCombo, mode: "physical", ...(platform === "mac" ? { commands: ["paste"] } : {}) }, { ...(o.signal ? { signal: o.signal } : {}), deadline: o.deadline, lockHeld: true });
        // That paste is unverified on a real Mac: when the focus is a text field, its text is read before and after.
        const readValue = (): Promise<string | undefined> => focusedValue(ts, tab, { ...(o.signal ? { signal: o.signal } : {}), timeoutMs: Math.min(left(), READ_MS) });
        const valueBefore = platform === "mac" ? await readValue() : undefined;
        const paste = async (): Promise<void> => { await sendPaste(); };
        const checkLanded = async (): Promise<void> => {
          if (valueBefore === undefined) return;
          const after = await readValue();
          if (after === undefined) return;
          landed = after !== valueBefore;
          if (!landed) hints.push("nothing landed in the field after the paste (a paste on macOS is unverified): look at the page (browser screenshot)");
        };
        if (!secret) {
          // An abort does not let go of the lock before the write has ended (final review M2): a late write would land in the next paste.
          const w = write(value, { timeoutMs: left() });
          try {
            await untilAborted(w, o.signal);
          } catch (e) {
            await w.catch(() => undefined);
            throw e;
          }
          await nudge(left());
          await paste();
          if (valueBefore !== undefined) { await core.clock.sleep(PASTE_SETTLE_MS); await checkLanded(); }
          return;
        }
        let earlier: ClipboardContent | undefined = await readEarlier(backend.readClipboard?.bind(backend), left());
        let failure: { error: unknown } | undefined;
        let started = false;
        let attempted = false;
        let onClipboard: SecretOnClipboard | undefined;
        try {
          const timeoutMs = Math.min(left(), SECRET_WRITE_MS);
          // From here the clipboard may hold the secret, so the restore below runs whatever happens. The write is awaited
          // to its end, abort or not (its own timeout, which kills the writer, bounds it): an abandoned writer could land
          // after the restore and leave the secret behind. Until the restore, every other paste-shaped key is refused (I2).
          started = true;
          onClipboard = secretOnClipboard();
          await write(value, { timeoutMs, secret: true });
          await nudge(left());
          // The focus is asked again right before the key (I1): a page that navigated or moved the focus gets nothing.
          if (!(await stillThere())) throw focusMoved();
          attempted = true;
          await onClipboard.asOwner(paste);
        } catch (error) {
          failure = { error };
        }
        try {
          if (started) {
            if (attempted) await core.clock.sleep(RESTORE_AFTER_MS);
            clipboard = await restore(write, earlier, core, hints);
            onClipboard?.end();
            // The remote PC got the secret through the nudge: it gets the earlier text (or the cleared clipboard) the same way.
            await nudge(RESTORE_WRITE_MS);
            // A Mac read-back comes after the restore (I4): reading the field does not need the secret on the clipboard.
            if (attempted && !failure) await checkLanded().catch(() => undefined);
          }
        } catch (e) {
          if (e instanceof SonbalError && failure) throw new SonbalError(e.cause, e.message, { ...e.extra, hints: [...(e.extra.hints ?? []), `the paste itself failed: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`] });
          throw e;
        } finally {
          onClipboard?.end();
          earlier = undefined;   // the earlier text lives in memory for the length of the paste only
        }
        if (failure) throw failure.error;
      }, wait.promise);
    } finally {
      wait.stop();
    }

    // A secret paste is never verified (Review Focus 3): a Mac read-back that saw nothing land stays a hint.
    const pasted: Pasted = { length: text.length, activated, hints, ...(secret ? { verified: false, readback: "none" as const } : landed !== undefined ? { verified: landed } : {}) };
    if (secret) {
      if (s.certificatePassed(tab)) hints.push(CERT_SECRET_NOTE);
      if (platform !== "win") hints.push(NO_HISTORY_EXCLUSION);
      hints.push(REMOTE_CLIPBOARD_HINT);
      s.report("secret.entered", { tabId: tab, names, origin, verified: false, readback: "none" });
      pasted.entered = names;
      pasted.origin = origin!;
      pasted.clipboard = clipboard!;
    }
    return pasted;
  } finally {
    await watch?.done();
  }
}

/** The earlier clipboard content; a backend with no reader, or a read that failed, gives `unreadable`. */
async function readEarlier(read: ((o: { timeoutMs: number }) => Promise<ClipboardContent>) | undefined, leftMs: number): Promise<ClipboardContent> {
  if (!read) return { kind: "unreadable", why: "this browser backend cannot read the clipboard" };
  try { return await read({ timeoutMs: Math.min(leftMs, READ_MS) }); } catch { return { kind: "unreadable", why: "the clipboard could not be read" }; }
}

/**
 * Gives the earlier text back, or clears the clipboard (an image, files, nothing, an unreadable one, or a text that could
 * not be written back). Clearing is tried three times, 200 ms apart; when none works the secret may still be there: the call fails.
 */
async function restore(write: (text: string, o: { timeoutMs: number; secret?: true }) => Promise<void>, earlier: ClipboardContent, core: Pick<Core, "clock">, hints: string[]): Promise<"restored" | "cleared"> {
  if (earlier.kind === "text") {
    try {
      // A secret write (final review I3): the user's earlier text may be a password; it is kept out of clipboard history and
      // the cloud clipboard and goes to the OS writer on stdin only, never as a command's argument.
      await write(earlier.text, { timeoutMs: RESTORE_WRITE_MS, secret: true });
      return "restored";
    } catch {
      hints.push(NOT_RESTORED_HINT);
    }
  } else if (earlier.kind !== "empty") hints.push(CLEARED_HINT);
  for (let i = 0; i < CLEAR_TRIES; i++) {
    try {
      await write("", { timeoutMs: RESTORE_WRITE_MS });
      return "cleared";
    } catch {
      if (i < CLEAR_TRIES - 1) await core.clock.sleep(CLEAR_RETRY_GAP_MS);
    }
  }
  throw new SonbalError("unreachable", STILL_SECRET);
}
