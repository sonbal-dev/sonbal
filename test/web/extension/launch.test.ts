// Starting the user's own browser without a window when its paired extension is away (design 4, 5.4): where each
// browser keeps its profiles, the last used profile, the per-OS process check and the launch arguments. Nothing here
// runs a real process or reads a real profile: the process runner, spawn and the profile folder are injected.
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRAND } from "../../../src/brand.js";
import { DEFAULT_CONFIG, type Config } from "../../../src/core/config.js";
import type { BrowserKind, FoundBrowser } from "../../../src/web/browser/find.js";
import {
  isRunning, LAUNCH_ARGS, lastUsedProfile, launchUserBrowser, localStateDir, RUNNING_CHECK_MS, userBrowserLauncher,
  type ProcessRunner, type SpawnLike, type UserBrowserLauncherCore,
} from "../../../src/web/extension/launch.js";
import type { Pairing } from "../../../src/web/extension/pairings.js";
import { CONNECT_WAIT_MS } from "../../../src/web/extension/renderer.js";
import { fakeClock } from "../../helpers/clock.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

describe("localStateDir", () => {
  it("Windows: under LOCALAPPDATA", () => {
    const env = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
    expect(localStateDir("chrome", "win32", env)).toBe("C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data");
    expect(localStateDir("edge", "win32", env)).toBe("C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\User Data");
    expect(localStateDir("chromium", "win32", env)).toBe("C:\\Users\\u\\AppData\\Local\\Chromium\\User Data");
    expect(localStateDir("chrome", "win32", { USERPROFILE: "C:\\Users\\v" })).toBe("C:\\Users\\v\\AppData\\Local\\Google\\Chrome\\User Data");
  });

  it("macOS: under ~/Library/Application Support", () => {
    const env = { HOME: "/Users/u" };
    expect(localStateDir("chrome", "darwin", env)).toBe("/Users/u/Library/Application Support/Google/Chrome");
    expect(localStateDir("edge", "darwin", env)).toBe("/Users/u/Library/Application Support/Microsoft Edge");
    expect(localStateDir("chromium", "darwin", env)).toBe("/Users/u/Library/Application Support/Chromium");
  });

  it("Linux: under ~/.config (XDG_CONFIG_HOME when set)", () => {
    const env = { HOME: "/home/u" };
    expect(localStateDir("chrome", "linux", env)).toBe("/home/u/.config/google-chrome");
    expect(localStateDir("edge", "linux", env)).toBe("/home/u/.config/microsoft-edge");
    expect(localStateDir("chromium", "linux", env)).toBe("/home/u/.config/chromium");
    expect(localStateDir("chrome", "linux", { HOME: "/home/u", XDG_CONFIG_HOME: "/data/conf" })).toBe("/data/conf/google-chrome");
  });
});

describe("lastUsedProfile", () => {
  const dirWith = (localState: string | undefined): string => {
    const dir = tmpDir("sonbal-local-state-");
    if (localState !== undefined) writeFileSync(join(dir, "Local State"), localState);
    return dir;
  };

  it("reads profile.last_used of Local State", () => {
    const dir = dirWith(JSON.stringify({ browser: { enabled_labs_experiments: [] }, profile: { last_used: "Profile 2", info_cache: { "Profile 2": {} } } }));
    expect(lastUsedProfile(dir)).toBe("Profile 2");
  });

  it("without last_used (Edge that never switched profiles): the last active profile, else the only known one", () => {
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { last_active_profiles: ["Profile 3"], info_cache: { Default: {}, "Profile 3": {} } } })))).toBe("Profile 3");
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { last_active_profiles: [], info_cache: { Default: {} } } })))).toBe("Default");
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { last_active_profiles: [], info_cache: { Default: {}, "Profile 1": {} } } })))).toBeUndefined();
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { info_cache: { "../x": {} } } })))).toBeUndefined();
  });

  it("is undefined without the file, without the field, for a broken file or a name that is not a profile folder", () => {
    expect(lastUsedProfile(dirWith(undefined))).toBeUndefined();
    expect(lastUsedProfile(join(dirWith(undefined), "missing"))).toBeUndefined();
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: {} })))).toBeUndefined();
    expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { last_used: 7 } })))).toBeUndefined();
    expect(lastUsedProfile(dirWith("{not json"))).toBeUndefined();
    for (const bad of ["", "..", "../Default", "a/b", "a\\b", "x".repeat(300), "Profile\u001b[2J", "Profile\n1", "Pro\u0000file", "Profile\u007f"]) {
      expect(lastUsedProfile(dirWith(JSON.stringify({ profile: { last_used: bad } }))), bad).toBeUndefined();
    }
  });
});

