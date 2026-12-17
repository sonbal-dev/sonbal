// Browser-level CDP methods (B1, design 5 6.2): Target.*, Browser.* and Storage.* are answered here and never reach the
// user's browser as such. A client connected to a browser session sees only that session's tabs (`scope.owned()`), and
// every method that takes a targetId resolves it against them first: a user's tab, or another session's, is "No target
// with given id found" and nothing is sent to the backend. Nothing here closes or reaches the user's browser itself
// (`Browser.close` is a no-op).
import { randomBytes } from "node:crypto";
import { SonbalError, type Cause } from "../../core/types.js";
import { registrableDomain } from "../login-hosts.js";
import { CdpError, INVALID_PARAMS, METHOD_NOT_FOUND, SERVER_ERROR, SESSION_NOT_FOUND, type CdpEvent, type ClientState } from "./cdp.js";
import type { ControlEventKind } from "./events.js";
import { gateVersion, PROTOCOL_VERSION } from "./gate.js";
import type { AttachResult, Backend, TabInfo } from "./types.js";

export { CdpError, METHOD_NOT_FOUND, type ClientState } from "./cdp.js";

/**
 * A permission this session granted, with the value the user had before (for the record: `Browser.resetPermissions` and
 * the session's end give it back by taking Sonbal's rule away, which puts that value back exactly).
 */
export interface PermissionGrant {
  origin: string; permission: string; previous: string;
  /** The browser it was granted in (Backend.browserId): it is put back there only (P2). */
  browserId?: string;
  /** When a sweep first found that browser away (epoch ms): dropped GRANT_KEEP_MS later (N4). */
  awaySince?: number;
}

/** What browser-level emulation needs of a control session; the session (Task 10) implements it. */
export interface BrowserScope {
  backend: Backend;
  /** The session's own tabs. */
  owned(): TabInfo[];
  owns(tabId: number): boolean;
  /** Opens a tab for the session (it is owned from then on) and answers its info, with how it was armed. */
  openTab(url: string): Promise<TabInfo & { armed?: AttachResult }>;
  /** The windows the session created (its tabs in any other window were taken from the user: read-only). */
  sessionWindows(): number[];
  /** The permissions granted through `Browser.grantPermissions`, kept by the session (in the kv) until reset. */
  grants: {
    record(g: PermissionGrant): void; list(): PermissionGrant[]; clear(): void;
    /** Whether another live session of the same browser holds the same grant: it is not given back yet (I2). */
    shared?(g: PermissionGrant): boolean;
  };
  /** Tells the session an event worth a record (`cookies.cleared`, `tab.blocked`, `target.unattachable`). */
  report?(kind: ControlEventKind, detail: Record<string, unknown>): void;
  /** The root sessionId a client uses for a tab. */
  tabSession(clientId: string, tabId: number): string;
  /** Browser-level methods nobody emulated, by name and count (for `status --cdp`). */
  unemulated: Map<string, number>;
  /** Page-session methods the relay refused (relay.ts PAGE_SESSION_RULES), by name and count (for `status --cdp`). */
  refused?: Map<string, number>;
}

/** At most this many method names are counted one by one; the rest count under "other". */
export const UNEMULATED_MAX = 200;

