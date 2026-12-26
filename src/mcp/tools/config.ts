// config: read or change settings in config.yaml for sessions that cannot edit the file (claude.ai through the hub).
import { GROUPS } from "../../admin/allow.js";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { BRAND } from "../../brand.js";
import { parseDocument } from "yaml";
import { editConfigText } from "../../core/config.js";
import { LOCKABLE } from "../../core/locks.js";
import { lockedKey, shownConfig } from "../../filter/lock.js";
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";
import { writeDurable } from "../../core/durable.js";

/**
 * Sections a session must not change through this tool: `server` (who can reach the hub and obtain tokens: redirects,
 * LAN hosts, secret entry, public URL), `audit` (what is recorded and kept) and `hub` (which hub an attached PC follows
 * and sends its keys to, and whether it answers on its own while that hub is away) widen or weaken the trust boundary,
 * so a session cannot edit them. Trade approval and vault state are never in config.yaml; refused as defence in depth.
 * `get` still reads all of them.
 */
/** Never changed through this tool. Trade approval settings are edited on the admin page (Settings, Trade approvals). */
const ADMIN_ONLY = new Set(["server", "hub", "audit", "trades", "trade", "approvals", "vault", "secrets", "_internal"]);
const TRADE_KEYS = new Set(["trades", "trade", "approvals"]);
/**
 * Settings only the user sets, in config.yaml on this computer: web.browser.path names the program the daemon starts
 * (an AI that could set it, after saving a file with save_original, could run any program), and
 * web.browser.downloads_dir where the dedicated window's downloads land (a startup folder, say). web.browser.use and
 * web.browser.exclude decide whether pages are read in the user's own signed-in browser and which sites stay out of it
 * (an AI that could change them could route a read of a private site through that browser, or exempt a site from the
 * user's exclusion). web.block_rest_minutes decides whether a site that blocked this network is left alone for a while
 * (an AI that could turn it off could keep knocking and grow the block). browser.file_urls decides whether file: pages
 * may be opened in the browser, and browser.network_files those in network folders (an AI must not loosen a restriction the user set). browser.block_admin decides whether browser
 * control may open this daemon's admin page (approvals, trade settings: an AI must not open the way to them). browser.engines.agent_browser decides which
 * browser engine build runs (the pinned one, or the newest, whose hash is only recorded when first installed). browser.upload_dirs limits the folders
 * files may be uploaded from (an AI must not widen the user's limit). browser.cert_pass: strict keeps a certificate warning
 * whose HSTS check failed from being passed (an AI must not loosen it). browser.run.permissions: sandbox runs browser_run's
 * child under Node's permission model (files and processes; an AI must not lift it). browser.secrets.check_origin decides whether a site sign-in value is filled only on a listed origin (an AI must not change where a password may go). browser.sign_in decides on which sites a saved login may be used, and whether the user is asked (an AI must not give itself that). Refused by name, and
 * when a parent key (web, web.browser) would change them.
 */
export const USER_ONLY = [["web", "browser", "path"], ["web", "browser", "downloads_dir"], ["web", "browser", "use"], ["web", "browser", "exclude"], ["web", "block_rest_minutes"], ["browser", "file_urls"], ["browser", "network_files"], ["browser", "block_admin"], ["browser", "user_page"], ["admin", "block_requests"], ["browser", "engines", "agent_browser"], ["browser", "upload_dirs"], ["browser", "cert_pass"], ["browser", "run", "permissions"], ["browser", "secrets", "check_origin"], ["browser", "sign_in", "default"], ["browser", "sign_in", "allow"], ["browser", "sign_in", "ask"], ["browser", "sign_in", "never"]] as const;
/**
 * The value of a user-only key as written in the file text, read leniently (a file that fails validation elsewhere still
 * has its user-only values compared, so an edit through a parent key cannot wipe them).
 */
const userOnlyValue = (text: string, key: readonly string[]): string => {
  let cur: unknown = parseDocument(text).toJS();
  for (const k of key) cur = typeof cur === "object" && cur !== null ? (cur as Record<string, unknown>)[k] : undefined;
  return JSON.stringify(cur ?? null);
};
/** Whether the admin page's What an AI may do has the setting (a parent key: any of it). */
const onPage = (name: string): boolean => GROUPS.some((g) => g.items.some((i) => i.key === name || i.key.startsWith(`${name}.`)));
/** Settings read at start-up: a change is saved and takes effect after the daemon restarts. */
const RESTART_KEYS = ["admin.port"];
const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Splits a dotted key. Empty, prototype-polluting and numeric segments (array indexes) are refused; set whole lists instead. */
const dotted = (key: string): string[] | undefined => {
  const parts = key.split(".").map((p) => p.trim());
  return parts.every((p) => p !== "" && !UNSAFE_SEGMENTS.has(p) && !/^\d+$/.test(p)) ? parts : undefined;
};

