// A sign-in that waits for the user, done by hand from any browser: /step/<id> (design 2026-12-26-human-step-page).
// Hub only, for the signed-in owner. What is typed goes straight to the tab: into no answer to an AI, no audit, no log.
import { SonbalError } from "../../core/types.js";
import { errorText, isRecord } from "../../core/util.js";
import { PC_JOB_GRACE_MS, STEP_PATH, USER_STEP } from "../../node-link.js";
import { parseStepAction } from "../../web/control/user-step.js";
import { ADMIN_SESSION, HttpError, needJson, parseJson, PASS, readBody, type AdminContext, type Screen } from "../context.js";
import { stepPage } from "../ui/doors.js";
import { messagePage } from "../ui/message.js";
import { STEP_TEXT } from "../step-page.js";

const JOB_MS = 25_000 + PC_JOB_GRACE_MS;

export function stepScreen(cx: AdminContext): Screen {
  const { core, o, json, html } = cx;
  /** Steps whose use is on record: one record each, that the user acted and where, never what. */
  const noted = new Set<string>();

  return (v) => {
    const { req, res, path, method, lang, needFull } = v;
    const api = path.startsWith(`/api${STEP_PATH}`);
    if (o.server === undefined || (!api && !path.startsWith(STEP_PATH))) return PASS;
    needFull();
    const t = STEP_TEXT[lang], id = path.slice((api ? `/api${STEP_PATH}` : STEP_PATH).length);
    const step = core.config.get().browser.user_page ? core.userSteps?.get(id) : undefined;
    if (!api && method === "GET") {
      if (step === undefined) return html(res, 410, (n) => messagePage(lang, t.gone, n, t.goneHint));
      return html(res, 200, (n) => stepPage(lang, step, n));
    }
    if (!api || method !== "POST") return PASS;
    needJson(req);
    if (step === undefined) throw new HttpError(410, t.gone);
    return readBody(req).then(async (body) => {
      const b = parseJson(body);
      const action = parseStepAction(isRecord(b) ? b.action : undefined);
      const jobs = core.nodeJobs;
      if (jobs === undefined) throw new HttpError(503, t.failed);
      if (action.kind !== "look" && !noted.has(step.id)) {
        noted.add(step.id);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_step", effect: "admin", note: `the user acted by hand in the sign-in of ${step.site} on ${step.pc}` })
          .catch((e: unknown) => core.log.error(`audit write for admin_step failed: ${errorText(e)}`));
      }
      if (action.kind !== "look") core.userSteps!.touch(step.id);
      let got: unknown;
      try { got = await jobs.send(step.nodeId, USER_STEP, { session: step.key, tab: step.tab, action }, JOB_MS); } catch (e) {
        // The PC's own words are for a log, not for the person at the phone.
        core.log.warn(`the sign-in page could not reach ${step.pc}: ${errorText(e)}`);
        throw new HttpError(409, t.failed);
      }
      const problem = isRecord(got) ? got.problem : undefined;
      if (problem === "finished") core.userSteps!.close(step.id);
      if (typeof problem === "string") return json(res, 200, { ok: false, error: t.problems[problem] ?? t.failed });
      return json(res, 200, { ok: true, ...(got as object) });
    }).catch((e: unknown) => {
      if (e instanceof HttpError) throw e;
      if (e instanceof SonbalError) throw new HttpError(e.cause === "bad_request" ? 400 : 409, e.message);
      throw e;
    });
  };
}
