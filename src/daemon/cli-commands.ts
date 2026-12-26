// The daemon side of CLI commands (route "cli" only). Everything that writes the vault or the connector folder runs
// here, so two processes never write the vault at once. Add a command by adding an entry to the table below.
// Key values arrive in the call's args over the token-protected pipe; nothing here returns, audits or logs one.
import { fillAfterStore, fillKeyExpiry } from "../core/key-expiry-fill.js";
import { checkPassphrase, makeBackup, openBackup, restoreBackup, vaultEntries } from "../core/vault-backup.js";
import { homedir } from "node:os";
import { keyIdOf, ManifestError, PLUGIN_ID_PATTERN } from "../plugins/manifest.js";
import { applyImport, planImport, readSources } from "../mcp-ext/import.js";
import { mcpSummary } from "../mcp-ext/summary.js";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { BRAND } from "../brand.js";
import { hasScreen } from "../core/screen.js";
import { attach, AttachError, attachBegin, attachedLink, checkedKey, hubCli, keysOnHub, type ConnectorsMode, type HubLink, type KeysMode } from "../attach/attach.js";
import { autostartRunner, type AutostartRunner } from "../attach/autostart.js";
import { remoteOff, remoteOn, remoteStatus } from "../server/remote.js";
import { detach } from "../attach/detach.js";
import type { HubStatus } from "../attach/status.js";
import type { ConnectorDef, CredentialDecl } from "../connectors/schema.js";
import { parseEnvFile, planEnvImport } from "../core/env-import.js";
import type { Core } from "../core/index.js";
import { moduleState, PLAYWRIGHT_CORE } from "../core/modules.js";
import { SonbalError } from "../core/types.js";
import { issueReport } from "../core/issues.js";
import { RESOLUTION_STATUSES, type AuditResolution } from "../core/audit.js";
import { readUserFile as readFile, UserFileError } from "../core/user-file.js";
import { ENV_SEAL_SLOT } from "../node-link.js";
import type { Session } from "../mcp/session.js";
import type { JobHub } from "../server/jobs.js";
import { PAIR_TTL_MS, type NodeStore } from "../server/nodes.js";
import { OwnerError, SETUP_CODE_TTL_MS, type OwnerAccount } from "../server/owner.js";
import { disconnect } from "../server/oauth/disconnect.js";
import { editPersonalToken, issuePersonalToken } from "../server/oauth/personal.js";
import { readDeny, readScope, type ScopeKnown, type TokenLimits } from "../server/oauth/scope.js";
import { clientLabel, type OAuthStore } from "../server/oauth/store.js";
import { seal, SealError, sealContext, type TransportKey } from "../server/transport-key.js";
import { credentialsOf, SITE_NS } from "../core/site.js";
import { DEFAULT_PROFILE, PROFILE_PATTERN, profilesOf, requestOf, type AdminLinks, type DaemonInfo } from "../mcp/tools/common.js";
import { BUILD, VERSION } from "../version.js";
import { findBrowser, type BrowserKind, type FoundBrowser } from "../web/browser/find.js";
import { DedicatedWindow, dedicatedSession } from "../web/browser/window.js";
import {
  dialogToken, extensionSource, extensionsPage, extensionView, installGuide, openExtensionsPage, sortedPending, syncExtension, waitForNewConnection,
} from "../web/extension/install.js";
import { AUTO_ACCEPT_MS } from "../web/extension/pairings.js";
import { BROWSER_NAMES } from "../web/extension/wire.js";
import { localFileTarget, openInOwnBrowser, openLocalFile, ownBrowserRoute, shownAddress } from "../mcp/tools/browser-open.js";
import { refuseAdminPage } from "../web/read.js";
import { BlockRests } from "../web/block-rest.js";
import { cdpStatus } from "../web/control/diagnose.js";
import { stamp } from "../core/time.js";
import type { CliCall, CliResult } from "./wire.js";
import { errorText, isRecord } from "../core/util.js";

/** A failure with something the user can do next; the CLI prints both. */
export class CliError extends Error {
  /** `extra`: fields the failure answer carries besides `next` (e.g. `restart: true` when the daemon must restart). */
  constructor(message: string, readonly next: string[] = [], readonly extra: Record<string, unknown> = {}) { super(message); }
}

export interface CliContext { core: Core; links: AdminLinks; session: Session; daemon?: DaemonInfo }
export type CliHandler = (args: Record<string, unknown>, ctx: CliContext) => Promise<unknown> | unknown;
export type CliCommandTable = Record<string, CliHandler>;

/** Largest env file `secret-import` reads. */
const IMPORT_MAX_BYTES = 1024 * 1024;
/** Most names an attached PC may ask about in one `secret-import-text` planning call. */
const IMPORT_MAX_NAMES = 10_000;

function text(a: Record<string, unknown>, key: string, required: true): string;
function text(a: Record<string, unknown>, key: string, required?: false): string | undefined;
function text(a: Record<string, unknown>, key: string, required = false): string | undefined {
  const v = a[key];
  if (typeof v === "string" && v !== "") return v;
  if (v !== undefined && typeof v !== "string") throw new CliError(`${key} must be a string.`);
  if (required) throw new CliError(`${key} is required.`);
  return undefined;
}

function profileOf(a: Record<string, unknown>): string {
  const p = text(a, "account") ?? DEFAULT_PROFILE;
  if (!PROFILE_PATTERN.test(p)) throw new CliError(`Invalid account name "${p}": use letters, digits, "_" and "-".`);
  return p;
}

function connectorOf(core: Core, id: string): ConnectorDef {
  const def = core.registry.get(id)?.def;
  if (!def) {
    const ids = core.registry.list().map((c) => c.def.id);
    throw new CliError(`No connector named "${id}". Connectors: ${ids.join(", ") || "none"}.`, [`${BRAND.cli} connector list`]);
  }
  return def;
}

/** The active definitions; a user definition replaces the built-in one of the same id. */
function activeDefs(core: Core): ConnectorDef[] {
  const byId = new Map<string, ConnectorDef>();
  for (const { def } of core.registry.allDefs()) byId.set(def.id, def);
  const off = new Set(core.config.get().connectors.disabled);
  return [...byId.values()].filter((d) => !off.has(d.id));
}

/** One admin audit record per vault or connector change (never a value). A failed audit write is logged, not thrown. */
async function audit(c: CliContext, tool: string, connector: string | undefined, note: string): Promise<void> {
  try {
    await c.core.audit.write({
      session: c.session.info.route === "attached"
        ? { client: c.session.info.client, id: c.session.info.id, route: "attached" }
        : { client: BRAND.cli, id: c.session.info.id, route: "cli" },
      tool, ...(connector ? { connector } : {}), effect: "admin", note,
    });
  } catch (e) {
    c.core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
  }
}

/** The file a user path names, read by the daemon (the CLI sends an absolute path). */
function readUserFile(path: string, what: string, maxBytes: number): string {
  try {
    return readFile(path, what, maxBytes);
  } catch (e) {
    if (e instanceof UserFileError) throw new CliError(e.message);
    throw e;
  }
}

/** The dedicated window opens on this computer: not for a call an attached PC relays (its own CLI opens its own). */
function onThisComputer(c: CliContext): void {
  if (c.session.info.route === "attached") {
    throw new CliError("The dedicated browser window opens on the computer that runs the command; this PC's own daemon opens it.", [`${BRAND.cli} browser open <url> (on that PC)`]);
  }
}

/** F16: the CLI's browser sessions are keyed like every other client's (`route|client`). */
const CLI_CLIENT = "cli|cli";

/** This daemon's browser control, or the CliError that says there is none. */
function controlOf(c: CliContext): NonNullable<Core["control"]> {
  const control = c.core.control;
  if (!control) throw new CliError(`This ${BRAND.product} runs no browser control (the CDP gate did not start).`);
  return control;
}

/** A connector id for a definition file: its `id:` line, else the file name (or the folder of connector.yaml). */
function idOfDefinition(path: string, body: string): string {
  try {
    const doc: unknown = parse(body);
    if (isRecord(doc) && typeof doc.id === "string") return doc.id;
  } catch { /* the parser reports it with a line number */ }
  const name = basename(path).replace(/\.ya?ml$/i, "");
  return name === "connector" ? basename(dirname(path)) : name;
}

function vaultError(e: unknown): never {
  if (e instanceof SonbalError) {
    throw new CliError(e.message, e.cause === "vault_locked" ? [`${BRAND.cli} doctor`] : []);
  }
  throw e;
}

/** The connector, credential field and profile a secret command names, or a CliError saying what is valid. */
function secretTarget(a: Record<string, unknown>, core: Core): { id: string; field: string; profile: string; decl: CredentialDecl } {
  const id = text(a, "connector", true), field = text(a, "field", true);
  const creds = id === SITE_NS ? credentialsOf(core, id)!.credentials : core.registry.get(id) ? connectorOf(core, id).credentials ?? {} : credentialsOf(core, id)?.credentials ?? connectorOf(core, id).credentials ?? {};
  const declared = Object.keys(creds);
  const decl = Object.hasOwn(creds, field) ? creds[field] : undefined;
  // A site sign-in is named by its account (`secret set site <name> <field>`); the CLI is the user's own, so it may set any field, origins included (a tool may not: secret_set refuses origins).
  if (id === SITE_NS && a.account === undefined) throw new CliError("A site sign-in needs its name: secret set site <name> <field>.");
  if (!decl) throw new CliError(`${id} has no credential field "${field}". Fields: ${declared.join(", ") || "none"}.`);
  return { id, field, profile: profileOf(a), decl };
}

