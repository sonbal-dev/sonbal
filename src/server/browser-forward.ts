// A hub session's browser call (B5, design 10.2). The hub picks the session's backend once (HubBrowsers), and a call that
// belongs to an attached PC goes there as a `browser.control` job: the PC runs the tool under its own vault, guards and
// policy, and answers with the whole masked envelope. This file sends the job, reads the answer through parseWireEnvelope
// (listed keys only), and gives the hub's answer: the PC's label, the PC's audit id beside the hub's own, every text masked
// once more with the hub's redactor. A PC that does not answer is `node_unavailable`, never a made-up result, and the
// binding stays (J10): the next call after the PC returns reaches the same PC session and its tabs.
import { stepUrl } from "./user-steps.js";
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { onThisComputer } from "../core/screen.js";
import { SonbalError, type Envelope } from "../core/types.js";
import { clientKey } from "../mcp/calls/tracker.js";
import { withAuditDetail, type ToolCtx } from "../mcp/toolset.js";
import { auditArgsOf, browserAvailable, callLimitMs, liveUseOf, SESSION_NAME_PATTERN, sessionKeyOf } from "../mcp/tools/browser/common.js";
import { phases, type Phase } from "../core/phases.js";
import { BROWSER_CONTROL, BROWSER_STARTING, USER_STEP, CONTROL_WAIT_MS, controlDeadlineMs, parseWireEnvelope, type BrowserControlJob, type ControlTool, type WireAnswer } from "../node-link.js";
import type { SessionKey } from "../web/control/session.js";
import type { BackendRef } from "./browser-route.js";
import { errorText, isRecord } from "../core/util.js";

type NodeRef = BackendRef & { kind: "node" };
type Local = (a: Record<string, unknown>, t: ToolCtx) => Promise<Envelope>;

/** How long a hub `browser_tabs status` waits for the PC's own status. */
const STATUS_LIMIT_MS = 5_000;
const ANSWER_SUMMARY_CHARS = 300;

/** An envelope for an error thrown on the hub side (a SonbalError keeps its cause and next steps). */
export function errorEnvelope(e: unknown): Envelope {
  if (e instanceof SonbalError) return { ok: false, error: e.message, cause: e.cause, ...e.extra };
  return { ok: false, error: errorText(e), cause: "plugin_error" };
}

/** Every string of a value, redacted (keys and structure stay). */
function redactDeep(core: Core, v: unknown): unknown {
  if (typeof v === "string") return core.redactor.redact(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(core, x));
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(core, x)]));
  return v;
}

/**
 * The site a PC's `secret_not_found` names, when it is a site sign-in: the PC says which kind of entry it was (`secret_ref`,
 * B5 M5); an older PC's answer has only the message (`<site>.<field>` or `site.<site>.<field>`).
 */
export function siteOfMissing(env: Pick<WireAnswer, "error" | "secret_ref">): string | undefined {
  if (env.secret_ref !== undefined) return env.secret_ref.kind === "site" ? env.secret_ref.site : undefined;
  if (typeof env.error !== "string") return undefined;
  const m = /No stored value for ([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2})\./.exec(env.error);
  if (m === null) return undefined;
  const parts = m[1]!.split(".");
  if (parts.length === 2) return parts[0];
  return parts[0] === "site" ? parts[1] : undefined;
}

/** A secret the PC does not have, but the hub's vault does: those entries serve the hub's own browser only (J16). */
function hubVaultHint(core: Core, env: Envelope, pc: string): void {
  if (env.cause !== "secret_not_found" || typeof env.error !== "string") return;
  const site = siteOfMissing(env as Pick<WireAnswer, "error" | "secret_ref">);
  if (site === undefined) return;
  let held = false;
  try { held = core.vault.has("site", site); } catch { return; }
  if (!held) return;
  const step = `save it on ${pc} with \`secret_request("site:${site}")\``;
  env.error = `${env.error} The entry is stored on the hub, which only the hub's own browser uses; ${step}.`;
  env.next_steps = [`${step[0]!.toUpperCase()}${step.slice(1)}.`, ...(Array.isArray(env.next_steps) ? env.next_steps as string[] : [])];
}

