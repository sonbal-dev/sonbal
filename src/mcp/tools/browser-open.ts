// browser_open: shows an address for the user to sign in or pass a bot check, in the browser read_url reads that
// address with (design 5.3; design 4, 5.4). That is the user's own browser, in a new tab its extension opens, when reads
// of the address go to it; the sign-in then simply stays in that browser. A paired extension that is not connected is
// waited for as a read waits (its browser started if web.browser.launch allows, at most 35 s), and never replaced by
// the dedicated window, where a sign-in would not be used (final review ruling R31). Otherwise it is the dedicated
// browser window on this computer, whose signed-in sites are recorded when it closes (src/web/browser/window.ts).
import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BRAND } from "../../brand.js";
import { hasScreen, onThisComputer } from "../../core/screen.js";
import type { Core } from "../../core/index.js";
import { SonbalError, type Envelope, type FailureExtra } from "../../core/types.js";
import { masterKeyFilePath } from "../../core/masterkey.js";
import { findBrowser as findInstalledBrowser, type FoundBrowser } from "../../web/browser/find.js";
import { DedicatedWindow, OPENED_NOTE } from "../../web/browser/window.js";
import { localFileRefusal, ownHosts, REAL_FS, type LocalFileRule } from "../../web/control/local-files.js";
import { browserEnv } from "../../web/extension/launch.js";
import type { Connection, ExtensionHub } from "../../web/extension/hub.js";
import { browserLabel } from "../../web/extension/pairings.js";
import { isExcludedHost } from "../../web/extension/renderer.js";
import { ACCEPT_EXTENSION_ADVICE, INSTALL_EXTENSION_ADVICE, parseAddress, refuseAdminPage } from "../../web/read.js";
import type { ToolSpec } from "../toolset.js";
import { fail, sessionPc } from "./common.js";

/** A session from another machine (claude.ai) on a daemon that is not a hub: there is no attached PC to open it on. */
export const REMOTE_WINDOW_REFUSAL = "the dedicated window opens on the machine you use, and this computer is not a hub with attached PCs to open it on";
/** On a hub, when no PC can open the page. */
export const NO_PC_REFUSAL = "no attached PC is online to open this page";
/** On a hub, when the PC that would open the page is online without a browser (none found, no extension paired). */
export const PC_NO_BROWSER_OPEN = "your PC has no browser to open this page in (install Chrome or Edge, or the extension)";
const PC_NO_BROWSER_OPEN_ADVICE = `Ask the user to install Chrome or Edge on that PC, or the ${BRAND.product} extension in its browser `
  + `(\`${BRAND.cli} browser extension install\` on that PC), then call browser_open again; or give the user the address to open themselves.`;
/** What browser_open answers once the user's own browser shows the address (`label`: "your Chrome"). */
export const OWN_BROWSER_NOTE = (label: string): string =>
  `opened in a new tab of ${label}; sign in or pass the check there. The sign-in stays in that browser, which read_url reads with, so read the page again afterwards`;
/** The extension answers an open within this (it only opens a tab). */
const OPEN_TIMEOUT_MS = 15_000;
const READ_AGAIN = "When the user says they are done, read the page again with read_url (fresh: true).";
const NOT_DRIVEN = "The browser tools do not act on this tab, which is the user's. To read, click or type in a page yourself, open it with browser_tabs({action: \"new\", url}).";

/** What browser_open uses of the extension hub (a fake one in tests). */
export type BrowserOpenHub = Pick<ExtensionHub, "pick" | "request"> & { pairings: Pick<ExtensionHub["pairings"], "list"> };

/** The extension renderer's wait for a connection (ExtensionRenderer.connection), as browser_open uses it. */
interface Connecting { connection(o: { onProgress?: (msg: string) => void; signal?: AbortSignal }): Promise<Connection> }
const isConnecting = (r: unknown): r is Connecting => typeof (r as Partial<Connecting> | undefined)?.connection === "function";

/** Where browser_open shows `u`: the user's own browser (connected now), the dedicated window, or a failure. */
export type OwnBrowserRoute =
  | { to: "own"; conn: Connection }
  | { to: "dedicated" }
  | { to: "fail"; error: string; cause: SonbalError["cause"]; next_steps: string[] };

