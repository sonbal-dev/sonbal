// The daemon: one per OS user and home folder. Takes the single-instance lock, builds the core, serves MCP
// to shims over the pipe and the local HTTP server, announces itself in state/daemon.json, and exits when idle
// or asked to stop (finishing work in flight first).
import { hostname } from "node:os";
import { HubMcp } from "../server/mcp-remote.js";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { urlOpener } from "../admin/open.js";
import { createAdmin } from "../admin/server.js";
import { askFilter, askGate, askPieces, attachedLink, checkedKey, HUB_NS, linkCheck, pcCapabilities, pushLoginHosts, pushMcpCatalog, pushToHub, syncLoginHosts } from "../attach/attach.js";
import { deskHere, deskOfHub, nudgeHere } from "../rooms/nudge/desk.js";
import { NUDGE_JOB } from "../rooms/nudge/spec.js";
import { createMcpJobHandlers, hubCatalog } from "../attach/mcp-jobs.js";
import { notSentToHub } from "../mcp-ext/summary.js";
import { auditUploader, Fallback } from "../attach/fallback.js";
import { createJobHandlers, ReadGrants } from "../attach/handlers.js";
import { createBrowserJobHandlers } from "../attach/browser-jobs.js";
import { createWebJobHandlers } from "../attach/web-jobs.js";
import { startJobClient, type JobClient } from "../attach/jobs.js";
import { hubStatus } from "../attach/status.js";
import { localOrigins, originOf } from "../core/effects.js";
import { globalFetch } from "../core/http.js";
import { createCore, type Core } from "../core/index.js";
import { Logger } from "../core/log.js";
import { ensureDirs, homeDir, paths, type Paths } from "../core/paths.js";
import { Redactor } from "../core/redact.js";
import { saveAnswer, saveOriginal } from "../core/save.js";
import type { Session } from "../mcp/session.js";
import { registerCoreTools, type DaemonInfo } from "../mcp/tools/index.js";
import { CORE_TOOL_NAMES, Toolset } from "../mcp/toolset.js";
import { JobHub } from "../server/jobs.js";
import { sendMirrorTo, startMirrorBroadcast } from "../server/mirror.js";
import { applyMirror } from "../attach/mirror.js";
import { HomeKeys, serveHomeLink } from "../server/home-link.js";
import { HomeLink } from "../attach/home-link.js";
import { createNodeRoutes, type NodeRoutes } from "../server/node-routes.js";
import { NodeStore } from "../server/nodes.js";
import { TransportKey } from "../server/transport-key.js";
import { createMcpSessions, createRemoteMcp, nodeMcp, type McpSessions, type RemoteMcp } from "../server/mcp-http.js";
import { HubBrowsers } from "../server/browser-route.js";
import { onThisComputer } from "../core/screen.js";
import { browserAvailable } from "../mcp/tools/browser/common.js";
import { UserSteps } from "../server/user-steps.js";
import { attachedMode, hubUrl, listenAddress, noteVolumeKey, publicBase, serverMode } from "../server/mode.js";
import { unavailableReason } from "../server/oauth/routes.js";
import { OAuthStore } from "../server/oauth/store.js";
import { OwnerAccount, setupCodeLine } from "../server/owner.js";
import { BUILD, PROTOCOL, VERSION } from "../version.js";
import { BRAND } from "../brand.js";
import { findBrowser } from "../web/browser/find.js";
import { restrictUmask } from "../web/browser/run-as.js";
import { BrowserSession } from "../web/browser/session.js";
import { DedicatedWindow } from "../web/browser/window.js";
import { hubOwnRenderers } from "../web/pc-renderer.js";
import { FAKE_RENDERER_ID, fakeWindow } from "../web/fake-renderer.js";
import { refuseUpgrades, serveExtensionPort } from "../web/extension/hub.js";
import { extensionSource, freshDialogToken, syncExtension } from "../web/extension/install.js";
import { holdWhilePending } from "./approval-hold.js";
import { cliCommands, extensionCommands, pcCommands, serverCommands } from "./cli-commands.js";
import { handleConnection } from "./connection.js";
import { startHttp } from "./http.js";
import { Lifecycle } from "./lifecycle.js";
import { acquireLock, keepLock, releaseLock } from "./lock.js";
import { startControl } from "../web/control/sessions.js";
import { watchStalls } from "./stall-watch.js";
import { compareVersions, RELEASES_URL, UpdateCheck } from "../core/updates.js";
import { closeOrphanSessions } from "../web/control/engines/agent-browser.js";
import { ToolSessions } from "../web/control/tool-session.js";
import { TabSiteSender } from "../web/control/site-fetch.js";
import { signIn } from "../web/control/login.js";
import { WindowsBehind } from "../web/window-behind.js";
import { HubSiteSender } from "../server/site-forward.js";
import { listenPipe, pipeAddress } from "./pipe.js";
import { probeDaemon } from "./probe.js";
import { removeState, writeState, type DaemonState } from "./state.js";