/** Counts one call of `method` in `counts` (unemulated or refused): at most UNEMULATED_MAX names, the rest as "other". */
export function countMethod(counts: Map<string, number>, method: string): void {
  const key = counts.has(method) || counts.size < UNEMULATED_MAX ? method : "other";
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/** The id of the `browser` target (`Target.getTargetInfo` without an id, `Target.attachToBrowserTarget`). */
export const BROWSER_TARGET_ID = "sonbal-browser";
/**
 * The browser context every session tab is in, as its TargetInfo names it. Chrome always names one, and Playwright's
 * connectOverCDP requires it: an attachedToTarget without browserContextId fails its assertion, so newPage and the tabs
 * a session already holds would never become pages. Not listed by getBrowserContexts, like Chrome's default context.
 */
export const DEFAULT_CONTEXT_ID = "sonbal-default-context";

type Params = Record<string, unknown>;
type Bounds = { left: number; top: number; width: number; height: number; windowState: string };

const NOT_OWNED = (): CdpError => new CdpError(INVALID_PARAMS, "No target with given id found", { cause: "tab_not_owned" });
const invalid = (message: string, cause?: Cause): CdpError => new CdpError(INVALID_PARAMS, message, cause ? { cause } : undefined);

/** A tab Chrome would list: attached to the session, attachable, and with a target id. */
const attachable = (t: TabInfo): boolean => t.attachable && t.targetId !== undefined;

/**
 * A tab's TargetInfo for a client; `openerId` names the tab that opened it when the session holds that tab too (a pop-up),
 * which can then reach its opener (`canAccessOpener`, as Chrome reports a window.open pop-up).
 */
function targetInfo(scope: BrowserScope, client: ClientState, t: TabInfo): Record<string, unknown> {
  const openerId = t.openerTabId === undefined ? undefined : scope.owned().find((x) => x.tabId === t.openerTabId)?.targetId;
  return {
    targetId: t.targetId, type: "page", title: t.title, url: t.url, attached: client.roots.has(t.tabId), canAccessOpener: openerId !== undefined,
    ...(openerId !== undefined ? { openerId } : {}), browserContextId: DEFAULT_CONTEXT_ID,
  };
}

/** Sends an event to the client, on the session `via` names (undefined: the browser level). */
function event(client: ClientState, method: string, params: Params, via?: string): void {
  const e: CdpEvent = { method, params, ...(via !== undefined ? { sessionId: via } : {}) };
  client.send(e);
}

const blocked = (): CdpError => new CdpError(SERVER_ERROR, "a dialog is open in this tab", { cause: "blocked_by_dialog" });
const unattachable = (): CdpError => new CdpError(SERVER_ERROR, "Cannot attach to this target", { cause: "unattachable" });
const isBlocked = (r: AttachResult): boolean => "blocked" in r;

/** The tabs a client was told of with `targetCreated`, so a tab is announced once. */
const announced = new WeakMap<ClientState, Set<number>>();
const announcedOf = (client: ClientState): Set<number> => { let s = announced.get(client); if (!s) { s = new Set(); announced.set(client, s); } return s; };

function announce(scope: BrowserScope, client: ClientState, t: TabInfo): void {
  const seen = announcedOf(client);
  if (seen.has(t.tabId)) return;
  seen.add(t.tabId);
  event(client, "Target.targetCreated", { targetInfo: targetInfo(scope, client, t) });
}

/** The owned tab a targetId names; anything else is "No target with given id found". */
function ownedTarget(scope: BrowserScope, targetId: unknown, o: { listed?: boolean } = {}): TabInfo {
  if (typeof targetId !== "string" || targetId === "") throw NOT_OWNED();
  const t = scope.owned().find((x) => x.targetId === targetId);
  if (!t || !scope.owns(t.tabId)) throw NOT_OWNED();
  // A tab Chrome would not list (not attachable) is not found where the client asks for its info.
  if (o.listed && !attachable(t)) throw new CdpError(INVALID_PARAMS, "No target with given id found");
  return t;
}

/**
 * Gives the client a root session for the tab and tells it, before anything is answered. `via`: the session the attach
 * came on (a browser-target session); Chrome sends the event there.
 */
function attachedEvent(scope: BrowserScope, client: ClientState, t: TabInfo, via?: string): string {
  const existing = client.roots.get(t.tabId);
  if (existing !== undefined) return existing;
  const sessionId = scope.tabSession(client.id, t.tabId);
  client.roots.set(t.tabId, sessionId);
  event(client, "Target.attachedToTarget", { sessionId, targetInfo: { ...targetInfo(scope, client, t), attached: true }, waitingForDebugger: false }, via);
  return sessionId;
}

/**
 * A second attach of a tab the client holds (G1): a new session of its own, as Chrome gives one per attach. Handing back
 * the root made Playwright's `newCDPSession(page)` take over the page's own session (the page hung) and its `detach()`
 * detached the page.
 */
function separateSession(client: ClientState, t: TabInfo, via: string | undefined, info: Record<string, unknown>): string {
  const sessionId = randomBytes(16).toString("hex").toUpperCase();
  let all = client.separate;
  if (!all) { all = new Map(); client.separate = all; }
  all.set(sessionId, { tabId: t.tabId, via, domains: new Set() });
  event(client, "Target.attachedToTarget", { sessionId, targetInfo: { ...info, attached: true }, waitingForDebugger: false }, via);
  return sessionId;
}

/** Detaches one of the client's separate sessions: it is told on the session it was attached from; the page's stays. */
export function detachSeparate(scope: BrowserScope, client: ClientState, sessionId: string): boolean {
  const s = client.separate?.get(sessionId);
  if (!s) return false;
  client.separate!.delete(sessionId);
  client.separateGone?.(sessionId);
  const targetId = scope.owned().find((x) => x.tabId === s.tabId)?.targetId;
  event(client, "Target.detachedFromTarget", { sessionId, ...(targetId !== undefined ? { targetId } : {}) }, s.via);
  return true;
}

/** Attaches a tab for a client that auto-attaches; a tab that cannot be (or is blocked) is skipped and reported. */
async function autoAttachTab(scope: BrowserScope, client: ClientState, t: TabInfo, armed?: AttachResult): Promise<void> {
  if (client.roots.has(t.tabId)) return;
  try {
    const r = armed ?? await scope.backend.attach(t.tabId);
    if (isBlocked(r)) { scope.report?.("tab.blocked", { tabId: t.tabId }); return; }
    attachedEvent(scope, client, t);
  } catch (e) {
    scope.report?.("target.unattachable", { tabId: t.tabId, cause: e instanceof SonbalError ? e.cause : "unattachable" });
  }
}

/**
 * A tab joined the session (opened by it or taken): the client hears `targetCreated` once when discovering and gets a root
 * session when auto-attaching. The session (Task 10) calls this for later tabs; `Target.createTarget` uses it too. A tab
 * the session does not own, or that cannot be attached, is not announced. `o.armed` is how the tab was already attached.
 */
export async function tabAppeared(scope: BrowserScope, client: ClientState, t: TabInfo, o: { armed?: AttachResult } = {}): Promise<void> {
  if (!scope.owns(t.tabId) || !attachable(t)) return;
  if (client.discover) announce(scope, client, t);
  if (client.autoAttach) await autoAttachTab(scope, client, t, o.armed);
}

/** A window one of the session's tabs is in; anything else is refused. */
const windowOf = (scope: BrowserScope, windowId: unknown): number => {
  if (typeof windowId !== "number" || !scope.owned().some((t) => t.windowId === windowId)) {
    throw invalid("Browser window not found", "tab_not_owned");
  }
  return windowId;
};

async function bounds(scope: BrowserScope, windowId: number): Promise<Bounds> {
  const w = await scope.backend.window(windowId);
  if (!w) throw new CdpError(SERVER_ERROR, "Browser window not found");
  return { left: w.left, top: w.top, width: w.width, height: w.height, windowState: w.state };
}

/** The tab Storage.* reads through: one the client holds a root for, else the session's first attachable tab. */
async function cookieTab(scope: BrowserScope, client: ClientState): Promise<number> {
  const tabs = scope.owned().filter(attachable);
  const t = tabs.find((x) => client.roots.has(x.tabId)) ?? tabs[0];
  if (!t) throw new CdpError(SERVER_ERROR, "no tab is open in this session");
  if (!client.roots.has(t.tabId) && isBlocked(await scope.backend.attach(t.tabId))) throw blocked();
  return t.tabId;
}

const originOf = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined; } catch { return undefined; }
};

