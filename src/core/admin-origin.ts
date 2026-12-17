// The daemon's own admin page and the requests Sonbal makes for an AI. Allowed by default (the user's choice, 2026-12-13);
// admin.block_requests: true refuses connector requests and web reads there (approvals, trade settings and its one-time
// links would otherwise be reachable by a request the user did not make). Browser control has its own browser.block_admin.
import { BRAND } from "../brand.js";
import { originOf } from "./effects.js";

export interface AdminPageRefusal { origin: string; error: string; next_steps: string[] }

/**
 * The refusal for `url` when it is on one of `selfOrigins` (this daemon's admin page), else undefined. `who` names
 * what was refused ("connectors", "the web reader").
 */
export function adminPageRefusal(selfOrigins: Set<string> | undefined, url: string, who: string, setting = "admin.block_requests"): AdminPageRefusal | undefined {
  if (selfOrigins === undefined || selfOrigins.size === 0) return undefined;
  const origin = originOf(url);
  if (!selfOrigins.has(origin)) return undefined;
  return {
    origin,
    error: `${origin} is this computer's ${BRAND.product} admin page; ${who} cannot send requests to it. Nothing was sent.`,
    next_steps: [`${setting} is on in config.yaml (set by the user). Trades are approved and trade settings changed in the admin page (\`${BRAND.cli} open\`).`],
  };
}

/** The admin page's origins that connectors and the web reader refuse: `selfOrigins` while admin.block_requests is on. */
export function requestBlockedOrigins(core: { selfOrigins?: Set<string>; config: { get(): { admin?: { block_requests?: boolean } } } }): Set<string> | undefined {
  return core.config.get().admin?.block_requests === true ? core.selfOrigins : undefined;
}

/** What the user is told when browser control may not open the admin page (browser.block_admin). */
export const ADMIN_BLOCKED_WHY = "the admin page is blocked for browser control (browser.block_admin)";

/**
 * The origins of this daemon's admin page that browser control may not open: `selfOrigins` while browser.block_admin is on,
 * none while it is off (decision 4, J9: the admin page opens). Read each time, so a change of the setting applies at once.
 */
export function blockedAdminOrigins(core: { selfOrigins?: Set<string>; config: { get(): { browser: { block_admin: boolean } } } }): Set<string> {
  return core.config.get().browser.block_admin && core.selfOrigins ? new Set(core.selfOrigins) : new Set();
}