/** Work in flight gets this long to finish when the daemon stops. */
const DRAIN_MS = 10_000;
/** A container gets 10 s from its stop to its end (Docker): the rest of the stop fits in as well. */
const HUB_DRAIN_MS = 7_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.stack ?? e.message : String(e));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `--home <path>` (or `--home=<path>`) wins over the environment. */
function homeArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--home" && argv[i + 1]) return argv[i + 1];
    if (a.startsWith("--home=") && a.length > "--home=".length) return a.slice("--home=".length);
  }
  return undefined;
}

/** Start failures go to daemon.log (when the home is known) and stderr, then the process exits 1. */
async function failStart(p: Paths | undefined, core: Core | undefined, locked: boolean, e: unknown): Promise<never> {
  const message = `daemon failed to start: ${errorText(e)}`;
  try {
    if (p) (core?.log ?? new Logger(join(p.logs, "daemon.log"), new Redactor())).error(message);
  } catch { /* stderr below still has it */ }
  try { process.stderr.write(`${message}\n`); } catch { /* detached: no stderr */ }
  await core?.close().catch(() => {});
  if (p && locked) releaseLock(p);
  process.exit(1);
}

/** Set once the daemon serves: a fatal error then stops it the normal way (lock and daemon.json released). */
let stopOnFatal: ((reason: string) => void) | undefined;

/**
 * An exception nobody caught, or a promise rejection nobody handled, is written to daemon.log (redacted by the core's
 * logger) and stops the daemon cleanly instead of leaving it half alive. `start` covers the time before it serves.
 */
function onFatalErrors(log: () => Logger | undefined, start: (e: unknown) => void): void {
  let seen = false;
  const fatal = (kind: string, e: unknown): void => {
    const message = `daemon stopping after an ${kind}: ${errorText(e)}`;
    try { log()?.error(message); } catch { /* stderr below still has it */ }
    try { process.stderr.write(`${message}\n`); } catch { /* detached: no stderr */ }
    if (seen) return;   // the first one is already stopping the daemon
    seen = true;
    setTimeout(() => process.exit(1), DRAIN_MS + 5_000);   // a stop that hangs still ends
    if (stopOnFatal) stopOnFatal(kind); else start(e);
  };
  process.on("uncaughtException", (e) => fatal("uncaught exception", e));
  process.on("unhandledRejection", (e) => fatal("unhandled promise rejection", e));
}

/**
 * A write to standard output or error whose reader went away (a supervisor that dropped the pipe, a closed terminal)
 * fails with EPIPE as an 'error' event, after the write call returned, so a try/catch around it cannot catch it.
 * Unhandled, that event is an uncaught exception that would stop the daemon (and a restart policy would loop on it).
 * The daemon's record is daemon.log; these streams are only a copy, so their errors are dropped.
 */
function ignoreClosedStdio(): void {
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
}

async function main(): Promise<void> {
  restrictUmask(process.env);   // under run-as: every file from the first one on is the daemon's own (J15)
  ignoreClosedStdio();
  let p: Paths | undefined;
  let core: Core | undefined;
  let locked = false;
  /** Set once the daemon is attached: passes newly signed-in sites to the hub. */
  const loginPush: { fn?: (domains: string[]) => void } = {};
  onFatalErrors(
    () => core?.log ?? (p ? new Logger(join(p.logs, "daemon.log"), new Redactor()) : undefined),
    (e) => { void failStart(p, core, locked, e); },
  );
  try {
    const home: Paths = paths(homeArg(process.argv.slice(2)) ?? homeDir());
    p = home;
    ensureDirs(home);
    if (!(await acquireLock(home, () => probeDaemon(home)))) process.exit(0);   // another daemon runs (or is starting)
    locked = true;
    core = await createCore({ paths: home, reservedToolNames: [...CORE_TOOL_NAMES], onLoginHostsAdded: (d) => loginPush.fn?.(d) });
    await serve(home, core, loginPush);
  } catch (e) {
    await failStart(p, core, locked, e);
  }
}

