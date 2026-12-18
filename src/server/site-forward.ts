// A connector's site request on a hub (design 2026-12-18-browser-session-requests). The tab that sends it is in the user's
// browser, on a PC: the hub sends the request to the PC its session's browser calls go to (HubBrowsers, the session
// "default", picked as for browser_tabs), as a `browser.site_fetch` job with the header templates unfilled, and reads
// the PC's answer. The hub's own pipeline audits, masks and renders it. A session bound to the hub's own browser sends
// it there (`local`).
import type { Core } from "../core/index.js";
import type { SiteAnswer, SiteRequest, SiteSender } from "../core/site-request.js";
import { SonbalError } from "../core/types.js";
import { clientKey } from "../mcp/calls/tracker.js";
import { PC_JOB_GRACE_MS, SITE_FETCH, type SiteFetchJob } from "../node-link.js";
import { siteLimitMs } from "../web/control/site-fetch.js";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A PC's answer as the hub takes it: a SiteAnswer, or upstream_error. */
function answerOf(raw: unknown, pc: string): SiteAnswer {
  if (isRecord(raw) && typeof raw.status === "number" && typeof raw.body_base64 === "string" && isRecord(raw.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.headers)) if (typeof v === "string") headers[k] = v;
    return {
      status: raw.status, headers, body_base64: raw.body_base64,
      final_url: typeof raw.final_url === "string" ? raw.final_url : "", elapsed_ms: typeof raw.elapsed_ms === "number" ? raw.elapsed_ms : 0,
      ...(Array.isArray(raw.signed_in) && raw.signed_in.every((x) => typeof x === "string") ? { signed_in: raw.signed_in as string[] } : {}),
    };
  }
  throw new SonbalError("upstream_error", `${pc} answered the site request in a form this hub does not read (an older ${pc} version?)`, {
    next_steps: [`Update Sonbal on ${pc}, then call again.`],
  });
}

export class HubSiteSender implements SiteSender {
  constructor(private readonly core: Pick<Core, "hubBrowsers" | "nodeJobs">, private readonly local: SiteSender | undefined) {}

  async send(req: SiteRequest): Promise<SiteAnswer> {
    const browsers = this.core.hubBrowsers;
    const jobs = this.core.nodeJobs;
    if (browsers === undefined || jobs === undefined) return this.own(req);
    // The PC of this session's browser calls (bind picks one on first use and throws no_browser when there is none).
    const ref = browsers.bind({ client: clientKey(req.session), name: "default" }, req.session);
    if (ref.kind === "hub") return this.own(req);
    const job: SiteFetchJob = {
      connector: req.connector, site: req.site, templates: req.templates, url: req.url, method: req.method, headers: req.headers, max_bytes: req.maxBytes,
      ...(req.login_check !== undefined ? { login_check: req.login_check } : {}), ...(req.logged_in !== undefined ? { logged_in: req.logged_in } : {}),
      ...(req.body !== undefined ? { body: req.body } : {}), ...(req.login !== undefined ? { login: req.login } : {}),
    };
    return answerOf(await jobs.send(ref.nodeId, SITE_FETCH, job, siteLimitMs(req.login !== undefined) + PC_JOB_GRACE_MS), ref.name);
  }

  private own(req: SiteRequest): Promise<SiteAnswer> {
    if (this.local === undefined) throw new SonbalError("no_browser", "this hub has no browser to send the request from, and no PC is attached for it");
    return this.local.send(req);
  }
}
