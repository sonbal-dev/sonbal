// A connector's site request on this computer (design 2026-12-18-browser-session-requests): the request runs as
// fetch(..., {credentials: "include"}) inside a tab of the connector's session site, in a browser session of its own
// (client SITE_CLIENT, name conn-<connector>) in the user's browser. The session's header templates are filled inside
// the tab from the page's cookie and storage (SITE_FETCH_FN); the tab gives back the status, the headers the page can
// read and the body, never a filled value. An empty template, or a failed sign-in check, is needs_user. The session
// ends after SITE_IDLE_MS without a request.
import { SITE_TEMPLATE, isSignedOut, needsSignIn, type SiteAnswer, type SiteRequest, type SiteSender } from "../../core/site-request.js";
import { originOf } from "../../core/effects.js";
import { SonbalError } from "../../core/types.js";
import { navigateTab, type NavigateOptions, type NavigateOutcome } from "./navigate.js";
import type { ToolSession, ToolSessions } from "./tool-session.js";
import { untilAborted } from "./types.js";
import { siteSignIn, type SiteLoginDeps } from "./site-login.js";

/** The client key of the connectors' site sessions: one per connector, shared by every caller of this daemon. */
export const SITE_CLIENT = "sonbal-connectors";
/** A site session not used for this long is ended (its tab closes). */
export const SITE_IDLE_MS = 10 * 60_000;
/** One request's whole limit: the tab's open, the sign-in check and the fetch. */
export const SITE_LIMIT_MS = 60_000;
/** The extra time a request may take when it may sign in first (the steps, a pop-up, a form). */
export const SITE_LOGIN_MS = 60_000;
/** A request's limit: SITE_LIMIT_MS, plus SITE_LOGIN_MS when it carries sign-in steps. */
export const siteLimitMs = (login: boolean): number => SITE_LIMIT_MS + (login ? SITE_LOGIN_MS : 0);

/** The browser session name of a connector's site tab (the session name rules: 1 to 32 of A-Z a-z 0-9 _ -). */
export const siteSessionName = (connector: string): string => `conn-${connector}`.slice(0, 32);

/** What the in-tab function takes. */
export interface InTabArgs {
  url: string; method: string; headers: Record<string, string>; body?: string; maxBytes: number;
  templates: Record<string, string>;
  /** logged_in.cookie: the tab counts as signed out without it. */
  loggedInCookie?: string;
  /** Only check that the sign-in values are there (after an automatic sign-in): nothing is fetched. */
  checkOnly?: boolean;
}
/** What the in-tab function gives back: never a filled header value. */
export type InTabResult =
  | { status: number; headers: Record<string, string>; body: string; url: string; ms: number }
  | { missing: string[] } | { signedOut: string } | { error: string } | { tooLarge: number } | { ready: true };

/**
 * The function run inside the site's tab (its source, evaluated as an expression). It fills the templates from
 * document.cookie, localStorage and sessionStorage (a `.path` reads into a JSON value), stops with `missing` when one is
 * empty, else fetches with the site's credentials and returns the answer with its body as base64.
 */
export const SITE_FETCH_FN = String.raw`async (a) => {
  const cookie = (name) => {
    for (const part of document.cookie.split(";")) {
      const i = part.indexOf("=");
      if ((i < 0 ? part : part.slice(0, i)).trim() !== name) continue;
      const v = i < 0 ? "" : part.slice(i + 1).trim();
      try { return decodeURIComponent(v); } catch { return v; }
    }
    return "";
  };
  const stored = (store, ref) => {
    const dot = ref.indexOf(".");
    let raw;
    try { raw = store.getItem(dot < 0 ? ref : ref.slice(0, dot)); } catch { return ""; }
    if (raw === null || raw === undefined) return "";
    if (dot < 0) return raw;
    let v;
    try { v = JSON.parse(raw); } catch { return ""; }
    for (const p of ref.slice(dot + 1).split(".")) {
      if (v === null || typeof v !== "object") return "";
      v = v[p];
    }
    return v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  };
  if (a.loggedInCookie && cookie(a.loggedInCookie) === "") return { signedOut: "the cookie " + a.loggedInCookie + " is not set" };
  const headers = { ...a.headers };
  const missing = [];
  for (const [name, template] of Object.entries(a.templates)) {
    headers[name] = template.replace(/\{\{\s*(cookie|local|session):([^{}\s]+)\s*\}\}/g, (_m, kind, ref) => {
      const v = kind === "cookie" ? cookie(ref) : stored(kind === "local" ? localStorage : sessionStorage, ref);
      if (v === "") missing.push(kind + ":" + ref);
      return v;
    });
  }
  if (missing.length > 0) return { missing };
  if (a.checkOnly) return { ready: true };
  const started = performance.now();
  let r;
  try {
    r = await fetch(a.url, { method: a.method, headers, body: a.body, credentials: "include", cache: "no-store" });
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
  const declared = Number(r.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > a.maxBytes) return { tooLarge: declared };
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > a.maxBytes) return { tooLarge: bytes.length };
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const out = {};
  r.headers.forEach((v, k) => { out[k] = v; });
  return { status: r.status, headers: out, body: btoa(bin), url: r.url, ms: Math.round(performance.now() - started) };
}`;

