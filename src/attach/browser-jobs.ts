// What an attached PC does for the two browser jobs of its hub (B5, design 10.2): `browser.control` runs one browser tool
// call under a PC-side session keyed by the hub's (client, session), and answers with the whole masked envelope; and
// `site.request` opens this PC's own site entry page, so a hub session's sign-ins are stored on the PC that types them
// (J16). A hub job is a local call on this PC: its vault, guards and policy apply, and the PC's stricter policy wins.
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { BRAND } from "../brand.js";
import type { CallHandle } from "../core/calls.js";
import type { Core } from "../core/index.js";
import { SonbalError, type Envelope } from "../core/types.js";
import {
  BROWSER_CONTROL_TOOLS, CONTROL_WAIT_MS, parseWireEnvelope, type BrowserControlJob, type ControlTool, type SiteRequestJob, type WireAnswer,
} from "../node-link.js";
import { SESSION_NAME_PATTERN } from "../mcp/tools/browser/common.js";
import { ownBrowserRoute } from "../mcp/tools/browser-open.js";
import { Session } from "../mcp/session.js";
import { openSiteEntry, type SiteEntryOpener } from "../mcp/tools/secret-request.js";
import type { AdminLinks } from "../mcp/tools/common.js";
import { settleCall, type Toolset } from "../mcp/toolset.js";
import type { JobHandler } from "./handlers.js";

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
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A call handle for a call nobody tracks: it offers a line wait of `waitMs` and never answers `still_running` (the hub does). */
function untracked(waitMs: number, limitMs: number): CallHandle {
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
  return parseWireEnvelope(out);
}

/** The `browser.control` and `site.request` handlers of a PC (registered when it is attached). */
export function createBrowserJobHandlers(core: Core, toolset: Pick<Toolset, "run">, deps: BrowserJobDeps = {}): { "browser.control": JobHandler; "site.request": JobHandler } {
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
  return {
    async "browser.control"(raw) {
      // M9: the PC's own switch. The capability is not offered then, but a hub may still send the job (an older capability
      // list, a hub that does not check): it is refused here, whatever tool it names.
      if (!core.config.get().hub.browser_control) {
        throw new SonbalError("blocked_by_policy", "this PC does not let the hub's sessions drive its browser (hub.browser_control is false in its config.yaml)", {
          next_steps: ["Set hub.browser_control: true in that PC's config.yaml to allow it, or use another PC (browser_tabs use_node <name>)."],
        });
      }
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

    async "site.request"(raw) {
      if (!isRecord(raw) || typeof raw.site !== "string") throw bad("site.request: the job must name a site");
      const fields = Array.isArray(raw.fields) && raw.fields.every((f) => typeof f === "string") ? raw.fields as string[] : undefined;
      const job: SiteRequestJob = { site: raw.site, ...(typeof raw.url === "string" ? { url: raw.url } : {}), ...(fields?.length ? { fields } : {}) };
      if (deps.links === undefined) throw new SonbalError("unreachable", `this PC cannot open a sign-in page for ${BRAND.product} now`);
      return await openSiteEntry(core, job.site, job.url, { links: deps.links, open, pc: deps.pcName ?? hostname() }, job.fields);
    },
  };
}