/** Why there is no connection to the user's browser, and what to do (`why`: the extension renderer's skip reason). */
function notConnected(why: FailureExtra["extension"], detail: string): OwnBrowserRoute {
  const next = why === "not_installed" ? INSTALL_EXTENSION_ADVICE : why === "pending" ? ACCEPT_EXTENSION_ADVICE
    : `start your browser (its ${BRAND.product} extension connects within 30 s), then call browser_open again; \`${BRAND.cli} browser status\` shows whether it is connected`;
  return {
    to: "fail", cause: "unreachable", next_steps: [next],
    error: `read_url reads this address in your own browser, and its ${BRAND.product} extension is not connected (${detail}); it was not opened in the dedicated window, whose sign-ins read_url would not use`,
  };
}

/**
 * Where browser_open shows `u` (design 4, 5.4; ruling R31): where read_url reads it. The dedicated window when reads
 * of `u` do not go to the user's browser (no extension renderer, web.browser.use dedicated, network.private_addresses
 * deny, an excluded host) or, under auto, when no extension is paired. Otherwise the user's browser: the connected
 * extension, else the paired one waited for like a read (started if web.browser.launch allows, at most 35 s); without
 * one a failure with what to do (install, accept, start the browser), never the dedicated window.
 */
export async function ownBrowserRoute(
  core: Core, hub: BrowserOpenHub, u: URL, o: { onProgress?: (msg: string) => void; signal?: AbortSignal } = {},
): Promise<OwnBrowserRoute> {
  const renderer = core.renderers.find((r) => r.id === "extension");
  if (!renderer) return { to: "dedicated" };
  const cfg = core.config.get();
  // Under deny reads go to the dedicated window (behind the address filter), and so does the sign-in they need.
  if (cfg.web.browser.use === "dedicated" || cfg.network.private_addresses === "deny") return { to: "dedicated" };
  if (isExcludedHost(u.hostname, cfg.web.browser.exclude)) return { to: "dedicated" };
  const now = hub.pick();
  if (now) return { to: "own", conn: now };
  if (hub.pairings.list().length === 0) {
    return cfg.web.browser.use === "extension" ? notConnected("not_installed", "not installed") : { to: "dedicated" };
  }
  if (!isConnecting(renderer)) return notConnected("not_connected", "not connected");
  try {
    return { to: "own", conn: await renderer.connection(o) };
  } catch (e) {
    if (!(e instanceof SonbalError)) throw e;
    return notConnected(e.extra.extension, e.message);
  }
}

/** A file on this computer to show the user: its file: address (fragment kept, such as #page=5) and its path. */
export interface LocalFileTarget { href: string; path: string }

/**
 * The file `raw` names when it is one (design 2026-12-20-show-pdf): a file: address (its fragment kept; on Windows also one
 * that names a server, or `\\\\server\\share\\file`),
 * or a full path (a drive path on Windows, a rooted one elsewhere). Undefined for anything else (web addresses, relative
 * paths). A file: address that names a host or no full path throws bad_request.
 */
export function localFileTarget(raw: string, platform: NodeJS.Platform = process.platform): LocalFileTarget | undefined {
  const s = raw.trim();
  if (/^file:/i.test(s)) {
    let u: URL;
    try { u = new URL(s); } catch { throw new SonbalError("bad_request", `not a valid file address: ${s.slice(0, 200)}`); }
    if (u.host !== "" && platform !== "win32") throw new SonbalError("bad_request", "a file address on another computer (a share or server) is not opened; give a file on this computer");
    let path: string;
    try { path = fileURLToPath(u); } catch { throw new SonbalError("bad_request", `the file address names no full path: ${s.slice(0, 200)}`); }
    return { href: u.href, path };
  }
  const full = platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\/.?])/.test(s) : s.startsWith("/");
  return full ? { href: pathToFileURL(s).href, path: s } : undefined;
}

/** On a hub: a file address, or a full path of either system, sent to the PC as given (`href`; the PC resolves it). */
function remoteFile(raw: string): LocalFileTarget | undefined {
  const s = raw.trim();
  if (/^file:/i.test(s)) {
    let u: URL;
    try { u = new URL(s); } catch { throw new SonbalError("bad_request", `not a valid file address: ${s.slice(0, 200)}`); }
    return { href: u.href, path: u.href };
  }
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/.?])/.test(s) || s.startsWith("/") ? { href: s, path: s } : undefined;
}