async function serve(p: Paths, core: Core, loginPush: { fn?: (domains: string[]) => void } = {}): Promise<void> {
  const hubMode = serverMode(core.config.get(), process.argv);
  if (hubMode) {
    // The dedicated browser is one of its renderers only when there is one (the :browser image, a PC); decided once, at
    // start. The user's own browser joins while its extension is paired here (hubRenderers).
    const browser = findBrowser({ configPath: core.config.get().web.browser.path || undefined });
    core.renderers = hubOwnRenderers(core.renderers, browser);
    core.log.info(browser ? `this hub has a browser (${browser.path}): it renders pages itself` : "this hub has no browser: pages are read by attached PCs only");
  }
  // An attached PC (paired with a hub) stays running like a hub does: the hub reaches it over the job stream.
  const attached = !hubMode && attachedMode(core.config.get(), core.vault);
  /** The hub this daemon was started attached to (read once: detach and attach take effect at the restart). */
  const attachedHub = attached ? hubUrl(core.config.get()) : undefined;
  // A locked vault hides the pairing: attached mode is off for this run. Said in the log (and by `hub status`), not silently.
  if (!hubMode && !attached && hubUrl(core.config.get()) !== undefined && core.vault.state !== "unlocked") {
    core.log.warn(`hub.url is set, but the vault is ${core.vault.state}${core.vault.lockedReason ? ` (${core.vault.lockedReason})` : ""}, so this PC cannot use its pairing: `
      + "it answers on its own until the vault opens and the daemon restarts");
  }
  // A browser a killed daemon left on the dedicated profile would hold the profile lock (and a visible window would linger).
  void BrowserSession.shared(core).reapStale().catch((e: unknown) => core.log.warn(`closing a leftover browser failed: ${errorText(e)}`));
  void noteVolumeKey(core.notices, hubMode, core.vault.protection).catch((e: unknown) => core.log.warn(`notice failed: ${errorText(e)}`));
  const toolset = new Toolset(core);
  const sessions = new Set<Session>();
  const daemon: DaemonInfo = { pid: process.pid, version: VERSION, started: core.started, sessions: () => [...sessions], hub: hubMode };
  let httpPort = 0;   // set before the pipe opens, so a tool call can never build a link without a port
  let stopping = false;
  const owner = hubMode ? new OwnerAccount(p, core.clock, core.log) : undefined;
  // The public base is read once: discovery, the Host allow-list, links and /mcp all use this start-time value, so an
  // edit of server.public_url applies everywhere at the next start (the Apps and PCs page says a restart is needed).
  const hubBase = hubMode ? publicBase(core.config.get()) : undefined;
  // Hub mode: the OAuth token store. A locked vault cannot hold its key, so apps cannot sign in until it opens and the
  // daemon restarts; the OAuth endpoints then say so (503) while the rest of the hub runs.
  let oauthStore: OAuthStore | undefined;
  let oauthUnavailable: string | undefined;
  if (hubMode) {
    const ttl = core.config.get().server.oauth;
    try {
      oauthStore = await OAuthStore.open(p, core.vault, core.redactor, core.clock,
        { access_s: ttl.access_ttl_s, refresh_days: ttl.refresh_ttl_days }, (m) => core.log.warn(m));
    } catch (e) {
      // The raw error (it may hold paths) goes to the log only; the public endpoints get a classified reason.
      oauthUnavailable = unavailableReason(e);
      core.log.error(`OAuth sign-in for apps is unavailable: ${errorText(e)}; it works again once the vault opens and the daemon restarts`);
    }
  }
  // Hub mode: attached PCs. Opened after the OAuth store, never at the same time: both load the shared token key, and
  // two first-time loads on a fresh vault could each make a different one.
  let nodeStore: NodeStore | undefined;
  let nodeUnavailable: string | undefined;
  const jobs = new JobHub({ clock: core.clock, onConnect: (_node, send) => sendMirrorTo(core, send) });
  if (hubMode) {
    try {
      nodeStore = await NodeStore.open(p, core.vault, core.redactor, core.clock, (m) => core.log.warn(m));
    } catch (e) {
      nodeUnavailable = unavailableReason(e);
      core.log.error(`attaching PCs is unavailable: ${errorText(e)}; it works again once the vault opens and the daemon restarts`);
    }
  }
  // The new version notice: a hub or a standalone PC asks; an attached PC's calls carry the hub's line.
  if (!attached) {
    core.updates = new UpdateCheck({
      file: join(p.state, "update-check.json"), now: () => core.clock.now(), current: VERSION,
      enabled: () => core.config.get().updates.check && BUILD !== "source",
      log: core.log,
      fetchLatest: async () => {
        const r = await fetch(RELEASES_URL, { headers: { accept: "application/vnd.github+json", "user-agent": BRAND.product }, signal: AbortSignal.timeout(15_000) });
        if (!r.ok) throw new Error(`GitHub answered HTTP ${r.status}`);
        const j = await r.json() as { tag_name?: unknown; html_url?: unknown };
        if (typeof j.tag_name !== "string") throw new Error("the answer had no tag_name");
        core.log.info(`latest Sonbal release: ${j.tag_name} (this one is ${VERSION})`);
        return { version: j.tag_name, url: typeof j.html_url === "string" ? j.html_url : "" };
      },
      ...(nodeStore ? { olderPcs: () => nodeStore.list().filter((n) => compareVersions(n.version, VERSION) < 0).map((n) => ({ name: n.name, version: n.version })) } : {}),
    });
  }
  // Hub mode: the MCP sessions of /mcp (apps over OAuth) and /node/mcp (attached PCs), one pool with one set of limits.
  const mcpPool: McpSessions | undefined = hubMode ? createMcpSessions({ core, toolset, sessions, track: (w) => lifecycle.track(w) }) : undefined;
  let cliRun: ReturnType<typeof cliCommands> | undefined;   // the table needs the admin links, which need the routes below
  let transport: Promise<TransportKey> | undefined;
  const transportKey = (): Promise<TransportKey> => {
    transport ??= TransportKey.open(core.vault, core.redactor, (m) => core.log.warn(m)).catch((e: unknown) => { transport = undefined; throw e; });
    return transport;
  };
  // PCs on this hub's network reach it straight and encrypted, on the same port (design 2026-12-22-home-link).
  const homeKeys = new HomeKeys((id) => nodeStore?.list().some((n) => n.id === id) ?? false);
  const nodeRoutes: NodeRoutes | undefined = hubMode ? createNodeRoutes({
    core, jobs, ...(nodeStore ? { store: nodeStore } : {}), ...(nodeUnavailable ? { unavailable: nodeUnavailable } : {}),
    transportKey, ...(hubBase !== undefined ? { publicBase: hubBase } : {}),
    cli: (c, s) => cliRun!(c, s),
    home: { keys: homeKeys, hosts: () => core.config.get().server.lan_hosts },
    ...(mcpPool && nodeStore ? { mcp: nodeMcp(mcpPool, (id) => nodeStore.list().some((n) => n.id === id), (id, program, called) => nodeStore.used(id, program, called)) } : {}),
    track: (w) => lifecycle.track(w), stopping: () => stopping,
  }) : undefined;
  // Hub mode: the remote MCP endpoint /mcp, guarded by the store's tokens (none while the store is unavailable).
  const remoteMcp: RemoteMcp | undefined = oauthStore === undefined || mcpPool === undefined ? undefined : createRemoteMcp({
    core, toolset, store: oauthStore, base: () => hubBase, sessions,
    track: (w) => lifecycle.track(w), stopping: () => stopping, pool: mcpPool,
  });
  const openUrl = urlOpener(p);   // the OS opener (a recording fake in tests, see urlOpener)
  const admin = createAdmin(core, toolset, {
    port: () => httpPort, open: openUrl,
    server: owner ? {
      publicBase: hubBase, lanHosts: core.config.get().server.lan_hosts, owner,
      oauth: { store: oauthStore, unavailable: oauthUnavailable, fetch: globalFetch },
      ...(remoteMcp ? { mcp: remoteMcp } : {}),
      ...(nodeRoutes ? { node: nodeRoutes } : {}),
      nodes: { ...(nodeStore ? { store: nodeStore } : {}), ...(nodeUnavailable ? { unavailable: nodeUnavailable } : {}), jobs },
      transportKey,
    } : undefined,
    // An attached PC's own pages lead to the hub's while the job stream is up (R19); while standalone they stay here with
    // a banner. The hub's address is the one this daemon started with: a detach before the restart must not lead nowhere.
    attached: () => (attachedHub !== undefined ? {
      hub: attachedHub, up: jobClient?.state === "up", fallback: core.config.get().hub.fallback,
      ...(fallback?.active ? { standalone: fallback.cause ?? "the hub cannot be reached" } : {}),
    } : undefined),
    track: (w) => lifecycle.track(w), stopping: () => stopping,
  });
  registerCoreTools(toolset, core, admin.links, daemon);
  // A trade waiting for a decision opens its approval page on this computer (local sessions only; the core decides),
  // at most once a minute while approvals wait, and its needs_approval answer links to it.
  core.approvalUi = admin.approvalUi;
  const stopMirror = hubMode ? startMirrorBroadcast(core, jobs) : undefined;
  // Who types the line that wakes an AI in its chat: a hub's PCs, or this computer. An attached PC's rooms are its hub's.
  if (hubMode) core.rooms.waking!.desk = deskOfHub(jobs); else if (!attached) core.rooms.waking!.desk = deskHere(core, toolset, hostname());
  if (hubMode) core.nodeJobs = jobs;
  if (hubMode && nodeStore) core.hubMcp = new HubMcp(core, jobs, nodeStore);   // design 7: attached PCs' external MCP servers   // approvals, key links, saved files and local path reads go to attached PCs
  if (hubMode) {
    // B5: which browser each hub session drives. The tool list follows the PCs that can drive one (and the hub's own, once it has one).
    if (hubBase !== undefined) core.userSteps = new UserSteps(core.clock, hubBase);
    core.hubBrowsers = new HubBrowsers(jobs, {
      // This machine's browser: for its own clients always, for the hub's other apps unless the user turned that off.
      hubBrowser: (s) => core.browserTools !== undefined && browserAvailable(core)
        && ((s !== undefined && onThisComputer(s.route)) || core.config.get().hub.browser_control),
      clock: core.clock, store: core.kv,
    });
    core.hubBrowsers.on("changed", () => toolset.emit("changed"));
  }
  // Connectors' via: session requests (design 2026-12-18-browser-session-requests): from a tab of this computer's browser
  // (core.browserTools, read at each request), or on a hub from the PC its session's browser calls go to.
  const tabSender = new TabSiteSender({ tools: () => core.browserTools, login: () => ({ core, signIn }) });
  core.siteSender = hubMode ? new HubSiteSender(core, tabSender) : tabSender;

  // An attached PC answers on its own while the hub cannot be reached (design 6.5): such sessions' answers carry the
  // notice and keyed connectors run on half their limits (SessionInfo.standalone); on return the records go up.
  const deviceToken = (): string => core.vault.kvGet(HUB_NS, "device_token")?.value ?? "";
  // Internal kv values are not redaction patterns by themselves; the device token must never reach a log or an answer.
  if (attached) core.redactor.register(deviceToken());
  // A press in this PC's browser is judged on the hub: it has the models' key, and its To do page is the one the user sees.
  /** The encrypted way over the home network; its fetch falls back to hub.url (design 2026-12-22-home-link). */
  const home = attachedHub === undefined ? undefined : new HomeLink({
    base: attachedHub, token: deviceToken, nodeId: () => core.vault.kvGet(HUB_NS, "node_id")?.value,
    enabled: () => core.config.get().hub.home_link, hubKey: () => checkedKey(core, { base: attachedHub, fetch }),
    onChange: () => { moveStream(); }, log: (m) => core.log.info(m),
  });
  const hubFetch: typeof fetch = home?.fetch ?? fetch;
  /** The job stream moves to the home network once that is up, between two jobs. */
  let streamAtHome = false;
  let moving: NodeJS.Timeout | undefined;
  const moveStream = (): void => {
    clearTimeout(moving);
    if (home?.state !== "up" || streamAtHome || jobClient?.state !== "up") return;
    if (jobClient.running === 0) { jobClient.reconnect(); return; }
    moving = setTimeout(moveStream, 2_000);
    moving.unref();
  };
  if (attached) core.filter.pc = hostname();   // the name a PC pairs with unless another was given
  if (attached) core.filter.remote = (press, client) => askFilter({ base: hubUrl(core.config.get())!, fetch: hubFetch, token: deviceToken() }, press, client);
  if (attached) core.filter.remotePieces = (texts, url, client, signal) => askPieces({ base: hubUrl(core.config.get())!, fetch: hubFetch, token: deviceToken() }, texts, url, client, signal);
  if (attached) core.filter.follow(() => askGate({ base: hubUrl(core.config.get())!, fetch: hubFetch, token: deviceToken() }));
  core.rooms.start();
  void core.filter.warm({ id: "filter", client: "daemon", route: "local", capabilities: {} }).catch((e: unknown) => core.log.warn(`filter: not ready ahead: ${String(e)}`));
  const fallback = attached ? new Fallback({
    paths: p, clock: core.clock, audit: core.audit,
    upload: auditUploader({ hubBase: hubUrl(core.config.get())!, token: deviceToken, fetch: hubFetch }),
    log: (m) => core.log.info(m), onRepair: core.repairs.report, graceMs: 3_000,
  }) : undefined;

  const token = randomBytes(24).toString("base64url");
  let state: DaemonState | undefined;
  let pipeServer: Server | undefined;
  let http: Awaited<ReturnType<typeof startHttp>> | undefined;
  let extensionPort: Awaited<ReturnType<typeof serveExtensionPort>> | undefined;
  let jobClient: JobClient | undefined;
  let stopCapabilityRefresh: (() => void) | undefined;
  let relayed = 0;   // tool calls relayed to the hub since this daemon started (`hub status`)
  const readGrants = new ReadGrants();   // paths this PC's relay sent in connector_add calls: the only ones read_file reads

  // Once stopping: no new connections, new tool/CLI calls are refused (see handleConnection), running work drains.
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    core.log.info(`daemon stopping (${reason})`);
    pipeServer?.close();
    // A hub keeps listening while running work drains: an attached PC's answer comes as a request of its own.
    if (!hubMode) http?.server.close();
    extensionPort?.server.close();
    // Work under way first, the hub's jobs here included: closing the browser sessions would break off a click half done.
    jobClient?.quiesce();
    const until = Date.now() + (hubMode ? HUB_DRAIN_MS : DRAIN_MS);
    const busy = (): number => lifecycle.inflight() + (jobClient?.running ?? 0);
    while (busy() > 0 && Date.now() < until) await sleep(50);
    if (busy() > 0) core.log.warn(`daemon stopped with ${busy()} request(s) still running`);
    http?.server.close();
    // The sessions' clients close and their secrets go; their tabs and ownership (in kv) stay for the next daemon.
    await core.control?.sessions.close().catch((e: unknown) => core.log.error(`closing the browser sessions failed: ${errorText(e)}`));
    jobClient?.stop();
    home?.stop();
    stopCapabilityRefresh?.();
    fallback?.stop();
    stopMirror?.();
    jobs.closeAll();
    await mcpPool?.closeAll().catch((e: unknown) => core.log.error(`closing MCP sessions failed: ${errorText(e)}`));
    try { nodeStore?.flush(); } catch (e) { core.log.error(`saving attached PC times failed: ${errorText(e)}`); }
    try { oauthStore?.flush(); } catch (e) { core.log.error(`saving OAuth connection times failed: ${errorText(e)}`); }
    // A sign-in in the open window is recorded before the browser goes (its cookies are read once more).
    await DedicatedWindow.shared(core).flush().catch((e: unknown) => core.log.error(`recording the signed-in sites failed: ${errorText(e)}`));
    await BrowserSession.closeShared(core).catch((e: unknown) => core.log.error(`closing the dedicated browser failed: ${errorText(e)}`));
    // After the dedicated browser: the reads reach it (and the window's last cookie reading) through the gate's reader scope.
    await core.control?.gate.close().catch(() => {});
    await core.close().catch((e: unknown) => core.log.error(`closing the core failed: ${errorText(e)}`));
    if (state) removeState(p, state);
    releaseLock(p);
    process.exit(0);
  };

  stopOnFatal = (reason) => { void shutdown(reason); };
  const stopBeat = keepLock(p, (pid) => { void shutdown(`another daemon, pid ${pid}, has taken its place`); });
  process.once("exit", stopBeat);

  const lifecycle = new Lifecycle({
    idleMs: () => core.config.get().daemon.idle_exit_minutes * 60_000,
    alwaysOn: () => hubMode || attached || core.config.get().daemon.always_on,   // a hub, and a PC attached to one, never idle out
    onIdle: () => { void shutdown("idle"); },
  });
  // Design 6.1: no idle exit while a trade approval waits for a person (until it is decided, run or expired).
  holdWhilePending(core.approvals, (w) => lifecycle.hold(w), { now: () => core.clock.now(), warn: (m) => core.log.warn(m) });
  // R3: no idle exit while the user's visible window is open (stopping would close it under them).
  DedicatedWindow.shared(core).holdWith((open) => lifecycle.hold(open));

  const serverTable = serverCommands(owner, {
      ...(oauthStore ? { store: oauthStore } : {}), ...(oauthUnavailable ? { unavailable: oauthUnavailable } : {}),
      ...(hubBase !== undefined ? { publicBase: hubBase } : {}), known: toolset.scopeKnown(),
    }, {
      ...(nodeStore ? { store: nodeStore } : {}), ...(nodeUnavailable ? { unavailable: nodeUnavailable } : {}), jobs, transportKey,
    });
  const cli = cliCommands(core, admin.links, daemon, {
    ...serverTable,
    ...pcCommands({
      serverFlag: process.argv.includes("--server"), port: () => httpPort,
      hubMode, server: serverTable,
      // `attach` replaces the device token: the link to the earlier hub ends first (the CLI restarts the daemon after).
      beforeSwitch: () => { jobClient?.stop(); jobClient = undefined; fallback?.stop(); },
      status: () => hubStatus({ core, attached, jobs: () => jobClient, ...(fallback ? { fallback } : {}), relayed: () => relayed, home: () => home, fetch: hubFetch }),
    }),
    ...extensionCommands({ port: () => extensionPort?.port ?? 0 }),
  });
  cliRun = cli;
  pipeServer = createServer((sock) => {
    if (stopping) { sock.destroy(); return; }
    handleConnection(sock, {
      token, core, toolset, lifecycle, daemon, sessions,
      onStop: () => { void shutdown("stop requested"); },
      cli,
      stopping: () => stopping,
      hub: () => {
        const config = core.config.get();
        if (hubMode || !attachedMode(config, core.vault)) return undefined;
        return {
          base: hubUrl(config)!, token: deviceToken, fetch: hubFetch,
          ...(fallback ? { fallback } : {}),
          onRelayed: () => { relayed++; },
          onReadPath: (path) => readGrants.grant(path),
          // The relay found the hub unreachable while the job stream still looks up: check it now, so its next "up"
          // (which ends standalone mode) or "down" comes at once.
          onDown: () => { if (jobClient?.state === "up") jobClient.reconnect(); },
        };
      },
    });
  });
  pipeServer.on("error", (e) => core.log.error(`pipe server error: ${errorText(e)}`));

  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? (["SIGBREAK"] as const) : [])];
  for (const s of signals) process.on(s, () => { void shutdown(s); });

  http = await startHttp(
    hubMode
      ? { ...listenAddress(core.config.get()), fallbackToFreePort: false }
      : { host: "127.0.0.1", port: core.config.get().admin.port, fallbackToFreePort: true },
    admin.handler,
  );   // before the pipe: tools need the port for links
  httpPort = http.port;
  core.mcpCatalog.retryAll();   // a server asked for its tools before this had no address to come back to for a sign-in
  if (hubMode) serveHomeLink(http.server, homeKeys, admin.handler);
  refuseUpgrades(http.server);
  core.extension.behind = new WindowsBehind();
  extensionPort = await serveExtensionPort(core.extension);
  // The installed extension's folder gets this daemon's build (when it differs), and the port it connects to and this
  // run's handshake secret (always). The dialog token is new at each start (a token a page in a reading tab captured
  // stops working at the next one), which also makes a new installed build: a connected extension reloads the new files.
  try {
    syncExtension({ source: extensionSource(), dir: p.extensionDir, port: extensionPort.port, secret: core.extension.secret, log: core.log, token: freshDialogToken(), tokenFile: p.extensionToken });
  } catch (e) {
    core.log.warn(`updating the browser extension's folder ${p.extensionDir} failed: ${errorText(e)}`);
  }
  // No connector request may reach the admin page (it also serves the one-time sign-in links). Set before the gate starts,
  // so an extension that links up at once is told the admin origins with the first admin.block (m6).
  core.selfOrigins = localOrigins(http.port);
  if (hubBase !== undefined) core.selfOrigins.add(originOf(hubBase));
  // The CDP gate: a loopback port of its own, with the browser sessions behind it (a hub has one only when it has a browser of its own) (their
  // ownership kept in kv is noted here and taken back when the same key opens again).
  try {
    core.control = await startControl(core);
    if (core.control?.gate.port !== undefined) core.log.info(`CDP gate listening on port ${core.control.gate.port}`);
    // The browser tools' sessions, with the tracker's undelivered results for their status (P21: tools read it when called).
    if (core.control) {
      core.browserTools = new ToolSessions(core.control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
      core.hubBrowsers?.emit("changed");   // a hub's own browser joins the tool list
      // The agent-browser daemons the last run left behind get their one `close` (best effort, never installs the engine).
      void closeOrphanSessions(core, core.control.sessions.storedIds()).catch((e: unknown) => core.log.warn(`closing the engines the last run left behind failed: ${errorText(e)}`));
    }
  } catch (e) {
    core.log.warn(`starting the CDP gate failed: ${errorText(e)}`);
  }
  if (stopping) { http.server.close(); extensionPort.server.close(); return; }

  const pipe = pipeAddress(p);
  await listenPipe(pipeServer, pipe);
  if (stopping) { pipeServer.close(); http.server.close(); extensionPort.server.close(); return; }   // a signal came during start-up: shutdown finishes the exit

  state = { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe, httpPort: http.port, token, started: core.started };
  writeState(p, state);
  lifecycle.start();   // idle time counts only once clients can find the daemon (no stale daemon.json on a quick idle exit)
  core.log.info(`daemon ${VERSION} listening (pid ${process.pid}, http port ${http.port})`);
  const stopStallWatch = watchStalls({
    now: () => Date.now(),
    every: (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return () => clearInterval(t); },
    warn: (m) => core.log.warn(m),
    snapshot: () => `${sessions.size} MCP sessions, ${lifecycle.inflight()} requests running, ${Math.round(process.memoryUsage().heapUsed / 1_048_576)} MB heap`,
  });
  process.once("exit", stopStallWatch);
  if (attached) {
    const base = hubUrl(core.config.get())!;
    /** The hub's public address, told at each greeting: `open_url` jobs may use it as well as hub.url. */
    let hubPublic: string | undefined;
    // What this PC tells the hub it can do, and the sites it signed in to (POST /node/push). A failed push is logged;
    // the capabilities go again at the next connect or change. Every connect sends all the sites this PC signed in to
    // (the hub keeps the ones it has), so one recorded before attaching, or whose push failed, reaches it too.
    let sentCapabilities: string | undefined;
    const link = (): ReturnType<typeof attachedLink> => attachedLink(core, hubFetch);
    const pushCapabilities = (): void => {
      const l = link();
      if (!l) return;
      const list = pcCapabilities(core);
      const key = [...list].sort().join(",");
      void pushToHub(l, { kind: "capabilities", capabilities: list, version: VERSION }).then(
        () => { sentCapabilities = key; },
        (e: unknown) => { sentCapabilities = undefined; core.log.warn(`telling the hub what this PC can do failed: ${errorText(e)}`); },
      );
    };
    const sitesFailed = (e: unknown): void => {
      core.log.warn(`telling the hub which sites this PC signed in to failed (tried again at the next connect): ${errorText(e)}`);
    };
    const pushAllSites = (): void => {
      const l = link();
      if (l) void syncLoginHosts(l, core.loginHosts).catch(sitesFailed);
    };
    loginPush.fn = (d) => {
      const l = link();
      if (l && jobClient?.state === "up") void pushLoginHosts(l, d).catch(sitesFailed);
    };
    // The external MCP servers' catalog (design 7 section 7): at each connect, and 2 s after the list changes.
    let mcpTimer: NodeJS.Timeout | undefined;
    let sentMcp: string | undefined;   // what the hub has from this connection
    const pushMcp = (onlyChanged = false): void => {
      const l = link();
      if (!l) return;
      const { catalog, dropped } = hubCatalog(core);
      notSentToHub.ids = dropped;
      if (dropped.length) core.log.warn(`MCP servers not sent to the hub (catalog too large): ${dropped.join(", ")}`);
      const text = JSON.stringify(catalog);
      if (onlyChanged && text === sentMcp) return;
      sentMcp = undefined;
      void pushMcpCatalog(l, catalog).then(() => { sentMcp = text; }, (e: unknown) => core.log.warn(`telling the hub this PC's MCP servers failed (tried again at the next change or connect): ${errorText(e)}`));
    };
    const mcpChanged = (): void => {
      if (jobClient?.state !== "up") return;
      if (mcpTimer) clearTimeout(mcpTimer);
      mcpTimer = setTimeout(() => { mcpTimer = undefined; pushMcp(true); if ([...pcCapabilities(core)].sort().join(",") !== sentCapabilities) pushCapabilities(); }, 2_000);
      mcpTimer.unref();
    };
    core.mcpCatalog.on("changed", mcpChanged);
    core.registry.on("changed", mcpChanged);
    const refresh = setInterval(() => {
      if (jobClient?.state === "up" && [...pcCapabilities(core)].sort().join(",") !== sentCapabilities) pushCapabilities();
    }, 60_000);
    refresh.unref();
    stopCapabilityRefresh = () => clearInterval(refresh);
    // The home way first, so the stream opens on it at once; a slow hub address does not hold the start for long.
    if (home) await Promise.race([home.start(), sleep(3_000)]);
    if (stopping) return;
    jobClient = startJobClient({
      fetch: hubFetch,
      onConnected: () => { pushCapabilities(); pushAllSites(); pushMcp(); },
      hubBase: base,
      token: deviceToken,
      handlers: {
        // The test-only fake renderer (RENDERER_ENV=fake) records browser.open's addresses instead of showing a window.
        ...createWebJobHandlers(core, core.renderers.some((r) => r.id === FAKE_RENDERER_ID) ? { window: fakeWindow(p) } : {}),
        // B5: the hub's browser calls and sign-in requests run here, on this PC's own browser, vault and policy.
        ...createBrowserJobHandlers(core, toolset, { links: admin.links }),
        // Design 7: the hub's calls to this PC's external MCP servers.
        ...createMcpJobHandlers(core),
        [NUDGE_JOB]: nudgeHere(core, toolset),
        ...createJobHandlers({
        hubOrigin: base, publicOrigin: () => hubPublic, notices: core.notices, openUrl,
        save: (data, name) => saveAnswer({ data, name, paths: p, config: core.config.get(), redactor: core.redactor, route: "local" }),
        saveOriginal: (bytes, name) => saveOriginal({ bytes, name, paths: p, config: core.config.get(), route: "local" }),
        readGrants, home: p.home,
        }),
      },
      onMirror: async (data) => {
        const r = await applyMirror(core, data);
        if (r.changed.length > 0) core.log.info(`hub settings applied (${r.changed.join(", ")})`);
      },
      // Design 6.10 at run time: every (re)connection greets the hub again; another minor version or a changed key refuses it.
      check: async () => {
        const r = await linkCheck(core, base, hubFetch);
        if (r.publicUrl !== undefined) hubPublic = r.publicUrl;
        return r.refusal;
      },
      // The job stream is the hub-health signal: down enters standalone mode, up ends it (and uploads the audit records).
      onState: (state, cause, refused) => {
        core.log.info(`hub job stream ${state}${cause ? ` (${cause})` : ""}`);
        streamAtHome = state === "up" && home?.state === "up";
        if (state === "up" && !streamAtHome) void home?.check();   // the hub may just have restarted: it needs a new key
        if (state === "down") fallback?.enter(cause ?? "the job stream to the hub is down", refused === true);
        else void fallback?.leave().catch((e: unknown) => core.log.warn(`uploading this PC's audit records to the hub failed (tried again on the next return): ${e instanceof Error ? e.message : String(e)}`));
      },
      retryCapS: () => fallback?.retryCapS(),
      log: (m) => core.log.info(m),
    });
  }
  // Design 6.1: a hub with no owner password prints one setup code (single use, so it is not masked). It also goes to
  // standard output, which is where a container's log is read.
  if (owner && !owner.hasPassword()) {
    const line = setupCodeLine(owner.newSetupCode());
    core.log.info(line);
    try { process.stdout.write(`${line}\n`); } catch { /* detached: no stdout (a reader that went away: ignoreClosedStdio) */ }
  }
}

main().catch((e: unknown) => failStart(undefined, undefined, false, e));
