// Requests sent from a tab of the user's own browser on a connector's site (design 2026-12-18-browser-session-requests).
// A connector declares `session: { site, login_check?, logged_in?, headers }`; its `via: session` tools (and code's
// ctx.siteFetch) send their HTTP request with fetch(..., {credentials: "include"}) inside a tab on that site, so the
// site's sign-in cookies, the tokens it keeps in its storage and its origin apply. Header templates
// ({{cookie:NAME}}, {{local:KEY[.path]}}, {{session:KEY[.path]}}) are filled inside the tab: the filled values never
// come back to the daemon, and the audit keeps header names only. This file holds what the core, the local browser
// sender (web/control/site-fetch.ts) and the hub's forwarder (server/site-forward.ts) share.
import { readBody, type SendResult } from "./http.js";
import { SonbalError, type SessionInfo } from "./types.js";

/** The `session` block of a connector definition. */
export interface SiteSessionDecl {
  /** The origin whose tab sends the requests (https://kbland.kr). */
  site: string;
  /** A path of the site to open first (and again when the sign-in check fails), e.g. a page that shows the user. */
  login_check?: string;
  /** How a signed-in tab is told: a text on the page, or a cookie the site sets (exactly one). */
  logged_in?: { text?: string; cookie?: string };
  /** Header name -> value, with templates filled inside the tab. */
  headers?: Record<string, string>;
  /** How Sonbal signs in when the tab is signed out (design 2026-12-19-session-auto-login). */
  login?: SiteLoginDecl;
  /** get and send go from the tab by default (from: "session" without asking). */
  default?: boolean;
}

/**
 * The sign-in steps: open `url` (a path of the site or a full address), press each `click` text in turn; no click: `url`
 * is a sign-in form. `signed_out` is a text that, in an answer's body, means the tab is signed out (for a site that
 * answers 200 with a "not signed in" body instead of 401).
 */
export interface SiteLoginDecl { url: string; click?: string[]; signed_out?: string }

/** A template of a session header: where its value is read in the tab. */
export const SITE_TEMPLATE = /\{\{\s*(cookie|local|session):([^{}\s]+)\s*\}\}/g;
/** Any `{{...}}` in a session header (each must be a SITE_TEMPLATE). */
const ANY_TEMPLATE = /\{\{[^{}]*\}\}/g;

/** What is wrong with a session header value's templates (empty when every one is cookie:, local: or session:). */
export function templateIssues(value: string): string[] {
  const bad: string[] = [];
  for (const m of value.matchAll(ANY_TEMPLATE)) {
    SITE_TEMPLATE.lastIndex = 0;
    const ok = SITE_TEMPLATE.exec(m[0]);
    if (ok === null || ok[0].length !== m[0].length) bad.push(m[0]);
  }
  SITE_TEMPLATE.lastIndex = 0;
  return bad.map((t) => `${t} is not a session template: use {{cookie:<name>}}, {{local:<key>[.path]}} or {{session:<key>[.path]}} (filled inside the site's tab)`);
}

/** One request a site tab sends, as the core hands it to a SiteSender. */
export interface SiteRequest {
  connector: string;
  site: string;
  login_check?: string;
  logged_in?: { text?: string; cookie?: string };
  /** The session headers, templates unfilled: the tab fills them. */
  templates: Record<string, string>;
  url: string;
  method: string;
  /** The request's own headers (no templates), sent beside the session's. */
  headers: Record<string, string>;
  body?: string;
  /** The most bytes of the answer's body that are taken (web.max_bytes). */
  maxBytes: number;
  /** The caller's MCP session (the hub picks the PC from it). */
  session: SessionInfo;
  /** Set when automatic sign-in is on: a signed-out tab signs in this way and the request is sent once more. */
  login?: SiteLoginDecl;
  signal?: AbortSignal;
}

/** The tab's answer: status, the headers the page could read, the body as base64. Never a filled header value. */
export interface SiteAnswer {
  status: number;
  headers: Record<string, string>;
  body_base64: string;
  final_url: string;
  elapsed_ms: number;
  /** The steps of an automatic sign-in done before the answer (for the audit note). */
  signed_in?: string[];
}

/** Sends a SiteRequest from a site tab. Throws a SonbalError: needs_user (not signed in), no_browser, unreachable... */
export interface SiteSender {
  send(req: SiteRequest): Promise<SiteAnswer>;
}

/** A tab's answer as the pipeline reads any upstream answer. */
export function sendResultOf(a: SiteAnswer): SendResult {
  const lower = new Map(Object.entries(a.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const headers = { get: (name: string): string | null => lower.get(name.toLowerCase()) ?? null };
  const bytes = new Uint8Array(Buffer.from(a.body_base64, "base64"));
  return { status: a.status, headers, body: readBody(bytes, headers), elapsedMs: a.elapsed_ms, finalUrl: a.final_url, bytes, redirects: [] };
}

/** Marks a needs_user error that says the tab is signed out (what automatic sign-in answers). */
const SIGNED_OUT = Symbol("signedOut");
export const isSignedOut = (e: unknown): boolean => e instanceof SonbalError && (e as unknown as Record<symbol, unknown>)[SIGNED_OUT] === true;

/** The answer when the site's tab is not signed in: what the user does, then the call again. */
export function needsSignIn(site: string, why: string, tried?: string[]): SonbalError {
  const e = new SonbalError("needs_user", `Not signed in to ${site} in Chrome (${why}); nothing was sent.`, {
    next_steps: [
      ...(tried !== undefined ? [`Sonbal tried to sign in by itself (${tried.join("; ")}) and the tab is still signed out.`] : []),
      `Ask the user to sign in to ${site} in their Chrome (the tab Sonbal opened there, or any tab of the site), then call again.`,
      "Steps only the user can do (a code, a CAPTCHA, a certificate or passkey) are theirs.",
    ],
  });
  Object.defineProperty(e, SIGNED_OUT, { value: true, enumerable: false });
  return e;
}

/** Header names of a request, for the audit (values never). */
export function headerNames(...sets: Array<Record<string, string> | undefined>): string[] {
  return [...new Set(sets.flatMap((s) => Object.keys(s ?? {}).map((k) => k.toLowerCase())))].sort();
}