/** A process runner that records its calls and answers from `answer`. */
function runner(answer: (file: string, args: string[]) => { code: number; stdout: string } | Error) {
  const calls: Array<{ file: string; args: string[]; timeoutMs: number; signal?: AbortSignal }> = [];
  const run: ProcessRunner = async (file, args, o) => {
    calls.push({ file, args, timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) });
    const a = answer(file, args);
    if (a instanceof Error) throw a;
    return a;
  };
  return { run, calls };
}

describe("isRunning", () => {
  it("Windows: tasklist filtered by the image name, matched in its CSV lines (any language)", async () => {
    const chrome = runner(() => ({ code: 0, stdout: "\"chrome.exe\",\"1234\",\"Console\",\"1\",\"123,456 K\"\r\n\"chrome.exe\",\"1240\",\"Console\",\"1\",\"40,000 K\"\r\n" }));
    expect(await isRunning("chrome", { platform: "win32", run: chrome.run })).toBe(true);
    expect(chrome.calls).toEqual([{ file: "tasklist", args: ["/FI", "IMAGENAME eq chrome.exe", "/NH", "/FO", "CSV"], timeoutMs: RUNNING_CHECK_MS }]);
    expect(RUNNING_CHECK_MS).toBe(5_000);

    const none = runner(() => ({ code: 0, stdout: "정보: 지정된 조건에 일치하는 작업이 없습니다.\r\n" }));
    expect(await isRunning("edge", { platform: "win32", run: none.run })).toBe(false);
    expect(none.calls[0]!.args).toEqual(["/FI", "IMAGENAME eq msedge.exe", "/NH", "/FO", "CSV"]);
    const other = runner(() => ({ code: 0, stdout: "\"msedgewebview2.exe\",\"99\",\"Console\",\"1\",\"9 K\"\r\n" }));
    expect(await isRunning("edge", { platform: "win32", run: other.run })).toBe(false);
  });

  it("macOS and Linux: pgrep -x on the process name; exit 1 is none, another exit code is an error", async () => {
    const mac = runner(() => ({ code: 0, stdout: "501\n" }));
    expect(await isRunning("chrome", { platform: "darwin", run: mac.run })).toBe(true);
    expect(await isRunning("edge", { platform: "darwin", run: mac.run })).toBe(true);
    expect(mac.calls.map((c) => [c.file, ...c.args])).toEqual([["pgrep", "-x", "Google Chrome"], ["pgrep", "-x", "Microsoft Edge"]]);

    const linux = runner(() => ({ code: 1, stdout: "" }));
    for (const kind of ["chrome", "chromium", "edge"] as BrowserKind[]) expect(await isRunning(kind, { platform: "linux", run: linux.run })).toBe(false);
    expect(linux.calls.map((c) => c.args)).toEqual([["-x", "chrome|google-chrome"], ["-x", "chromium|chromium-browse"], ["-x", "msedge|microsoft-edge"]]);

    const broken = runner(() => ({ code: 3, stdout: "" }));
    await expect(isRunning("chrome", { platform: "linux", run: broken.run })).rejects.toThrow(/pgrep/);
  });

  it("passes the caller's signal on to the process", async () => {
    const r = runner(() => ({ code: 1, stdout: "" }));
    const ac = new AbortController();
    await isRunning("chrome", { platform: "linux", run: r.run, signal: ac.signal });
    expect(r.calls[0]!.signal).toBe(ac.signal);
  });
});

