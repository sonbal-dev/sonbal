// Automatic sign-in for a connector's site tab (design 2026-12-19-session-auto-login). When a tab request finds the
// site signed out and the connector declares `session.login`, the tab opens login.url and presses each `click` text
// in turn (a pop-up the site opens joins the session and is followed). A sign-in form met on the way (the tab itself
// when there is no click, or a pop-up such as nid.naver.com) is filled by signIn: Chrome's saved password, else the
// vault. Steps only the user can do (a code, a CAPTCHA, a passkey) come back as needs_user. The caller then sends the
// request once more and judges the result; this file only walks the steps and reports them.
import type { SiteLoginDecl } from "../../core/site-request.js";
import { SonbalError } from "../../core/types.js";
import type { LoginCore, LoginOutcome, LoginRequest, SignInContext } from "./login.js";
import type { NavigateOptions, NavigateOutcome } from "./navigate.js";
import type { ToolSession } from "./tool-session.js";
import type { RunningCall } from "./queue.js";
import { untilAborted } from "./types.js";

/** How long a step waits for its text to show, a pop-up to open or the pop-up to finish. */
export const STEP_WAIT_MS = 15_000;
/** How long after the last press a pop-up has to appear (a site opens it right on the press). */
export const POPUP_APPEAR_MS = 3_000;
/** How long after the last press the tab has to become signed in (a pop-up's single sign-on, a form). */
export const SIGNED_IN_WAIT_MS = 30_000;
const POLL_MS = 250;

export interface SiteLoginDeps {
  navigate: (ts: ToolSession, tab: number, url: string, o: NavigateOptions) => Promise<NavigateOutcome>;
  signIn: (ts: ToolSession, tab: number, req: LoginRequest, cx: SignInContext) => Promise<LoginOutcome>;
  core: LoginCore;
  /** POPUP_APPEAR_MS and SIGNED_IN_WAIT_MS unless set (tests). */
  popupAppearMs?: number;
  signedInWaitMs?: number;
}

export interface SiteLoginContext {
  running: RunningCall; signal: AbortSignal; deadline: number;
  /** Whether the tab is signed in now (its sign-in values are there); undefined: the connector gives nothing to check. */
  ready?: () => Promise<boolean | undefined>;
}

