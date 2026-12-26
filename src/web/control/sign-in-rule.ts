// Who decides whether a saved login may be used on a site (design 2026-12-25-saved-logins, setting `browser.sign_in`):
// allow signs in without asking (the default), ask waits for the user's yes on the approvals page (one sign-in each, within
// 10 minutes), never refuses. A site in several lists follows the strictest one. No site is refused by the product itself.
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { isExcludedHost } from "../extension/wire.js";
import { registrableDomain } from "../login-hosts.js";

export type SignInRule = "allow" | "ask" | "never";
/** How long an approval waits, and how long a given one may be used. */
export const SIGN_IN_APPROVAL_MS = 600_000;

export function signInRule(core: Pick<Core, "config">, host: string): SignInRule {
  const s = core.config.get().browser.sign_in;
  for (const rule of ["never", "ask", "allow"] as const) if (isExcludedHost(host, s[rule])) return rule;
  return s.default;
}

/** What a browser tool adds to its answer on a page whose sign-in form Chrome filled: small models asked the user to sign in instead. */
export const SAVED_LOGIN_HINT = "this page asks to sign in, and the user's browser has their saved login for it: call browser_login (no url needed) to sign in, then go on; do not ask the user to sign in first";

/** The settings after "always" on a site's question: on the allow list, and off the ask list (which would win). */
export function alwaysFor(core: Pick<Core, "config">, site: string): { "browser.sign_in.allow": string[]; "browser.sign_in.ask": string[] } {
  const s = core.config.get().browser.sign_in;
  return { "browser.sign_in.allow": [...new Set([...s.allow, site])], "browser.sign_in.ask": s.ask.filter((h) => !isExcludedHost(h, [site])) };
}

/** Per daemon: the yeses not used yet (site -> until) and the questions still open (site -> approval id). A site is the registrable domain: www.example.com signs in on login.example.com. */
const state = new WeakMap<object, { yes: Map<string, number>; open: Map<string, string> }>();

/**
 * Throws unless the saved login may be used on `host` now. `session` names who asks in the approval. A yes is used up by
 * the sign-in it lets through: `peek` looks without using it (the check before a page is opened).
 */
export function checkSignIn(core: Pick<Core, "config" | "approvals" | "clock">, host: string, session: { client: string; route: "local" | "remote" | "admin" | "cli" | "attached" }, peek = false): void {
  const rule = signInRule(core, host);
  if (rule === "allow") return;
  if (rule === "never") {
    throw new SonbalError("blocked_by_policy", `the user does not let the saved login be used on ${host}`, {
      setting: "browser.sign_in", next_steps: [`Tell the user: they can sign in themselves in the browser, or change this on the settings page of the computer whose browser is used (${BRAND.cli} open allow, under Sign-in).`],
    });
  }
  const site = registrableDomain(host) || host;
  const st = state.get(core.approvals) ?? { yes: new Map<string, number>(), open: new Map<string, string>() };
  state.set(core.approvals, st);
  const until = st.yes.get(site);
  if (until !== undefined && until > core.clock.now()) { if (!peek) st.yes.delete(site); return; }
  st.yes.delete(site);
  let id = st.open.get(site);
  if (id === undefined || core.approvals.get(id)?.status !== "pending") {
    id = core.approvals.create({
      expires: core.clock.now() + SIGN_IN_APPROVAL_MS, connector: "browser", tool: "browser_login", session,
      description: { kind: "other", summary: `Sign in to ${site} with the saved login`, details: [{ name: "site", value: site }] },
      hash: `sign-in:${site}`,
    }, async () => {
      st.yes.set(site, core.clock.now() + SIGN_IN_APPROVAL_MS);
      return { ok: true, data: { approved: true, note: `The saved login may now be used once on ${site}, within 10 minutes.` } };
    }).id;
    st.open.set(site, id);
  }
  throw new SonbalError("needs_approval", `signing in to ${host} waits for the user's yes; nothing was filled in`, {
    setting: "browser.sign_in",
    next_steps: [`Tell the user: approve it on the approvals page of ${BRAND.product} on the computer whose browser is used (${BRAND.cli} open there). Once they say it is done, call the same tool again within 10 minutes; before that it only answers this.`],
  });
}