/** Starts the user's browser with arguments (a running one gets them handed over and opens a new tab). */
export type LaunchFile = (found: FoundBrowser, args: string[]) => void;
const launchFileDefault = (core: Core): LaunchFile => (found, args) => {
  const child = nodeSpawn(found.path, args, { detached: true, stdio: "ignore", env: browserEnv(process.env) });
  child.on("error", (e) => core.log.warn(`browser_open: starting ${found.path} failed: ${e.message}`));
  child.unref();
};

/** The browser tools' local file rule (J15): the Sonbal home, the master key files, /proc; every file under file_urls deny. */
function fileRule(core: Core): LocalFileRule {
  const masterKeyFile = masterKeyFilePath();
  return {
    home: core.paths.home, workspace: core.paths.workspace, fileUrls: core.config.get().browser.file_urls, networkFiles: core.config.get().browser.network_files, ownHosts,
    platform: process.platform, fs: REAL_FS, ...(masterKeyFile ? { masterKeyFile } : {}),
  };
}

export interface LocalOpenDeps { hub?: BrowserOpenHub; launchFile?: LaunchFile; findBrowser?: (kind?: FoundBrowser["kind"]) => FoundBrowser | undefined }

/**
 * Shows a file of this computer to the user: checked by the browser tools' file rule and for being there, then opened by
 * starting the user's browser with its address (the paired extension's browser and profile, else an installed Chrome
 * or Edge). The tab is the user's; nothing drives it. Throws SonbalError when it does not open.
 */
export function openLocalFile(core: Core, t: LocalFileTarget, d: LocalOpenDeps = {}): Envelope {
  const rule = fileRule(core);
  const no = localFileRefusal(t.href, rule);
  if (no !== undefined) {
    throw new SonbalError("local_file_blocked", `${t.path} is not opened: ${no.reason}`, {
      ...(no.setting !== undefined ? { setting: no.setting } : {}),
      next_steps: no.setting !== undefined ? [`Only the user can allow it: ${no.setting}, on the ${BRAND.product} settings page, Allowed (${BRAND.cli} open allow).`] : ["Use another file."],
    });
  }
  // A server is not asked (one that is off would hold the daemon up): the browser says when there is no such file.
  const entry = t.path.startsWith("\\\\") ? "file" : REAL_FS.entry!(t.path);
  if (entry !== "file") {
    throw new SonbalError("bad_request", entry === "missing" ? `there is no file at ${t.path}` : `${t.path} is not a file that can be opened (${entry})`, {
      next_steps: ["Check the path (a full path on this computer), then call again."],
    });
  }
  const hub = d.hub ?? core.extension;
  const pairing = hub.pick()?.pairing ?? hub.pairings.list()[0];
  const find = d.findBrowser ?? ((kind?: FoundBrowser["kind"]) => findInstalledBrowser(kind ? { kind } : {}));
  const found = (pairing ? find(pairing.browser.name as FoundBrowser["kind"]) : undefined) ?? find();
  if (!found) {
    throw new SonbalError("no_browser", "no Chrome or Edge was found on this computer to open the file in", {
      next_steps: [`Ask the user to open the file themselves: ${t.path}`],
    });
  }
  const profile = pairing && pairing.browser.name === found.kind ? pairing.profile : undefined;
  (d.launchFile ?? launchFileDefault(core))(found, [...(profile ? [`--profile-directory=${profile}`] : []), t.href]);
  const label = `your ${browserLabel(found.kind)}`;
  core.log.info(`browser_open: showing a local file in ${label}`);
  return {
    ok: true,
    data: { opened: t.href, file: t.path, window: "your browser", browser: pairing && pairing.browser.name === found.kind ? pairing.name : browserLabel(found.kind) },
    note: `opened in a new tab of ${label} for the user to look at; that tab is not driven (browser tools do not read it)`,
  };
}

/** A web address to show: parseAddress, with the fragment kept (a PDF's #page=5; a page's anchor). */
export function shownAddress(raw: unknown): URL {
  const u = parseAddress(raw);
  try { u.hash = new URL(String(raw).trim()).hash; } catch { /* parseAddress already read it */ }
  return u;
}

