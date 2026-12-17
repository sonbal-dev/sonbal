// What kind of Chrome warning page a tab shows (W6 rulings 1-2, design 5 6.2): one pure classifier for the extension's
// reads and the CDP gate's control tabs. It looks only at the net error code, the tab's title and the address. No Node or
// DOM dependency: the extension's browser bundle imports this file.
import { DANGER } from "./extension/wire.js";
import { PRIVACY_ERROR_TITLES, SAFE_BROWSING_TITLES } from "./render-types.js";

/** The net error of a main frame the browser itself blocked: HTTPS-First's warning, Safe Browsing's, another extension's rule, a policy. */
export const BLOCKED_BY_CLIENT = "net::ERR_BLOCKED_BY_CLIENT";
/** After a blocked navigation: how long the tab gets to show the warning page's own title (the title it had before is the address's). */
export const BLOCK_TITLE_WAIT_MS = 2_000;

/** The kinds of warning page. `safe_browsing` and `other` are final: nothing passes them, by any path. */
export type InterstitialType = "https_first" | "certificate" | "safe_browsing" | "other";

/** Whether a warning page of this kind is never passed (Safe Browsing's, and every one that is not named). */
export const isFinalWarning = (t: InterstitialType): boolean => t === "safe_browsing" || t === "other";

/**
 * Whether `title` is what a tab shows before a page's own title applies: nothing, the host name or the address. Chrome
 * leaves a leading "www." out of that title (www.example.com shows as example.com), so the forms without it count too.
 */
export function isDefaultTitle(title: string | undefined, urls: readonly (string | undefined)[]): boolean {
  const t = (title ?? "").trim().toLowerCase();
  if (t === "" || t === "about:blank") return true;
  for (const u of urls) {
    if (!u) continue;
    let parsed: URL;
    try { parsed = new URL(u); } catch { continue; }
    const bare = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`.toLowerCase();
    const forms = [parsed.hostname, parsed.host, u, bare, bare.replace(/\/$/, "")].map((d) => d.toLowerCase());
    for (const d of forms) if (t === d || t === d.replace(/^www\./, "")) return true;
  }
  return false;
}

/** Safe Browsing's warning page title (Korean and English UI). */
export const isSafeBrowsingTitle = (title: string | undefined): boolean => title !== undefined && SAFE_BROWSING_TITLES.includes(title.trim());
/** The certificate warning page's title (Korean and English UI). */
export const isPrivacyErrorTitle = (title: string | undefined): boolean => title !== undefined && PRIVACY_ERROR_TITLES.includes(title.trim());
/** A title only Chrome's own warning pages have. */
export const isWarningTitle = (title: string | undefined): boolean => isSafeBrowsingTitle(title) || isPrivacyErrorTitle(title);

/** A certificate error code of Chrome ("net::ERR_CERT_*", and a pinning failure), passable or not. */
export const isCertError = (code: string | undefined): boolean =>
  code !== undefined && (code.startsWith("net::ERR_CERT_") || code === "net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN");

/**
 * The net errors that mean a warning page (F2): ERR_BLOCKED_BY_CLIENT and the certificate errors. Every other one (a DNS
 * failure, ERR_ABORTED, a cancelled authentication) is an ordinary navigation failure.
 */
export const isWarningError = (code: string | undefined): boolean => code === BLOCKED_BY_CLIENT || isCertError(code);

/**
 * A main frame blocked with ERR_BLOCKED_BY_CLIENT, told apart by its title: Safe Browsing's titles; another title that is
 * not the address's own (`chrome`: the warning page of another language, another extension or a policy); the address's
 * own title on an http address (HTTPS-First's warning, which is the browser's dialog over an empty error page); the
 * address's own title on anything else (`rule`: another extension's rule or a browser policy).
 */
export function blockedPageKind(title: string | undefined, urls: readonly (string | undefined)[], url: string): "safe_browsing" | "chrome" | "https_first" | "rule" {
  if (isSafeBrowsingTitle(title)) return "safe_browsing";
  if (!isDefaultTitle(title, urls)) return "chrome";
  return /^http:/i.test(url) ? "https_first" : "rule";
}

/**
 * The kind of warning page from what the tab shows, W6's rules (never a regex over the error text: Safe Browsing's warning
 * is ERR_BLOCKED_BY_CLIENT, like HTTPS-First's):
 * - a Safe Browsing title, or the extension's DANGER answer (UI Automation saw its buttons): `safe_browsing`;
 * - a certificate error code, or the privacy error title: `certificate`;
 * - ERR_BLOCKED_BY_CLIENT on an http address whose title is the address's own: `https_first`;
 * - anything else: `other`.
 */
export function interstitialType(w: { error?: string; title?: string; url: string; urls: readonly (string | undefined)[]; why?: string }): InterstitialType {
  if (w.why === DANGER || isSafeBrowsingTitle(w.title)) return "safe_browsing";
  if (isCertError(w.error) || isPrivacyErrorTitle(w.title)) return "certificate";
  if (w.error === BLOCKED_BY_CLIENT && blockedPageKind(w.title, [w.url, ...w.urls], w.url) === "https_first") return "https_first";
  return "other";
}
