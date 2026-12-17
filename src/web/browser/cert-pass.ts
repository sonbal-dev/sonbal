// Passing a certificate warning the daemon's own way (W6 rulings 1-2, B1 Tasks 17 and 20): the HSTS probe that refuses a
// host a person could not pass either, and `certificateAction`, the per-error decision of a tab of the dedicated window
// (browser control): only the passed host's passable errors go through. The reader (LocalRenderer) and browser control
// (the control tabs' WarningPasser, the dedicated window's backend) use them.
import { request as httpsRequest } from "node:https";
import { resolvesPrivate, unbracket } from "../../core/netaddr.js";
import { passableCert } from "../render-types.js";

/** How long the HSTS probe waits for the site's headers. */
export const HSTS_PROBE_MS = 5_000;
export const HSTS_REFUSAL = "the site uses HSTS and its certificate is not valid; Chrome does not allow passing this warning";
/** HSTS_REFUSAL's advice: calling again does not help, the certificate stays invalid. */
export const HSTS_ADVICE = "The site's certificate is not valid and it cannot be passed; open the address in your own browser to check it, or use another source.";
/** The hint of a pass whose probe could not tell (RB12: fail-open by default, and said so). */
export const HSTS_UNCHECKED_HINT = "could not check whether the site uses HSTS; the warning was passed";
/** Why a control tab's warning was not passed when the probe could not tell and browser.cert_pass is strict. */
export const HSTS_UNCHECKED_REFUSAL = "could not check whether the site uses HSTS, and browser.cert_pass is strict; the warning was not passed";

/**
 * The whole-TLD entries of Chromium's HSTS preload list (every name under them is HTTPS only, subdomains included):
 * the entries without a dot in net/http/transport_security_state_static.json of Chromium 158.0.8127.88, read
 * 2026-11-29 (52 entries, all force-https with include_subdomains). Chrome never lets a person pass a certificate
 * warning on such a host, so Sonbal does not either, without a probe. Update the list with the pinned Chrome.
 */
export const HSTS_PRELOADED_TLDS: readonly string[] = [
  ".android", ".app", ".bank", ".chrome", ".dev", ".foo", ".gle", ".gmail", ".google", ".hangout", ".here", ".insurance",
  ".meet", ".new", ".page", ".play", ".search", ".youtube", ".esq", ".fly", ".rsvp", ".eat", ".nexus", ".ing", ".meme",
  ".phd", ".prof", ".boo", ".dad", ".day", ".channel", ".hotmail", ".mov", ".zip", ".windows", ".skype", ".azure",
  ".office", ".bing", ".xbox", ".microsoft", ".amazon", ".audible", ".fire", ".imdb", ".kindle", ".prime", ".silk",
  ".zappos", ".xn--cckwcxetd", ".xn--jlq480n2rg", ".fujitsu",
];
const PRELOADED = new Set(HSTS_PRELOADED_TLDS.map((t) => t.slice(1)));

/** Whether a host name is under a TLD Chromium preloads as HSTS as a whole (the TLD itself included). */
export function preloadedHsts(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return PRELOADED.has(name.slice(name.lastIndexOf(".") + 1));
}

/** What the HSTS probe decided: `unchecked` when the probe could not tell (an error, a time-out, an abort). */
export interface HstsResult { hsts: boolean; unchecked?: true }

/** What the HSTS probe needs of its caller: the same guards as a direct read. */
export interface HstsDeps {
  /** Whether a host is this computer's or the LAN's (network.private_addresses). */
  isPrivateHost(host: string): Promise<boolean>;
  /** The admin page's refusal of `url` (truthy) when the address is this computer's Sonbal admin page. */
  adminError(url: string): unknown;
  /** The request asked for private addresses to be refused as well (a hub's read). */
  denyPrivate: boolean;
}

/**
 * Whether the site uses HSTS. A person cannot pass Chrome's warning on an HSTS host, so Sonbal does not pass it either.
 * A host under a preloaded TLD (HSTS_PRELOADED_TLDS) is HSTS without a request. Otherwise one unverified TLS request
 * for the same address, headers only, HSTS_PROBE_MS, no cookies, under the same guards as a direct read (admin page,
 * private addresses): it is HSTS when the site sends Strict-Transport-Security. The rest of the browser's preload list
 * is not checked here: a preloaded host that has not sent the header to this probe is passed.
 *
 * A probe that cannot tell (an error, a time-out, the caller's abort) is `unchecked`: by default it does not count as
 * HSTS (W6, RB12: fail-open, and the pass says so); with `strict` (browser.cert_pass: strict, control tabs) it does.
 */
export async function hstsHost(url: URL, deps: HstsDeps, signal?: AbortSignal, o: { strict?: boolean } = {}): Promise<HstsResult> {
  if (url.protocol !== "https:") return { hsts: false };
  const host = unbracket(url.hostname);
  if (preloadedHsts(host)) return { hsts: true };
  if (deps.adminError(url.href)) return { hsts: false };
  if (await deps.isPrivateHost(host) || (deps.denyPrivate && await resolvesPrivate(host, undefined, { onLookupFailure: "public" }))) return { hsts: false };
  const unchecked: HstsResult = { hsts: o.strict === true, unchecked: true };
  return await new Promise<HstsResult>((ok) => {
    let settled = false;
    const done = (v: HstsResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      ok(v);
    };
    const rq = httpsRequest(url, { method: "GET", rejectUnauthorized: false, headers: { "User-Agent": "Mozilla/5.0", Accept: "*/*" }, agent: false }, (res) => {
      const sts = res.headers["strict-transport-security"] !== undefined;
      res.destroy();
      done({ hsts: sts });
    });
    const timer = setTimeout(() => { done(unchecked); rq.destroy(); }, HSTS_PROBE_MS);
    timer.unref?.();
    const onAbort = (): void => { done(unchecked); rq.destroy(); };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    rq.on("error", () => done(unchecked));
    rq.end();
  });
}

/**
 * The decision about one certificate error of a tab whose errors the daemon decides (CDP Security.certificateError, with
 * Security.setOverrideCertificateErrors on): `continue` only when the request's host was passed in that tab
 * (`allowed`, lower case) and the error is a passable one (PASSABLE_CERT_ERRORS); `cancel` for anything else (another
 * host, an HSTS host never passed, an unpassable code). `code` is the error as Chrome's net error ("net::ERR_...").
 */
export function certificateAction(allowed: ReadonlySet<string>, requestUrl: string, errorType: string): { action: "continue" | "cancel"; code: string; host: string } {
  const code = errorType.startsWith("net::") ? errorType : `net::${errorType}`;
  let host = "";
  try { host = new URL(requestUrl).hostname.toLowerCase(); } catch { /* not an address: cancelled */ }
  const ok = host !== "" && allowed.has(host) && passableCert(code) !== undefined;
  return { action: ok ? "continue" : "cancel", code, host };
}