/** The PC did not answer by the deadline (or its stream is gone): the call may or may not have run there. */
function unavailable(pc: string, e: SonbalError): Envelope {
  if (e.extra.not_sent) {
    return {
      ok: false, cause: "node_unavailable", error: `${e.message}; nothing ran.`,
      next_steps: [`send the same call again once the PC is back (${pc}); this session keeps its tabs there.`, "`browser_tabs use_node <name>` uses another PC's browser instead."],
    };
  }
  return {
    ok: false, cause: "node_unavailable",
    error: `${e.message}; the call may have run on the PC: check \`browser_tabs status\` before sending it again.`,
    next_steps: [
      "the call may have run on the PC: `browser_tabs status` shows its tabs and line once the PC is back.",
      `turn the PC on (${pc}); this session keeps its tabs there.`,
      "`browser_tabs use_node <name>` uses another PC's browser instead.",
    ],
  };
}

/** The `session` argument as a name; undefined when it is not a valid one. */
function nameOf(a: Record<string, unknown>): string | undefined {
  if (a.session === undefined) return "default";
  return typeof a.session === "string" && SESSION_NAME_PATTERN.test(a.session) ? a.session : undefined;
}

/** How many times a call is sent again while the PC's browser is still starting (each waits CONTROL_WAIT_MS there). */
const STARTING_RESENDS = 2;
const startingAnswer = (raw: unknown): boolean => {
  const r = raw as { ok?: unknown; cause?: unknown; error?: unknown } | null;
  return r?.ok === false && r.cause === "not_executed" && typeof r.error === "string" && r.error.startsWith(BROWSER_STARTING);
};

/**
 * Sends one browser tool call to the PC `ref` and returns the hub's answer. `o.key` is the hub session the call belongs
 * to (the client and the name the PC keys its own session by); `o.limitMs` replaces the call's own limit.
 */
export async function forwardBrowserCall(core: Core, t: ToolCtx, tool: ControlTool, a: Record<string, unknown>, ref: NodeRef, o: { key?: SessionKey; limitMs?: number } = {}): Promise<Envelope> {
  const jobs = core.nodeJobs;
  if (jobs === undefined) return errorEnvelope(new SonbalError("no_browser", "this daemon is not a hub"));
  const key = o.key ?? { client: clientKey(t.session.info), name: nameOf(a) ?? "default" };
  const limit = o.limitMs ?? callLimitMs(tool, a);
  const job: BrowserControlJob = { tool, args: a, session: { client: key.client, name: key.name }, wait_ms: CONTROL_WAIT_MS, limit_ms: limit };
  try { t.call?.step(`running on ${ref.name}`); } catch { /* the tracker reports its own failures */ }
  let env: Envelope;
  try {
    const rec = phases();
    const began = performance.now();
    let raw = await jobs.send(ref.nodeId, BROWSER_CONTROL, job, controlDeadlineMs(limit));
    // The PC's browser was still starting, so the call did not run (not_executed): it is sent again, up to twice, while
    // the start goes on there. Nothing ran, so nothing runs twice.
    for (let again = 0; again < STARTING_RESENDS && startingAnswer(raw); again++) {
      try { t.call?.step(`the browser on ${ref.name} is starting; sending again`); } catch { /* the tracker reports its own failures */ }
      raw = await jobs.send(ref.nodeId, BROWSER_CONTROL, job, controlDeadlineMs(limit));
    }
    const w = parseWireEnvelope(raw);
    const { images, audit_id: pcAudit, browser, phases: pcPhases, ...rest } = w;
    // The PC's own parts go in as they are; the rest of the round trip is the relay (sending, queueing, answering).
    let onPc = 0;
    for (const [p, ms] of Object.entries(pcPhases ?? {}) as Array<[Phase, number]>) { rec.add(p, ms); onPc += ms; }
    rec.add("relay", Math.max(0, performance.now() - began - onPc));
    env = redactDeep(core, rest) as Envelope;
    if (browser !== undefined) env.browser = core.redactor.redact(`${browser} on ${ref.name}`);
    if (pcAudit !== undefined) env.pc_audit_id = pcAudit;
    if (images !== undefined && images.length > 0) env._images = images;
  } catch (e) {
    if (!(e instanceof SonbalError)) env = errorEnvelope(e);
    else if (e.cause === "unreachable" && e.message.startsWith("the PC did not answer")) env = unavailable(ref.name, e);
    else env = errorEnvelope(e);
  }
  hubVaultHint(core, env, ref.name);
  const summary = core.redactor.redact(env.ok ? (typeof env.data === "string" ? env.data : JSON.stringify(env.data) ?? "") : `${String(env.cause)}: ${String(env.error ?? "")}`).slice(0, ANSWER_SUMMARY_CHARS);
  return withAuditDetail(env, {
    request: { method: tool, url: "" }, sent: auditArgsOf(tool, a), received: { summary, browser_events: Array.isArray(env.browser_events) ? env.browser_events : [] },
  });
}

