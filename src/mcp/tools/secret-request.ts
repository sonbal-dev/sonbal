// secret_request: the way to get keys without the agent ever seeing them: a local entry page the user fills in.
import { hasScreen } from "../../core/screen.js";
import { KEY_EXPIRES } from "../../core/key-expiry.js";
import type { Core } from "../../core/index.js";
import { SonbalError, type Envelope } from "../../core/types.js";
import { SITE_REQUEST, type SiteRequestJob } from "../../node-link.js";
import { errorEnvelope } from "../../server/browser-forward.js";
import type { BackendRef } from "../../server/browser-route.js";
import { credentialsOf, SITE_NAME_PATTERN, SITE_NS } from "../../core/site.js";
import type { ToolSpec } from "../toolset.js";
import { liveUseOf, SESSION_NAME_PATTERN, sessionKeyOf } from "./browser/common.js";
import { ACCOUNT_FIELD, fail, memberNeedingKeys, missingFields, PROFILE_PATTERN, sessionPc, unknownConnector, type AdminLinks } from "./common.js";

/** How long a PC has to open the entry page for a hub's `site.request` (its own opener waits up to 15 s). */
const SITE_REQUEST_DEADLINE_MS = 20_000;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** How long the PC has to open the entry page. */
const OPEN_URL_JOB_DEADLINE_MS = 10_000;

/** Where a site entry page was shown: the paired extension's browser, or this PC's system browser (never the dedicated window, which may not show the admin page). */
export type SiteEntryOpener = (url: URL) => Promise<"extension" | "system">;

/**
 * B5 `site.request`: this PC's own site entry request for `site:<site>`, opened in this PC's browser. It builds the same
 * full-session entry link a local secret_request opens (the origin of `url` prefilled), and writes nothing: the user
 * enters the sign-in on this PC, where its browser types it (J16). `deps.open` shows the page (the daemon's own route
 * by default), `deps.pc` is this PC's name for the answer.
 */
export async function openSiteEntry(
  core: Core, site: string, url: string | undefined,
  deps: { links: Pick<AdminLinks, "secretUrl">; open: SiteEntryOpener; pc: string },
  fields?: string[],
): Promise<{ opened_on: string; where: "extension" | "system" }> {
  if (!SITE_NAME_PATTERN.test(site)) throw new SonbalError("bad_request", `Invalid site name "${site}": use letters, digits, "_" and "-".`);
  const declared = Object.keys(credentialsOf(core, SITE_NS)?.credentials ?? {});
  const unknown = (fields ?? []).filter((f) => !declared.includes(f));
  if (unknown.length) throw new SonbalError("bad_request", `${SITE_NS} has no credential field ${unknown.join(", ")}. Fields: ${declared.join(", ")}.`);
  let prefill: Record<string, string> | undefined;
  if (url !== undefined) {
    let origin: string | undefined;
    try {
      const u = new URL(url);
      if (u.protocol === "https:" || u.protocol === "http:") origin = u.origin;
    } catch { /* handled below */ }
    if (origin === undefined) throw new SonbalError("bad_request", "url must be an http or https address.");
    prefill = { origins: origin };
  }
  const page = new URL(deps.links.secretUrl(SITE_NS, site, fields?.length ? fields : undefined, { full: true, ...(prefill !== undefined ? { prefill } : {}) }));
  const where = await deps.open(page);
  core.log.info(`site.request: the entry page for site "${site}" is open in this PC's browser (${where})`);
  return { opened_on: deps.pc, where };
}