export function browserOpenTool(core: Core, o: { window?: DedicatedWindow; hub?: BrowserOpenHub } & LocalOpenDeps = {}): ToolSpec {
  return {
    name: "browser_open",
    description: "Show a web address to the user (no tool acts on that tab; to work on a page yourself use browser_tabs new): for the user to sign in or pass a bot check that does not clear by itself, in the browser "
      + `read_url reads with: the user's own browser (a new tab) when its ${BRAND.product} extension is paired (an away extension is `
      + "waited for up to 35 s, as a read waits; ok: false with what to do if it does not connect), where the sign-in simply "
      + "stays; else this computer's dedicated browser window (Chrome or Edge, read_url's rendering profile), where the user "
      + "closes the tab or window when done and the signed-in sites are then recorded. It answers at once. Tell the user to "
      + "choose \"keep me signed in\" (or similar); sign-ins that end when the browser closes are not kept. Then read again "
      + "(fresh: true right after a bot check). Never type passwords or solve checks for the user. From claude.ai or an attached "
      + "session on a hub, the page opens on the user's attached PC instead (an attached session's own PC, else the one used "
      + "last): in its own browser via the extension, else its dedicated window. data says opened_on (the PC's "
      + "name) and where (extension or dedicated); ask the user to sign in there, then read again. ok: false when no PC is online. "
      + "It also shows a document to the user: a PDF (driven tabs stop PDFs) or a file on their computer (a file:/// address or "
      + "a full path), opened in a new tab of their own browser that nothing drives; the browser tools' file rule applies "
      + "(not the Sonbal home; none under browser.file_urls deny). From a hub the file is opened on the user's PC.",
    input: { url: { type: "string", required: true, description: "http(s) address to show, such as the site's sign-in page or a PDF; or a file on the user's computer: a file:/// address or a full path (C:\\...\\a.pdf). A #page=5 fragment is kept." } },
    readOnly: false,
    auditArgs: ["url"],
    async handler(a, t) {
      // An app's page opens on an attached PC; with none to open it, on this machine when a person sees its screen (the
      // hub is their PC).
      const route = t.session.info.route;
      const remote = !onThisComputer(route)
        && !(route === "remote" && core.nodeJobs !== undefined && core.nodeJobs.pick("browser.open") === undefined && hasScreen());
      // Without a hub there is no PC to open it on.
      if (remote && core.nodeJobs === undefined) {
        return fail(REMOTE_WINDOW_REFUSAL, "bad_request", {
          next_steps: [`The user can open it on the computer where ${BRAND.product} runs: \`${BRAND.cli} browser open <url>\`.`],
        });
      }
      const hub = o.hub ?? core.extension;
      let file: LocalFileTarget | undefined;
      try {
        // On a hub the PC reads the path by its own system: here a path of either form counts as a file.
        file = remote ? remoteFile(String(a.url ?? "")) : localFileTarget(String(a.url ?? ""));
      } catch (e) {
        if (!(e instanceof SonbalError)) throw e;
        return fail(e.message, e.cause, {});
      }
      if (file) {
        // The file is on the PC: on a hub that PC checks and opens it.
        if (remote) return await openOnPc(core, t.session, file.href);
        try {
          return openLocalFile(core, file, o);
        } catch (e) {
          if (!(e instanceof SonbalError)) throw e;
          return fail(e.message, e.cause, {
            ...(e.extra.setting !== undefined ? { setting: e.extra.setting } : {}),
            ...(e.extra.next_steps?.length ? { next_steps: e.extra.next_steps } : {}),
          });
        }
      }
      let u: URL;
      try {
        u = shownAddress(a.url);
        refuseAdminPage(core, u.href, []);
      } catch (e) {
        if (!(e instanceof SonbalError)) throw e;
        return fail(e.message, e.cause, {
          ...(e.extra.setting !== undefined ? { setting: e.extra.setting } : {}),
          ...(e.extra.next_steps?.length ? { next_steps: e.extra.next_steps } : {}),
        });
      }
      if (remote) return await openOnPc(core, t.session, u);
      const progress = { onProgress: (m: string) => t.call?.step(m) };
      try {
        const to = await ownBrowserRoute(core, hub, u, progress);
        if (to.to === "fail") return fail(to.error, to.cause, { next_steps: to.next_steps });
        if (to.to === "own") return await openInOwnBrowser(core, hub, to.conn, u);
        const r = await (o.window ?? DedicatedWindow.shared(core)).open(String(a.url), progress);
        return {
          ok: true, data: { opened: r.url, window: "dedicated", downloads: r.downloads },
          note: `${OPENED_NOTE}; files you download there are copied to ${r.downloads}`,
          next_steps: ["When the user says they are done (the tab or window is closed), read the page again with read_url (fresh: true).", NOT_DRIVEN],
        };
      } catch (e) {
        if (!(e instanceof SonbalError)) throw e;
        return fail(e.message, e.cause, {
          ...(e.extra.setting !== undefined ? { setting: e.extra.setting } : {}),
          ...(e.extra.retry_in_s !== undefined ? { retry_in_s: e.extra.retry_in_s } : {}),
          ...(e.extra.next_steps?.length ? { next_steps: e.extra.next_steps } : {}),
        });
      }
    },
  };
}

