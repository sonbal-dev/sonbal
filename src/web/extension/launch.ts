// Starting the user's own browser without a window (design 4, 5.4): when a read finds the paired extension away and
// web.browser.launch is true, the browser is started with no window and no debugging port, so its extension's service
// worker starts and connects again. It is started without asking whether it runs: a process check by image name cannot
// tell the user's browser from the dedicated window's (the same chrome.exe), and a start of the executable while it runs
// is handed to the running instance and opens no window (on macOS too: the executable, not `open -a`). The process check serves only web.browser.launch false (no wait when the browser
// is not running). The profile is the one recorded when the extension paired (the browser's last used profile then).
import { execFile, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { findBrowser, type BrowserKind, type FoundBrowser } from "../browser/find.js";
import { browserLabel, type Pairing } from "./pairings.js";
import { CONNECT_WAIT_MS, type LaunchIfNeeded } from "./renderer.js";

/** The process check (tasklist, pgrep) ends within this. */
export const RUNNING_CHECK_MS = 5_000;
/**
 * The browser starts in the background: no window opens. A browser started so exits at once unless something keeps it
 * running; the extension's `background` permission does (Chrome and Edge's "continue running background apps when
 * closed", on by default on Windows).
 */
export const LAUNCH_ARGS: readonly string[] = ["--no-startup-window"];

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The folder a browser keeps its profiles and its `Local State` file in, for the user `env` belongs to. */
export function localStateDir(kind: BrowserKind, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || env.LocalAppData || win32.join(env.USERPROFILE || homedir(), "AppData", "Local");
    const sub = kind === "edge" ? ["Microsoft", "Edge"] : kind === "chromium" ? ["Chromium"] : ["Google", "Chrome"];
    return win32.join(local, ...sub, "User Data");
  }
  const home = env.HOME || homedir();
  if (platform === "darwin") {
    const sub = kind === "edge" ? ["Microsoft Edge"] : kind === "chromium" ? ["Chromium"] : ["Google", "Chrome"];
    return posix.join(home, "Library", "Application Support", ...sub);
  }
  const config = env.XDG_CONFIG_HOME || posix.join(home, ".config");
  return posix.join(config, kind === "edge" ? "microsoft-edge" : kind === "chromium" ? "chromium" : "google-chrome");
}

/** A profile folder name ("Default", "Profile 1"): one plain path segment, without control characters. */
export const isProfileName = (v: unknown): v is string =>
  // eslint-disable-next-line no-control-regex
  typeof v === "string" && v.length > 0 && v.length <= 100 && !/[\\/\x00-\x1f\x7f]/.test(v) && v !== "." && v !== "..";

/** The browser's last used profile (`profile.last_used` of `<dir>/Local State`), or undefined when it does not say. */
export function lastUsedProfile(dir: string): string | undefined {
  try {
    const state: unknown = JSON.parse(readFileSync(join(dir, "Local State"), "utf8"));
    const profile = typeof state === "object" && state !== null ? (state as { profile?: unknown }).profile : undefined;
    if (typeof profile !== "object" || profile === null) return undefined;
    const p = profile as { last_used?: unknown; last_active_profiles?: unknown; info_cache?: unknown };
    if (isProfileName(p.last_used)) return p.last_used;
    // A browser that never switched profiles may not write last_used (Edge): the last active one, else the only one.
    const active = Array.isArray(p.last_active_profiles) ? p.last_active_profiles.find(isProfileName) : undefined;
    if (active !== undefined) return active;
    const known = typeof p.info_cache === "object" && p.info_cache !== null ? Object.keys(p.info_cache) : [];
    return known.length === 1 && isProfileName(known[0]) ? known[0] : undefined;
  } catch { return undefined; }
}

/** Runs a program to its end: its exit code and output. Throws when it cannot run, times out or is aborted. */
export type ProcessRunner = (file: string, args: string[], o: { timeoutMs: number; signal?: AbortSignal }) => Promise<{ code: number; stdout: string }>;

const runProcess: ProcessRunner = (file, args, o) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: o.timeoutMs, windowsHide: true, encoding: "utf8", ...(o.signal ? { signal: o.signal } : {}) }, (err, stdout) => {
    if (!err) { resolve({ code: 0, stdout }); return; }
    if (typeof err.code === "number" && !err.killed) { resolve({ code: err.code, stdout }); return; }
    reject(err.killed && !o.signal?.aborted ? new Error(`${file} did not answer within ${Math.round(o.timeoutMs / 1000)} s`) : err);
  });
});

const WINDOWS_IMAGE: Record<BrowserKind, string> = { chrome: "chrome.exe", chromium: "chrome.exe", edge: "msedge.exe" };
const MAC_PROCESS: Record<BrowserKind, string> = { chrome: "Google Chrome", chromium: "Chromium", edge: "Microsoft Edge" };
// pgrep matches the kernel's 15-character process name: "chromium-browser" is "chromium-browse" there.
const LINUX_PROCESS: Record<BrowserKind, string> = { chrome: "chrome|google-chrome", chromium: "chromium|chromium-browse", edge: "msedge|microsoft-edge" };

/** Whether a browser of `kind` runs for this user (by its process name). */
export async function isRunning(kind: BrowserKind, o: { platform?: NodeJS.Platform; run?: ProcessRunner; signal?: AbortSignal } = {}): Promise<boolean> {
  const platform = o.platform ?? process.platform;
  const run = o.run ?? runProcess;
  const opts = { timeoutMs: RUNNING_CHECK_MS, ...(o.signal ? { signal: o.signal } : {}) };
  if (platform === "win32") {
    const image = WINDOWS_IMAGE[kind];
    // CSV lines start with the quoted image name; "no tasks" is a sentence in the system's language.
    const r = await run("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/NH", "/FO", "CSV"], opts);
    return r.stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase().startsWith(`"${image}"`));
  }
  const name = platform === "darwin" ? MAC_PROCESS[kind] : LINUX_PROCESS[kind];
  const r = await run("pgrep", ["-x", name], opts);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`pgrep failed (exit code ${r.code})`);
}

