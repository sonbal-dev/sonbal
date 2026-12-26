// secret_set: stores a key the user already pasted into the chat. The value is never echoed, audited or logged.
import { hasScreen } from "../../core/screen.js";
import { AttachError, keysOnHub, storeKeysOnHub } from "../../attach/attach.js";
import type { Core } from "../../core/index.js";
import { fillAfterStore } from "../../core/key-expiry-fill.js";
import { credentialsOf, SITE_NAME_PATTERN, SITE_NS } from "../../core/site.js";
import { SonbalError } from "../../core/types.js";
import type { ToolSpec } from "../toolset.js";
import { ACCOUNT_FIELD, DEFAULT_PROFILE, fail, PROFILE_PATTERN, unknownConnector } from "./common.js";

export function secretSetTool(core: Core, hub = false): ToolSpec {
  return {
    name: "secret_set",
    description: "Store a key the user already pasted into the chat. Prefer secret_request, which keeps the value out of the conversation. "
      + "The answer never echoes the value.",
    input: {
      connector: { type: "string", required: true, description: "Connector id, or \"site\" for a site sign-in (name it in account; fields username, password, totp)." },
      field: { type: "string", required: true, description: "Credential field name, as in describe(connector).credentials." },
      value: { type: "string", required: true, description: "The key value." },
      account: ACCOUNT_FIELD,
    },
    readOnly: false,
    auditArgs: ["connector", "field", "account"],   // never value
    async handler(a, t) {
      if (core.config.get().policy.secret_set_tool === "off") {
        return fail("secret_set is switched off (policy.secret_set_tool: off).", "blocked_by_policy", {
          setting: "policy.secret_set_tool",
          next_steps: [
            `secret_request("${String(a.connector)}") opens the key entry page for the user instead.`,
            "To switch secret_set on again, set policy.secret_set_tool: on in config.yaml, unless the owner locked it on the admin page (Settings, Locks).",
          ],
        });
      }
      const id = String(a.connector), field = String(a.field);
      // Spaces and line breaks at either end are dropped, as the admin page does (a pasted key often carries them).
      const value = String(a.value).trim();
      if (id.startsWith(`${SITE_NS}:`)) {
        const name = id.slice(SITE_NS.length + 1);
        return fail(`A site sign-in is stored with connector "site" with account "${name}": secret_set("site", "${field}", value, account: "${name}").`, "bad_request");
      }
      const creds = credentialsOf(core, id);
      if (!creds) return unknownConnector(id, core);
      const declared = Object.keys(creds.credentials);
      const decl = Object.hasOwn(creds.credentials, field) ? creds.credentials[field] : undefined;
      if (!decl) {
        return fail(`${id} has no credential field "${field}". Fields: ${declared.join(", ") || "none"}.`, "bad_request", {
          next_steps: [`describe("${id}") lists the credential fields.`],
        });
      }
      if (id === SITE_NS) {
        // J16: a hub or an attached session would store into the hub's vault, from another device (secret_request refuses it too).
        const via = t.session.info.route;
        if ((hub && !hasScreen()) || via === "remote" || via === "attached") {
          return fail("site sign-ins are kept on the PC whose browser uses them (J16); call secret_set from a client on that PC", "bad_request");
        }
        // Where a password may be used is the user's decision, made on the key entry page.
        if (field === "origins") {
          return fail("origins are set by the user on the key entry page", "blocked_by_policy", {
            next_steps: [`secret_request("site:<name>", { url }) opens the key entry page with the origin filled in; the user confirms it there.`],
          });
        }
        if (typeof a.account !== "string") return fail("A site sign-in needs its name in account.", "bad_request");
        if (!SITE_NAME_PATTERN.test(a.account)) return fail(`Invalid site name "${a.account}": use letters, digits, "_" and "-".`, "bad_request");
      }
      const profile = typeof a.account === "string" ? a.account : DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(profile)) return fail(`Invalid account name "${profile}": use letters, digits, "_" and "-".`, "bad_request");
      if (value.length === 0) return fail("The value is empty.", "bad_request");
      // A secret value is masked from here on, whatever happens next; a non-secret field (an account number, a
      // region) stays readable, as with the admin page, the CLI and vault.registerAll.
      if (decl.secret !== false) core.redactor.register(value);
      // An attached PC keeps no connector keys of its own: they go to the hub's vault, sealed, or nowhere.
      if (!hub && id !== SITE_NS && keysOnHub(core)) {
        try {
          await storeKeysOnHub(core, id, profile, [[field, value]], []);
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          return fail(`Could not store the key on the hub, where this PC's keys are kept: ${why}. Nothing was stored.`, e instanceof AttachError && e.unreachable ? "unreachable" : "bad_request", {
            next_steps: ["Try again once the hub answers (sonbal hub status)."],
          });
        }
        return { ok: true, data: { stored: `${id}.${profile}.${field}`, on: "hub", value: "***" } };
      }
      try {
        await core.vault.set(id, profile, field, value, { source: "tool", secret: decl.secret !== false });
      } catch (e) {
        if (e instanceof SonbalError) return fail(e.message, e.cause, e.extra as Record<string, unknown>);
        core.log.error(`secret_set failed for ${id}.${profile}.${field}`);
        return fail(`Could not store the key for ${id}.${profile}.${field}.`, "plugin_error");
      }
      if (id !== SITE_NS) fillAfterStore(core, id, profile, [field]);
      return { ok: true, data: { stored: `${id}.${profile}.${field}`, value: "***", ...(id === SITE_NS ? {} : { usable: core.registry.usable(id) }) } };
    },
  };
}