/** The origins of the session's own tabs (web pages only). */
function ownedOrigins(scope: BrowserScope): string[] {
  return [...new Set(scope.owned().map((t) => originOf(t.url)).filter((o): o is string => o !== undefined))];
}

/** The registrable domains (sites) of the session's own tabs: what its cookie and storage wipes may reach. */
export function ownedSites(scope: BrowserScope): Set<string> {
  return new Set(ownedOrigins(scope).map((o) => registrableDomain(new URL(o).hostname)));
}

const COOKIE_METHODS: Record<string, string> = {
  "Storage.getCookies": "Network.getAllCookies",
  "Storage.setCookies": "Network.setCookies",
};

/**
 * `Storage.clearCookies` in the user's everyday profile: only the cookies of the registrable domains the session's tabs are
 * on are deleted, one by one; every other site's cookies stay. The session is told how many (a count, never a name).
 */
export async function clearOwnedCookies(scope: BrowserScope, tabId: number): Promise<unknown> {
  const sites = ownedSites(scope);
  const all = (await scope.backend.send(tabId, undefined, "Network.getAllCookies", {})) as { cookies?: { name: string; domain: string; path: string }[] };
  let count = 0;
  for (const c of all.cookies ?? []) {
    if (!sites.has(registrableDomain(c.domain))) continue;
    await scope.backend.send(tabId, undefined, "Network.deleteCookies", { name: c.name, domain: c.domain, path: c.path });
    count++;
  }
  scope.report?.("cookies.cleared", { count });
  return {};
}

