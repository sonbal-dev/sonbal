// What an attached PC does for the two browser jobs of its hub (B5, design 10.2): `browser.control` runs one browser tool
// call under a PC-side session keyed by the hub's (client, session), and answers with the whole masked envelope; and
// `site.request` opens this PC's own site entry page, so a hub session's sign-ins are stored on the PC that types them
// (J16). `browser.site_fetch` sends a connector's request from a tab of this PC's browser on the connector's site
// (design 2026-12-18-browser-session-requests) and answers the tab's answer. A hub job is a local call on this PC: its vault, guards and policy apply, and the PC's stricter policy wins.
import { PHASES_OF } from "../core/phases.js";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { BRAND } from "../brand.js";
import type { CallHandle } from "../core/calls.js";
import type { Core } from "../core/index.js";
import { SonbalError, type Envelope } from "../core/types.js";
import {
  BROWSER_CONTROL_TOOLS, CONTROL_WAIT_MS, parseWireEnvelope, SITE_FETCH, USER_STEP, type BrowserControlJob, type ControlTool, type SiteFetchJob, type SiteRequestJob, type WireAnswer,
} from "../node-link.js";
import type { SiteRequest } from "../core/site-request.js";
import { SESSION_NAME_PATTERN } from "../mcp/tools/browser/common.js";
import { ownBrowserRoute } from "../mcp/tools/browser-open.js";
import { Session } from "../mcp/session.js";
import { openSiteEntry, type SiteEntryOpener } from "../mcp/tools/secret-request.js";
import type { AdminLinks } from "../mcp/tools/common.js";
import { settleCall, type Toolset } from "../mcp/toolset.js";
import type { JobHandler } from "./handlers.js";
import { isRecord } from "../core/util.js";
import { parseStepAction, userStep } from "../web/control/user-step.js";

/** The prefix of the PC-side session's client key, so a PC-local session named like the hub's never shares its tabs. */
export const HUB_KEY_PREFIX = "hub:";
const CLIENT_MAX = 200;
const OPEN_ENTRY_MS = 15_000;

export interface BrowserJobDeps {
  /** The admin links the site entry page is built on (`site.request`); without them that job is refused. */
  links?: Pick<AdminLinks, "secretUrl" | "open">;
  /** Shows the entry page in this PC's browser; the daemon's own route (the extension, else the dedicated window) by default. */
  open?: SiteEntryOpener;
  /** This PC's name as it answers `site.request` (the hub puts the name it knows the PC by). */
  pcName?: string;
}

const bad = (message: string): SonbalError => new SonbalError("bad_request", message);

/** A call handle for a call nobody tracks: it offers a line wait of `waitMs` and never answers `still_running` (the hub does). */
export function untracked(waitMs: number, limitMs: number): CallHandle {
  const signal = new AbortController().signal;
  const h: CallHandle = {
    id: `job_${randomBytes(6).toString("hex")}`, budget: { waitMs, answerMs: limitMs }, startedAt: Date.now(), signal, answered: false,
    step: () => undefined, extras: () => undefined, child: () => h, answerWith: () => false,
  };
  return h;
}

function parseControl(raw: unknown): BrowserControlJob {
  if (!isRecord(raw)) throw bad("browser.control: the job is not an object");
  const { tool, args, session, wait_ms: wait, limit_ms: limit } = raw;
  if (typeof tool !== "string" || !(BROWSER_CONTROL_TOOLS as readonly string[]).includes(tool)) throw bad(`browser.control: "${String(tool).slice(0, 40)}" is not a browser tool`);
  if (!isRecord(args)) throw bad("browser.control: args must be an object");
  if (!isRecord(session) || typeof session.client !== "string" || session.client === "" || session.client.length > CLIENT_MAX
    || typeof session.name !== "string" || !SESSION_NAME_PATTERN.test(session.name)) throw bad("browser.control: session must name a client and a session name");
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) throw bad("browser.control: wait_ms must be a number of ms");
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) throw bad("browser.control: limit_ms must be a number of ms");
  return { tool: tool as ControlTool, args, session: { client: session.client, name: session.name }, wait_ms: wait, limit_ms: limit };
}