/** Stores the keys an env file's entries name (secret-import, and secret-import-text from an attached PC). Values never leave. */
async function importEntries(c: CliContext, entries: Array<[string, string]>): Promise<{ stored: string[]; skipped: string[] }> {
  const plan = planEnvImport(activeDefs(c.core), entries);
  for (const s of plan.set) if (s.secret) c.core.redactor.register(s.value);
  const stored: string[] = [];
  let failure: unknown;
  try {
    for (const s of plan.set) {
      await c.core.vault.set(s.connector, s.profile, s.field, s.value, { source: "import", secret: s.secret });
      stored.push(`${s.connector}.${s.profile}.${s.field}`);
    }
  } catch (e) {
    failure = e;
  }
  if (stored.length || failure) await audit(c, "cli_secret_import", undefined, `imported ${stored.join(", ") || "nothing"}${failure ? `; failed: ${errorText(failure)}` : ""}`);
  if (failure) {
    const done = stored.length ? ` Already stored before the failure: ${stored.join(", ")}.` : "";
    if (failure instanceof SonbalError) throw new CliError(`${failure.message}${done}`, failure.cause === "vault_locked" ? [`${BRAND.cli} doctor`] : []);
    throw new CliError(`Import stopped: ${errorText(failure)}.${done}`);
  }
  return { stored, skipped: plan.skipped };
}

/** Adds (or replaces) a user connector from its definition text. */
async function addDefinition(c: CliContext, id: string, body: string): Promise<{ id: string; source: string; tools: string[]; warnings: string[] }> {
  const r = c.core.registry.add(id, body);
  if (!r.ok) {
    const where = (e: { line?: number; message: string }): string => (e.line !== undefined ? `line ${e.line}: ${e.message}` : e.message);
    throw new CliError(`Connector ${id} was not added: ${r.errors.map(where).join("; ")}`, ["Fix the file and run the command again."]);
  }
  await audit(c, "cli_connector_add", id, `added connector ${id}`);
  return { id, source: r.source, tools: r.tools, warnings: r.warnings };
}