/** The hub asks the PC its session is bound to to open its own entry page for `site:<name>`; the value stays on that PC (J16). */
async function requestOnPc(core: Core, site: string, origin: string | undefined, fields: string[] | undefined, ref: BackendRef & { kind: "node" }): Promise<Envelope> {
  try {
    const job: SiteRequestJob = { site, ...(origin !== undefined ? { url: origin } : {}), ...(fields?.length ? { fields } : {}) };
    const raw = await core.nodeJobs!.send(ref.nodeId, SITE_REQUEST, job, SITE_REQUEST_DEADLINE_MS);
    const where = isPlain(raw) && (raw.where === "extension" || raw.where === "system") ? raw.where : undefined;
    // The PC names itself by its own host name; the hub says the name it knows the PC by.
    return {
      ok: true, data: { opened: true, opened_on: ref.name, ...(where !== undefined ? { where } : {}) },
      next_steps: [`the entry page is open on ${ref.name}; the value stays on that PC. Ask the user to save the sign-in there, then retry the request.`],
    };
  } catch (e) {
    if (e instanceof SonbalError && e.cause === "unreachable" && e.message.startsWith("the PC did not answer")) {
      return errorEnvelope(new SonbalError("node_unavailable", `${e.message}; the entry page may be open on ${ref.name}`, {
        next_steps: [`turn the PC on (${ref.name}), then call secret_request again`, "`browser_tabs use_node <name>` uses another PC's browser instead."],
      }));
    }
    return errorEnvelope(e);
  }
}