/** Runs `expr` in the tab and returns its value. */
async function evaluate(ts: ToolSession, tab: number, expr: string, cx: SiteLoginContext, userGesture = false): Promise<unknown> {
  const left = Math.max(1, cx.deadline - ts.session.clock.now());
  const r = await untilAborted(ts.session.command(tab, "Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, userGesture }, { timeoutMs: left }), cx.signal) as { result?: { value?: unknown } };
  return r.result?.value;
}

/** Clicks the first visible element whose own text is exactly `text` (the innermost such element). */
export const CLICK_TEXT_FN = String.raw`(t) => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  const all = [...document.querySelectorAll("a, button, [role=button], li, span, div, p, label, input[type=button], input[type=submit]")];
  const hits = all.filter((el) => ((el.value !== undefined && el.tagName === "INPUT" ? el.value : el.innerText) || "").trim() === t && shown(el));
  const inner = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
  const el = inner[0];
  if (!el) return false;
  el.scrollIntoView({ block: "center" });
  el.click();
  return true;
}`;

/** Whether the tab's page is a sign-in form (a visible password field). */
const HAS_PASSWORD_FN = `[...document.querySelectorAll("input[type=password]")].some((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })`;

const sleep = (ts: ToolSession, ms: number, cx: SiteLoginContext): Promise<void> => untilAborted(ts.session.clock.sleep(Math.max(0, Math.min(ms, cx.deadline - ts.session.clock.now()))), cx.signal);

/** The pop-ups `tab` opened that the session holds. */
const popupsOf = (ts: ToolSession, tab: number): number[] => ts.session.ownedTabs().filter((t) => t.openerTabId === tab).map((t) => t.tabId);

/**
 * Walks the sign-in steps in `tab`. Returns the steps done (for the audit note); throws needs_user when a step needs
 * the user (with what was done so far) and unreachable when a step's text never shows.
 */
export async function siteSignIn(ts: ToolSession, tab: number, site: string, login: SiteLoginDecl, cx: SiteLoginContext, d: SiteLoginDeps): Promise<string[]> {
  const steps: string[] = [];
  const target = new URL(login.url, site).href;
  const opened = await d.navigate(ts, tab, target, { deadline: cx.deadline, running: cx.running });
  if (opened.kind === "needs_user") throw new SonbalError("needs_user", `${site}: the sign-in page shows a check only you can pass`, { next_steps: [opened.next_step, "Then call again."] });
  if (opened.kind !== "page") throw new SonbalError("unreachable", `${site}: the sign-in page ${target} did not open (${opened.kind})`);
  steps.push(`opened ${new URL(target).pathname}`);

  const form = async (at: number, where: string): Promise<void> => {
    const url = String(await evaluate(ts, at, "location.href", cx));
    const o = await d.signIn(ts, at, { url, method: "auto", submit: true }, { running: cx.running, deadline: cx.deadline, core: d.core, route: "local" });
    steps.push(`filled the sign-in form on ${new URL(url).host} (${where}): ${o.state}`);
    if (o.state !== "signed_in") {
      throw new SonbalError("needs_user", `${site}: the sign-in form on ${new URL(url).host} needs a step only you can do (${o.asks ?? "unknown"})`, {
        next_steps: [`Sonbal did: ${steps.join("; ")}.`, "Finish the sign-in in the Chrome window, then call again."],
      });
    }
  };

  if (login.click === undefined) {
    await form(tab, "the tab");
    return steps;
  }

  const before = new Set(popupsOf(ts, tab));
  for (const text of login.click) {
    const until = Math.min(cx.deadline, ts.session.clock.now() + STEP_WAIT_MS);
    let done = false;
    while (!done) {
      done = await evaluate(ts, tab, `(${CLICK_TEXT_FN})(${JSON.stringify(text)})`, cx, true) === true;
      if (done || ts.session.clock.now() >= until) break;
      await sleep(ts, POLL_MS, cx);
    }
    if (!done) throw new SonbalError("unreachable", `${site}: the sign-in step "${text}" did not show on the page (the site may have changed)`, { next_steps: [`Sonbal did: ${steps.join("; ")}.`, "Sign in in Chrome yourself, then call again."] });
    steps.push(`pressed "${text}"`);
    await sleep(ts, 600, cx);
  }

  // The site signs in from here: a pop-up's single sign-on, or a form in the pop-up or the tab. The opener tab is left
  // alone until it shows the sign-in values (moving it away would cut the sign-in off); a pop-up may stay open, and
  // one that moves to another site (nid.naver.com) leaves the session's list, which is not taken for an end.
  const appear = Math.min(cx.deadline, ts.session.clock.now() + (d.popupAppearMs ?? POPUP_APPEAR_MS));
  let popup: number | undefined;
  while (popup === undefined && ts.session.clock.now() < appear) {
    popup = popupsOf(ts, tab).find((p) => !before.has(p));
    if (popup === undefined) await sleep(ts, POLL_MS, cx);
  }
  if (popup !== undefined) steps.push("followed the sign-in pop-up");
  const until = Math.min(cx.deadline, ts.session.clock.now() + (d.signedInWaitMs ?? SIGNED_IN_WAIT_MS));
  const filled = new Set<number>();
  for (;;) {
    const ready = await cx.ready?.();
    if (ready === true) {
      steps.push("signed in");
      // The tab has its sign-in values, so the sign-in is over: the pop-up the step opened is closed rather than left
      // in the user's Chrome (KB's stays open). It may have closed itself or moved off the session's list by now.
      if (popup !== undefined) {
        const closed = await ts.session.backend.closeTab(popup).then(() => true, () => false);
        if (closed) steps.push("closed the sign-in pop-up");
      }
      return steps;
    }
    if (ready === undefined && popup !== undefined && !popupsOf(ts, tab).includes(popup)) { steps.push("the pop-up closed"); return steps; }
    if (ready === undefined && popup === undefined) return steps;
    for (const at of [tab, ...(popup !== undefined && popupsOf(ts, tab).includes(popup) ? [popup] : [])]) {
      if (filled.has(at)) continue;
      if (await evaluate(ts, at, HAS_PASSWORD_FN, cx).catch(() => false) === true) { filled.add(at); await form(at, at === tab ? "the tab" : "the pop-up"); }
    }
    if (ts.session.clock.now() >= until) { steps.push(`not signed in ${Math.round((d.signedInWaitMs ?? SIGNED_IN_WAIT_MS) / 1000)} s after the last step`); return steps; }
    await sleep(ts, POLL_MS * 2, cx);
  }
}
