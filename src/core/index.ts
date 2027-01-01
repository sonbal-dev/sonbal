// Core assembly: builds every core service on one home folder and wires them together.
import type { UpdateCheck } from "./updates.js";
import type { HubMcp } from "../server/mcp-remote.js";
import { Plugins } from "../plugins/plugins.js";
import { McpCatalog } from "../mcp-ext/catalog.js";
import { mcpModule } from "../mcp-ext/module.js";
import { Turns } from "../mcp-ext/turns.js";
import { McpServers } from "../mcp-ext/servers.js";
import { CallQueue } from "./calls.js";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { ConnectorModule } from "../connectors/api.js";
import { BUILTIN_MODULES, Registry, resolveBuiltinDir } from "../connectors/registry.js";
import { ApprovalStore } from "./approvals.js";
import { AUDIT_TAIL_TEXT, AuditLog } from "./audit.js";
import { TtlCache } from "./cache.js";
import { ConfigStore, type ConfigError } from "./config.js";
import { RepairLog, sweepStaleTemps } from "./durable.js";
import { EffectIndex } from "./effects.js";
import { HttpSender } from "./http.js";
import { OAuthManager } from "../connectors/oauth.js";
import { McpOAuth } from "../mcp-ext/oauth.js";
import { KvStore } from "./kv.js";
import { ContextFilter } from "../filter/filter.js";
import { LimiterStore } from "./limiter.js";
import { pruneWorkspace } from "./workspace-prune.js";
import { Logger } from "./log.js";
import { selectMasterKey, type MasterKeyProvider } from "./masterkey.js";
import { HowMemory } from "./how-memory.js";
import { Rooms } from "../rooms/index.js";
import { Waker } from "../rooms/wake.js";
import { sniff } from "../web/sniff.js";
import { convert } from "../web/convert/index.js";
import { LockStore } from "./locks.js";
import { Notices, osNotifier, type Notifier } from "./notices.js";
import { ensureDirs, type Paths } from "./paths.js";
import { Pipeline } from "./pipeline.js";
import { Redactor } from "./redact.js";
import { resolvesPrivate, type LookupFn } from "./netaddr.js";
import { SecretBroker } from "./secrets.js";
import type { UserSteps } from "../server/user-steps.js";
import type { HubBrowsers } from "../server/browser-route.js";
import type { JobHub } from "../server/jobs.js";
import { mirrorApplied } from "../attach/mirror.js";
import { attachedMode } from "../server/mode.js";
import { TradeSettingsStore } from "./trade-settings.js";
import { systemClock, type Clock, type Envelope, type FetchLike } from "./types.js";
import { Vault } from "./vault.js";
import { WebRules } from "../web/rules.js";
import { webCacheEntrySize, WEB_CACHE_MAX_BYTES, type WebCacheEntry } from "../web/cache-entry.js";
import { HostLine } from "../web/host-line.js";
import type { Renderer } from "../web/render-types.js";
import { LocalRenderer } from "../web/browser/renderer.js";
import { LoginHosts } from "../web/login-hosts.js";
import { ExtensionHub, type ProfileOf } from "../web/extension/hub.js";
import { idleOverrideWarning } from "../web/extension/uia-pass.js";
import { userBrowserLauncher } from "../web/extension/launch.js";
import { ExtensionRenderer, type LaunchIfNeeded } from "../web/extension/renderer.js";
import type { Control } from "../web/control/gate.js";
import type { ToolSessions } from "../web/control/tool-session.js";
import type { SiteSender } from "./site-request.js";
import { FakeRenderer, fakeRendererSelected } from "../web/fake-renderer.js";
import { errorText } from "./util.js";