/** Every string of a value, redacted (keys and structure stay); the PC masks before it sends, the hub masks again. */
function redactDeep(core: Core, v: unknown): unknown {
  if (typeof v === "string") return core.redactor.redact(v);
  if (Array.isArray(v)) return v.map((x) => redactDeep(core, x));
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(core, x)]));
  return v;
}

/** The envelope a tool returned as the wire form: images beside it, every text masked. */
function wireOf(core: Core, env: Envelope): WireAnswer {
  const { _images: images, ...rest } = env;
  const out = redactDeep(core, rest) as Record<string, unknown>;
  if (Array.isArray(images) && images.length > 0) out.images = images;
  const taken = (env as { [PHASES_OF]?: unknown })[PHASES_OF];
  if (taken !== undefined) out.phases = taken;
  return parseWireEnvelope(out);
}

/** A `browser.site_fetch` job's args, checked. */
function parseSiteFetch(raw: unknown): SiteFetchJob {
  const no = (what: string): SonbalError => bad(`${SITE_FETCH}: ${what}`);
  if (!isRecord(raw)) throw no("the job is not an object");
  const strings = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every((x) => typeof x === "string");
  const { connector, site, login_check: check, logged_in: logged, templates, url, method, headers, body, max_bytes: max, login } = raw;
  for (const [k, v] of Object.entries({ connector, site, url, method })) if (typeof v !== "string" || v === "") throw no(`${k} must be a string`);
  if (!strings(templates) || !strings(headers)) throw no("templates and headers must map names to strings");
  if (body !== undefined && typeof body !== "string") throw no("body must be a string");
  if (check !== undefined && typeof check !== "string") throw no("login_check must be a string");
  if (logged !== undefined && !strings(logged)) throw no("logged_in must be { text } or { cookie }");
  if (typeof max !== "number" || !Number.isFinite(max) || max < 1) throw no("max_bytes must be a number");
  const loginOk = login === undefined || (isRecord(login) && typeof login.url === "string" && login.url !== ""
    && (login.click === undefined || (Array.isArray(login.click) && login.click.every((c) => typeof c === "string" && c !== "")))
    && (login.signed_out === undefined || (typeof login.signed_out === "string" && login.signed_out !== "")));
  if (!loginOk) throw no("login must be { url, click?: [text], signed_out?: text }");
  return {
    connector: connector as string, site: site as string, url: url as string, method: method as string, templates, headers, max_bytes: max,
    ...(body !== undefined ? { body } : {}), ...(check !== undefined ? { login_check: check } : {}), ...(logged !== undefined ? { logged_in: logged } : {}),
    ...(login !== undefined ? { login: login as { url: string; click?: string[]; signed_out?: string } } : {}),
  };
}