/**
 * On a hub: has a PC open `u` (a `browser.open` job): an attached session's own PC, never another; a remote session's
 * the one used most recently. The PC picks its own browser and answers where it opened.
 */
async function openOnPc(core: Core, session: { info: { route: string; node?: string } }, target: URL | string): Promise<Envelope> {
  const href = typeof target === "string" ? target : target.href;
  const what = typeof target === "string" ? "a local file" : target.origin;
  const jobs = core.nodeJobs!;
  const attached = session.info.route === "attached";
  const pc = attached ? sessionPc(core, session, "browser.open") : jobs.pick("browser.open");
  if (pc === undefined) {
    // A PC that is online but has no browser says so (the session's own PC; for a remote session, any PC online).
    const online = jobs.online().filter((n) => !attached || n.id === session.info.node);
    if (online.length > 0) return fail(PC_NO_BROWSER_OPEN, "unreachable", { next_steps: [PC_NO_BROWSER_OPEN_ADVICE] });
    return fail(NO_PC_REFUSAL, "unreachable", {
      next_steps: [`Start ${BRAND.product} on the user's computer (\`${BRAND.cli} attach\`), or give the user the address to open there.`],
    });
  }
  try {
    const r = await jobs.send(pc.id, "browser.open", { url: href }, OPEN_TIMEOUT_MS);
    const where = (r as { opened?: unknown } | null)?.opened;
    core.log.info(`browser_open: showing ${what} on PC "${pc.name}"`);
    if (where === "file") {
      return { ok: true, data: { opened_on: pc.name, where: "file", opened: href }, note: "opened in a new tab of the user's browser on that PC for them to look at; that tab is not driven" };
    }
    return {
      ok: true, data: { opened_on: pc.name, where: where === "dedicated" ? "dedicated" : "extension" },
      note: "sign in there, then read again", next_steps: [READ_AGAIN, NOT_DRIVEN],
    };
  } catch (e) {
    if (!(e instanceof SonbalError)) throw e;
    // The PC's own advice (start the browser, accept the extension, ...) when it gave one.
    return fail(`PC "${pc.name}" did not open the address: ${e.message}`, e.cause, {
      ...(e.extra.retry_in_s !== undefined ? { retry_in_s: e.extra.retry_in_s } : {}),
      next_steps: e.extra.next_steps?.length ? e.extra.next_steps : ["Try browser_open again in a moment, or give the user the address to open themselves."],
    });
  }
}

/** Asks the connected extension to open `u` in a focused tab of the user's own window. */
export async function openInOwnBrowser(core: Core, hub: BrowserOpenHub, conn: Connection, u: URL): Promise<Envelope> {
  const label = `your ${browserLabel(conn.pairing.browser.name)}`;
  try {
    await hub.request(conn, "open", { url: u.href }, { timeoutMs: OPEN_TIMEOUT_MS });
  } catch (e) {
    if (!(e instanceof SonbalError)) throw e;
    return fail(`${label} did not open the address: ${e.message}`, e.cause, {
      next_steps: [`Try browser_open again in a moment; ${BRAND.cli} browser status shows whether the extension is connected.`],
    });
  }
  core.log.info(`browser_open: showing ${u.origin} in ${label}`);
  return {
    ok: true, data: { opened: u.href, window: "your browser", browser: conn.pairing.name },
    note: OWN_BROWSER_NOTE(label), next_steps: [READ_AGAIN, NOT_DRIVEN],
  };
}