/** The templates of a request's session headers, checked again before they go into a page. */
function checkedTemplates(t: Record<string, string>): Record<string, string> {
  for (const v of Object.values(t)) {
    const rest = v.replace(SITE_TEMPLATE, "");
    SITE_TEMPLATE.lastIndex = 0;
    if (/\{\{|\}\}/.test(rest)) throw new SonbalError("bad_request", `a session header template is not cookie:, local: or session: (${v.slice(0, 60)}); nothing was sent`);
  }
  return t;
}

type Navigate = (ts: ToolSession, tab: number, url: string, o: NavigateOptions) => Promise<NavigateOutcome>;

export interface TabSiteSenderOptions {
  /** The browser tools' sessions (core.browserTools), read at each request; none: no_browser. */
  tools: () => ToolSessions | undefined;
  /** Opens an address in a tab and waits for its load (navigateTab). */
  navigate?: Navigate;
  idleMs?: number;
  /** What automatic sign-in needs (the core for signIn); none: a signed-out tab answers needs_user at once. */
  login?: () => Omit<SiteLoginDeps, "navigate"> | undefined;
}

/** Sends site requests from tabs of the user's browser on this computer (core.siteSender of a PC). */
export class TabSiteSender implements SiteSender {
  private readonly navigate: Navigate;
  private readonly idleMs: number;
  /** The tab each connector's session opened on its site (by session id). */
  private readonly tabs = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly o: TabSiteSenderOptions) {
    this.navigate = o.navigate ?? navigateTab;
    this.idleMs = o.idleMs ?? SITE_IDLE_MS;
  }

  async send(req: SiteRequest): Promise<SiteAnswer> {
    const tools = this.o.tools();
    if (tools === undefined) {
      throw new SonbalError("no_browser", `this daemon has no browser to send ${req.connector}'s request from a tab of ${req.site}; nothing was sent`, {
        next_steps: ["Turn on Chrome with the Sonbal extension on this PC (or use a client on a PC that has it), then call again."],
      });
    }
    const key = { client: SITE_CLIENT, name: siteSessionName(req.connector) };
    const ts = await tools.open(key);
    const id = ts.session.id;
    const site = originOf(req.site);
    const limitMs = siteLimitMs(req.login !== undefined);
    const outcome = await ts.queue.run(undefined, { label: `${req.connector}: request from ${site}`, onDialog: "dismiss", limitMs }, async (running) => {
      const deadline = ts.session.clock.now() + limitMs;
      const signal = req.signal !== undefined ? AbortSignal.any([running.signal, req.signal]) : running.signal;
      const open = async (tab: number): Promise<void> => {
        const r = await this.navigate(ts, tab, `${site}${req.login_check ?? "/"}`, { deadline, running });
        if (r.kind === "needs_user") throw new SonbalError("needs_user", `${site} shows a check in the browser that only you can pass; nothing was sent`, { next_steps: [r.next_step, "Then call again."] });
        if (r.kind !== "page") throw new SonbalError("unreachable", `${site}${req.login_check ?? "/"} did not open as a page (${r.kind}); nothing was sent`);
      };
      let tab = this.tabs.get(id);
      let fresh = false;
      if (tab === undefined || !ts.session.owns(tab)) {
        tab = (await ts.session.openTab("about:blank")).tabId;
        this.tabs.set(id, tab);
        await open(tab);
        fresh = true;
      }
      const at = tab;
      const attempt = async (): Promise<SiteAnswer> => {
        const text = req.logged_in?.text;
        if (text !== undefined && !(await pageShows(ts, at, text, signal, deadline))) {
          if (!fresh) await open(at);
          if (fresh || !(await pageShows(ts, at, text, signal, deadline))) throw needsSignIn(site, `the page does not show "${text}"`);
        }
        const a = await fetchInTab(ts, at, {
          url: req.url, method: req.method, headers: req.headers, maxBytes: req.maxBytes, templates: checkedTemplates(req.templates),
          ...(req.body !== undefined ? { body: req.body } : {}), ...(req.logged_in?.cookie !== undefined ? { loggedInCookie: req.logged_in.cookie } : {}),
        }, site, signal, deadline);
        if (a.status === 401 && req.login !== undefined) throw needsSignIn(site, "the site answered 401");
        const marker = req.login?.signed_out;
        if (marker !== undefined && a.status < 300 && Buffer.from(a.body_base64, "base64").toString("utf8").includes(marker)) {
          throw needsSignIn(site, `the answer says ${JSON.stringify(marker.slice(0, 60))}`);
        }
        return a;
      };
      try {
        return await attempt();
      } catch (e) {
        const deps = req.login !== undefined && isSignedOut(e) ? this.o.login?.() : undefined;
        if (deps === undefined || req.login === undefined) throw e;
        // Signed out and the connector says how to sign in: do it once, go back to the site's page and send again.
        const ready = async (): Promise<boolean | undefined> => {
          if (req.logged_in?.text !== undefined) return pageShows(ts, at, req.logged_in.text, signal, deadline);
          if (req.logged_in?.cookie === undefined && !Object.values(req.templates).some((t) => /\{\{/.test(t))) return undefined;
          return signedInNow(ts, at, req, signal, deadline);
        };
        const steps = await siteSignIn(ts, at, site, req.login, { running, signal, deadline, ready }, { ...deps, navigate: this.navigate });
        await open(at);
        fresh = false;
        try {
          return { ...(await attempt()), signed_in: steps };
        } catch (e2) {
          if (isSignedOut(e2)) throw needsSignIn(site, "still signed out after the automatic sign-in", steps);
          throw e2;
        }
      }
    });
    this.idle(id, ts);
    if (outcome.state !== "done") {
      throw new SonbalError("blocked_by_dialog", `a dialog on ${site} holds the tab; nothing more was done`, { next_steps: ["Close the dialog in Chrome, then call again."] });
    }
    return outcome.value;
  }

  /** (Re)starts the session's idle timer: it ends after idleMs without a request. */
  private idle(id: string, ts: ToolSession): void {
    clearTimeout(this.timers.get(id));
    const t = setTimeout(() => {
      this.timers.delete(id);
      this.tabs.delete(id);
      void ts.session.end().catch(() => undefined);
    }, this.idleMs);
    t.unref();
    this.timers.set(id, t);
  }
}

/** Whether the tab's page shows `text` (document.body.innerText). */
async function pageShows(ts: ToolSession, tab: number, text: string, signal: AbortSignal, deadline: number): Promise<boolean> {
  const left = Math.max(1, deadline - ts.session.clock.now());
  const r = await untilAborted(ts.session.command(tab, "Runtime.evaluate", {
    expression: `(document.body ? document.body.innerText : "").includes(${JSON.stringify(text)})`, returnByValue: true,
  }, { timeoutMs: left }), signal) as { result?: { value?: unknown } };
  return r.result?.value === true;
}

/** Whether the tab has the sign-in values the request needs now (SITE_FETCH_FN with checkOnly: nothing is fetched). */
async function signedInNow(ts: ToolSession, tab: number, req: SiteRequest, signal: AbortSignal, deadline: number): Promise<boolean> {
  const args: InTabArgs = { url: "", method: "GET", headers: {}, maxBytes: 0, templates: checkedTemplates(req.templates), checkOnly: true, ...(req.logged_in?.cookie !== undefined ? { loggedInCookie: req.logged_in.cookie } : {}) };
  const left = Math.max(1, deadline - ts.session.clock.now());
  const r = await untilAborted(ts.session.command(tab, "Runtime.evaluate", { expression: `(${SITE_FETCH_FN})(${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true }, { timeoutMs: left }), signal) as { result?: { value?: unknown } };
  const v = r.result?.value as { ready?: unknown } | undefined;
  return v?.ready === true;
}

/** Runs SITE_FETCH_FN in the tab and maps what it gave back. */
async function fetchInTab(ts: ToolSession, tab: number, args: InTabArgs, site: string, signal: AbortSignal, deadline: number): Promise<SiteAnswer> {
  const left = Math.max(1, deadline - ts.session.clock.now());
  const r = await untilAborted(ts.session.command(tab, "Runtime.evaluate", {
    expression: `(${SITE_FETCH_FN})(${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
  }, { timeoutMs: left }), signal) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
  if (r.exceptionDetails !== undefined) {
    const d = r.exceptionDetails;
    throw new SonbalError("upstream_error", `the request script failed in the ${site} tab: ${d.exception?.description ?? d.text ?? "unknown error"}`);
  }
  const v = (r.result?.value ?? {}) as Partial<Record<string, unknown>>;
  if (Array.isArray(v.missing)) throw needsSignIn(site, `${v.missing.map(String).join(", ")} ${v.missing.length === 1 ? "is" : "are"} empty`);
  if (typeof v.signedOut === "string") throw needsSignIn(site, v.signedOut);
  if (typeof v.error === "string") {
    throw new SonbalError("unreachable", `the browser could not send the request from the ${site} tab: ${v.error} (the server may have reset the connection, or the network is down)`, {
      next_steps: ["Check that you are signed in to the site in Chrome and that it opens, then call again."],
    });
  }
  if (typeof v.tooLarge === "number") {
    throw new SonbalError("bad_request", `the answer is larger than the limit (${+(args.maxBytes / 1048576).toFixed(2)} MB, web.max_bytes); ask for less (a smaller page size)`, { setting: "web.max_bytes" });
  }
  if (typeof v.status !== "number" || typeof v.body !== "string") throw new SonbalError("upstream_error", `the ${site} tab gave no answer`);
  const headers: Record<string, string> = {};
  if (v.headers !== null && typeof v.headers === "object") for (const [k, x] of Object.entries(v.headers)) if (typeof x === "string") headers[k] = x;
  return { status: v.status, headers, body_base64: v.body, final_url: typeof v.url === "string" && v.url !== "" ? v.url : args.url, elapsed_ms: typeof v.ms === "number" ? v.ms : 0 };
}
