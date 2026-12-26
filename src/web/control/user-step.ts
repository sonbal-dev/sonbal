// The user's own hand on a tab whose sign-in was handed over to them (design 2026-12-26-human-step-page): what the hub's
// /step page shows and sends. Only a tab that browser_login left as `needs_user` can be reached, and only by that page:
// no tool leads here, and what is typed goes into no answer, no audit record and no log.
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { isRecord } from "../../core/util.js";
import { STEP_PATH } from "../../node-link.js";
import type { SessionKey } from "./session.js";
import { sendKeys, sendMouse } from "./input.js";
import { judgeOnce, pressSubmit } from "./login.js";
import { captureTab, shotsOf } from "./shot.js";

export const STEP_KEYS = ["Enter", "Tab", "Backspace"] as const;
const TEXT_MAX = 200, ACT_MS = 20_000, SETTLE_MS = 700, SUBMIT_SETTLE_MS = 2_500;

/** `x` and `y` are parts of the picture's width and height, 0 to 1. */
export type StepAction = { kind: "look" } | { kind: "tap"; x: number; y: number } | { kind: "text"; text: string } | { kind: "submit" } | { kind: "key"; key: (typeof STEP_KEYS)[number] };
export interface StepView { mime: string; base64: string; width: number; height: number; host: string; signed_in: boolean }
/** What stands in the way, for the page to say in the user's language: the sign-in is over (the AI saw it done, or began anew), the page is in a tab an AI drives, or the page has no sign-in button. */
export type StepProblem = "finished" | "driven" | "no_button";

const bad = (m: string): SonbalError => new SonbalError("bad_request", `${m}; nothing was done.`);

export function parseStepAction(raw: unknown): StepAction {
  if (!isRecord(raw)) throw bad("the action is not an object");
  const part = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 1;
  if (raw.kind === "look") return { kind: "look" };
  if (raw.kind === "submit") return { kind: "submit" };
  if (raw.kind === "tap" && part(raw.x) && part(raw.y)) return { kind: "tap", x: raw.x, y: raw.y };
  if (raw.kind === "text" && typeof raw.text === "string" && raw.text !== "" && raw.text.length <= TEXT_MAX) return { kind: "text", text: raw.text };
  if (raw.kind === "key" && (STEP_KEYS as readonly unknown[]).includes(raw.key)) return { kind: "key", key: raw.key as (typeof STEP_KEYS)[number] };
  throw bad("the action must be look, tap (x and y from 0 to 1), text, key or submit");
}

/** A tab Sonbal drives shows a /step page: whoever acts there may be the AI, not the user. */
export function stepPageDriven(urls: readonly string[]): boolean {
  return urls.some((u) => { try { return new URL(u).pathname.startsWith(STEP_PATH); } catch { return false; } });
}

export async function userStep(core: Core, key: SessionKey, tab: number, action: StepAction): Promise<StepView | { problem: StepProblem }> {
  const tools = core.browserTools, ts = tools?.get(key), lc = ts?.loginContext.get(tab);
  if (tools === undefined || ts === undefined || lc === undefined) return { problem: "finished" };
  if (action.kind !== "look" && stepPageDriven(tools.list().flatMap((t) => t.session.owned().map((o) => o.url ?? "")))) return { problem: "driven" };
  const signal = AbortSignal.timeout(ACT_MS), deadline = ts.session.clock.now() + ACT_MS;
  if (action.kind === "tap") {
    const at = shotsOf(ts).get(tab), size = sizes.get(ts)?.get(tab);
    if (at === undefined || size === undefined) throw bad("no picture of the tab was taken yet");
    await sendMouse(ts, tab, { action: "click", x: Math.round((action.x * size.width) / at.perPx), y: Math.round((action.y * size.height) / at.perPx) }, { signal, deadline, unreported: true });
  } else if (action.kind === "text") await sendKeys(ts, tab, { text: action.text, mode: "text" }, { signal, deadline, unreported: true });
  else if (action.kind === "key") await sendKeys(ts, tab, { combo: action.key, mode: "physical" }, { signal, deadline, unreported: true });
  else if (action.kind === "submit" && !(await pressSubmit(ts, tab, { core, url: lc.url, site: lc.site, signal, timeoutMs: ACT_MS }))) return { problem: "no_button" };
  if (action.kind !== "look") await ts.session.clock.sleep(action.kind === "submit" ? SUBMIT_SETTLE_MS : SETTLE_MS);
  const s = await captureTab(ts, tab, { format: "jpeg" }, { signal });
  let m = sizes.get(ts);
  if (m === undefined) sizes.set(ts, m = new Map());
  m.set(tab, { width: s.width, height: s.height });
  const signedIn = await judgeOnce(ts, tab, { site: lc.site, url: lc.url, core, signal }).then((v) => v === "signed_in", () => false);
  const url = ts.session.owned().find((o) => o.tabId === tab)?.url ?? lc.url;
  return { mime: s.mime, base64: s.base64, width: s.width, height: s.height, host: new URL(url).host, signed_in: signedIn };
}
/** The size of the last picture the page was sent, by tab. */
const sizes = new WeakMap<object, Map<number, { width: number; height: number }>>();