/** The `browser.control`, `browser.site_fetch` and `site.request` handlers of a PC (registered when it is attached). */
export function createBrowserJobHandlers(core: Core, toolset: Pick<Toolset, "run">, deps: BrowserJobDeps = {}): { "browser.control": JobHandler; "browser.site_fetch": JobHandler; "browser.user_step": JobHandler; "site.request": JobHandler } {
  // The entry page is this PC's admin page: the dedicated window refuses it (its pages are readable by browser control),
  // so it opens in the paired browser, else in the system's default browser, as `secret_request` does on a PC.
  const open: SiteEntryOpener = deps.open ?? (async (u) => {
    const route = await ownBrowserRoute(core, core.extension, u, { signal: AbortSignal.timeout(OPEN_ENTRY_MS) });
    if (route.to === "own") {
      await core.extension.request(route.conn, "open", { url: u.href }, { timeoutMs: OPEN_ENTRY_MS });
      return "extension";
    }
    if (deps.links === undefined || !await deps.links.open(u.href)) {
      throw new SonbalError("unreachable", "this PC could not open its browser for the sign-in page", { next_steps: [`Open ${BRAND.cli} on that PC and use \`${BRAND.cli} open\`.`] });
    }
    return "system";
  });
  // M9: the PC's own switch. The capability is not offered then, but a hub may still send the job (an older capability
  // list, a hub that does not check): it is refused here, whatever it asks.
  const controlAllowed = (): void => {
    if (!core.config.get().hub.browser_control) {
      throw new SonbalError("blocked_by_policy", "this PC does not let the hub's sessions drive its browser (hub.browser_control is false in its config.yaml)", {
        next_steps: ["Set hub.browser_control: true in that PC's config.yaml to allow it, or use another PC (browser_tabs use_node <name>)."],
      });
    }
  };
  return {
    async "browser.control"(raw) {
      controlAllowed();
      const job = parseControl(raw);
      const { session: _given, ...args } = job.args;
      // The hub's call is a local call on this PC (its vault, its policy), made on behalf of the hub's client.
      const session = new Session({
        id: `${HUB_KEY_PREFIX}${job.session.client}`, client: `${job.session.client} (from the hub)`, route: "local", via: "hub", capabilities: {},
      });
      const wait = Math.min(job.wait_ms, CONTROL_WAIT_MS);
      // M4: the call must start within CONTROL_WAIT_MS of the job's arrival, whatever holds it: the session's open (the
      // browser starting, an engine installing) and the line wait both count. The work then has its limit, so the answer
      // is back within the hub's deadline (limit + PC_JOB_GRACE_MS) with the grace's rest for the way back.
      const call = untracked(wait, job.limit_ms);
      // B3 M6: the session's masked values last until the answer is masked for the wire.
      const settle: (() => void)[] = [];
      try {
        const env = await toolset.run(job.tool, args, {
          session, requestId: `job_${randomBytes(6).toString("hex")}`, resent: false,
          browserKey: { client: `${HUB_KEY_PREFIX}${job.session.client}`, name: job.session.name },
          call, startBy: call.startedAt + CONTROL_WAIT_MS, settle,
        });
        return wireOf(core, env);
      } finally {
        settleCall(settle);
      }
    },

    // The hub's pipeline audits and renders the request; this PC only sends it from its tab (its own site sender).
    async [SITE_FETCH](raw) {
      controlAllowed();
      const job = parseSiteFetch(raw);
      if (core.siteSender === undefined) throw new SonbalError("no_browser", "this PC has no browser to send the request from");
      const req: SiteRequest = {
        connector: job.connector, site: job.site, templates: job.templates, url: job.url, method: job.method, headers: job.headers, maxBytes: job.max_bytes,
        session: { id: `${HUB_KEY_PREFIX}site`, client: "hub", route: "local", via: "hub", capabilities: {} },
        ...(job.body !== undefined ? { body: job.body } : {}), ...(job.login_check !== undefined ? { login_check: job.login_check } : {}),
        ...(job.logged_in !== undefined ? { logged_in: job.logged_in } : {}), ...(job.login !== undefined ? { login: job.login } : {}),
      };
      return await core.siteSender.send(req);
    },

    // The user's own hand, from the hub's /step page: no toolset, so nothing of it is audited here or answered to an AI.
    async [USER_STEP](raw) {
      controlAllowed();
      if (!isRecord(raw) || !isRecord(raw.session) || typeof raw.session.client !== "string" || typeof raw.session.name !== "string" || typeof raw.tab !== "number") throw bad(`${USER_STEP}: session and tab are needed`);
      return await userStep(core, { client: `${HUB_KEY_PREFIX}${raw.session.client}`, name: raw.session.name }, raw.tab, parseStepAction(raw.action));
    },

    async "site.request"(raw) {
      if (!isRecord(raw) || typeof raw.site !== "string") throw bad("site.request: the job must name a site");
      const fields = Array.isArray(raw.fields) && raw.fields.every((f) => typeof f === "string") ? raw.fields as string[] : undefined;
      const job: SiteRequestJob = { site: raw.site, ...(typeof raw.url === "string" ? { url: raw.url } : {}), ...(fields?.length ? { fields } : {}) };
      if (deps.links === undefined) throw new SonbalError("unreachable", `this PC cannot open a sign-in page for ${BRAND.product} now`);
      return await openSiteEntry(core, job.site, job.url, { links: deps.links, open, pc: deps.pcName ?? hostname() }, job.fields);
    },
  };
}
