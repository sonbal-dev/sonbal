// browser_dialog (B2 Task 12, design 5 7): the JavaScript dialogs of the browser session. `answer` answers an open dialog
// (the one an `on_dialog: "ask"` call stopped at), `policy` sets how the session answers each kind, `list` shows the open
// dialogs. It runs outside the line: a dialog's answer must reach it while the call that hit it holds the line.
//
// The answer is a function (answerDialog), not code inside the tool: Task 17's `browser` dialog command calls the same one (P12).
import type { Core } from "../../../core/index.js";
import { SonbalError } from "../../../core/types.js";
import type { ToolSpec } from "../../toolset.js";
import type { DialogPolicy, DialogType } from "../../../web/control/dialogs.js";
import { BROWSER_COMMON_INPUT, askingCall, dialogOf, noSessionError, runBrowserCall, type BrowserCallCtx, type BrowserResult } from "./common.js";

const ACTIONS = ["answer", "policy", "list"] as const;
type Action = typeof ACTIONS[number];
const KINDS: readonly DialogType[] = ["alert", "confirm", "prompt", "beforeunload"];

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`, next ? { next_steps: next } : {});
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `answer`: answers the open dialog `id` (accept or dismiss; `text` is a prompt's answer) and names the call waiting on it. */
export async function answerDialog(x: BrowserCallCtx, id: string, a: { accept: boolean; text?: string }): Promise<BrowserResult> {
  await x.ts.session.dialogs.answer(id, { accept: a.accept, ...(a.text !== undefined ? { text: a.text } : {}), by: "browser_dialog" });
  const waiting = askingCall(x.ts, id);
  return {
    data: { dialog_id: id, accept: a.accept, ...(waiting !== undefined ? { call_id: waiting } : {}) },
    ...(waiting !== undefined ? { note: `call ${waiting} goes on; its result comes with your next call as late_results, or call_result` } : {}),
  };
}

/** One kind's policy as given: "accept", "dismiss", "ask", {"text"}, or null (back to the config's). */
function policyOf(kind: string, v: unknown): DialogPolicy | undefined {
  if (v === null) return undefined;
  if (v === "accept" || v === "dismiss" || v === "ask") return v;
  if (isPlain(v) && typeof v.text === "string" && Object.keys(v).length === 1) return { text: v.text };
  throw bad(`policy.${kind} must be "accept", "dismiss", "ask", {"text": "..."} or null (got ${JSON.stringify(v)})`);
}

/** The `policy` argument, checked: the answer per dialog kind it sets (undefined: back to the config's). */
export function parsePolicy(given: unknown): Partial<Record<DialogType, DialogPolicy | undefined>> {
  if (!isPlain(given) || Object.keys(given).length === 0) throw bad(`policy needs an object with some of ${KINDS.join(", ")}`);
  const next: Partial<Record<DialogType, DialogPolicy | undefined>> = {};
  for (const [k, v] of Object.entries(given)) {
    if (!(KINDS as readonly string[]).includes(k)) throw bad(`policy has no kind ${JSON.stringify(k)} (kinds: ${KINDS.join(", ")})`);
    next[k as DialogType] = policyOf(k, v);
  }
  return next;
}

/** `policy`: the session's answer per dialog kind. */
export function setPolicy(x: BrowserCallCtx, given: unknown): BrowserResult {
  x.ts.session.dialogs.setSessionPolicy(parsePolicy(given));
  return { data: { policy: given } };
}

/** The action's own arguments, checked before anything is opened (I1). */
function checkArgs(action: string, a: Record<string, unknown>): void {
  if (!(ACTIONS as readonly string[]).includes(action)) throw bad(`action must be one of ${ACTIONS.join(", ")} (got ${JSON.stringify(a.action)})`);
  if (action === "answer") {
    if (typeof a.dialog_id !== "string" || a.dialog_id === "") throw bad("browser_dialog answer needs a dialog_id", ["browser_dialog list shows the open dialogs."]);
    if (typeof a.accept !== "boolean") throw bad("browser_dialog answer needs accept (true or false)");
    if (a.text !== undefined && typeof a.text !== "string") throw bad("text must be a string");
  }
  if (action === "policy") parsePolicy(a.policy);
}

/** `list`: the open dialogs. */
export function listDialogs(x: BrowserCallCtx): BrowserResult {
  const s = x.ts.session;
  const now = s.clock.now();
  return { data: { dialogs: s.dialogs.open().map((d) => ({ ...dialogOf(d), opened_ms_ago: Math.max(0, now - d.openedAt) })) } };
}

export function dialogSpec(core: Core): ToolSpec {
  return {
    name: "browser_dialog",
    description: "The JavaScript dialogs (alert, confirm, prompt, beforeunload) of the browser session. Actions: answer <dialog_id> accept [text] "
      + '(answer a dialog an on_dialog: "ask" call stopped at: that call goes on, and its result comes with your next call as late_results or call_result), '
      + "policy {alert?, confirm?, prompt?, beforeunload?} (how the session answers each kind from now on: accept, dismiss, ask, {text}, or null for the "
      + "config's), list (the open dialogs). It answers at once, even while the call that hit the dialog holds the line.",
    readOnly: false,
    input: {
      action: { type: "string", enum: [...ACTIONS], description: "What to do.", required: true },
      session: BROWSER_COMMON_INPUT.session!,
      dialog_id: { type: "string", description: "answer: the dialog to answer (from needs_decision, or list)." },
      accept: { type: "boolean", description: "answer: true accepts (OK), false dismisses (Cancel)." },
      text: { type: "string", description: "answer: a prompt's text." },
      policy: { type: "object", description: "policy: per kind, accept, dismiss, ask, {text: ...} or null." },
    },
    handler: (a, t) => {
      const action = typeof a.action === "string" ? a.action : "";
      return runBrowserCall(core, t, a, {
        label: "browser_dialog", line: false, needsTab: false, check: () => checkArgs(action, a),
        ...(action === "answer" ? { whenMissing: () => { throw bad(`no dialog ${String(a.dialog_id)} is open: this browser session has not been used`); } } : {}),
        ...(action === "list" ? { whenMissing: () => ({ data: { dialogs: [] } }) } : {}),
        // A policy is a session's: without one no browser is started to hold it (I1).
        ...(action === "policy" ? { whenMissing: () => { throw noSessionError("browser_dialog policy"); } } : {}),
      }, async (x) => {
        switch (action as Action) {
          case "answer": return answerDialog(x, a.dialog_id as string, { accept: a.accept as boolean, ...(typeof a.text === "string" ? { text: a.text } : {}) });
          case "policy": return setPolicy(x, a.policy);
          case "list": return listDialogs(x);
        }
      });
    },
  };
}