/** What launchUserBrowser uses of child_process.spawn (a fake one in tests). */
export type SpawnLike = (file: string, args: readonly string[], options: SpawnOptions) => { on(event: "error", listener: (e: Error) => void): unknown; unref(): void };

/** `env` without the daemon's own variables (BRAND.envPrefix_*, such as its master key): the user's browser outlives the daemon. */
export function browserEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const prefix = `${BRAND.envPrefix}_`.toUpperCase();
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith(prefix)));
}

/**
 * Starts `found` with no window, in `profile` when known, detached from the daemon (it outlives it), without the
 * daemon's own environment variables. When it already runs, the start is handed to the running instance (the browser's
 * process singleton) and, without a window to open, does nothing. That is why the executable itself is started on
 * every system, macOS included: `open -a` would send a running app a reopen event instead, and Chrome or Edge answer
 * that with a new window. No debugging port: the extension is how the daemon talks to it. Not started hidden
 * (windowsHide): Windows would show the user's first window of that browser hidden as well.
 */
export function launchUserBrowser(
  found: FoundBrowser, profile?: string,
  o: { spawn?: SpawnLike; env?: NodeJS.ProcessEnv; onError?: (e: Error) => void } = {},
): void {
  const spawn: SpawnLike = o.spawn ?? nodeSpawn;
  const args = [...LAUNCH_ARGS, ...(profile ? [`--profile-directory=${profile}`] : [])];
  const child = spawn(found.path, args, { detached: true, stdio: "ignore", env: browserEnv(o.env ?? process.env) });
  child.on("error", (e) => o.onError?.(e));
  child.unref();
}

/** What the launcher uses of the core. */
export type UserBrowserLauncherCore = Pick<Core, "config" | "clock" | "log">;

export interface UserBrowserLauncherOptions {
  /** Default: isRunning (tasklist or pgrep). */
  isRunning?: (kind: BrowserKind, signal?: AbortSignal) => Promise<boolean>;
  /** Where the browser of `kind` is installed (default: findBrowser for that kind). */
  find?: (kind: BrowserKind) => FoundBrowser | undefined;
  /** Default: launchUserBrowser. */
  launch?: (found: FoundBrowser, profile?: string) => void;
}

type Outcome = { started: boolean; running: boolean };
const NOT_STARTED: Outcome = { started: false, running: false };

/** One check-and-start of a pairing's browser, shared by the reads that wait for it. */
interface Job { done: Promise<Outcome>; stop: AbortController; callers: number; aborted: number }

/**
 * The ExtensionRenderer's launchIfNeeded: with web.browser.launch true, starts the pairing's browser (a running one gets
 * the start handed to it); with it false, only tells whether the browser runs. Reads that come at the same time share
 * one start (or check), and a pairing whose browser was started less than one connect wait (35 s) ago is not started
 * again (its extension is still on its way).
 */
export function userBrowserLauncher(core: UserBrowserLauncherCore, o: UserBrowserLauncherOptions = {}): LaunchIfNeeded {
  const check = o.isRunning ?? ((kind: BrowserKind, signal?: AbortSignal) => isRunning(kind, signal ? { signal } : {}));
  const find = o.find ?? ((kind: BrowserKind) => findBrowser({ kind }));
  const launch = o.launch ?? ((found: FoundBrowser, profile?: string) => launchUserBrowser(found, profile, {
    onError: (e) => core.log.warn(`starting ${found.path} failed: ${errorText(e)}`),
  }));
  const jobs = new Map<string, Job>();
  const startedAt = new Map<string, number>();

  async function run(p: Pairing, signal: AbortSignal): Promise<Outcome> {
    const kind = p.browser.name;
    const label = browserLabel(kind);
    if (!core.config.get().web.browser.launch) return { started: false, running: await check(kind, signal) };
    if (signal.aborted) return NOT_STARTED;
    const found = find(kind);
    if (!found) {
      core.log.warn(`the extension (${p.name}) is not connected and ${label} was not found where it is usually installed; it was not started`);
      return NOT_STARTED;
    }
    launch(found, p.profile);
    startedAt.set(p.id, core.clock.now());
    core.log.info(`started ${label} without a window${p.profile ? ` (profile ${p.profile})` : ""} so its extension connects`);
    return { started: true, running: true };
  }

  return async (p, signal) => {
    const at = startedAt.get(p.id);
    if (at !== undefined && core.clock.now() - at < CONNECT_WAIT_MS) return { started: true, running: true };
    if (signal?.aborted) return NOT_STARTED;
    let job = jobs.get(p.id);
    if (!job) {
      const stop = new AbortController();
      const done = run(p, stop.signal);
      const made: Job = { done, stop, callers: 0, aborted: 0 };
      jobs.set(p.id, made);
      void done.finally(() => { if (jobs.get(p.id) === made) jobs.delete(p.id); }).catch(() => {});
      job = made;
    }
    const j = job;
    j.callers++;
    if (!signal) return j.done;
    // An aborted read stops waiting at once; the shared check stops only when every read waiting for it aborted.
    return new Promise<Outcome>((resolve, reject) => {
      const onAbort = (): void => {
        if (++j.aborted === j.callers) j.stop.abort();
        resolve(NOT_STARTED);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      j.done.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };
}