export function configTool(core: Core): ToolSpec {
  return {
    name: "config",
    description: "Read or change config.yaml settings. get returns the effective value of a dotted key (e.g. audit.retention_days) "
      + "or, without key, the whole effective config. set writes one key into config.yaml (comments kept), checks the whole file first and "
      + "takes effect at once; value is JSON of the right type (number, boolean, string, list). "
      + "filters.rules: what the user does not want in the pages you read, or pressed in the browser, in their own words (help(\"filter\")); filters.locked true hides them, and only the user opens that lock. "
      + "server.*, audit.*, hub.* and trade approval settings are read-only here (get still reads them): server.* and audit.* are changed only in config.yaml on the hub, "
      + "hub.* only in config.yaml on the attached PC (hub.url with the attach and detach commands), "
      + "trade approval settings only on the admin page (Settings, Trade approvals), web.browser.path, web.browser.downloads_dir, web.browser.use, web.browser.exclude and web.block_rest_minutes only by the user in config.yaml, admin.block_requests, browser.file_urls, browser.network_files, browser.block_admin, browser.engines.agent_browser, browser.upload_dirs, browser.cert_pass, browser.run.permissions, browser.secrets.check_origin and browser.sign_in too. A key the owner locked on the admin page cannot be changed here; get lists them in locked.",
    input: {
      action: { type: "string", enum: ["get", "set"], required: true },
      key: { type: "string", description: "Dotted key such as policy.writes or tools.exposure. Required for set." },
      value: { type: ["string", "number", "boolean", "object", "array"], description: "New value for set." },
      remove: { type: "boolean", description: "set: remove the key (its default applies) instead of giving a value. The tool layer drops null arguments, so null cannot mean remove." },
    },
    readOnly: false,
    auditArgs: ["action", "key", "value", "remove"],
    async handler(a) {
      const key = typeof a.key === "string" ? a.key : undefined;
      const path = key === undefined ? [] : dotted(key);
      if (key !== undefined && path === undefined) return fail(`"${key}" is not a usable dotted key (for example policy.writes; empty, numeric and __proto__ segments are refused).`, "bad_request");
      if (a.action === "get") {
        let cur: unknown = shownConfig(core.config.get());
        for (const p of path!) {
          if (typeof cur === "string" && core.config.get().filters.locked && lockedKey(path!)) break;   // below the hidden rules
          if (typeof cur !== "object" || cur === null || !Object.hasOwn(cur, p)) {
            return fail(`No setting "${key}". get without key shows every setting.`, "bad_request");
          }
          cur = (cur as Record<string, unknown>)[p];
        }
        const prefix = path!.join(".");
        const locked = Object.keys(core.locks.get()).filter((k) => prefix === "" || k === prefix || k.startsWith(`${prefix}.`));
        return { ok: true, data: JSON.parse(core.redactor.redact(JSON.stringify(cur))), ...(locked.length ? { locked } : {}) };
      }
      if (key === undefined) return fail("set needs a key.", "bad_request");
      const remove = a.remove === true;
      if (remove === ("value" in a)) return fail("set needs either value or remove: true.", "bad_request");
      const top = path![0]!.toLowerCase();
      if (TRADE_KEYS.has(top)) {
        return fail(`${key} cannot be changed through this tool: trade approval settings are changed on the admin page (Settings, Trade approvals) only.`, "blocked_by_policy", {
          setting: "admin_page", next_steps: [`Ask the user to change it on the admin page (Settings, Trade approvals; ${BRAND.cli} open).`],
        });
      }
      const lockedKeys = Object.keys(core.locks.get());
      const joined = path!.join(".");
      let hit = lockedKeys.find((k) => k === joined || k.startsWith(`${joined}.`) || joined.startsWith(`${k}.`));
      // files.dirs decides where files.save may write: while files.save is locked, it is locked with it.
      if (hit === undefined && lockedKeys.includes("files.save") && (joined === "files.dirs" || joined.startsWith("files.dirs."))) hit = "files.save";
      if (hit !== undefined && Object.hasOwn(LOCKABLE, hit)) {
        return fail(`${hit} is locked on the admin page (the owner set it to "${LOCKABLE[hit]}"), so it cannot be changed through this tool.`, "blocked_by_policy", {
          setting: "admin_page", next_steps: [`Ask the user to unlock ${hit} on the admin page (${BRAND.cli} open) if it must change.`],
        });
      }
      if (core.config.get().filters.locked && lockedKey(path!)) {
        return fail("The user locked the context filter's rules: they are not shown, and not changed until the user opens the lock on the Filter page.", "blocked_by_policy", {
          setting: "admin_page", next_steps: [`Do not look for the rules another way. If they must change, ask the user to open the lock themselves (${BRAND.cli} open filter).`],
        });
      }
      if (top === "filters" && core.config.get().filters.edit === "owner") {
        return fail(`${key} cannot be changed through this tool: the owner keeps the context filter's settings to themselves (filters.edit: owner).`, "blocked_by_policy", {
          setting: "config.yaml", next_steps: ["Ask the user to change filters in config.yaml."],
        });
      }
      if (top === "hub") {
        return fail(`${key} cannot be changed through this tool (it decides which hub this PC follows and sends its keys to); change it in config.yaml on the attached PC.`, "blocked_by_policy", {
          setting: "config.yaml", next_steps: [`Ask the user to change it in config.yaml on the attached PC, or to run ${BRAND.cli} attach or ${BRAND.cli} detach there.`],
        });
      }
      if (ADMIN_ONLY.has(top)) {
        // The admin page shows server.* (its Apps and PCs page) but does not change them; nothing but the file does.
        return fail(`${key} cannot be changed through this tool (it decides who may connect, or what is audited); change it in config.yaml on the hub.`, "blocked_by_policy", {
          setting: "config.yaml", next_steps: ["Ask the user to change it in config.yaml on the hub (then restart the hub if the key is read at start)."],
        });
      }
      const lower = path!.map((p) => p.toLowerCase());
      const userOnly = (name: string): ReturnType<typeof fail> => fail(
        `${name} cannot be changed through this tool (it decides which program ${BRAND.product} starts, where the dedicated window's downloads go, or whether pages are read in the user's own browser and which sites are left out of it); the user sets it ${onPage(name) ? "on the settings page (Allowed) or " : ""}in config.yaml on the computer where ${BRAND.product} runs.`,
        "blocked_by_policy", { setting: "config.yaml", next_steps: [`Tell the user: set ${name} ${onPage(name) ? `on the settings page, Allowed (${BRAND.cli} open allow), or ` : ""}in config.yaml yourself (on the computer where ${BRAND.product} runs).`] },
      );
      const named = USER_ONLY.find((k) => k.length <= lower.length && k.every((s, i) => lower[i] === s));
      if (named) return userOnly(named.join("."));
      const file = core.paths.config;
      let text = "";
      try { text = readFileSync(file, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fail(`Cannot read config.yaml: ${(e as Error).message}`, "bad_request");
      }
      const r = editConfigText(text, path!, remove ? null : a.value);
      if ("errors" in r) {
        const msg = r.errors.map((e) => (e.line !== undefined ? `line ${e.line}: ${e.message}` : e.message)).join("; ");
        return fail(`config.yaml was not changed: ${msg}`, "bad_request", { errors: r.errors, next_steps: ["Fix the value and call config again; get shows the current settings."] });
      }
      const changed = USER_ONLY.find((k) => userOnlyValue(text, k) !== userOnlyValue(r.text, k));
      if (changed) return userOnly(changed.join("."));
      mkdirSync(dirname(file), { recursive: true });
      try {
        writeDurable(file, r.text);   // temp file, fsync, rename, folder fsync: a crash leaves the old or the new file
      } catch (e) {
        return fail(`Cannot write config.yaml: ${(e as Error).message}`, "bad_request");
      }
      core.config.reload();
      let value: unknown = r.config;
      for (const p of path!) value = (value as Record<string, unknown> | undefined)?.[p];
      const restart = RESTART_KEYS.some((k) => k === key || k.startsWith(`${key}.`) || key.startsWith(`${k}.`));
      return {
        ok: true,
        data: { key, value: JSON.parse(core.redactor.redact(JSON.stringify(value ?? null))), ...(remove ? { removed: true } : {}), ...(restart ? { restart_needed: true } : {}) },
        ...(restart ? { note: `${key} is read when the daemon starts; the change is saved and applies after the daemon restarts.` } : {}),
      };
    },
  };
}