function table(): CliCommandTable {
  return {
    status(_a, { core, daemon }) {
      const list = core.registry.list();
      return {
        daemon: {
          pid: daemon?.pid ?? process.pid, version: daemon?.version ?? VERSION, build: BUILD, node: process.version,
          uptime_s: Math.max(0, Math.round((core.clock.now() - (daemon?.started ?? core.started)) / 1000)),
          sessions: (daemon?.sessions() ?? []).map((s) => ({ client: s.info.client, route: s.info.route })),
        },
        ...(core.updates ? { updates: core.updates.info() } : {}),
        vault: { state: core.vault.state, protection: core.vault.protection, locked_reason: core.vault.lockedReason },
        config_errors: core.config.errors(),
        locks: core.locks.get(),
        connector_errors: core.registry.errors(),
        notices: core.notices.list(10),
        connectors: { usable: list.filter((c) => core.registry.usable(c.def.id)).length, total: list.length },
      };
    },

    /** Validates connector, field and account without a value, so the CLI can fail before asking for one. */
    "secret-check"(a, { core }) {
      const t = secretTarget(a, core);
      return { id: `${t.id}.${t.profile}.${t.field}` };
    },

    async "secret-set"(a, c) {
      const value = text(a, "value", true);
      const { id, field, profile, decl } = secretTarget(a, c.core);
      if (decl.secret !== false) c.core.redactor.register(value);   // masked from here on, as the vault does for secret fields
      try {
        await c.core.vault.set(id, profile, field, value, { source: "cli", secret: decl.secret !== false });
      } catch (e) { vaultError(e); }
      await audit(c, "cli_secret_set", id, `stored ${id}.${profile}.${field}`);
      if (id !== SITE_NS) fillAfterStore(c.core, id, profile, [field]);
      return { stored: `${id}.${profile}.${field}`, ...(id === SITE_NS ? {} : { usable: c.core.registry.usable(id) }) };
    },

    /** Asks the provider for the end date of a profile's keys and stores it as key_expires (connectors that can tell). */
    async "secret-expiry"(a, c) {
      const id = text(a, "connector", true), profile = profileOf(a);
      connectorOf(c.core, id);
      if (!c.core.registry.get(id)?.module?.keyExpiry) throw new CliError(`${id} cannot read its keys' end date from the provider; enter it with \`${BRAND.cli} secret set ${id} key_expires\`.`);
      const r = await fillKeyExpiry(c.core, id, profile);
      if (!r) throw new CliError(`The provider did not give an end date for ${id}.${profile}'s keys (are they registered and working?).`, [`${BRAND.cli} connector test ${id}`]);
      return { connector: id, profile, key_expires: r.date, stored: r.stored };
    },

    /**
     * A passphrase-encrypted file of every key (src/core/vault-backup.ts), returned as text for the CLI to write. Only
     * the vault's owner gets one: on a hub this is the hub's own CLI (a device token cannot run it, see
     * NODE_CLI_ALLOWED); an attached PC keeps its keys on the hub and is pointed at the hub's admin page.
     */
    async "secret-backup"(a, c) {
      if (keysOnHub(c.core)) throw new CliError(`This PC keeps its keys on the hub: make the backup on the hub's admin page (Settings, Key backup), or with "${BRAND.cli} secret backup" on the hub itself.`);
      const passphrase = checkPassphrase(a.passphrase);
      let entries: ReturnType<typeof vaultEntries>;
      try { entries = vaultEntries(c.core.vault); } catch (e) { vaultError(e); }
      const file = makeBackup(entries, passphrase, new Date(c.core.clock.now()).toISOString());
      await audit(c, "cli_secret_backup", undefined, `made a key backup of ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`);
      return { count: entries.length, file };
    },

    /** Stores the keys of a backup file's text; keys already here stay unless `replace`. */
    async "secret-restore"(a, c) {
      if (keysOnHub(c.core)) throw new CliError(`This PC keeps its keys on the hub: restore the backup on the hub's admin page (Settings, Key backup), or with "${BRAND.cli} secret restore" on the hub itself.`);
      const opened = openBackup(text(a, "file_text", true), checkPassphrase(a.passphrase));
      let r: Awaited<ReturnType<typeof restoreBackup>>;
      try { r = await restoreBackup(c.core.vault, opened.entries, a.replace === true, "import"); } catch (e) { vaultError(e); }
      await audit(c, "cli_secret_restore", undefined, `restored a key backup made ${opened.created_at || "(no date)"}: ${r.added} added, ${r.replaced} replaced, ${r.kept} kept`);
      return { ...r, created_at: opened.created_at };
    },

    "secret-list"(a, { core }) {
      const id = text(a, "connector");
      if (id !== undefined && id !== SITE_NS) connectorOf(core, id);
      return { secrets: core.vault.list(id), vault: { state: core.vault.state, locked_reason: core.vault.lockedReason } };
    },

    async "secret-delete"(a, c) {
      const id = text(a, "connector", true), field = text(a, "field"), profile = profileOf(a);
      let n: number;
      try { n = await c.core.vault.delete(id, profile, field); } catch (e) { vaultError(e); }
      if (n === 0) throw new CliError(`Nothing to delete for ${id}.${profile}${field ? `.${field}` : ""}.`, [`${BRAND.cli} secret list ${id}`]);
      await audit(c, "cli_secret_delete", id, `deleted ${n} entr${n === 1 ? "y" : "ies"} of ${id}.${profile}${field ? `.${field}` : ""}`);
      return { deleted: n };
    },

    async "secret-import"(a, c) {
      const path = text(a, "file", true);
      return importEntries(c, parseEnvFile(readUserFile(path, "secret import", IMPORT_MAX_BYTES)));
    },

    /** Counts registered secret values in a text (any encoded form). Returns the number only, never the text or a value. */
    "redaction-check"(a, { core }) {
      const v = a.text;
      if (typeof v !== "string") throw new CliError("text must be a string.");
      return { count: core.redactor.count(v) };
    },

    "admin-link"(a, { links, core }) {
      const id = text(a, "connector");
      // The CLI is the user's own: full sessions. With trades waiting, `open` lands on the To do page.
      if (id === undefined) return { url: core.approvals.pending().length > 0 ? links.approvalUrl() : links.adminUrl() };
      if (id === "allow" && links.allowUrl !== undefined) return { url: links.allowUrl() };
      connectorOf(core, id);
      const account = text(a, "account");
      return { url: links.secretUrl(id, account, undefined, { full: true }) };
    },

    "connector-list"(_a, { core }) {
      return {
        connectors: core.registry.list().map((c) => ({
          id: c.def.id, title: c.def.title, kind: c.def.kind, builtin: c.builtin, source: c.source,
          usable: core.registry.usable(c.def.id), profiles: profilesOf(core, c.def.id),
        })),
        disabled: core.config.get().connectors.disabled,
        errors: core.registry.errors(),
      };
    },

    async "connector-add"(a, c) {
      const path = text(a, "path", true);
      const body = readUserFile(path, "connector add", IMPORT_MAX_BYTES);
      return addDefinition(c, idOfDefinition(path, body), body);
    },

    /** connector-add with the definition's text instead of a path (an attached PC reads its file and sends this). */
    async "connector-add-def"(a, c) {
      const id = text(a, "id", true), body = text(a, "definition", true);
      if (Buffer.byteLength(body) > IMPORT_MAX_BYTES) throw new CliError(`The definition of ${id} is larger than ${IMPORT_MAX_BYTES} bytes.`);
      return addDefinition(c, id, body);
    },

    /**
     * Installs a plugin this build carries (the plugins folder next to dist, /app/plugins in the hub image) by its id: an
     * attached PC sends this to its hub, which has no folder of the PC's to read and runs no code the PC sends.
     */
    async "plugin-add-bundled"(a, c) {
      const id = text(a, "id", true);
      const dir = bundledPluginsDir();
      const available = dir ? readdirSync(dir).filter((n) => existsSync(join(dir, n, "plugin.yaml"))).sort() : [];
      if (!PLUGIN_ID_PATTERN.test(id) || !available.includes(id)) {
        throw new CliError(`${id} is not a bundled plugin${available.length ? ` (bundled: ${available.join(", ")})` : " (this build carries none)"}.`, [`${BRAND.cli} plugin add <folder> on the machine that should run it`]);
      }
      return table()["plugin-add"]!({ path: join(dir!, id), ...(a.replace === true ? { replace: true } : {}) }, c);
    },

    /** Installs a renderer plugin from a folder (design 3 section 8) on this daemon; a hub's are added inside its container. */
    async "plugin-add"(a, c) {
      const path = text(a, "path", true);
      const { core } = c;
      let r: ReturnType<typeof core.plugins.store.install>;
      try {
        // A plugin being replaced: its process ends first, so its folder can be replaced (the next read starts it again).
        const id = a.replace === true ? core.plugins.store.peekId(path) : undefined;
        if (id !== undefined) await core.plugins.stop(id);
        r = core.plugins.store.install(path, a.replace === true);
      } catch (e) {
        if (e instanceof ManifestError) throw new CliError(e.message, [`${BRAND.cli} plugin list`]);
        throw e;
      }
      const m = r.plugin.manifest;
      await audit(c, "cli_plugin_add", keyIdOf(m.id), `${r.replaced ? "replaced" : "installed"} renderer plugin ${m.id} from ${path}`);
      const confirm = core.config.get().policy.extensions === "confirm" && r.plugin.confirmed_at === undefined;
      const keys = Object.entries(m.keys).filter(([n, d]) => d.required !== false && core.vault.resolveField(keyIdOf(m.id), undefined, n) === undefined).map(([n]) => n);
      return {
        id: m.id, label: m.label, replaced: r.replaced, confirm_needed: confirm, keys_needed: keys,
        ...(core.config.get().hub.url ? { note: `this PC is attached to a hub, whose reads use the hub's plugins; a plugin the hub carries is installed there with ${BRAND.cli} plugin add <id> --bundled` } : {}),
      };
    },

    "mcp-list"(_a, c) {
      return { servers: mcpSummary(c.core) };
    },

    async "mcp-restart"(a, c) {
      const id = text(a, "id", true);
      const def = c.core.registry.get(id)?.def;
      if (def?.kind !== "mcp") throw new CliError(`${id} is not an external MCP server.`, [`${BRAND.cli} mcp list`]);
      await c.core.mcp.restart(id);
      await c.core.mcpCatalog.refresh(id).catch(() => undefined);
      await audit(c, "cli_mcp_restart", id, `restarted MCP server ${id}`);
      return { server: mcpSummary(c.core).find((x) => x.id === id) };
    },

    "mcp-logs"(a, c) {
      const id = text(a, "id", true);
      if (c.core.registry.get(id)?.def.kind !== "mcp") throw new CliError(`${id} is not an external MCP server.`, [`${BRAND.cli} mcp list`]);
      return { id, lines: c.core.mcp.logs(id) };
    },

    /** Imports MCP servers from other clients' settings on this computer (design 7 section 8); preview unless apply. */
    async "mcp-import"(a, c) {
      const { core } = c;
      if (core.nodeJobs !== undefined && !hasScreen()) throw new CliError("These settings live on a PC: run it on the PC that has these settings.", [`${BRAND.cli} mcp import on that PC`]);
      const list = (k: string): string[] | undefined => Array.isArray(a[k]) ? (a[k] as unknown[]).filter((x): x is string => typeof x === "string") : undefined;
      try {
        const from = list("from"), only = list("only"), secret = list("secret");
        const cands = readSources({ home: homedir(), ...(from ? { from } : {}), ...(typeof a.file === "string" ? { file: a.file } : {}) });
        const plan = planImport(cands, { existing: core.registry.list().map((x) => x.def.id), ...(only ? { only } : {}), ...(secret ? { forceSecret: secret } : {}) });
        if (a.apply !== true) return { plan };
        const results = await applyImport(plan, core);
        for (const r of results) if (r.ok || r.error !== undefined) await audit(c, "cli_mcp_import", r.id, `imported MCP server ${r.id}${r.ok ? "" : " (its tools did not load)"}`);
        return { plan, results };
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message);
        throw e;
      }
    },

    async "plugin-list"(_a, c) {
      const { plugins, broken } = c.core.plugins.store.scan();
      const confirm = c.core.config.get().policy.extensions === "confirm";
      return {
        plugins: plugins.map((p) => ({
          id: p.manifest.id, label: p.manifest.label, kind: p.manifest.kind, network: p.manifest.network, installed_at: p.installed_at,
          state: confirm && p.confirmed_at === undefined ? "waits for confirmation" : "on",
          keys: Object.entries(p.manifest.keys).map(([n, d]) => ({ name: n, required: d.required !== false, set: c.core.vault.resolveField(keyIdOf(p.manifest.id), undefined, n) !== undefined })),
        })),
        broken: broken.map((b) => ({ id: b.id, error: b.error })),
        order: c.core.config.get().web.renderers,
      };
    },

    async "plugin-remove"(a, c) {
      const id = text(a, "id", true);
      if (!PLUGIN_ID_PATTERN.test(id)) throw new CliError(`"${id}" is not a plugin id.`, [`${BRAND.cli} plugin list`]);
      await c.core.plugins.stop(id);
      if (!c.core.plugins.store.remove(id)) throw new CliError(`No plugin named "${id}" is installed.`, [`${BRAND.cli} plugin list`]);
      await audit(c, "cli_plugin_remove", keyIdOf(id), `removed renderer plugin ${id}`);
      return { message: `Removed plugin ${id}. Its keys stay in the vault (${BRAND.cli} secret delete ${keyIdOf(id)} removes them).` };
    },

    async "connector-remove"(a, c) {
      const id = text(a, "id", true);
      const r = c.core.registry.remove(id);
      if (!r.ok) throw new CliError(r.message, [`${BRAND.cli} connector list`]);
      await audit(c, "cli_connector_remove", id, `removed connector ${id}`);
      return { message: r.message };
    },

    /**
     * Like browser_open: the user's own browser when reads of the address go to it (a paired extension that is away is
     * waited for, as a read waits), else the dedicated window.
     */
    async "browser-open"(a, c) {
      onThisComputer(c);
      const url = text(a, "url", true);
      const { core } = c;
      try {
        // A file of this computer, such as a PDF (design 2026-12-20-show-pdf).
        const file = localFileTarget(url);
        if (file) {
          const env = openLocalFile(core, file);
          await audit(c, "cli_browser_open", undefined, `opened a local file in ${String((env.data as { browser?: unknown }).browser)}`);
          return env.data as Record<string, unknown>;
        }
        const u = shownAddress(url);
        refuseAdminPage(core, u.href, []);
        const route = await ownBrowserRoute(core, core.extension, u);
        if (route.to === "fail") throw new CliError(route.error, route.next_steps);
        if (route.to === "own") {
          const own = route.conn;
          const env = await openInOwnBrowser(core, core.extension, own, u);
          if (env.ok !== true) throw new CliError(String(env.error), Array.isArray(env.next_steps) ? env.next_steps.map(String) : []);
          await audit(c, "cli_browser_open", undefined, `opened ${u.href} in ${own.pairing.name} (the extension)`);
          return { opened: u.href, window: "your browser", browser: own.pairing.name };
        }
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message, e.extra.next_steps ?? []);
        throw e;
      }
      let r: { url: string; downloads: string };
      try {
        r = await DedicatedWindow.shared(c.core).open(url);
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message, e.extra.next_steps ?? []);
        throw e;
      }
      await audit(c, "cli_browser_open", undefined, `opened ${r.url} in the dedicated window`);
      return { opened: r.url, window: "dedicated", downloads: r.downloads };
    },

    "browser-status"(_a, c) {
      onThisComputer(c);
      const { core } = c;
      const configPath = core.config.get().web.browser.path;
      const found = findBrowser({ ...(configPath ? { configPath } : {}) });
      const running = dedicatedSession(core).running;
      const profile = core.paths.browserProfile;
      return {
        browser: found ? { path: found.path, kind: found.kind } : null,
        ...(configPath ? { config_path: configPath } : {}),
        profile: { path: profile, exists: existsSync(profile) },
        running: running ? (running.visible ? "visible" : "headless") : "no",
        module: { name: `${PLAYWRIGHT_CORE.name}@${PLAYWRIGHT_CORE.version}`, state: moduleState(core, PLAYWRIGHT_CORE), download_mb: PLAYWRIGHT_CORE.downloadMB },
        login_hosts: core.loginHosts.list(),
      };
    },

    /** The hosts that blocked this network (or an attached PC's) and rest: no request goes there until `until`. */
    "web-rests"(_a, c) {
      const tz = c.core.config.get().timezone;
      return { rests: BlockRests.of(c.core).list().map((r) => ({ host: r.host, network: r.network, until: stamp(r.until, tz).local, left_s: Math.ceil(r.leftMs / 1000), why: r.why })) };
    },

    /** Ends the rests on one host (every network), or every rest: the user's call when a site no longer blocks. */
    async "web-rests-clear"(a, c) {
      const host = text(a, "host");
      const cleared = await BlockRests.of(c.core).clear(host);
      await audit(c, "cli_web_rests_clear", undefined, host !== undefined ? `cleared ${cleared} block rest(s) on ${host}` : `cleared ${cleared} block rest(s)`);
      // A hub keeps copies of its PCs' rests; each PC holds its own, which only its own command clears.
      return { cleared, ...(host !== undefined ? { host: host.toLowerCase().replace(/\.+$/, "") } : {}), ...(c.core.nodeJobs !== undefined ? { hub: true } : {}) };
    },

    /** Closes the browser, deletes its profile (cookies, sign-ins) and forgets the signed-in sites. */
    async "browser-reset"(_a, c) {
      onThisComputer(c);
      const { core } = c;
      const profile = core.paths.browserProfile;
      const session = dedicatedSession(core);
      const wasRunning = session.running !== undefined;
      DedicatedWindow.shared(core).discard();
      // Nothing launches the browser again until the profile is gone (reads meanwhile wait).
      const existed = await session.closeFor(() => {
        const there = existsSync(profile);
        try {
          rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        } catch (e) {
          throw new CliError(`Could not delete the browser profile ${profile} (${errorText(e)}).`, ["Close any browser using it, then run the command again."]);
        }
        return there;
      });
      let cleared: number;
      try { cleared = await core.loginHosts.clear(); } catch (e) { vaultError(e); }
      core.webCache.clear();   // pages read while signed in
      await audit(c, "cli_browser_reset", undefined, `deleted the dedicated browser profile and ${cleared} signed-in site(s)`);
      return { closed: wasRunning, profile, profile_deleted: existed, login_hosts_cleared: cleared };
    },

    /**
     * J6: gives every pop-up permission browser control gave (the sites its sessions worked on, or every site) back to the
     * browser's own setting, in every browser it gave one in: a connected browser at once, any other when it next
     * connects. A setting the user made is not touched.
     */
    async "browser-popups-reset"(_a, c) {
      onThisComputer(c);
      const control = c.core.control;
      if (!control) throw new CliError(`This ${BRAND.product} runs no browser control (the CDP gate did not start), so it gave no pop-up permission.`);
      let r: Awaited<ReturnType<typeof control.sessions.resetPopups>>;
      try {
        r = await control.sessions.resetPopups();
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message, e.extra.next_steps ?? []);
        throw e;
      }
      await audit(c, "cli_browser_popups_reset", undefined, `cleared the pop-up permission for ${r.sites} site(s): ${r.now} browser(s) now, ${r.pending} when they next connect`);
      return { cleared: r.sites, browsers_now: r.now, browsers_pending: r.pending };
    },

    /** `browser status --cdp`: the CDP gate's state and the layered diagnosis of each browser session. */
    async "browser-cdp-status"(_a, c) {
      onThisComputer(c);
      // Tab addresses and errors can carry a registered secret: the result goes through the redactor like other diagnostics.
      return JSON.parse(c.core.redactor.redact(JSON.stringify(await cdpStatus(controlOf(c), c.core.clock.now())))) as unknown;
    },

    /**
     * `browser restart [--relay|--extension] [--force]`: closes the gate's clients, or reloads the extension. Refused while a
     * session's call runs, unless --force.
     */
    async "browser-restart"(a, c) {
      onThisComputer(c);
      const control = controlOf(c);
      const flag = (k: string): boolean => a[k] === true;
      let r: Awaited<ReturnType<typeof control.sessions.restart>>;
      try {
        r = await control.sessions.restart({ relay: flag("relay"), extension: flag("extension"), force: flag("force") });
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message, e.extra.next_steps ?? []);
        throw e;
      }
      await audit(c, "cli_browser_restart", undefined, `restarted ${[r.relay ? `the CDP gate's clients (${r.relay.clients} closed)` : "", r.extension ? `the browser extension (${r.extension.told} told, ${r.extension.reconnected} connected again)` : ""].filter(Boolean).join(" and ")}${flag("force") ? " (forced)" : ""}`);
      return { ...r, sessions: control.sessions.list().length };
    },

    /**
     * `browser cdp [--session <name>]`: the CDP address of the CLI's own browser session (opened when there is none), the one
     * an unmodified CDP client such as Playwright connects to. The address holds the session's secret. It is the answer of
     * this command to its local CLI and nothing else: the pipe to the CLI is token-protected and never passes through the
     * redactor (which masks the secret in everything an AI or a log would see); it is not logged, audited or written anywhere.
     */
    async "browser-cdp"(a, c) {
      onThisComputer(c);
      const control = controlOf(c);
      const name = text(a, "session") ?? "default";
      let s: Awaited<ReturnType<typeof control.sessions.open>>;
      try {
        s = await control.sessions.open({ client: CLI_CLIENT, name });
      } catch (e) {
        if (e instanceof SonbalError) throw new CliError(e.message, e.extra.next_steps ?? []);
        throw e;
      }
      await audit(c, "cli_browser_cdp", undefined, `gave the CDP address of the browser session "${name}" to the local CLI`);
      const notes = s.takeNotes();
      return { session: name, endpoint: control.gate.endpoint(s.secret).ws, http: control.gate.endpoint(s.secret).http, ...(notes.length ? { notes } : {}) };
    },

    /**
     * `browser events [--session <name>] [--since <seq>]`: the event log of the CLI's own browser session (design 5 6.6,
     * what B2's `browser_tabs events` gives an AI): what happened in its browser, redacted as the log keeps it. It opens no
     * session.
     */
    async "browser-cdp-events"(a, c) {
      onThisComputer(c);
      const control = controlOf(c);
      const name = text(a, "session") ?? "default";
      const since = a.since === undefined ? 0 : Number(a.since);
      if (!Number.isSafeInteger(since) || since < 0) throw new CliError("--since needs the seq of an event (a whole number, 0 for all).");
      const s = control.sessions.get({ client: CLI_CLIENT, name });
      if (!s) throw new CliError(`No browser session "${name}" is open for the command line.`, [`${BRAND.cli} browser cdp${name === "default" ? "" : ` --session ${name}`} opens it.`]);
      return { session: name, last: s.events.last, events: s.events.since(since) };
    },

    /** The issues report from this computer's audit records (a hub's include its PCs' uploaded records). */
    async issues(a, c) {
      const days = typeof a.days === "number" && a.days > 0 ? a.days : 7;
      const since = text(a, "since") ?? new Date(c.core.clock.now() - days * 86_400_000).toISOString();
      const until = new Date(c.core.clock.now()).toISOString();
      const connector = text(a, "connector");
      const rows = await c.core.audit.query({ since, until, limit: Number.MAX_SAFE_INTEGER, ...(connector ? { connector } : {}) });
      return { ...issueReport(rows, since, until), source: "this computer" };
    },
    /** Marks a feedback record, or the failure group of an example record, as handled: an audit record, never an edit. */
    async "issues-resolve"(a, c) {
      const of = text(a, "id", true);
      const status = text(a, "status") ?? "fixed";
      if (!(RESOLUTION_STATUSES as readonly string[]).includes(status)) throw new CliError(`--status is one of ${RESOLUTION_STATUSES.join(", ")}.`);
      const found = await c.core.audit.query({ limit: Number.MAX_SAFE_INTEGER, text: of });
      const target = found.find((r) => r.id === of);
      if (!target) throw new CliError(`No audit record with id ${of}; sonbal issues lists the ids.`);
      if (target.feedback === undefined && target.result?.ok !== false) throw new CliError(`${of} is neither feedback nor a failed call, so there is nothing to resolve.`);
      const note = text(a, "note");
      const resolution: AuditResolution = { of, status: status as AuditResolution["status"] };
      const id = await c.core.audit.write({
        session: c.session.info.route === "attached"
          ? { client: c.session.info.client, id: c.session.info.id, route: "attached" }
          : { client: BRAND.cli, id: c.session.info.id, route: "cli" },
        tool: "issues_resolve", effect: "admin", resolution,
        ...(target.connector !== undefined ? { connector: target.connector } : {}), ...(note ? { note } : {}),
      });
      return { resolved: of, status, audit_id: id, what: target.feedback !== undefined ? "feedback" : `failures of ${target.tool ?? "?"}${target.connector ? ` ${target.connector}` : ""}${target.result?.cause ? ` [${target.result.cause}]` : ""}` };
    },
    async "connector-test"(a, c) {
      const id = text(a, "id", true);
      const def = connectorOf(c.core, id);
      const usable = c.core.registry.usable(id);
      const h = def.health;
      if (def.kind === "bundle") {
        return { connector: id, usable, health: `A bundle has no health request; test its members (${(def.members ?? []).join(", ")}) instead.` };
      }
      if (!h) return { connector: id, usable, health: "This connector declares no health request; try one of its tools." };
      const env = await c.core.pipeline.call(
        requestOf({ connector: id, path: h.path, params: h.params, body: h.json, headers: h.headers, account: text(a, "account") ?? h.account }, h.method ?? "GET"),
        { tool: "cli_connector_test", session: { ...c.session.info, client: c.session.info.route === "attached" ? c.session.info.client : BRAND.cli }, mode: "get" },
      );
      return { connector: id, usable, ok: env.ok === true, ...(env.ok === true ? {} : { error: env.error, cause: env.cause }), ...(env.next_steps ? { next_steps: env.next_steps } : {}) };
    },
  };
}