export interface CoreOptions {
  paths: Paths; fetch?: FetchLike; lookup?: LookupFn; clock?: Clock; masterKey?: MasterKeyProvider; notifier?: Notifier;
  builtinDir?: string;                                   // default resolveBuiltinDir()
  builtinModules?: Record<string, ConnectorModule>;      // default BUILTIN_MODULES
  reservedToolNames?: string[];                          // core tool names a connector tool may not take (default [])
  approvalWaitMs?: number;                               // how long a trade call waits for a decision (default 45000)
  approvalProgressMs?: number;                           // progress report interval while it waits (default 5000)
  /** The web reader's renderers, in the order they are tried (default: the user's own browser, then the dedicated window). */
  renderers?: (core: Core) => Renderer[];
  /** Tests: the plugin host bundle (dist/plugin-host.mjs next to the daemon otherwise). */
  pluginHost?: string;
  /** The browser profile a newly paired extension runs in (default: that browser's last used profile, lastUsedProfileOf). */
  browserProfileOf?: ProfileOf;
  /** Told the registrable domains newly signed in to in this computer's own browser (an attached PC passes them to its hub). */
  onLoginHostsAdded?: (domains: string[]) => void;
  /** Read for the test-only RENDERER_ENV (default process.env); `renderers` wins over it. */
  env?: NodeJS.ProcessEnv;
}

/** Shows the admin page's approval queue on the user's computer. The daemon, which owns the admin server, sets it. */
export interface ApprovalUi {
  /**
   * Shows the approval page at approval `id` in the user's browser; true when the opener started, or when a page it
   * opened a moment ago still shows the queue (the admin side coalesces opens).
   */
  open(id: string): Promise<boolean>;
  /**
   * The plain address of approval `id` in the admin page (no token: it signs nobody in), for the needs_approval answer;
   * on `base` when given (the hub's address as an attached PC uses it).
   */
  url?(id: string, base?: string): string;
  /** Like url, but only when the hub has a public address (an attached PC cannot open a loopback one); undefined otherwise. */
  publicUrl?(id: string): string | undefined;
}