/** A spawn that records its calls; the child it returns can emit an error. */
function fakeSpawn() {
  const calls: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: Array<EventEmitter & { unrefs: number }> = [];
  const spawn: SpawnLike = (file, args, options) => {
    calls.push({ file, args: [...args], options: { ...options } });
    const child = Object.assign(new EventEmitter(), { unrefs: 0, unref() { child.unrefs++; } });
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

const WIN_CHROME: FoundBrowser = { path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", kind: "chrome" };
const MAC_EDGE: FoundBrowser = { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", kind: "edge" };
const LINUX_CHROMIUM: FoundBrowser = { path: "/usr/bin/chromium", kind: "chromium" };

describe("launchUserBrowser", () => {
  it("the browser's executable itself, without a window, detached, with the profile when known; no debugging port", () => {
    const s = fakeSpawn();
    launchUserBrowser(WIN_CHROME, "Profile 1", { spawn: s.spawn });
    launchUserBrowser(LINUX_CHROMIUM, undefined, { spawn: s.spawn });
    expect(s.calls.map((c) => [c.file, c.args])).toEqual([
      [WIN_CHROME.path, ["--no-startup-window", "--profile-directory=Profile 1"]],
      [LINUX_CHROMIUM.path, ["--no-startup-window"]],
    ]);
    expect(LAUNCH_ARGS).toEqual(["--no-startup-window"]);
    for (const c of s.calls) {
      expect(c.options).toMatchObject({ detached: true, stdio: "ignore" });
      // A hidden start would make the user's first browser window open hidden later (Windows STARTUPINFO).
      expect(c.options.windowsHide).not.toBe(true);
      expect(c.args.join(" ")).not.toMatch(/remote-debugging/);
    }
    expect(s.children.map((c) => c.unrefs)).toEqual([1, 1]);
  });

  it("macOS: the executable inside the .app too, not open -a (a running app would answer its reopen event with a window)", () => {
    const s = fakeSpawn();
    launchUserBrowser(MAC_EDGE, "Default", { spawn: s.spawn });
    expect(s.calls.map((c) => [c.file, c.args])).toEqual([
      ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", ["--no-startup-window", "--profile-directory=Default"]],
    ]);
    expect(s.calls[0]!.options).toMatchObject({ detached: true, stdio: "ignore" });
  });

  it("the browser gets the daemon's environment without its own variables (its master key among them)", () => {
    const s = fakeSpawn();
    const prefix = BRAND.envPrefix;
    const env = {
      PATH: "/usr/bin", HOME: "/home/u", LANG: "ko_KR.UTF-8",
      [`${prefix}_MASTER_KEY`]: "k".repeat(43), [`${prefix}_HOME`]: "/tmp/h", [`${prefix.toLowerCase()}_debug`]: "1",
      [`X_${prefix}_KEEP`]: "kept",
    };
    launchUserBrowser(LINUX_CHROMIUM, undefined, { spawn: s.spawn, env });
    const passed = s.calls[0]!.options.env as Record<string, string>;
    expect(passed).toEqual({ PATH: "/usr/bin", HOME: "/home/u", LANG: "ko_KR.UTF-8", [`X_${prefix}_KEEP`]: "kept" });
    expect(Object.keys(passed).some((k) => k.toUpperCase().startsWith(`${prefix}_`))).toBe(false);
    expect(env[`${prefix}_MASTER_KEY`]).toBeDefined();   // the daemon's own copy is untouched

    // By default the daemon's process.env, filtered the same way.
    launchUserBrowser(LINUX_CHROMIUM, undefined, { spawn: s.spawn });
    expect(Object.keys(s.calls[1]!.options.env as object).some((k) => k.toUpperCase().startsWith(`${prefix}_`))).toBe(false);
  });

  it("a process that cannot start is told, not thrown (the daemon goes on)", () => {
    const s = fakeSpawn();
    const errors: string[] = [];
    launchUserBrowser(WIN_CHROME, undefined, { spawn: s.spawn, onError: (e) => errors.push(e.message) });
    s.children[0]!.emit("error", new Error("spawn ENOENT"));
    expect(errors).toEqual(["spawn ENOENT"]);
  });
});

const pairing = (id: string, name: Pairing["browser"]["name"], profile?: string): Pairing =>
  ({ id, name: `${name} 150`, browser: { name, version: "150.0" }, ...(profile ? { profile } : {}), created: 0, last_seen: 0 });

/** A launcher whose process check, browser lookup and launch are recorded. */
function launcherWith(o: { launch?: boolean; running?: boolean | (() => Promise<boolean>); found?: FoundBrowser | undefined } = {}) {
  const clock = fakeClock();
  const logs: string[] = [];
  const config: Config = { ...DEFAULT_CONFIG, web: { ...DEFAULT_CONFIG.web, browser: { ...DEFAULT_CONFIG.web.browser, launch: o.launch ?? true } } };
  const core = {
    config: { get: () => config }, clock,
    log: { info: (m: string) => logs.push(`info ${m}`), warn: (m: string) => logs.push(`warn ${m}`), error: (m: string) => logs.push(`error ${m}`) },
  } as unknown as UserBrowserLauncherCore;
  const checks: Array<{ kind: BrowserKind; signal?: AbortSignal }> = [];
  const finds: BrowserKind[] = [];
  const launches: Array<{ found: FoundBrowser; profile?: string }> = [];
  const running = o.running ?? false;
  const launcher = userBrowserLauncher(core, {
    isRunning: async (kind, signal) => { checks.push({ kind, ...(signal ? { signal } : {}) }); return typeof running === "function" ? running() : running; },
    find: (kind) => { finds.push(kind); return "found" in o ? o.found : { ...WIN_CHROME, kind }; },
    launch: (found, profile) => { launches.push({ found, ...(profile !== undefined ? { profile } : {}) }); },
  });
  return { launcher, clock, logs, checks, finds, launches };
}

describe("userBrowserLauncher", () => {
  it("web.browser.launch true: started without a process check, even when the browser runs (the start is handed to it)", async () => {
    const t = launcherWith({ running: true });
    expect(await t.launcher(pairing("p1", "edge", "Profile 3"))).toEqual({ started: true, running: true });
    expect(t.checks).toEqual([]);
    expect(t.finds).toEqual(["edge"]);
    expect(t.launches).toEqual([{ found: { ...WIN_CHROME, kind: "edge" }, profile: "Profile 3" }]);
    expect(t.logs.some((l) => l.startsWith("info ") && l.includes("Edge"))).toBe(true);

    const u = launcherWith();
    await u.launcher(pairing("p2", "chrome"));
    expect(u.launches).toEqual([{ found: { ...WIN_CHROME, kind: "chrome" } }]);   // no profile known: none passed
    expect(u.checks).toEqual([]);
  });

  it("web.browser.launch false: only the process check (no wait when not running), never started", async () => {
    const off = launcherWith({ launch: false });
    expect(await off.launcher(pairing("p1", "chrome"))).toEqual({ started: false, running: false });
    const on = launcherWith({ launch: false, running: true });
    expect(await on.launcher(pairing("p1", "edge"))).toEqual({ started: false, running: true });
    for (const t of [off, on]) {
      expect(t.checks).toHaveLength(1);
      expect(t.finds).toEqual([]);
      expect(t.launches).toEqual([]);
    }
  });

  it("a browser that is not installed where it usually is: nothing started, and the log says why", async () => {
    const t = launcherWith({ found: undefined });
    expect(await t.launcher(pairing("p1", "chromium"))).toEqual({ started: false, running: false });
    expect(t.launches).toEqual([]);
    expect(t.logs).toEqual([expect.stringMatching(/^warn .*Chromium.*not found/)]);
  });

  it("concurrent reads share one launch; within the 35 s wait no second launch; after it, started again", async () => {
    const t = launcherWith();
    const p = pairing("p1", "chrome");
    expect(await Promise.all([t.launcher(p), t.launcher(p)])).toEqual([{ started: true, running: true }, { started: true, running: true }]);
    expect(t.launches).toHaveLength(1);

    t.clock.advance(CONNECT_WAIT_MS - 1);
    expect(await t.launcher(p)).toEqual({ started: true, running: true });
    expect(t.launches).toHaveLength(1);

    t.clock.advance(1);
    await t.launcher(p);
    expect(t.launches).toHaveLength(2);
    // Another pairing is its own.
    await t.launcher(pairing("p2", "edge"));
    expect(t.launches).toHaveLength(3);
    expect(t.checks).toEqual([]);
  });

  it("a read already cancelled starts nothing", async () => {
    const t = launcherWith();
    const ac = new AbortController();
    ac.abort();
    expect(await t.launcher(pairing("p1", "chrome"), ac.signal)).toEqual({ started: false, running: false });
    expect(t.launches).toEqual([]);
  });

  it("launch false: concurrent reads share one check; an aborted read returns at once; the check stops only when all aborted", async () => {
    let release!: (v: boolean) => void;
    const t = launcherWith({ launch: false, running: () => new Promise<boolean>((r) => { release = r; }) });
    const p = pairing("p1", "chrome");
    const a = new AbortController();
    const first = t.launcher(p, a.signal);
    const second = t.launcher(p);
    a.abort();
    expect(await first).toEqual({ started: false, running: false });
    expect(t.checks[0]!.signal?.aborted).toBe(false);   // the other read still waits for it
    release(true);
    expect(await second).toEqual({ started: false, running: true });
    expect(t.checks).toHaveLength(1);

    const u = launcherWith({ launch: false, running: () => new Promise<boolean>(() => {}) });
    const b = new AbortController();
    const c = new AbortController();
    const reads = [u.launcher(p, b.signal), u.launcher(p, c.signal)];
    b.abort();
    c.abort();
    expect(await Promise.all(reads)).toEqual([{ started: false, running: false }, { started: false, running: false }]);
    expect(u.checks).toHaveLength(1);
    expect(u.checks[0]!.signal?.aborted).toBe(true);
  });

  it("a failing process check (launch false) is the caller's error (the renderer logs it and does not wait)", async () => {
    const t = launcherWith({ launch: false, running: async () => { throw new Error("tasklist did not answer within 5 s"); } });
    await expect(t.launcher(pairing("p1", "chrome"))).rejects.toThrow("tasklist did not answer within 5 s");
    expect(t.launches).toEqual([]);
  });
});