/**
 * Hub (server mode) commands. `owner` is undefined outside server mode, where the command says how to turn it on.
 * The setup code goes back to the CLI only; the log and the audit record say a code was issued, never the code.
 * `remote` is the OAuth token store (absent while it could not open; `unavailable` is the classified reason why) and
 * the public base the hub runs with, for `server tokens`.
 */
export function serverCommands(
  owner: OwnerAccount | undefined, remote: { store?: OAuthStore; unavailable?: string; publicBase?: string; known?: ScopeKnown } = {},
  nodes: { store?: NodeStore; unavailable?: string; jobs?: JobHub; transportKey?: () => Promise<TransportKey> } = {},
): CliCommandTable {
  const nodesDown = (): CliError => new CliError(`Attached PCs are unavailable: ${nodes.unavailable ?? "the node store did not open"}. They work again once the vault opens and the daemon restarts.`, [`${BRAND.cli} doctor`, `${BRAND.cli} logs`]);
  const notHub = (): CliError => new CliError(`This ${BRAND.product} is not running in server mode, so it has no owner password or connected apps.`, [
    `${BRAND.cli} remote on <https address> turns it on.`,
  ]);
  /** The hub's transport key, to open values an attached PC sealed to it. */
  const transportKey = async (): Promise<TransportKey> => {
    if (!nodes.transportKey) throw new CliError("This hub cannot open sealed values right now (no transport key).");
    try { return await nodes.transportKey(); } catch (e) {
      throw new CliError(`The hub's transport key is unavailable (${errorText(e)}); sealed values open again once the vault opens.`, [`${BRAND.cli} doctor`]);
    }
  };
  /** Opens one sealed value for its slot; the refusal never holds the value or the ciphertext. */
  const unseal = (key: TransportKey, sealed: unknown, connector: string, field: string, what: string): string => {
    try { return key.open(sealed, sealContext(connector, field)); } catch (e) {
      if (e instanceof SealError) throw new CliError(`The sealed value of ${what} was refused: ${e.message}.`, [`On the PC: ${BRAND.cli} attach <hub address> pins the hub's current key again.`]);
      throw e;
    }
  };
  return {
    /**
     * Stores one key an attached PC sent sealed to this hub's transport key (bound to its connector and field). With
     * `if_absent`, a key the hub already has is left as it is and reported as `exists` (key migration's clash rule).
     */
    async "secret-set-sealed"(a, c) {
      if (!owner) throw notHub();
      const { id, field, profile, decl } = secretTarget(a, c.core);
      const slot = `${id}.${profile}.${field}`;
      const value = unseal(await transportKey(), a.sealed, id, field, slot);
      if (a.if_absent === true && c.core.vault.list(id).some((e) => e.profile === profile && e.field === field)) return { stored: slot, exists: true };
      if (decl.secret !== false) c.core.redactor.register(value);
      try {
        await c.core.vault.set(id, profile, field, value, { source: "cli", secret: decl.secret !== false });
      } catch (e) { vaultError(e); }
      await audit(c, "cli_secret_set", id, `stored ${slot} (sent sealed)`);
      fillAfterStore(c.core, id, profile, [field]);
      return { stored: slot, usable: c.core.registry.usable(id) };
    },

    /**
     * secret-import with the env file's entries instead of a path, in two calls from an attached PC:
     *   - `{names}` (no values): which names this hub would store (by its own definitions) -> `{accepted}`;
     *   - `{entries: [{name, value}]}`: the accepted ones, each value sealed for its NAME (sealContext(ENV_SEAL_SLOT, NAME)).
     * So a value no connector field takes (another program's password) never leaves the PC. Nothing is stored unless
     * every value opens.
     */
    async "secret-import-text"(a, c) {
      if (!owner) throw notHub();
      if (a.entries === undefined && Array.isArray(a.names)) {
        if (a.names.length > IMPORT_MAX_NAMES || !a.names.every((n) => typeof n === "string" && n !== "" && !/[\r\n]/.test(n))) {
          throw new CliError(`names must be a list of at most ${IMPORT_MAX_NAMES} names.`);
        }
        const names = a.names as string[];
        // Values do not decide which names map to a field (only empty ones are skipped, and the PC sends no empty one).
        const plan = planEnvImport(activeDefs(c.core), names.map((n) => [n, "x"]));
        const skipped = new Set(plan.skipped);
        return { accepted: names.filter((n) => !skipped.has(n)) };
      }
      if (!Array.isArray(a.entries)) throw new CliError("entries must be a list of {name, value}.");
      const key = await transportKey();
      const entries: Array<[string, string]> = [];
      for (const e of a.entries) {
        if (!isRecord(e) || typeof e.name !== "string" || e.name === "" || /[\r\n]/.test(e.name)) throw new CliError("entries must be a list of {name, value}.");
        entries.push([e.name, unseal(key, e.value, ENV_SEAL_SLOT, e.name, e.name)]);
      }
      return importEntries(c, entries);
    },

    /** The hub's config.yaml text, so an attaching PC can list the settings that differ (the same text the settings copy carries). */
    "server-config-text"(_a, c) {
      if (!owner) throw notHub();
      let text = "";
      try { text = readFileSync(c.core.paths.config, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new CliError(`Cannot read the hub's config.yaml: ${errorText(e)}`);
      }
      return { text };
    },

    async "server-setup-needed"() {
      if (!owner) throw notHub();
      return { needed: !owner.hasPassword() };
    },

    async "server-setup-code"(_a, c) {
      if (!owner) throw notHub();
      const replaces = owner.hasPassword();
      const code = owner.newSetupCode();
      c.core.log.info(`a new setup code was issued from the CLI${replaces ? " (using it replaces the owner password)" : ""}`);
      await audit(c, "cli_server_setup_code", undefined, `issued a setup code (single use, valid ${SETUP_CODE_TTL_MS / 60_000} minutes; sign-in lock cleared)${replaces ? "; using it replaces the owner password" : ""}`);
      return { code, expires_in_s: SETUP_CODE_TTL_MS / 1000, replaces_password: replaces };
    },

    /**
     * Sets the owner password from the hub itself, over this token-protected pipe (never HTTP). Works while sign-in is
     * locked, clears the lock and ends every admin session. The value is masked from here on and never returned.
     */
    async "server-set-password"(a, c) {
      if (!owner) throw notHub();
      const password = text(a, "password", true);
      c.core.redactor.register(password);
      const replaced = owner.hasPassword();
      try {
        await owner.replacePassword(password);
      } catch (e) {
        if (e instanceof OwnerError) throw new CliError(e.message);
        throw e;
      }
      await audit(c, "cli_server_set_password", undefined, `owner password ${replaced ? "replaced" : "set"} from the CLI; sign-in lock cleared; every admin session ended`);
      return { set: true, replaced };
    },

    /** A pairing code for a PC to attach with (8 characters, single use, valid 10 minutes; a new one replaces the old). */
    async "server-pair-code"(_a, c) {
      if (!owner) throw notHub();
      if (!nodes.store) throw nodesDown();
      const { code } = nodes.store.pairCode();
      c.core.log.info("a PC pairing code was issued");
      await audit(c, "cli_server_pair_code", undefined, `issued a PC pairing code (single use, valid ${PAIR_TTL_MS / 60_000} minutes)`);
      return { code, expires_in_s: PAIR_TTL_MS / 1000 };
    },

    /** Attached PCs (no token or hash), or with `revoke` (a node id) one ended: its token stops working and its stream closes. */
    async "server-nodes"(a, c) {
      if (!owner) throw notHub();
      if (!nodes.store) throw nodesDown();
      const id = text(a, "revoke");
      if (id !== undefined) {
        const n = nodes.store.list().find((x) => x.id === id);
        if (!n || !nodes.store.revoke(id)) throw new CliError(`No attached PC has the id "${id}".`, [`${BRAND.cli} server nodes`]);
        nodes.jobs?.drop(id);
        c.core.log.info(`PC "${n.name}" (node ${id}) was detached from the hub`);
        await audit(c, "cli_server_node_revoke", undefined, `revoked attached PC "${n.name}" (node ${id}); its token no longer works`);
        return { revoked: { id, name: n.name } };
      }
      const iso = (ms: number): string => new Date(ms).toISOString();
      return {
        nodes: nodes.store.list().map((n) => ({
          id: n.id, name: n.name, version: n.version, capabilities: n.capabilities, paired: iso(n.paired_at),
          ...(n.last_seen === undefined ? {} : { last_seen: iso(n.last_seen) }), connected: nodes.jobs?.connected(n.id) ?? false,
        })),
      };
    },

    /**
     * Connected apps (grants, no token or hash material), or with `revoke` (a grant id) or `all` the ones ended. Each
     * revocation writes an oauth_revoke audit record; the app's next request on /mcp gets 401.
     */
    async "server-tokens"(a, c) {
      if (!owner) throw notHub();
      const id = text(a, "revoke");
      const all = a.all === true;
      const name = text(a, "new");
      const editId = text(a, "edit");
      if ([id !== undefined, all, name !== undefined, editId !== undefined].filter(Boolean).length > 1) throw new CliError("Give one of --new <name>, --edit <grant>, --revoke <grant> or --revoke-all.");
      const store = remote.store;
      if (!store) {
        throw new CliError(`Sign-in for apps is unavailable: ${remote.unavailable ?? "the token store did not open"}. It works again once the vault opens and the daemon restarts.`, [`${BRAND.cli} doctor`, `${BRAND.cli} logs`]);
      }
      const iso = (ms: number): string => new Date(ms).toISOString();
      // A scope (design 2026-12-20-token-scope): allow "" removes it; rules are checked against this hub's tools.
      let limits: TokenLimits | null | undefined;
      if (typeof a.deny === "string") {
        const r = readDeny(a.deny, a.per_minute === undefined ? undefined : Number(a.per_minute), remote.known);
        if (!r.ok) throw new CliError(r.message, [`${BRAND.cli} server tokens --new <name> --deny "trades; browser*"`]);
        limits = r.limits;
      } else if (a.allow !== undefined || a.per_minute !== undefined) {
        const allow = typeof a.allow === "string" ? a.allow : undefined;
        const per = a.per_minute === undefined ? undefined : Number(a.per_minute);
        if (allow === undefined || allow.trim() === "") {
          if (per !== undefined) throw new CliError("--per-minute goes with a scope: give --allow or --allow-file too.");
          limits = null;
        } else {
          const r = readScope(allow, per, remote.known);
          if (!r.ok) throw new CliError(r.message, [`${BRAND.cli} server tokens --new <name> --allow "yahoo_chart; get binance /fapi/v1/klines"`]);
          limits = r.limits;
        }
      }
      if (editId !== undefined) {
        const newName = text(a, "name");
        const r = await editPersonalToken(store, editId, {
          ...(newName === undefined ? {} : { name: newName }), ...(a.days === undefined ? {} : { days: Number(a.days) }),
          ...(limits === undefined ? {} : { limits }),
        }, { where: "from the CLI", session: { client: BRAND.cli, id: c.session.info.id, route: "cli" }, audit: c.core.audit, log: c.core.log });
        if (!r.ok) throw new CliError(r.message, [`${BRAND.cli} server tokens`]);
        return { id: r.id, client: r.client, ...(r.expires === undefined ? {} : { expires: iso(r.expires) }) };
      }
      if (name !== undefined) {
        const days = a.days === undefined ? undefined : Number(a.days);
        const r = await issuePersonalToken(store, name, days, {
          where: "from the CLI", session: { client: BRAND.cli, id: c.session.info.id, route: "cli" }, audit: c.core.audit, log: c.core.log,
        }, limits ?? undefined);
        if (!r.ok) throw new CliError(r.message, [`${BRAND.cli} server tokens --new <name> --days 365`]);
        return { token: r.token, id: r.id, client: r.client, expires: iso(r.expires), ...(remote.publicBase === undefined ? {} : { mcp_url: `${remote.publicBase}/mcp` }) };
      }
      if (id === undefined && !all) {
        return {
          grants: store.grants().map((g) => ({
            id: g.id, client: clientLabel(g), scope: g.scope, created: iso(g.created), last_used: iso(g.last_used),
            ...(g.personal ? { personal: true, expires: iso(g.expires!) } : {}),
            ...(g.limits ? { limits: g.limits } : {}),
          })),
          ...(remote.publicBase === undefined ? {} : { mcp_url: `${remote.publicBase}/mcp` }),
        };
      }
      const r = await disconnect(store, all ? { all: true } : { grant: id! }, {
        where: "from the CLI", session: { client: BRAND.cli, id: c.session.info.id, route: "cli" }, audit: c.core.audit, log: c.core.log,
      });
      if (!r.ok) throw new CliError(r.message, r.cause === "unknown_grant" ? [`${BRAND.cli} server tokens`] : [`${BRAND.cli} logs`]);
      return { ended: r.ended };
    },
  };
}

export interface PcCommandOptions {
  /** True on a hub: nothing is routed, and attaching is refused. */
  hubMode: boolean;
  /** The daemon was started with --server, which config.yaml cannot turn off. */
  serverFlag?: boolean;
  /** The port this daemon answers on now. */
  port?: () => number;
  /** The logon autostart (default: the platform's runner, or the test-only fake that AUTOSTART_ENV selects). */
  autostart?: (core: Core) => AutostartRunner;
  fetch?: typeof fetch;
  /** This daemon's server commands: what `server tokens` runs when the PC is not attached to a hub. */
  server?: CliCommandTable;
  /** Ends this daemon's link to an earlier hub before attach stores a new device token (the daemon restarts after). */
  beforeSwitch?: () => void;
  /** The live link state for `hub-status` (the daemon passes it only while it runs attached; absent: not attached). */
  status?: () => Promise<HubStatus> | HubStatus | undefined;
}

const KEYS_MODES: readonly string[] = ["keep", "move", "skip"];
const CONNECTORS_MODES: readonly string[] = ["move", "skip"];

export interface ExtensionCommandOptions {
  /** The port the extension connects to (its own, serveExtensionPort). */
  port: () => number;
  /** The built extension to install (default: extensionSource(), dist/extension next to the daemon). */
  source?: () => string | undefined;
  /** The user's browser to open the extensions page in (default: findBrowser, of `kind` when given). */
  find?: (kind?: BrowserKind) => FoundBrowser | undefined;
  /** Opens the extensions page in `found` and returns its address (default: openExtensionsPage, a plain start). */
  openPage?: (found: FoundBrowser) => string;
}

/** How long `browser extension install` waits for an extension told to reload to connect again with the new files. */
export const RELOAD_WAIT_MS = 120_000;

/**
 * The browser extension's commands (design 4, 7): `browser-extension-install` (copies the files; then, when an
 * extension is to be loaded, opens the 10-minute auto-accept window and the browser's extensions page and returns the
 * steps), `-wait` (the first connection of the extension just loaded, or of one told to reload), `-reset` (removes
 * every pairing), `-accept` (a pending one, by its number), and `browser-status` with the extension part added.
 *
 * Install's `state`: "reloading" (newer files went to connected extensions, which were told to reload: wait for them),
 * "connected" (an extension is connected and nothing is to be loaded: done), "load" (the user loads it: the steps).
 * `wait: true` (`--wait`, adding another browser or profile) always gives "load".
 */
export function extensionCommands(o: ExtensionCommandOptions): CliCommandTable {
  const base = table();
  const iso = (ms: number): string => new Date(ms).toISOString();
  return {
    async "browser-status"(a, c) {
      const r = await base["browser-status"]!(a, c);
      const v = extensionView(c.core.extension, { dir: c.core.paths.extensionDir, port: o.port() });
      return {
        ...(r as object),
        extension: {
          available: true, ...v,
          pairings: v.pairings.map((p) => ({ ...p, last_seen: iso(p.last_seen) })),
          pending: v.pending.map((p, i) => ({ n: i + 1, browser: p.browser, version: p.version, at: iso(p.at) })),
        },
      };
    },

    async "browser-extension-install"(a, c) {
      onThisComputer(c);
      const { core } = c;
      const hub = core.extension;
      const since = core.clock.now();
      const adding = a.wait === true;
      const kind = text(a, "browser");
      if (kind !== undefined && !(BROWSER_NAMES as readonly string[]).includes(kind)) throw new CliError(`browser must be one of ${BROWSER_NAMES.join(", ")}.`);
      const dir = core.paths.extensionDir;
      let sync: ReturnType<typeof syncExtension>;
      try {
        sync = syncExtension({ source: (o.source ?? extensionSource)(), dir, port: o.port(), secret: hub.secret, log: core.log, token: dialogToken(core.paths.extensionToken) });
      } catch (e) {
        throw new CliError(`Could not copy the extension files to ${dir} (${errorText(e)}).`, ["Close anything holding files in that folder, then run the command again."]);
      }
      if (sync.build === undefined) {
        throw new CliError(`There are no built extension files to install (dist/extension next to the ${BRAND.product} program is missing).`, ["Reinstall, or build from source with `npm run build`, then run the command again."]);
      }
      const reloading = sync.copied ? hub.reloadOutdated() : [];
      const connected = hub.connected().map((x) => x.pairing.name);
      const already = hub.connected().map((x) => x.pairing.id);
      const base = { dir, build: sync.build, copied: sync.copied, port: o.port(), since, already, reloading, connected };
      if (!adding && (reloading.length > 0 || connected.length > 0)) {
        const state = reloading.length > 0 ? "reloading" : "connected";
        await audit(c, "cli_browser_extension_install", undefined, `installed extension build ${sync.build} in ${dir}${sync.copied ? " (files copied)" : ""}; ${state === "reloading" ? `${reloading.length} connected extension(s) told to reload` : "already connected"}`);
        return { ...base, state, wait_ms: state === "reloading" ? RELOAD_WAIT_MS : 0 };
      }
      const until = hub.pairings.openAutoAccept();
      const found = (o.find ?? ((k?: BrowserKind) => findBrowser(k ? { kind: k } : {})))(kind as BrowserKind | undefined);
      let page = extensionsPage((found?.kind ?? kind ?? "chrome") as BrowserKind);
      let opened = false;
      if (found) {
        try {
          page = (o.openPage ?? ((f: FoundBrowser) => openExtensionsPage(f, { onError: (e) => core.log.warn(`opening ${page} in ${f.path} failed: ${errorText(e)}`) })))(found);
          opened = true;
        } catch (e) {
          core.log.warn(`opening ${page} in ${found.path} failed: ${errorText(e)}`);
        }
      }
      await audit(c, "cli_browser_extension_install", undefined, `installed extension build ${sync.build} in ${dir}${sync.copied ? " (files copied)" : ""}; new extensions pair without asking until ${iso(until)}`);
      return {
        ...base, state: "load",
        browser: found ? { kind: found.kind, path: found.path } : null, page, opened,
        accept_until: iso(until), wait_ms: AUTO_ACCEPT_MS,
        guide: installGuide("en", dir, page),
      };
    },

    async "browser-extension-wait"(a, c) {
      const since = typeof a.since === "number" && Number.isFinite(a.since) ? a.since : c.core.clock.now();
      const ids = (v: unknown): Set<string> => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      const ms = typeof a.ms === "number" && a.ms > 0 ? Math.min(a.ms, AUTO_ACCEPT_MS) : AUTO_ACCEPT_MS;
      const conn = await waitForNewConnection(c.core.extension, { since, already: ids(a.already), reloading: ids(a.reloading), ms });
      return conn ? { connected: conn.pairing.name, browser: conn.browser.name, profile: conn.pairing.profile ?? null } : { connected: null };
    },

    async "browser-extension-reset"(_a, c) {
      const n = c.core.extension.pairings.list().length;
      c.core.extension.pairings.clear();
      await audit(c, "cli_browser_extension_reset", undefined, `removed ${n} browser extension pairing(s)`);
      return { removed: n };
    },

    async "browser-extension-accept"(a, c) {
      const n = a.n;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1) throw new CliError("n must be a whole number from 1.");
      const list = sortedPending(c.core.extension);
      const p = list[n - 1];
      if (!p) {
        throw new CliError(list.length === 0 ? "No extension is waiting to be accepted." : `There is no waiting extension number ${n} (${list.length} wait).`, [`${BRAND.cli} browser status`]);
      }
      const pairing = c.core.extension.accept(p.key);
      if (!pairing) throw new CliError("That extension stopped waiting (its browser closed or it disconnected).", [`${BRAND.cli} browser status`]);
      await audit(c, "cli_browser_extension_accept", undefined, `accepted the browser extension ${pairing.name}`);
      return { accepted: pairing.name };
    },
  };
}