export interface Core {
  paths: Paths; clock: Clock; redactor: Redactor; config: ConfigStore; vault: Vault; notices: Notices; repairs: RepairLog; audit: AuditLog;
  broker: SecretBroker; kv: KvStore; /** Takes what the user does not want out of what the AI reads (design 2026-12-22). */ filter: ContextFilter; effects: EffectIndex; registry: Registry; limiters: LimiterStore; cache: TtlCache<Envelope>;
  http: HttpSender;
  /** User sign-in of connectors that declare oauth2 (tokens in the vault, renewed on use). */
  oauth: OAuthManager;
  /** The lines calls wait in (renderer hosts, the warning pass): one at a time per key, in arrival order. */
  queue: CallQueue;
  /** True when network.private_addresses is deny and the host resolves to a private or local address (same check as every send). */
  isPrivateHost(host: string): Promise<boolean>;
  log: Logger; pipeline: Pipeline; started: number; close(): Promise<void>;
  /** The new version notice (a hub or a standalone PC, set by the daemon; unset in tests and on an attached PC). */
  updates?: UpdateCheck;
  approvalWaitMs: number;   // one budget per trade call: the in-chat question and the admin-page wait together
  approvalProgressMs: number;   // how often a waiting trade call reports progress (when its request asked for it)
  /** Where earlier visits to a site (browser) or an app (phone) ended. */
  memory: { browser: HowMemory; phone: HowMemory; sonbal: HowMemory };
  /** Where the user's AIs talk and work together (design 2026-12-26-rooms). */
  rooms: Rooms;
  /** Site rules for the web reader: built-in ones plus the user's `<home>/web/*.yaml`. */
  webRules: WebRules;
  /** The web reader's results (5 minutes, 64 MB byte budget, never the original bytes); cleared when the site rules change. */
  webCache: TtlCache<WebCacheEntry>;
  /** The same-site line of this daemon's own web requests (read_url's direct fetch, a PC's web.fetch): see host-line.ts. */
  webLine: HostLine;
  approvals: ApprovalStore; tradeSettings: TradeSettingsStore; locks: LockStore;
  /** Unset without an admin server (tests, tools): the approval page is then not opened, the notice still goes out. */
  approvalUi?: ApprovalUi;
  /** Hub mode: the job channel to attached PCs (notify, open_url, save_file, read_file). Unset on a standalone daemon or a PC. */
  nodeJobs?: JobHub;
  /** Hub mode: the external MCP servers of attached PCs (design 7 section 7). */
  hubMcp?: HubMcp;
  /** Hub mode: the sign-ins that wait for the user, each with a page of its own (/step/<id>). */
  userSteps?: UserSteps;
  /** Hub mode: which browser each hub session drives (an attached PC or the hub's own); see server/browser-route.ts. */
  hubBrowsers?: HubBrowsers;
  /** Emits "trade" and "locks" after those settings changed (the hub mirrors them to attached PCs). */
  settingsEvents: EventEmitter;
  /**
   * The origins of this daemon's own admin page (e.g. http://127.0.0.1:7662 and http://localhost:7662), set by the
   * daemon once it listens. No connector request may go there: approvals and settings are the user's, in the browser.
   */
  selfOrigins?: Set<string>;
  /**
   * The web reader's renderers, tried in this order for a page that needs a browser: the user's own browser through the
   * extension, then the dedicated window on this computer.
   * Making them loads and launches nothing; the first render does (and downloads the browser module once).
   */
  renderers: Renderer[];
  /** Installed plugins and their processes (design 3 section 8); their renderers follow `renderers` in a read. */
  plugins: Plugins;
  /** External MCP servers (kind: mcp, design 7): their processes and clients. */
  mcp: McpServers;
  /** OAuth sign-in for http MCP servers (design 2026-12-18-mcp-oauth). */
  mcpOAuth: McpOAuth;
  /** Their cached tool lists, and the owner's confirmations under policy.extensions: confirm. */
  mcpCatalog: McpCatalog;
  /** Whose turn it is on a server with one screen (a phone). */
  mcpTurns: Turns;
  /** Signed-in sites: the registrable domains of the cookies a browser_open window created (design 6.3). */
  loginHosts: LoginHosts;
  /** The browser extensions: pairings, and the connections the daemon's `/extension` path accepted (local mode only). */
  extension: ExtensionHub;
  /** The CDP gate and what drives it (local mode only; the daemon sets it once it listens). */
  control?: Control;
  /**
   * Sends a connector's `via: session` requests from a tab of the user's browser on its site (web/control/site-fetch.ts
   * on a PC, server/site-forward.ts on a hub). Unset where there is no browser: those requests are no_browser.
   */
  siteSender?: SiteSender;
  /**
   * The browser tools' sessions over core.control (B2; local mode only, set with it once the gate listens). Tools read it
   * when they are called, never at registration (P21).
   */
  browserTools?: ToolSessions;
  /**
   * Starts the paired browser when its extension is away (web.browser.launch): one launcher for reads and browser
   * sessions, so a start is shared by everyone waiting and not repeated within one connect wait.
   */
  launchUserBrowser: LaunchIfNeeded;
}

const PRUNE_EVERY_MS = 24 * 3600 * 1000;
/**
 * Design 6.7: a tool call waits at most 45 seconds for a decision, under the MCP SDK client's default request timeout
 * (60 s), so a client without progress support still gets the needs_approval answer instead of timing out and retrying.
 */
export const APPROVAL_WAIT_MS = 45_000;
/** A waiting trade call reports progress about this often when its request carries a progressToken. */
export const APPROVAL_PROGRESS_MS = 5_000;
const CACHE_ENTRIES = 512;

function configNotice(e: ConfigError): string {
  const kind = e.severity === "warning" ? "warning: " : "";
  return e.line !== undefined ? `config.yaml line ${e.line}: ${kind}${e.message}` : `config.yaml: ${kind}${e.message}`;
}

