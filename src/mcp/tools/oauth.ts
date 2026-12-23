// oauth_connect / oauth_disconnect: the user signs a connector in on the provider's own page (OAuth 2 authorization
// code, design 2026-12-15-connector-oauth); the tokens stay in the vault and never pass through the agent.
import { hasScreen } from "../../core/screen.js";
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { ACCOUNT_FIELD, DEFAULT_PROFILE, fail, PROFILE_PATTERN, sessionPc, unknownConnector, type AdminLinks } from "./common.js";

const OPEN_URL_JOB_DEADLINE_MS = 10_000;

function signInDef(core: Core, id: string) {
  const def = core.registry.get(id)?.def;
  return def;
}

export function oauthConnectTool(core: Core, links: AdminLinks): ToolSpec {
  return {
    name: "oauth_connect",
    description: "Sign a connector in with the user's own account on the provider's page (OAuth 2), for connectors that declare oauth2 "
      + "and for MCP servers that ask for a sign-in (describe shows oauth). Opens the sign-in on the user's computer, or returns the address for you to give them. "
      + "The tokens stay in the vault and are renewed by Sonbal; you never see them.",
    input: { connector: { type: "string", required: true, description: "Connector id." }, account: ACCOUNT_FIELD },
    readOnly: true,
    auditArgs: ["connector", "account"],
    async handler(a, t) {
      const id = String(a.connector);
      const def = signInDef(core, id);
      if (!def) return unknownConnector(id, core);
      if (!core.oauth.signsIn(id)) return fail(`${id} does not declare oauth2 (and is not an MCP server that signs in); its keys are entered with secret_request("${id}").`, "bad_request");
      const account = typeof a.account === "string" ? a.account : undefined;
      if (account !== undefined && !PROFILE_PATTERN.test(account)) return fail(`Invalid account name "${account}": use letters, digits, "_" and "-".`, "bad_request");
      if (!links.connectUrl) return fail("This daemon has no admin page to sign in on.", "bad_request");
      const missing = Object.entries(def.credentials ?? {}).filter(([f, c]) => c.required !== false && core.vault.resolveField(id, account, f) === undefined).map(([f]) => f);
      if (missing.length) {
        return fail(`${id} needs its app keys (${missing.join(", ")}) before the sign-in.`, "not_configured", { next_steps: [`secret_request("${id}")`, `then oauth_connect("${id}")`] });
      }
      const route = t.session.info.route;
      const at = route === "attached" ? t.session.info.hubBase : undefined;
      const url = links.connectUrl(id, account, at !== undefined ? { base: at } : {});
      let opened = false;
      if (route === "local") {
        try { opened = await links.open(links.connectUrl(id, account, { full: true })); } catch { opened = false; }
      } else if (core.nodeJobs !== undefined && (route === "attached" || route === "remote")) {
        const pc = route === "attached" ? sessionPc(core, t.session, "open_url") : core.nodeJobs.pick("open_url");
        if (pc !== undefined) {
          try {
            const on = pc.hub_url ?? at;
            await core.nodeJobs.send(pc.id, "open_url", { url: links.connectUrl(id, account, { full: true, ...(on !== undefined ? { base: on } : {}) }) }, OPEN_URL_JOB_DEADLINE_MS);
            opened = true;
          } catch (e) {
            core.log.info(`oauth_connect: opening the sign-in on PC "${pc.name}" failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (route === "remote" && hasScreen()) {
          try { opened = await links.open(links.connectUrl(id, account, { full: true })); } catch { opened = false; }
        }
      }
      const callback = core.oauth.callback?.();
      return {
        ok: true,
        data: { url, opened, ...(callback !== undefined ? { callback_url: callback } : {}), status: core.oauth.status(id, account ?? DEFAULT_PROFILE) },
        next_steps: [
          opened ? "The provider's sign-in is open on the user's computer; ask them to allow it there, then retry the request."
            : "Give the user this address to open; after they allow the sign-in, retry the request.",
          ...(callback !== undefined && def.kind !== "mcp" ? [`The provider's app must list ${callback} as its redirect (callback) URL; if the provider says the redirect URI does not match, the user registers it there.`] : []),
        ],
      };
    },
  };
}

export function oauthDisconnectTool(core: Core): ToolSpec {
  return {
    name: "oauth_disconnect",
    description: "Disconnect a connector's sign-in: the provider is asked to revoke the tokens (when it supports that) and Sonbal deletes them.",
    input: { connector: { type: "string", required: true, description: "Connector id." }, account: ACCOUNT_FIELD },
    readOnly: false,
    auditArgs: ["connector", "account"],
    async handler(a) {
      const id = String(a.connector);
      const def = signInDef(core, id);
      if (!def) return unknownConnector(id, core);
      if (!core.oauth.signsIn(id)) return fail(`${id} does not declare oauth2, so it has no sign-in.`, "bad_request");
      const account = typeof a.account === "string" ? a.account : DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(account)) return fail(`Invalid account name "${account}": use letters, digits, "_" and "-".`, "bad_request");
      const r = await core.oauth.disconnect(id, account);
      return { ok: true, data: { connector: id, account, ...r } };
    },
  };
}