/**
 * PC commands: `attach-begin` (checks before the pairing code is asked for) and `attach-finish` (src/attach/attach.ts,
 * steps 1 to 8; the CLI restarts the daemon after it), and, while this PC is attached, the key and connector commands
 * acting on the hub over POST /node/cli (plan ruling 3). Key values are sealed here to the hub's pinned key; path
 * arguments are read here and sent as contents. Everything else stays local.
 */
export function pcCommands(o: PcCommandOptions): CliCommandTable {
  const base = table();
  const doFetch = o.fetch ?? fetch;
  const hubError = (e: unknown): never => {
    if (e instanceof AttachError) throw new CliError(e.message, e.next);
    throw e;
  };
  /**
   * The local command, or `forward` when this PC is attached (answers carry the hub's address). `local: true` (the CLI's
   * --local, where a command offers it) keeps it on this PC while attached: its own key copies stay visible and deletable.
   */
  const routed = (name: string, forward: (link: HubLink, a: Record<string, unknown>, c: CliContext) => Promise<unknown>, localFlag = false): CliHandler =>
    async (a, c) => {
      const link = o.hubMode ? undefined : attachedLink(c.core, doFetch);
      if (localFlag && a.local === true) {
        const { local: _l, ...rest } = a;
        const r = await base[name]!(rest, c);
        return link && isRecord(r) ? { ...r, local: true } : r;
      }
      // Site sign-ins are kept on the PC whose browser uses them (J16): never sent to a hub.
      if (!link || a.connector === SITE_NS) return base[name]!(a, c);
      try {
        const r = await forward(link, a, c);
        return isRecord(r) ? { ...r, hub: link.base } : r;
      } catch (e) { return hubError(e); }
    };
  const plain = (command: string) => routed(command, (link, a) => hubCli(link, command, a));
  const runnerOf = o.autostart ?? ((core: Core): AutostartRunner => autostartRunner(core.paths));
  const refuseOnHub = (): void => {
    if (o.hubMode) throw new CliError(`This ${BRAND.product} is a hub itself, so it cannot attach to another hub.`);
  };
  return {
    async "attach-begin"(a, c) {
      refuseOnHub();
      try { return await attachBegin(c.core, text(a, "url", true), doFetch); } catch (e) { return hubError(e); }
    },

    async "attach-finish"(a, c) {
      refuseOnHub();
      const keys = text(a, "keys") ?? "move", connectors = text(a, "connectors") ?? "move";
      if (!KEYS_MODES.includes(keys)) throw new CliError(`keys must be one of ${KEYS_MODES.join(", ")}.`);
      if (!CONNECTORS_MODES.includes(connectors)) throw new CliError(`connectors must be one of ${CONNECTORS_MODES.join(", ")}.`);
      const list = (v: unknown, what: string): string[] => {
        if (v === undefined) return [];
        if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new CliError(`${what} must be a list of strings.`);
        return v as string[];
      };
      const code = text(a, "code", true);
      c.core.redactor.register(code);
      const autostartCommand = list(a.autostart, "autostart");
      if (autostartCommand.length === 0) throw new CliError("autostart (the daemon command) is required.");
      try {
        const report = await attach(
          { url: text(a, "url", true), code, name: text(a, "name", true), keys: keys as KeysMode, connectors: connectors as ConnectorsMode, overwrite: list(a.overwrite, "overwrite") },
          { core: c.core, autostart: runnerOf(c.core), autostartCommand, fetch: doFetch, ...(o.beforeSwitch ? { beforeSwitch: o.beforeSwitch } : {}) },
        );
        await audit(c, "cli_attach", undefined, `attached to the hub at ${report.hub} as "${report.name}" (node ${report.node_id}); keys moved: ${report.keys.moved.join(", ") || "none"}${keys === "move" ? " (deleted here)" : ""}; connectors moved: ${report.connectors.moved.join(", ") || "none"}`);
        return report;
      } catch (e) {
        // A stop after pairing may already have moved (and with --keys move deleted) keys: its message says which.
        if (e instanceof AttachError) await audit(c, "cli_attach", undefined, `attaching stopped: ${e.message}`);
        return hubError(e);
      }
    },

    /** Remote access of this machine: `on` and `off` change config.yaml and the logon start; the CLI restarts the daemon after. */
    async "remote-on"(a, c) {
      const command = Array.isArray(a.autostart) && a.autostart.every((x) => typeof x === "string") ? a.autostart as string[] : [];
      if (command.length === 0) throw new CliError("autostart (the daemon command) is required.");
      try {
        const r = await remoteOn(c.core, text(a, "address", true), { autostart: runnerOf(c.core), command, ...(o.port ? { ownPort: o.port() } : {}) });
        await audit(c, "cli_remote_on", undefined, `remote access on at ${r.address} (listens on ${r.listen})`);
        return r;
      } catch (e) { return hubError(e); }
    },
    async "remote-off"(_a, c) {
      if (o.serverFlag) throw new CliError("This daemon was started with --server: remote access stays on until it starts without it.");
      try {
        const r = await remoteOff(c.core, { autostart: runnerOf(c.core) });
        await audit(c, "cli_remote_off", undefined, "remote access off");
        return r;
      } catch (e) { return hubError(e); }
    },
    async "remote-status"(_a, c) { return remoteStatus(c.core); },

    /** This PC leaves its hub (the CLI restarts the daemon after it): the hub is told for 3 s at most, the pairing is removed. */
    async detach(_a, c) {
      if (o.hubMode) throw new CliError(`This ${BRAND.product} is a hub itself; it has no hub to detach from.`);
      // Once the daemon's link to the hub has ended, a detach that stops must still be followed by a restart (the answer
      // says restart: true), so the daemon runs again in whatever mode its settings now say.
      let switched = false;
      try {
        const report = await detach({
          core: c.core, autostart: runnerOf(c.core), fetch: doFetch,
          beforeSwitch: () => { switched = true; o.beforeSwitch?.(); },
        });
        await audit(c, "cli_detach", undefined, `detached from the hub at ${report.hub}${report.node_id ? ` (node ${report.node_id})` : ""}; the hub ${report.hub_told ? "was told" : `was not told (${report.hub_note ?? "no reason"})`}`);
        return report;
      } catch (e) {
        if (e instanceof AttachError) {
          await audit(c, "cli_detach", undefined, `detaching stopped: ${e.message}`);
          throw new CliError(e.message, e.next, switched ? { restart: true } : {});
        }
        return hubError(e);
      }
    },

    /** The attached link as the daemon sees it: state, last signal, hub version, relayed count, standalone since and cause. */
    async "hub-status"() {
      if (o.hubMode) throw new CliError(`This ${BRAND.product} is a hub itself; \`${BRAND.cli} server nodes\` lists its attached PCs.`);
      return (await o.status?.()) ?? { state: "not attached", relayed: 0 } satisfies HubStatus;
    },

    "secret-check": plain("secret-check"),
    // Attached: the hub's keys, and the names of the copies this PC still keeps (keys moved to the hub stay by default).
    "secret-list": routed("secret-list", async (link, a, c) => {
      const r = await hubCli(link, "secret-list", a);
      let here: string[] = [];
      try { here = c.core.vault.list(text(a, "connector")).map((s) => s.id); } catch { /* a locked PC vault: none shown */ }
      return isRecord(r) ? { ...r, kept_on_this_pc: here } : r;
    }, true),
    "secret-delete": routed("secret-delete", (link, a) => hubCli(link, "secret-delete", a), true),
    "secret-expiry": routed("secret-expiry", (link, a) => hubCli(link, "secret-expiry", a)),
    "connector-list": plain("connector-list"),
    "connector-remove": plain("connector-remove"),
    // The hub holds this PC's records too (uploaded), so the report comes from there; unreachable, this PC's own.
    issues: async (a, c) => {
      const link = o.hubMode ? undefined : attachedLink(c.core, doFetch);
      if (!link || a.local === true) return base.issues!(a, c);
      try {
        const r = await hubCli(link, "issues", a);
        return isRecord(r) ? { ...r, source: `hub ${link.base}` } : r;
      } catch (e) {
        const own = await base.issues!(a, c);
        return isRecord(own) ? { ...own, note: `The hub did not answer (${e instanceof Error ? e.message : String(e)}): this PC's records only, without other PCs' and sessions on the hub.` } : own;
      }
    },
    "issues-resolve": routed("issues-resolve", (link, a) => hubCli(link, "issues-resolve", a), true),
    // On an attached PC: the hub's connected apps and personal tokens, listed only (changing them is the owner's, on
    // the hub). Not attached, or on the hub itself, the server command answers as before.
    ...(o.hubMode ? {} : {
      async "server-tokens"(a: Record<string, unknown>, c: CliContext) {
        const link = attachedLink(c.core, doFetch);
        if (!link) {
          const own = o.server?.["server-tokens"];
          if (!own) throw new CliError(`This ${BRAND.product} is not running in server mode, so it has no owner password or connected apps.`);
          return own(a, c);
        }
        if (a.new !== undefined || a.edit !== undefined || a.revoke !== undefined || a.all === true) {
          throw new CliError(`Issuing, editing and ending connections is done on the hub's admin page (Settings, Apps and PCs) or with the hub's own CLI, not from an attached PC.`, [`${link.base}/remote`]);
        }
        try {
          const r = await hubCli(link, "server-tokens", a);
          return isRecord(r) ? { ...r, hub: link.base } : r;
        } catch (e) { return hubError(e); }
      },
    }),

    "secret-set": routed("secret-set", async (link, a, c) => {
      const value = text(a, "value", true);
      c.core.redactor.register(value);   // it passes through this daemon: masked here too
      const connector = text(a, "connector", true), field = text(a, "field", true);
      const sealed = await seal(await checkedKey(c.core, link), value, sealContext(connector, field));
      return hubCli(link, "secret-set-sealed", { connector, field, ...(a.account !== undefined ? { account: a.account } : {}), sealed });
    }),

    "secret-import": routed("secret-import", async (link, a, c) => {
      const all = parseEnvFile(readUserFile(text(a, "file", true), "secret import", IMPORT_MAX_BYTES));
      const empty = all.filter(([, v]) => v === "").map(([n]) => n);
      const entries = all.filter(([, v]) => v !== "");
      // Names first: the hub says which it would store; only those values are sealed and sent.
      const plan = await hubCli(link, "secret-import-text", { names: entries.map(([n]) => n) }) as { accepted?: unknown };
      const accepted = new Set(Array.isArray(plan.accepted) ? plan.accepted.filter((n): n is string => typeof n === "string") : []);
      const send = entries.filter(([n]) => accepted.has(n));
      const notTaken = [...empty, ...entries.filter(([n]) => !accepted.has(n)).map(([n]) => n)];
      if (send.length === 0) return { stored: [], skipped: notTaken };
      // The hub's own definitions decide; this PC's copy of them tells which values to mask here as they pass.
      for (const s of planEnvImport(activeDefs(c.core), send).set) if (s.secret) c.core.redactor.register(s.value);
      const key = await checkedKey(c.core, link);
      const sealed = await Promise.all(send.map(async ([name, v]) => ({ name, value: await seal(key, v, sealContext(ENV_SEAL_SLOT, name)) })));
      const r = await hubCli(link, "secret-import-text", { entries: sealed }) as { stored?: unknown; skipped?: unknown };
      return { ...r, skipped: [...notTaken, ...(Array.isArray(r.skipped) ? r.skipped : [])] };
    }),

    "plugin-add-bundled": plain("plugin-add-bundled"),

    "connector-add": routed("connector-add", async (link, a) => {
      const path = text(a, "path", true);
      const body = readUserFile(path, "connector add", IMPORT_MAX_BYTES);
      return hubCli(link, "connector-add-def", { id: idOfDefinition(path, body), definition: body });
    }),
  };
}

