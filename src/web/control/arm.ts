// Arming a tab or one of its child sessions before anything in it runs (B1 Task 3's contract, design 5 6.4): Page.enable,
// whose silence means a dialog may stand open (the renderer answers nothing), then auto-attach that waits for the
// debugger, so a frame's or a worker's first script and its dialogs are not missed. The extension's DebuggerOps keeps
// its own copy of the same order (extension/src/debugger.ts) and shares the stall decision (awaitEnable); the dedicated
// window's PipeBackend uses these.
//
// Gate fix G3: a silent Page.enable alone is no proof of a dialog. Under heavy load the renderer answers late too, and
// blocking then refused the tab and every same-site pop-up of it ("blocked through tab ..."). So a stalled tab is
// called blocked by a dialog only when the page hook saw one and a heartbeat the browser answers without the renderer (a
// dialog holds the renderer only) shows the browser itself is responsive. The heartbeat alone proved too little: a
// computer under load holds one renderer for seconds while the browser answers (2026-12-26: two tabs called blocked while
// another program compiled). When the page answers nothing until ARM_GIVE_UP_MS the tab is blocked as "unanswered" (a
// dialog may be open; nothing confirmed it): spec 6.4's fail-at-once stays, and the gate checks the tab again (the next
// command, a short timer) and lifts the block as soon as the page answers, so a false block under load ends.

/** `Page.enable` silent for this long: a dialog the page hook saw counts as open from here. */
export const ARM_STALL_MS = 400;
/** Without a sign of a dialog, Page.enable is waited for this long (from when it went) before the heartbeat decides. */
export const ARM_CONFIRM_MS = 2000;
/**
 * The longest wait for Page.enable or the heartbeat; past it nothing is known and the tab is blocked as unanswered. It
 * stays well inside the daemon's bound of an extension request (CONTROL_TIMEOUT_MS, 10 s), which also covers the
 * extension's attach and target lookup before the arm: a test ties the two together.
 */
export const ARM_GIVE_UP_MS = 6_000;
/** The auto-attach every armed session gets. */
export const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } as const;

/** One session's command sender. */
export type ArmSend = (method: string, params?: object) => Promise<unknown>;

/**
 * How a root's Page.enable ended: answered; a dialog opened on the root meanwhile (it is seen, so the tab is armed);
 * blocked (a dialog was seen, and the browser answers while the page does not); or unknown (the page answered nothing
 * until the give-up bound, and no dialog was seen).
 */
export type EnableWait = "ok" | "dialog" | "blocked" | "unknown";

export interface EnableWaitOptions {
  /**
   * Whether the page hook saw a dialog in the tab: the heartbeat is asked at the stall then, not at the confirm bound (the
   * record says a dialog was called, not that it is still open, so the browser's answer still decides).
   */
  dialogSeen?: () => boolean;
  /** Settles when a dialog opens on the tab's root session while Page.enable waits (the extension hears it). */
  dialogOpened?: Promise<unknown>;
  /**
   * A command the browser answers without the tab's renderer (Browser.getVersion, the debugger's target list). Absent:
   * the tab is blocked at the confirm bound, as nothing else can tell.
   */
  heartbeat?: () => Promise<unknown>;
  stallMs?: number;
  confirmMs?: number;
  giveUpMs?: number;
}

/** Waits for a root's `Page.enable` answer (`enable`) as G3 says; a failure of `enable` rejects. */
export async function awaitEnable(enable: Promise<unknown>, o: EnableWaitOptions = {}): Promise<EnableWait> {
  const stallMs = o.stallMs ?? ARM_STALL_MS;
  const confirmMs = Math.max(stallMs, o.confirmMs ?? ARM_CONFIRM_MS);
  const giveUpMs = Math.max(confirmMs, o.giveUpMs ?? ARM_GIVE_UP_MS);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number): Promise<"time"> => new Promise((r) => { timers.push(setTimeout(() => r("time"), ms)); });
  const answered = enable.then(() => "ok" as const);
  const dialog = o.dialogOpened ? o.dialogOpened.then(() => "dialog" as const) : new Promise<never>(() => {});
  try {
    const first = await Promise.race([answered, dialog, after(stallMs)]);
    if (first !== "time") return first;
    // A dialog the page hook saw goes straight to the heartbeat; any other silence is waited for until the confirm bound.
    const seen = o.dialogSeen?.() === true;
    if (!seen) {
      const second = await Promise.race([answered, dialog, after(confirmMs - stallMs)]);
      if (second !== "time") return second;
    }
    if (!o.heartbeat) return "blocked";
    // The renderer is still silent. A dialog holds it alone: the browser answers the heartbeat then.
    let beat: Promise<"beat">;
    try { beat = o.heartbeat().then(() => "beat" as const, () => "beat" as const); } catch { beat = Promise.resolve("beat" as const); }
    const third = await Promise.race([answered, dialog, beat, after(giveUpMs - (seen ? stallMs : confirmMs))]);
    if (third === "time") return "unknown";
    if (third !== "beat") return third;
    // A Page.enable answer that settled with the heartbeat's still wins (a settled one comes first in the race). With no
    // sign of a dialog the page is only slow (a computer under load holds one renderer for seconds while the browser
    // answers): it is waited for until the give-up bound, and never called a dialog.
    const late = await Promise.race([answered, dialog, seen || o.dialogSeen?.() === true ? Promise.resolve("time" as const) : after(giveUpMs - confirmMs)]);
    if (late !== "time") return late;
    return seen || o.dialogSeen?.() === true ? "blocked" : "unknown";
  } finally {
    for (const t of timers) clearTimeout(t);
    answered.catch(() => {});
  }
}

/** How a root's arming ended: armed; blocked by a dialog; or blocked because nothing answered (a dialog may be open). */
export type ArmOutcome = "armed" | "blocked" | "unanswered";

/**
 * A tab's root session: `Page.enable`, waited for as awaitEnable says; then auto-attach. "blocked" when a dialog holds the
 * tab, "unanswered" when nothing answered until the give-up bound (nothing more is asked then, either way). `heartbeat`:
 * a browser-level command for the confirmation (G3). A failure of either command rejects.
 */
export async function armRoot(send: ArmSend, o: Omit<EnableWaitOptions, "dialogOpened"> = {}): Promise<ArmOutcome> {
  const how = await awaitEnable(send("Page.enable"), o);
  if (how === "blocked") return "blocked";
  if (how === "unknown") return "unanswered";
  await send("Target.setAutoAttach", AUTO_ATTACH);
  return "armed";
}

/**
 * A child session (a frame, a worker, a pop-up the browser attached as it started): Page.enable, auto-attach and, for one
 * that waits, the run command go out back to back (CDP keeps a session's order, so nothing in it runs before the first
 * two), and Page.enable's answer is raced against `stallMs`. The run command does not wait for that answer: a new window
 * in a process of its own (target=_blank) answers nothing until it is run, and was taken for one with a dialog open.
 * True when Page.enable answered in time.
 */
export async function armChild(send: ArmSend, waiting: boolean, stallMs = ARM_STALL_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<false>((r) => { timer = setTimeout(() => r(false), stallMs); });
  const enabled = send("Page.enable").then(() => true, () => true);   // a worker has no Page domain
  void send("Target.setAutoAttach", AUTO_ATTACH).catch(() => undefined);
  const run = waiting ? send("Runtime.runIfWaitingForDebugger").catch(() => undefined) : undefined;
  const ok = await Promise.race([enabled, stalled]);
  clearTimeout(timer);
  // A renderer held by a dialog answers this no more than the rest: it is not waited for then.
  if (ok) await run;
  return ok;
}