const describeRef = (ref: BackendRef): Record<string, unknown> => (ref.kind === "hub" ? { kind: "hub", online: true } : { kind: "node", node: ref.name });

/** The envelope with the hub's hint put first (a shared-connection hint the session key made). */
function withHint(env: Envelope, hint: string | undefined): Envelope {
  if (hint !== undefined) env.hints = [hint, ...(Array.isArray(env.hints) ? env.hints as unknown[] : [])];
  return env;
}

/**
 * A browser tool call of a hub session. On a hub the call goes to the backend the session is bound to: an attached PC
 * (forwarded), or the hub's own browser (`local`, the tool's own handler). `browser_tabs use_node`, `status` and `end`
 * are partly the hub's own.
 */
export async function hubBrowserCall(core: Core, t: ToolCtx, tool: ControlTool, a: Record<string, unknown>, local: Local): Promise<Envelope> {
  const browsers = core.hubBrowsers;
  if (browsers === undefined) return local(a, t);
  const info = t.session.info;
  if (nameOf(a) === undefined) {
    return errorEnvelope(new SonbalError("bad_request", `session must be 1 to 32 letters, digits, _ or - (got ${JSON.stringify(a.session)}); nothing was done.`));
  }
  const { key, hint } = sessionKeyOf(t.session, a.session, t.meta, liveUseOf(core));
  const action = tool === "browser_tabs" && typeof a.action === "string" ? a.action : "";
  const done = (env: Envelope): Envelope => withHint(env, hint);

  if (action === "use_node") return done(await useNode(core, t, a, key, local));
  if (action === "status" || action === "end") {
    const ref = browsers.bound(key);
    if (ref === undefined) return done(unbound(action, key));
    browsers.bind(key, info);   // a look at a session is a use of it: the idle time starts again
    return done(await (action === "status" ? status(core, t, a, key, ref, local) : end(core, t, a, key, ref, local)));
  }
  let ref: BackendRef;
  // No browser because the user switched this machine's off for apps: say that.
  const off = !onThisComputer(info.route) && !core.config.get().hub.browser_control && browserAvailable(core)
    ? errorEnvelope(new SonbalError("blocked_by_policy", "this machine does not let connected apps drive its browser (hub.browser_control is false); nothing was done", {
      setting: "hub.browser_control", next_steps: [`The user can allow it under What an AI may do (${BRAND.cli} open allow).`, "`browser_tabs use_node <name>` uses an attached PC's browser instead."],
    })) : undefined;
  try { ref = browsers.bind(key, info); } catch (e) { return done(off ?? errorEnvelope(e)); }
  if (ref.kind === "hub") return done(await local(a, t));
  const env = await forwardBrowserCall(core, t, tool, a, ref, { key });
  return done(tool === "browser_login" ? withStepPage(core, env, ref, key) : env);
}

/** A sign-in handed over to the user on a PC: the answer gets the address where they finish it from any browser. */
export function withStepPage(core: Core, env: Envelope, ref: NodeRef, key: SessionKey): Envelope {
  const d = env.data as { state?: unknown; tab?: unknown; site?: unknown; asks?: unknown } | undefined;
  if (!env.ok || d?.state !== "needs_user" || typeof d.tab !== "number" || core.userSteps === undefined || !core.config.get().browser.user_page) return env;
  // A passkey works only on the PC itself; a PC of an older version does not know the job.
  if (d.asks === "passkey" || core.nodeJobs?.pick(USER_STEP, ref.nodeId)?.id !== ref.nodeId) return env;
  const step = core.userSteps.open({ nodeId: ref.nodeId, pc: ref.name, key, tab: d.tab, site: String(d.site ?? ""), asks: String(d.asks ?? "unknown") });
  const url = stepUrl(core.userSteps, step);
  return { ...env, data: { ...d, user_page: url }, next_steps: [
    `Tell the user what the page asks for, show them the attached picture if you can, and give them this link: ${url} . There they type it themselves, from a phone too; it opens for 10 minutes, for the owner signed in on the hub. Do not open the link yourself and do not type a CAPTCHA for them.`,
    ...(Array.isArray(env.next_steps) ? env.next_steps as string[] : [])] };
}