/** `extra` entries are added to (and may replace) the built-in table. */
export function cliCommands(core: Core, links: AdminLinks, daemon?: DaemonInfo, extra: CliCommandTable = {}): (c: CliCall, s: Session) => Promise<CliResult> {
  const commands: CliCommandTable = { ...table(), ...extra };
  const result = (id: string, r: Omit<CliResult, typeof BRAND.formatKey | "id">): CliResult =>
    ({ [BRAND.formatKey]: "cli-result", id, ...r }) as CliResult;
  return async (c, session) => {
    const handler = Object.hasOwn(commands, c.command) ? commands[c.command] : undefined;
    if (!handler) return result(c.id, { ok: false, error: `Unknown CLI command "${c.command}". The running ${BRAND.product} may be older than this CLI; try \`${BRAND.cli} stop\` and run the command again.` });
    try {
      const args = isRecord(c.args) ? c.args : {};
      return result(c.id, { ok: true, result: await handler(args, { core, links, session, ...(daemon ? { daemon } : {}) }) });
    } catch (e) {
      if (e instanceof CliError) {
        const detail = { ...(e.next.length ? { next: e.next } : {}), ...e.extra };
        return result(c.id, { ok: false, error: e.message, ...(Object.keys(detail).length ? { result: detail } : {}) });
      }
      core.log.error(`cli command ${c.command} failed: ${errorText(e)}`);
      return result(c.id, { ok: false, error: `${c.command} failed: ${errorText(e)}` });
    }
  };
}

/** The plugins this build carries: dist/../plugins (the repository, /app in the hub image), or ../../plugins from src. */
function bundledPluginsDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  // The bundle runs from dist (plugins beside it); from source, src/plugins is the plugin code, not plugins to install.
  const dir = basename(here) === "dist" ? join(here, "..", "plugins") : join(here, "..", "..", "plugins");
  return existsSync(dir) ? dir : undefined;
}