export function secretRequestTool(core: Core, links: AdminLinks, hub = false): ToolSpec {
  return {
    name: "secret_request",
    description: "Ask the user to enter keys for a connector. On the user's own computer (or an attached PC) the entry page opens in their browser; "
      + "otherwise the address is returned for you to give them. The values never pass through you.",
    input: {
      connector: { type: "string", required: true, description: "Connector id, or site:<name> for a site sign-in (username, password, totp, origins)." },
      url: { type: "string", description: "For site:<name>: the sign-in page's address. Only its origin goes on the entry page, as the origin this sign-in is used on." },
      fields: { type: "array", items: { type: "string" }, description: "Credential fields to ask for (all declared fields by default)." },
      account: ACCOUNT_FIELD,
      session: { type: "string", description: "For site:<name> on a hub: the browser session the sign-in is for (as in the browser tools; default: this conversation's). The entry page opens on the PC that session's browser runs on." },
    },
    readOnly: true,
    auditArgs: ["connector", "fields", "account"],   // never url: its path and query may carry tokens
    async handler(a, t) {
      const requested = String(a.connector);
      const site = requested === SITE_NS || requested.startsWith(`${SITE_NS}:`);
      const id = site ? SITE_NS : requested;
      let siteName: string | undefined;
      let prefill: Record<string, string> | undefined;
      if (site) {
        siteName = requested.slice(SITE_NS.length + 1);
        if (!SITE_NAME_PATTERN.test(siteName)) return fail(`Invalid site name "${siteName}": use site:<name> with letters, digits, "_" and "-".`, "bad_request");
        if (typeof a.account === "string") return fail("A site sign-in is named in the connector (site:<name>); do not pass account.", "bad_request");
        const via = t.session.info.route;
        let origin: string | undefined;
        if (a.url !== undefined) {
          try {
            const u = new URL(String(a.url));
            if (u.protocol === "https:" || u.protocol === "http:") origin = u.origin;
          } catch { /* handled below */ }
          if (origin === undefined) return fail("url must be an http or https address.", "bad_request");
          prefill = { origins: origin };
        }
        if (core.hubBrowsers === undefined) {
          // J16: a site sign-in is kept on the PC whose browser uses it. An entry page opened for a hub or an attached
          // session would store into the hub's vault, from another device.
          if (hub || via === "remote" || via === "attached") {
            return fail("site sign-ins are kept on the PC whose browser uses them (J16); call secret_request from a client on that PC", "bad_request");
          }
        } else {
          // B5: a hub session's sign-in is stored on the PC its browser session is bound to (the PC types it); on the
          // hub's own browser it goes to the hub vault, as on a local daemon.
          // The same session key the browser tools use, so the page opens on the PC the sign-in will run on.
          if (a.session !== undefined && (typeof a.session !== "string" || !SESSION_NAME_PATTERN.test(a.session))) {
            return fail(`session must be 1 to 32 letters, digits, _ or - (got ${JSON.stringify(a.session)}).`, "bad_request");
          }
          const { key } = sessionKeyOf(t.session, a.session, t.meta, liveUseOf(core));
          let ref: BackendRef;
          try { ref = core.hubBrowsers.bound(key) ?? core.hubBrowsers.bind(key, t.session.info); } catch (e) { return errorEnvelope(e); }
          if (ref.kind === "node") {
            const fields = Array.isArray(a.fields) ? (a.fields as string[]) : undefined;
            const declared = Object.keys(credentialsOf(core, SITE_NS)?.credentials ?? {});
            const unknown = (fields ?? []).filter((f) => !declared.includes(f));
            if (unknown.length) return fail(`${SITE_NS} has no credential field ${unknown.join(", ")}. Fields: ${declared.join(", ")}.`, "bad_request");
            return await requestOnPc(core, siteName, origin, fields, ref);
          }
        }
      } else if (a.url !== undefined) {
        return fail("url applies to site sign-ins (connector site:<name>) only.", "bad_request");
      }
      const def = site ? undefined : core.registry.get(id)?.def;
      const creds = credentialsOf(core, id);
      if (!creds) return unknownConnector(id);
      if (def?.kind === "bundle") {
        const member = memberNeedingKeys(core, def);
        return fail(`${id} is a bundle of ${(def.members ?? []).join(", ")}; its keys belong to its members.`
          + (member !== undefined ? ` ${member} still needs keys.` : " None of them needs keys now."), "bad_request",
        member !== undefined ? { next_steps: [`secret_request("${member}")`] } : {});
      }
      const declared = Object.keys(creds.credentials);
      if (declared.length === 0) return fail(`${id} needs no keys.`, "bad_request");
      const fields = Array.isArray(a.fields) ? (a.fields as string[]) : undefined;
      const unknown = (fields ?? []).filter((f) => !declared.includes(f));
      if (unknown.length) return fail(`${id} has no credential field ${unknown.join(", ")}. Fields: ${declared.join(", ")}.`, "bad_request");
      const account = siteName ?? (typeof a.account === "string" ? a.account : undefined);
      if (account !== undefined && !PROFILE_PATTERN.test(account)) {
        return fail(`Invalid account name "${account}": use letters, digits, "_" and "-".`, "bad_request");
      }
      // Two links: the one handed back makes a keys-only session (whoever opens it can enter keys, not decide trades);
      // the one the daemon opens on this computer makes a full session and never leaves the daemon. An attached session's
      // links are on the hub address its PC uses (a PC on the LAN cannot open the hub's loopback or maybe its public one).
      const route = t.session.info.route;
      const at = route === "attached" ? t.session.info.hubBase : undefined;
      const more = prefill !== undefined ? { prefill } : {};
      const url = links.secretUrl(id, account, fields, { ...(at !== undefined ? { base: at } : {}), ...more });
      let opened = false;
      if (route === "local") {
        try { opened = await links.open(links.secretUrl(id, account, fields, { full: true, ...more })); } catch { opened = false; }
      } else if (core.nodeJobs !== undefined && (route === "attached" || route === "remote")) {
        // The owner's PC opens the page (an attached session's own PC; for a remote
        // app the one heard from last). The full link goes to that PC over the device link only, never into the answer.
        const pc = route === "attached" ? sessionPc(core, t.session, "open_url") : core.nodeJobs.pick("open_url");
        if (pc !== undefined) {
          try {
            const on = pc.hub_url ?? at;
            await core.nodeJobs.send(pc.id, "open_url", { url: links.secretUrl(id, account, fields, { full: true, ...more, ...(on !== undefined ? { base: on } : {}) }) }, OPEN_URL_JOB_DEADLINE_MS);
            opened = true;
          } catch (e) {
            core.log.info(`secret_request: opening the entry page on PC "${pc.name}" failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (route === "remote" && hasScreen()) {
          // No other PC: the hub is the user's PC.
          try { opened = await links.open(links.secretUrl(id, account, fields, { full: true, ...more })); } catch { opened = false; }
        }
      }
      return {
        ok: true,
        data: { url, opened, fields_missing: missingFields(core, id, account, fields ?? (site ? declared.filter((f) => creds.credentials[f]!.required !== false) : declared.filter((f) => f !== KEY_EXPIRES))) },
        next_steps: [opened
          ? "The entry page is open on the user's computer; ask them to save the keys there, then retry the request."
          : "Give the user this address to open on their computer; after they save the keys, retry the request."],
      };
    },
  };
}