export async function createCore(o: CoreOptions): Promise<Core> {
  const paths = o.paths;
  const wait = o.approvalWaitMs ?? APPROVAL_WAIT_MS;
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) {
    throw new Error(`approvalWaitMs must be a finite number of milliseconds >= 0 (got ${String(wait)})`);
  }
  const every = o.approvalProgressMs ?? APPROVAL_PROGRESS_MS;
  if (typeof every !== "number" || !Number.isFinite(every) || every <= 0) {
    throw new Error(`approvalProgressMs must be a finite number of milliseconds > 0 (got ${String(every)})`);
  }
  ensureDirs(paths);
  const clock = o.clock ?? systemClock;
  const redactor = new Redactor();
  const log = new Logger(join(paths.logs, "daemon.log"), redactor);
  const config = new ConfigStore(paths.config);
  const notices = new Notices(paths, clock, o.notifier ?? osNotifier());
  const repairs = new RepairLog(notices, log);
  // A crash between a durable write and its rename leaves a temp file next to the state file; drop those of dead processes.
  for (const f of sweepStaleTemps([paths.home, paths.vault, paths.state, join(paths.state, "kv"), join(paths.state, "server"), paths.connectors])) log.info(`removed a leftover temp file: ${f}`);

  // A broken config keeps the defaults (or the last good file); the user hears about it once per distinct problem.
  // Unknown keys are reported the same way, as warnings, while the rest of the file applies.
  let reported: string | undefined;
  const reportConfig = (errs: ConfigError[]): void => {
    const key = JSON.stringify(errs);
    if (errs.length === 0 || key === reported) return;
    reported = key;
    for (const e of errs) {
      const message = configNotice(e);
      log.warn(message);
      void notices.add({ kind: "config_invalid", message }).catch((err) => log.error(`notice failed: ${errorText(err)}`));
    }
  };
  config.on("invalid", (errs: ConfigError[]) => reportConfig(errs));
  config.on("warn", (warnings: ConfigError[]) => reportConfig(warnings));   // unknown keys: the file still loads
  config.on("change", () => { reported = undefined; log.info("config.yaml reloaded"); });
  reportConfig(config.errors());
  config.startWatching();

  // The master key and the vault report a restore from their .bak to core.repairs (W8: neither starts empty).
  const masterKey = o.masterKey ?? selectMasterKey(paths, undefined, undefined, undefined, repairs.report);
  const vault = await Vault.open(paths, masterKey, redactor, clock, repairs.report);
  if (vault.state === "locked") log.warn(`vault is locked: ${vault.lockedReason ?? "unknown reason"}`);
  const audit = new AuditLog(paths, () => config.get(), redactor, clock, (m) => log.error(`audit: ${m}`));
  // A crash can leave today's audit file with a zero-filled or torn end: cut it off (kept aside) before new records follow.
  try {
    const cut = await audit.repairTail();
    if (cut) repairs.report({ file: cut.file, kind: "restored", corrupt: cut.corrupt, at: new Date(clock.now()).toISOString(), text: AUDIT_TAIL_TEXT(cut.file, cut.cut, cut.corrupt) });
  } catch (e) { log.error(`audit tail repair failed: ${errorText(e)}`); }
  const effects = new EffectIndex();

  let registry: Registry | undefined;
  let coreRef: Core | undefined;
  const broker = new SecretBroker(
    vault, notices, audit, redactor,
    // An overridden built-in keeps the built-in's hosts as its own: a key sent to an override's other host is noticed.
    (connector) => registry?.ownerHosts(connector) ?? [],
    (e) => log.error(`recording a secret use failed: ${errorText(e)}`),
    () => config.get().policy.secret_scope,
  );
  const kv = new KvStore(paths, vault, clock, repairs.report);
  // The registry feeds the effect index (effects.rebuild) on every load, including this first one.
  registry = new Registry({
    builtinDir: o.builtinDir ?? resolveBuiltinDir(), userDir: paths.connectors,
    builtinModules: o.builtinModules ?? BUILTIN_MODULES, config, vault, broker, notices, effects,
    reservedToolNames: o.reservedToolNames ?? [],
    // Read lazily: the registry loads before the core exists; its MCP tools appear once the catalog is in place.
    mcpModule: (def) => mcpModule(def, () => coreRef),
    signedIn: (id) => coreRef?.oauth.status(id, "default").connected === true,
  });
  vault.setBorrowRule((connector, profile, field) => registry!.borrowsDefault(connector, profile, field));
  registry.watch();

  const prune = (): void => {
    audit.prune().then(
      (n) => { if (n > 0) log.info(`audit: removed ${n} day file(s) past retention`); },
      (e) => log.error(`audit prune failed: ${errorText(e)}`),
    );
    const days = config.get().files.workspace_keep_days;
    if (days > 0) {
      pruneWorkspace(paths.workspace, clock.now() - days * 86_400_000).then(
        (n) => { if (n > 0) log.info(`workspace: removed ${n} file(s) untouched for ${days} days`); },
        (e) => log.error(`workspace prune failed: ${errorText(e)}`),
      );
    }
  };
  prune();
  const pruneTimer = setInterval(prune, PRUNE_EVERY_MS);
  pruneTimer.unref();

  const isPrivateHost = async (host: string): Promise<boolean> =>
    config.get().network.private_addresses === "deny" && await resolvesPrivate(host, o.lookup, { onLookupFailure: "public" });

  const webRules = WebRules.load(paths, log, (message) => { void notices.add({ kind: "web_rule_invalid", message }).catch((err) => log.error(`notice failed: ${errorText(err)}`)); });
  const webCache = new TtlCache<WebCacheEntry>(CACHE_ENTRIES, clock, { maxBytes: WEB_CACHE_MAX_BYTES, sizeOf: webCacheEntrySize });
  webRules.on("changed", () => webCache.clear());   // a new or removed rule changes how the same address reads

  const remembers = (name: "browser" | "phone" | "sonbal"): HowMemory =>
    new HowMemory(join(paths.home, "memory"), name, { on: () => config.get().memory.enabled, now: () => clock.now(), warn: (m) => log.warn(m) });

  const settingsEvents = new EventEmitter();
  const core = {
    paths, clock, redactor, config, vault, notices, repairs, audit, broker, kv, effects, registry,
    webRules,
    memory: { browser: remembers("browser"), phone: remembers("phone"), sonbal: remembers("sonbal") },
    rooms: new Rooms(paths.home, { clock, warn: (m) => log.warn(m), config: () => config.get().rooms, changed: () => registry.exposureChanged() }),
    limiters: new LimiterStore(paths.limits, clock, repairs.report),
    cache: new TtlCache<Envelope>(CACHE_ENTRIES, clock),
    webCache,
    webLine: new HostLine(clock),
    loginHosts: new LoginHosts(kv, clock, (m) => log.warn(m), o.onLoginHostsAdded),
    http: new HttpSender(o.fetch, {
      // Read at request time: an owner lock or a config reload takes effect without a restart.
      // A failed lookup does not block: the request goes on and fails as unreachable.
      privateGuard: isPrivateHost,
      // The AIA cache is dated by the core's clock; an AIA address is never the admin page (set once it listens).
      now: () => clock.now(),
      selfOrigins: () => core.selfOrigins,
    }),
    isPrivateHost,
    log,
    approvals: new ApprovalStore(paths, clock, redactor, (m) => log.warn(m)),
    settingsEvents,
    tradeSettings: new TradeSettingsStore(vault, clock, () => config.get().timezone, {
      onChange: () => settingsEvents.emit("trade"),
      // Design decision 15: an attached PC that never received the hub's settings confirms every trade.
      forceConfirm: () => attachedMode(config.get(), vault) && !mirrorApplied(paths)
        ? "this PC is attached to a hub but has not received the hub's settings yet, so trades are confirmed one by one" : undefined,
    }),
    locks: new LockStore(vault, {
      onChange: () => { config.reapplyOverlay(); settingsEvents.emit("locks"); },
      onUnreadable: (message) => { void notices.add({ kind: "locks_unreadable", message }).catch((err) => log.error(`notice failed: ${errorText(err)}`)); },
    }),
    approvalWaitMs: wait,
    approvalProgressMs: every,
    queue: new CallQueue(),
    started: clock.now(),
    async close(): Promise<void> {
      clearInterval(pruneTimer);
      core.rooms.stop();
      await audit.close().catch((e: unknown) => log.error(`flushing the audit log failed: ${errorText(e)}`));
      core.limiters.flush();
      core.filter?.flush();
      registry!.close();
      config.close();
      await core.extension.close().catch((e: unknown) => log.error(`closing the browser extension connections failed: ${errorText(e)}`));
      // The renderers' own parts (the egress filter); the browser itself is closed by the daemon's shutdown.
      core.plugins.close();
      core.mcpCatalog?.stop();
      await core.mcp.close().catch((e: unknown) => log.error(`stopping the external MCP servers failed: ${errorText(e)}`));
      await Promise.all(core.renderers.map((r) => r.close?.().catch((e: unknown) => log.error(`closing the ${r.id} renderer failed: ${errorText(e)}`))));
    },
  } as Omit<Core, "pipeline" | "renderers" | "extension" | "launchUserBrowser" | "plugins" | "mcp" | "mcpCatalog" | "mcpTurns" | "oauth" | "mcpOAuth"> as Core;
  core.filter = new ContextFilter(core);
  core.rooms.waking = new Waker(core.rooms, { vault, clock, warn: (m) => log.warn(m) });
  core.rooms.readDocument = async (f, bytes) => {
    const { format, mime } = sniff({ bytes, contentType: f.mime, filename: f.name, url: "" });
    if (!["pdf", "docx", "odt", "pptx", "xls", "xlsx", "hwpx"].includes(format)) return undefined;
    return (await convert(format, bytes, { baseUrl: "https://file.invalid/", mode: "full", contentType: mime })).markdown;
  };
  core.oauth = new OAuthManager({
    vault, http: core.http, clock, def: (id) => registry!.get(id)?.def, log: (m) => log.info(m),
    audit: (e) => {
      void audit.write({
        session: { client: "oauth", id: "oauth", route: "admin" }, tool: `oauth_${e.action}`, connector: e.connector, effect: "admin",
        note: redactor.redact(`profile ${e.profile}${e.note ? `: ${e.note}` : ""}`), result: { ok: e.ok },
      }).catch((err: unknown) => log.error(`audit write failed: ${errorText(err)}`));
    },
  });
  config.setOverlay(() => core.locks.get());   // owner locks win over config.yaml, on every reload
  core.pipeline = new Pipeline(core);
  core.extension = new ExtensionHub(core, o.browserProfileOf ? { profileOf: o.browserProfileOf } : {});
  core.launchUserBrowser = userBrowserLauncher(core);
  // RENDERER_ENV=fake (tests only, on any daemon) puts one fixed-page renderer in place of the browsers.
  core.renderers = o.renderers ? o.renderers(core)
    : fakeRendererSelected(o.env ?? process.env, (m) => log.warn(m)) ? [new FakeRenderer()]
    : [new ExtensionRenderer(core, { launchIfNeeded: core.launchUserBrowser }), new LocalRenderer(core)];
  core.plugins = new Plugins(core, o.pluginHost ? { host: o.pluginHost } : {});
  core.mcp = new McpServers(core);
  core.mcpTurns = new Turns(clock);
  core.mcpOAuth = new McpOAuth({
    vault, redactor, clock, def: (id) => registry!.get(id)?.def, callback: () => core.oauth.callback?.(),
    signedIn: async (id) => { await core.mcp.restart(id); void core.mcpCatalog.refresh(id).catch(() => undefined); }, log: (m) => log.info(m),
    audit: (e) => {
      void audit.write({
        session: { client: "oauth", id: "oauth", route: "admin" }, tool: `oauth_${e.action}`, connector: e.connector, effect: "admin",
        note: redactor.redact(`profile ${e.profile}${e.note ? `: ${e.note}` : ""}`), result: { ok: e.ok },
      }).catch((err: unknown) => log.error(`audit write failed: ${errorText(err)}`));
    },
  });
  core.oauth.mcp = core.mcpOAuth;
  core.mcpCatalog = new McpCatalog(core);
  coreRef = core;
  registry.exposureChanged();   // the MCP tools of the cached lists
  const idleWarning = idleOverrideWarning(o.env ?? process.env);
  if (idleWarning) log.warn(idleWarning);
  log.info(`core started (vault ${vault.state}, ${registry.list().length} connector(s))`);
  return core;
}