/**
 * Answers one browser-level command from a client, or throws a `CdpError`. `via`: the session it came on (a
 * browser-target session), undefined for the browser level itself; attach and detach events go there, as Chrome sends them.
 */
export async function browserLevel(scope: BrowserScope, client: ClientState, method: string, params: Params, via?: string): Promise<unknown> {
  switch (method) {
    case "Target.setDiscoverTargets": {
      client.discover = params.discover === true;
      if (client.discover) {
        announcedOf(client).clear();
        for (const t of scope.owned().filter(attachable)) announce(scope, client, t);
      }
      return {};
    }
    case "Target.getTargets":
      return { targetInfos: scope.owned().filter(attachable).map((t) => targetInfo(scope, client, t)) };
    case "Target.getTargetInfo":
      if (params.targetId === undefined || params.targetId === "") {
        return { targetInfo: { targetId: BROWSER_TARGET_ID, type: "browser", title: "", url: "", attached: true, canAccessOpener: false } };
      }
      return { targetInfo: targetInfo(scope, client, ownedTarget(scope, params.targetId, { listed: true })) };
    case "Target.attachToTarget": {
      const t = ownedTarget(scope, params.targetId);
      if (params.flatten === false) throw invalid("Only flatten sessions are supported");
      if (!attachable(t)) throw unattachable();
      // A tab the client holds already gets a session of its own (G1); its attachment stands, so nothing is asked of it.
      if (client.roots.has(t.tabId)) return { sessionId: separateSession(client, t, via, targetInfo(scope, client, t)) };
      if (isBlocked(await scope.backend.attach(t.tabId))) throw blocked();
      return { sessionId: attachedEvent(scope, client, t, via) };
    }
    case "Target.attachToBrowserTarget":
      // A browser-target session carries browser-level commands; the relay (Task 9) routes them back here.
      return { sessionId: `browser-${client.id}` };
    case "Target.setAutoAttach": {
      if (params.flatten === false) throw invalid("Only flatten sessions are supported");
      client.autoAttach = params.autoAttach === true;
      // Existing tabs were announced when discovery was turned on; only the root sessions are new here, and one tab that
      // fails must not leave the others unattached.
      if (client.autoAttach) for (const t of scope.owned().filter(attachable)) await autoAttachTab(scope, client, t);
      return {};
    }
    case "Target.createTarget": {
      const url = typeof params.url === "string" && params.url !== "" ? params.url : "about:blank";
      const tab = await scope.openTab(url);
      const fail = async (e: CdpError): Promise<never> => { await scope.backend.closeTab(tab.tabId).catch(() => {}); throw e; };
      if (tab.targetId === undefined) return fail(new CdpError(SERVER_ERROR, "Failed to open a new target"));
      // A tab that came up with a dialog open is not left behind (the client gets the error and no target id).
      if (tab.armed && isBlocked(tab.armed)) return fail(blocked());
      if (client.autoAttach && !tab.attachable) return fail(unattachable());
      // Chrome (and Playwright, which relies on it) hears attachedToTarget before the answer.
      await tabAppeared(scope, client, tab, tab.armed ? { armed: tab.armed } : {});
      // An auto-attaching client must hear attachedToTarget with the targetId: a tab that could not be attached is closed.
      if (client.autoAttach && !client.roots.has(tab.tabId)) return fail(unattachable());
      return { targetId: tab.targetId };
    }
    case "Target.closeTarget": {
      const t = ownedTarget(scope, params.targetId);
      await scope.backend.closeTab(t.tabId);
      return { success: true };
    }
    case "Target.activateTarget": {
      // Only the tab becomes the active one of its window. The window is never focused or raised: a minimized one would
      // come up in front of the user (J7, 6.3).
      const t = ownedTarget(scope, params.targetId);
      await scope.backend.updateTab(t.tabId, { active: true });
      return {};
    }
    case "Target.detachFromTarget": {
      const sessionId = params.sessionId;
      if (typeof sessionId === "string" && detachSeparate(scope, client, sessionId)) return {};
      const entry = [...client.roots].find(([, sid]) => sid === sessionId);
      if (!entry) throw new CdpError(SESSION_NOT_FOUND, "No session with given id");
      // The tab's separate sessions go with its root (GF round 1): none is left behind, and their Fetch patterns leave.
      for (const [sid, sep] of [...(client.separate ?? [])]) if (sep.tabId === entry[0]) detachSeparate(scope, client, sid);
      client.roots.delete(entry[0]);
      const t = scope.owned().find((x) => x.tabId === entry[0]);
      event(client, "Target.detachedFromTarget", { sessionId: entry[1], targetId: t?.targetId });
      return {};
    }
    case "Target.getBrowserContexts":
      return { browserContextIds: [] };

    case "Browser.getVersion": {
      const v = gateVersion(scope.backend.version());
      return { protocolVersion: PROTOCOL_VERSION, product: v.product, revision: v.revision, userAgent: v.userAgent, jsVersion: "" };
    }
    // Browser.setDownloadBehavior is routed by Sonbal (7.5): a session tab's downloads go to the session's own folder and
    // then into Sonbal's file folder (SessionDownloads), so a client's own behaviour is answered and never applied.
    case "Browser.close":
    case "Browser.setDownloadBehavior":
      return {};
    case "Browser.grantPermissions": {
      const permissions = params.permissions;
      if (!Array.isArray(permissions) || !permissions.every((p) => typeof p === "string")) throw invalid("permissions must be a list of names");
      const owned = ownedOrigins(scope);
      let origins = owned;
      if (params.origin !== undefined) {
        const origin = originOf(params.origin);
        // Any web origin: clients grant before their first navigation. It is recorded like any other and restored at reset.
        if (origin === undefined) throw invalid("Only http and https origins take permissions");
        origins = [origin];
      }
      if (origins.length === 0) throw new CdpError(SERVER_ERROR, "no tab is open in this session");
      for (const origin of origins) {
        const previous = await scope.backend.getPermissions(origin, permissions as string[]);
        for (const permission of permissions as string[]) {
          // A permission granted twice keeps the user's value from before the first grant.
          if (!scope.grants.list().some((g) => g.origin === origin && g.permission === permission)) {
            scope.grants.record({ origin, permission, previous: previous[permission] ?? "ask" });
          }
        }
        await scope.backend.setPermissions(origin, permissions as string[], "allow");
      }
      return {};
    }
    case "Browser.resetPermissions": {
      // I2: Sonbal's rule goes (`default`): the user's own setting applies again, and no extension rule is left behind.
      for (const g of scope.grants.list()) {
        if (scope.grants.shared?.(g)) continue;
        await scope.backend.setPermissions(g.origin, [g.permission], "default");
      }
      scope.grants.clear();
      return {};
    }
    case "Browser.getWindowForTarget": {
      const t = params.targetId === undefined ? scope.owned().find(attachable) ?? scope.owned()[0] : ownedTarget(scope, params.targetId);
      if (!t) throw new CdpError(SERVER_ERROR, "no tab is open in this session");
      return { windowId: t.windowId, bounds: await bounds(scope, t.windowId) };
    }
    case "Browser.getWindowBounds":
      return { bounds: await bounds(scope, windowOf(scope, params.windowId)) };
    case "Browser.setWindowBounds": {
      const windowId = windowOf(scope, params.windowId);
      // A window of a taken tab is the user's: read-only.
      if (!scope.sessionWindows().includes(windowId)) throw new CdpError(SERVER_ERROR, "the window is the user's");
      const b = (typeof params.bounds === "object" && params.bounds !== null ? params.bounds : {}) as Record<string, unknown>;
      const o: { left?: number; top?: number; width?: number; height?: number; state?: "normal" } = {};
      for (const k of ["left", "top", "width", "height"] as const) if (typeof b[k] === "number") o[k] = b[k];
      // Nothing at all for a minimized window: bounds or state could bring it up in front of the user (J7).
      if ((await scope.backend.window(windowId))?.state === "minimized") {
        scope.report?.("window.minimized_untouched", { windowId });
        return {};
      }
      if (b.windowState === "normal") o.state = "normal";
      // No `focused`: resizing a session window never brings it forward.
      await scope.backend.updateWindow(windowId, o);
      return {};
    }

    case "Storage.getCookies":
    case "Storage.setCookies":
    case "Storage.clearCookies": {
      const tabId = await cookieTab(scope, client);
      if (method === "Storage.clearCookies") return clearOwnedCookies(scope, tabId);
      const p = method === "Storage.setCookies" ? { cookies: params.cookies } : {};
      return scope.backend.send(tabId, undefined, COOKIE_METHODS[method]!, p);
    }
  }
  countMethod(scope.unemulated, method);
  throw new CdpError(METHOD_NOT_FOUND, `'${method}' wasn't found`);
}