/** `status` and `end` of a session that has no backend yet: nothing is picked, nothing is sent. */
function unbound(action: string, key: SessionKey): Envelope {
  if (action === "end") return { ok: true, data: { ended: false }, note: "there is no browser session to end" };
  return {
    ok: true, data: { session: null, backend: { kind: "none" } },
    note: "there is no browser session yet (none was started, or it ended)",
    next_steps: [`browser_tabs new <url> opens a tab and starts the session ${key.name}.`],
  };
}

async function status(core: Core, t: ToolCtx, a: Record<string, unknown>, key: SessionKey, ref: BackendRef, local: Local): Promise<Envelope> {
  if (ref.kind === "hub") {
    const env = await local(a, t);
    if (env.ok && isRecord(env.data)) env.data = { ...env.data, backend: { ...describeRef(ref), browser: env.data.backend } };
    return env;
  }
  const browsers = core.hubBrowsers!;
  const online = browsers.online(ref.nodeId);
  const base: Record<string, unknown> = { kind: "node", node: ref.name, online };
  if (!online) {
    const silent = core.nodeJobs?.silentFor(ref.nodeId);
    return {
      ok: true, data: { session: key.name, backend: { ...base, ...(silent !== undefined ? { last_signal_s: silent } : {}) } },
      note: `the PC ${ref.name} is not answering; its tabs stay there`,
      next_steps: ["Turn the PC on; this session keeps its tabs there.", "`browser_tabs use_node <name>` uses another PC's browser instead."],
    };
  }
  const pc = await forwardBrowserCall(core, t, "browser_tabs", a, ref, { key, limitMs: STATUS_LIMIT_MS });
  if (!pc.ok || !isRecord(pc.data)) {
    return {
      ok: true, data: { session: key.name, backend: { ...base, status_error: typeof pc.error === "string" ? pc.error : "no answer" } },
      next_steps: ["The PC is connected but did not give its status; try again, or `browser_tabs use_node <name>`."],
    };
  }
  const pcBackend = pc.data.backend;
  pc.data = { ...pc.data, backend: { ...base, ...(typeof pcBackend === "string" ? { browser: pcBackend } : {}) } };
  return pc;
}

async function end(core: Core, t: ToolCtx, a: Record<string, unknown>, key: SessionKey, ref: BackendRef, local: Local): Promise<Envelope> {
  const browsers = core.hubBrowsers!;
  let env: Envelope;
  if (ref.kind === "hub") env = await local(a, t);
  else if (!browsers.online(ref.nodeId)) env = { ok: false, cause: "node_unavailable" };
  else env = await forwardBrowserCall(core, t, "browser_tabs", a, ref, { key });
  browsers.release(key);
  if (!env.ok && env.cause === "node_unavailable" && ref.kind === "node") {
    return {
      ok: true, data: { session: key.name, ended: true },
      note: `the PC ${ref.name} is not answering: the binding is released, and its session there ends on its own after 30 minutes without a call`,
      hints: ["The next browser call picks a browser again."],
    };
  }
  return env;
}

async function useNode(core: Core, t: ToolCtx, a: Record<string, unknown>, key: SessionKey, local: Local): Promise<Envelope> {
  const browsers = core.hubBrowsers!;
  if (typeof a.node !== "string" || a.node === "") {
    return errorEnvelope(new SonbalError("bad_request", `use_node needs node: one of ${browsers.usableNames(t.session.info).join(", ") || "(no browser is available now)"}; nothing was done.`));
  }
  const old = browsers.bound(key);
  let ref: BackendRef;
  try { ref = browsers.useNode(key, t.session.info, a.node); } catch (e) { return errorEnvelope(e); }
  const same = old !== undefined && (old.kind === "hub" ? ref.kind === "hub" : ref.kind === "node" && ref.nodeId === old.nodeId);
  if (old !== undefined && !same) {
    // The old browser's session ends as `end` does: the tabs it opened close there, taken tabs stay open; a PC that is away ends it on its own.
    const end = { action: "end", ...(a.session !== undefined ? { session: a.session } : {}) };
    try {
      if (old.kind === "node") { if (browsers.online(old.nodeId)) await forwardBrowserCall(core, t, "browser_tabs", end, old, { key }); }
      else await local(end, t);
    } catch { /* best effort */ }
  }
  return {
    ok: true, data: { backend: describeRef(ref), ...(same ? { unchanged: true } : {}) },
    hints: old === undefined || same ? [] : ["The session in the old browser ended: the tabs it opened there closed (tabs it took stay open). Open the pages again in this one."],
  };
}
