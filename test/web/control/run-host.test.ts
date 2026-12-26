// browser_run's host (B2 Task 20, design 7.2; RB3, RB4, F6, P2, P15, P24): the child forked with a clean env, a cwd
// outside the home and the permission flags of browser.run.permissions; the files the daemon reads for it; the timeout's
// abort, the kill 5 s later and the line held until then; a new child after a kill, a crash, the idle exit, a reset or
// the gate's restart, said with engine.restarted and the state-lost note. The child is the real bundle (P17) with a
// stand-in playwright-core that connects to the gate for real; one case runs real playwright-core under the sandbox
// against a headless dedicated browser (skipped without one, P29).
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, join, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { HIDDEN_NOTE } from "../../../src/mcp/tools/browser/common.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { BrowserSession } from "../../../src/web/browser/session.js";
import { permissionFlag } from "../../../src/web/convert/hwp5.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import {
  childArgs, childEnv, sandboxFilesDirs, RUN_ABORT_GRACE_MS, RUN_ENV_KEYS, RUN_FILE_MAX, RUN_FILES_MAX, RUN_STATE_LOST, RunHost, runHostOf,
} from "../../../src/web/control/engines/run-host.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { buildRunChild, KEY, REAL_PLAYWRIGHT, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";
import { waitFor } from "../../helpers/wait.js";

const HAS_ALLOW_NET = process.allowedNodeEnvironmentFlags.has("--allow-net");
/**
 * What libuv adds to a child's environment on Windows when the parent's env leaves it out (uv's make_program_env
 * "required" variables): not Sonbal's to give or withhold, and none of them names the Sonbal home.
 */
const LIBUV_WINDOWS_VARS = new Set(["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"]);
/** Whether an env key the child has is one Sonbal gave (RUN_ENV_KEYS) or one libuv adds on Windows. */
const givenOrLibuv = (k: string): boolean => (RUN_ENV_KEYS as readonly string[]).includes(k) || (process.platform === "win32" && LIBUV_WINDOWS_VARS.has(k.toUpperCase()));
const lower = (s: string): string => (process.platform === "win32" ? s.toLowerCase() : s);
const isAlive = (pid: number | undefined): boolean => {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

let script = "";
let fakeDir = "";
beforeAll(() => {
  script = buildRunChild();
  fakeDir = writeFakePlaywright(join(tmpDir("run-host-fake-"), "playwright-core"));
});

// =====================================================================================================================

describe("childArgs (F6)", () => {
  const o = { playwrightDir: "/m/pw", childScript: "/d/browser-run-child.mjs", filesDirs: ["/f/one", "/f/two"], workspace: "/h/workspace", runDir: "/t/sonbal-run-1", home: "/h", platform: "linux" as const };

  it("childArgs full is empty; sandbox has the permission flag, one --allow-fs-read per path (no comma list), write for the workspace and runDir, --allow-net when Node has it, and nothing else", () => {
    expect(childArgs({ ...o, permissions: "full" })).toEqual([]);
    const allowed = new Set(["--permission", "--allow-net"]);
    expect(childArgs({ ...o, permissions: "sandbox", allowed })).toEqual([
      "--permission",
      "--allow-fs-read=/m/pw", "--allow-fs-read=/d/browser-run-child.mjs", "--allow-fs-read=/f/one", "--allow-fs-read=/f/two",
      "--allow-fs-read=/h/workspace", "--allow-fs-read=/t/sonbal-run-1",
      "--allow-fs-write=/h/workspace", "--allow-fs-write=/t/sonbal-run-1",
      "--allow-net",
    ]);
    for (const a of childArgs({ ...o, permissions: "sandbox", allowed })) expect(a).not.toContain(",");
    // No child-process, worker or addon allow.
    expect(childArgs({ ...o, permissions: "sandbox", allowed }).join(" ")).not.toMatch(/allow-(child-process|worker|addons|wasi)/);
    // An older Node's flag name for the model.
    expect(childArgs({ ...o, permissions: "sandbox", allowed: new Set(["--experimental-permission", "--allow-net"]) })[0]).toBe("--experimental-permission");
    // This Node's own flags by default.
    if (HAS_ALLOW_NET) expect(childArgs({ ...o, permissions: "sandbox" })).toContain("--allow-net");
  });

  it("sandbox: a files.dirs entry that is the home, inside it (not in its workspace), above it, or holds the master key file is left out of the reads", () => {
    const allowed = new Set(["--permission", "--allow-net"]);
    const dirs = ["/h", "/h/vault", "/", "/h/workspace/sub", "/f/one", "/h/sub/..", "/k", "/h/workspace", "/hx"];
    const args = childArgs({ ...o, home: "/h", masterKeyFile: "/k/master.key", filesDirs: dirs, permissions: "sandbox", allowed });
    const reads = args.filter((a) => a.startsWith("--allow-fs-read=")).map((a) => a.slice("--allow-fs-read=".length));
    expect(reads).toEqual(["/m/pw", "/d/browser-run-child.mjs", "/h/workspace/sub", "/f/one", "/h/workspace", "/hx", "/h/workspace", "/t/sonbal-run-1"]);
    const { keep, dropped } = sandboxFilesDirs(dirs, { home: "/h", workspace: "/h/workspace", masterKeyFile: "/k/master.key", platform: "linux" });
    expect(keep).toEqual(["/h/workspace/sub", "/f/one", "/h/workspace", "/hx"]);
    expect(dropped.map((d) => d.dir)).toEqual(["/h", "/h/vault", "/", "/h/sub/..", "/k"]);
    expect(dropped.find((d) => d.dir === "/")!.why).toContain("holds the Sonbal home");
    expect(dropped.find((d) => d.dir === "/h/vault")!.why).toContain("inside the Sonbal home");
    expect(dropped.find((d) => d.dir === "/k")!.why).toContain("master key file");
    // On Windows (and macOS) the case does not matter.
    const win = sandboxFilesDirs(["C:/USERS/X", "c:/users/x/docs"], { home: "C:/Users/x/.sonbal", workspace: "C:/Users/x/.sonbal/workspace", platform: "win32" });
    expect(win.dropped.map((d) => d.dir)).toEqual(["C:/USERS/X"]);
    expect(win.keep.map((k) => k.replace(/\\/g, "/").toLowerCase())).toEqual(["c:/users/x/docs"]);
    // full has no reads to narrow.
    expect(childArgs({ ...o, home: "/h", filesDirs: dirs, permissions: "full" })).toEqual([]);
  });

  it("sandbox: an entry Node would read by other rules than the check (a wildcard, a relative path, ~, a share or device form) is left out; Node gets the checked path", () => {
    const allowed = new Set(["--permission", "--allow-net"]);
    const home = "/home/u/.sonbal";
    const posixDirs = ["/home/u*", "/home/*/.sonbal", "../../..", "f/one", "~/docs", "~", "", "/f/one/../two"];
    const p = sandboxFilesDirs(posixDirs, { home, workspace: `${home}/workspace`, platform: "linux" });
    expect(p.dropped.map((d) => d.dir)).toEqual(["/home/u*", "/home/*/.sonbal", "../../..", "f/one", "~/docs", "~", ""]);
    expect(p.dropped[0]!.why).toContain("wildcard");
    expect(p.dropped[2]!.why).toContain("relative");
    expect(p.dropped[4]!.why).toContain("~");
    // What Node gets is the checked, normalized path, not the string as written.
    expect(p.keep).toEqual(["/f/two"]);
    const reads = childArgs({ ...o, home, workspace: `${home}/workspace`, filesDirs: posixDirs, permissions: "sandbox", allowed }).filter((a) => a.startsWith("--allow-fs-read="));
    expect(reads).toContain("--allow-fs-read=/f/two");
    for (const a of reads) expect(a).not.toMatch(/\*|\.\.|~/);
    const winDirs = ["//localhost/C$/Users/x", "\\\\?\\C:\\Users\\x", "\\\\.\\C:\\Users\\x", "C:/Users/x/a:stream", "C:Users", "\\Users\\x", "C:/Users/x*", "D:/data"];
    const w = sandboxFilesDirs(winDirs, { home: "C:/Users/x/.sonbal", workspace: "C:/Users/x/.sonbal/workspace", platform: "win32" });
    expect(w.dropped.map((d) => d.dir)).toEqual(winDirs.slice(0, 7));
    expect(w.dropped[0]!.why).toContain("share");
    expect(w.keep.map((k) => k.replace(/\\/g, "/"))).toEqual(["D:/data"]);
  });

  it("sandbox: a kept entry reaches Node as its real path", () => {
    const real = tmpDir("run-host-real-dir-");
    const allowed = new Set(["--permission", "--allow-net"]);
    const written = `${real}${sep}sub${sep}..`;   // as written (join would resolve the ..)
    const reads = childArgs({ ...o, platform: process.platform, home: join(tmpDir("run-host-home-"), ".sonbal"), workspace: join(tmpDir("run-host-ws-"), "w"), filesDirs: [written], permissions: "sandbox", allowed })
      .filter((a) => a.startsWith("--allow-fs-read="));
    expect(reads).toContain(`--allow-fs-read=${realpathSync.native(real)}`);
    expect(reads).not.toContain(`--allow-fs-read=${written}`);
  });

  it("sandbox on a Node without --allow-net → bad_request naming the Node version", () => {
    let err: unknown;
    try { childArgs({ ...o, permissions: "sandbox", allowed: new Set(["--permission"]), version: "v22.12.0" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SonbalError);
    expect(err).toMatchObject({
      cause: "bad_request",
      message: "browser.run.permissions: sandbox needs Node's --allow-net, which Node v22.12.0 does not have; use a Node that has it (26 does), or permissions: full",
    });
    // full needs nothing of the Node.
    expect(childArgs({ ...o, permissions: "full", allowed: new Set() })).toEqual([]);
  });
});

// =====================================================================================================================

describe("the browser_run host with a stand-in playwright through the gate", () => {
  let rig: RunRig;
  beforeEach(async () => { rig = await runRig({ childScript: script, playwrightDir: fakeDir }); });
  afterEach(async () => { await rig.close(); });

  it("the child's env keys are a subset of RUN_ENV_KEYS; its cwd is outside the home; its execArgv names no part of the home (full)", async () => {
    const { host } = await rig.withTab();
    const r = await rig.call({ code: "return { env: process.env, cwd: process.cwd(), argv: process.argv, execArgv: process.execArgv, tmp: process.getBuiltinModule('node:os').tmpdir() }" });
    expect(r).toMatchObject({ ok: true });
    const seen = r.data as { env: Record<string, string>; cwd: string; argv: string[]; execArgv: string[]; tmp: string };
    // What the host gives is RUN_ENV_KEYS only; on Windows libuv adds its required variables to any child.
    for (const k of Object.keys(childEnv(seen.cwd))) expect((RUN_ENV_KEYS as readonly string[]).includes(k), k).toBe(true);
    for (const k of Object.keys(seen.env)) expect(givenOrLibuv(k), k).toBe(true);
    for (const [k, v] of Object.entries(seen.env)) expect(lower(v).includes(lower(rig.core.paths.home)), k).toBe(false);
    const home = lower(rig.core.paths.home);
    expect(lower(seen.cwd).startsWith(home)).toBe(false);
    // The cwd, TEMP and TMP are the session's run folder.
    expect(lower(seen.cwd)).toBe(lower(host.runDir!));
    expect(lower(seen.env.TEMP ?? "")).toBe(lower(seen.cwd));
    expect(lower(seen.env.TMP ?? "")).toBe(lower(seen.cwd));
    expect(lower(seen.tmp)).toBe(lower(seen.cwd));
    expect(seen.execArgv).toEqual([]);
    expect(seen.argv).toHaveLength(2);
    expect(lower(JSON.stringify({ env: seen.env, argv: seen.argv, execArgv: seen.execArgv }))).not.toContain(lower(JSON.stringify(rig.core.paths.home).slice(1, -1)));
    expect(isAlive(host.pid)).toBe(true);
  });

  it.skipIf(!HAS_ALLOW_NET)("sandbox: the execArgv names only the module folder and the workspace of the home (gap 5), and the child still connects", async () => {
    // The module in the home's modules folder, as the daemon installs it.
    const moduleDir = writeFakePlaywright(join(rig.core.paths.modules, "playwright-core@0.0.0-fake", "package"));
    const { host } = await rig.withTab({ playwrightDir: async () => moduleDir, permissions: () => "sandbox" });
    const r = await rig.call({ code: "return { execArgv: process.execArgv, keys: Object.keys(process.env), title: await page.title() }" });
    expect(r).toMatchObject({ ok: true, data: { title: "fake title" } });
    const { execArgv, keys } = r.data as { execArgv: string[]; keys: string[] };
    expect(execArgv[0]).toBe(permissionFlag());
    const home = lower(rig.core.paths.home);
    const allowedHomeArgs = new Set([
      `--allow-fs-read=${moduleDir}`, `--allow-fs-read=${rig.core.paths.workspace}`, `--allow-fs-write=${rig.core.paths.workspace}`,
    ].map(lower));
    const homeArgs = execArgv.filter((a) => lower(a).includes(home));
    expect(homeArgs.length).toBe(3);
    for (const a of homeArgs) expect(allowedHomeArgs.has(lower(a)), a).toBe(true);
    for (const k of keys) expect(givenOrLibuv(k), k).toBe(true);
    expect(isAlive(host.pid)).toBe(true);
  });

  it.skipIf(!HAS_ALLOW_NET)("sandbox: files.dirs entries that are the home or above it are left out of the reads, and the call says so", async () => {
    const home = rig.core.paths.home;
    const other = tmpDir("run-host-dirs-");
    writeFileSync(rig.core.paths.config, `files:
  dirs:
    - ${JSON.stringify(home)}
    - ${JSON.stringify(dirname(home))}
    - ${JSON.stringify(other)}
`);
    rig.core.config.reload();
    await rig.withTab({ permissions: () => "sandbox" });
    const r = await rig.call({ code: "return process.execArgv" });
    expect(r).toMatchObject({ ok: true });
    const reads = (r.data as string[]).filter((a) => a.startsWith("--allow-fs-read=")).map((a) => lower(a.slice("--allow-fs-read=".length)));
    expect(reads).not.toContain(lower(home));
    expect(reads).not.toContain(lower(dirname(home)));
    expect(reads).toContain(lower(other));
    expect(String(r.note)).toContain("files.dirs");
    expect(String(r.note)).toContain(home);
  });

  it("the run folder is new and the host's own (mkdtemp, 0o700): a folder made beforehand at a predictable name is not used, and close removes the one made", async () => {
    const ts0 = await rig.tools.open(KEY);
    const planted = join(rig.tmpRoot, `sonbal-run-${ts0.session.id}`);
    mkdirSync(planted, { recursive: true });
    const { ts, host } = await rig.withTab();
    const r = await rig.call({ code: "return process.cwd()" });
    expect(r).toMatchObject({ ok: true });
    const cwd = r.data as string;
    expect(lower(cwd)).not.toBe(lower(planted));
    expect(lower(cwd)).toBe(lower(host.runDir!));
    expect(lower(dirname(cwd))).toBe(lower(rig.tmpRoot));
    expect(basename(cwd)).toMatch(/^sonbal-run-/);
    if (process.platform !== "win32") expect(statSync(cwd).mode & 0o777).toBe(0o700);
    await ts.close();
    expect(existsSync(cwd)).toBe(false);
    expect(existsSync(planted)).toBe(true);
  }, 20_000);

  it("a stderr window cut at its front with no line break in it is left out whole (it may hold half a value)", async () => {
    await rig.withTab();
    const died = await rig.call({ code: "process.stderr.write('half-' + 'x'.repeat(70 * 1024)); await new Promise((r) => setTimeout(r, 200)); process.exit(3)" });
    expect(died).toMatchObject({ ok: false, cause: "engine_failed" });
    expect(died.stderr_tail).toEqual([]);
  }, 20_000);

  it("files over 5 MB each, or 10 MB in all → bad_request, nothing forked", async () => {
    const { host } = await rig.withTab();
    const ws = rig.core.paths.workspace;
    writeFileSync(join(ws, "big.txt"), "a".repeat(RUN_FILE_MAX + 1));
    for (const n of ["p1.txt", "p2.txt", "p3.txt"]) writeFileSync(join(ws, n), "b".repeat(Math.ceil(RUN_FILES_MAX / 3) + 10));
    const one = await rig.call({ code: "return 1", files: { big: join(ws, "big.txt") } });
    expect(one).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("5 MB") });
    const all = await rig.call({ code: "return 1", files: { a: join(ws, "p1.txt"), b: join(ws, "p2.txt"), c: join(ws, "p3.txt") } });
    expect(all).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("10 MB") });
    // Exactly at the cap is fine.
    writeFileSync(join(ws, "cap.txt"), "c".repeat(RUN_FILE_MAX));
    expect(host.pid).toBeUndefined();
    const ok = await rig.call({ code: "return files.cap.length", files: { cap: join(ws, "cap.txt") } });
    expect(ok).toMatchObject({ ok: true, data: RUN_FILE_MAX });
  });

  it("a file in the vault is refused; a file in the workspace is read (a relative path is the workspace's); a missing file, a folder and a file that is not UTF-8 are refused; nothing is forked", async () => {
    const { host } = await rig.withTab();
    const ws = rig.core.paths.workspace;
    writeFileSync(join(ws, "src.js"), "const x = '한글';\n");
    const vaultFile = join(rig.core.paths.vault, "note.txt");
    writeFileSync(vaultFile, "not for pages");
    const vault = await rig.call({ code: "return 1", files: { v: vaultFile } });
    expect(vault).toMatchObject({ ok: false, cause: "blocked_by_policy", error: expect.stringContaining("inside the Sonbal home") });
    expect(await rig.call({ code: "return 1", files: { m: join(ws, "none.txt") } })).toMatchObject({ ok: false, cause: "blocked_by_policy", error: expect.stringContaining("no such file") });
    expect(await rig.call({ code: "return 1", files: { d: ws } })).toMatchObject({ ok: false, cause: "blocked_by_policy", error: expect.stringContaining("a folder") });
    writeFileSync(join(ws, "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0xc3]));
    expect(await rig.call({ code: "return 1", files: { b: join(ws, "bin.dat") } })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("UTF-8") });
    expect(await rig.call({ code: "return 1", files: { bad: 3 } })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(host.pid).toBeUndefined();
    const read = await rig.call({ code: "return { a: files.a, b: files.b }", files: { a: join(ws, "src.js"), b: "src.js" } });
    expect(read).toMatchObject({ ok: true, data: { a: "const x = '한글';\n", b: "const x = '한글';\n" } });
  });

  it("checkUpload: setInputFiles of a vault file is refused before Playwright runs; a workspace file goes on with its full path; a missing one is refused (the real file system)", async () => {
    await rig.withTab();
    const ws = rig.core.paths.workspace;
    writeFileSync(join(ws, "up.txt"), "upload me");
    const vaultFile = join(rig.core.paths.vault, "note.txt");
    writeFileSync(vaultFile, "secret");
    const refused = await rig.call({ code: `await page.setInputFiles("#f", ${JSON.stringify(vaultFile)})` });
    expect(refused).toMatchObject({ ok: false, cause: "blocked_by_policy", error: expect.stringContaining("inside the Sonbal home") });
    const missing = await rig.call({ code: `await page.setInputFiles("#f", ${JSON.stringify(join(ws, "gone.txt"))})` });
    expect(missing).toMatchObject({ ok: false, cause: "blocked_by_policy", error: expect.stringContaining("no such file") });
    const ok = await rig.call({ code: `await page.setInputFiles("#f", "up.txt"); return globalThis.__fake.calls.filter((c) => c.m === "setInputFiles").map((c) => c.a[1])` });
    expect(ok).toMatchObject({ ok: true });
    expect((ok.data as unknown[]).map((x) => lower(JSON.stringify(x)))).toEqual([lower(JSON.stringify(join(ws, "up.txt")))]);
  });

  it("a value comes back as the call's data; state lives in the child across calls; a page error keeps its name and message; a thrown Sonbal cause stays that cause", async () => {
    await rig.withTab();
    expect(await rig.call({ code: "state.n = 41; return { a: [1, 'x'], args }", args: { k: true } })).toMatchObject({ ok: true, data: { a: [1, "x"], args: { k: true } } });
    expect(await rig.call({ code: "return ++state.n" })).toMatchObject({ ok: true, data: 42 });
    const r = await rig.call({ code: "null.x" });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringMatching(/^TypeError: Cannot read properties of null/), retry: false });
    expect(await rig.call({ code: "return state.n" })).toMatchObject({ ok: true, data: 42 });
  });

  it("steps_started holds at most 50 of a call's actions, with steps_more; a child that exits during a call fails it with the stderr tail", async () => {
    await rig.withTab();
    const many = await rig.call({ code: "for (let i = 0; i < 60; i++) await page.click('#b' + i); throw new Error('after 60')" });
    expect(many).toMatchObject({ ok: false, error: "Error: after 60", steps_more: 10 });
    expect(many.steps_started).toHaveLength(50);
    expect(many.steps_started[0]).toMatchObject({ what: "click #b0" });
    const died = await rig.call({ code: "process.stderr.write('last words of the child\\n'); await new Promise((r) => setTimeout(r, 100)); process.exit(3)" });
    expect(died).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringContaining("exited"), retry: true });
    expect(died.stderr_tail).toEqual(expect.arrayContaining([expect.stringContaining("last words of the child")]));
    // The next call has a new child, and says the state was lost.
    const next = await rig.call({ code: "return state.n ?? null" });
    expect(next).toMatchObject({ ok: true, data: null, note: expect.stringContaining(RUN_STATE_LOST) });
    expect(next.browser_events).toEqual(expect.arrayContaining([expect.objectContaining({ "engine.restarted": true, engine: "browser_run" })]));
  });

  // ---- Review Focus 5, the host's part (RB4) --------------------------------------------------------------------------

  it("`while (true) {}` at timeout_s 2 → engine_failed 'timed out after 2 s' with steps_started; the child is killed 5 s later, and only then does the next call start; the next call's steps_started holds none of the old call's actions; a new child, engine.restarted, and the state-lost note", async () => {
    const { host } = await rig.withTab();
    expect(await rig.call({ code: "state.kept = 'old'; return 1" })).toMatchObject({ ok: true });
    const first = host.pid!;
    let goneAt = 0;
    const watch = (async () => { await waitFor(() => !isAlive(first), 30_000); goneAt = Date.now(); })();
    const t0 = Date.now();
    const p1 = rig.call({ code: "await page.click('#old'); while (true) {}", timeout_s: 2 });
    // Sent while the first holds the line: it waits for it.
    await new Promise((r) => setTimeout(r, 300));
    const p2 = rig.call({ code: "await page.hover('#new'); throw new Error('second started at ' + Date.now() + ', state ' + String(state.kept))", timeout_s: 10 });
    const r1 = await p1;
    const r1At = Date.now();
    expect(r1).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringContaining("timed out after 2 s"), retry: true });
    expect(r1.error).toContain(RUN_STATE_LOST);
    expect(r1.steps_started.map((s: { what: string }) => s.what)).toEqual(["click #old"]);
    await watch;
    // Killed RUN_ABORT_GRACE_MS after the abort at 2 s; the first call answered only once the child was gone.
    expect(goneAt - t0).toBeGreaterThanOrEqual(2_000 + RUN_ABORT_GRACE_MS - 300);
    expect(r1At).toBeGreaterThanOrEqual(goneAt - 50);
    const r2 = await p2;
    expect(r2).toMatchObject({ ok: false, cause: "engine_failed" });
    const started = Number(/second started at (\d+)/.exec(String(r2.error))![1]);
    expect(started).toBeGreaterThanOrEqual(goneAt);
    expect(String(r2.error)).toContain("state undefined");
    expect(r2.steps_started.map((s: { what: string }) => s.what)).toEqual(["hover #new"]);
    expect(r2.note).toContain(RUN_STATE_LOST);
    expect(r2.browser_events).toEqual(expect.arrayContaining([expect.objectContaining({ "engine.restarted": true, engine: "browser_run" })]));
    expect(host.pid).not.toBe(first);
    expect(isAlive(host.pid)).toBe(true);
  }, 40_000);

  it("code that stops at the abort (a click loop) answers the timeout at once, keeps its child and its state", async () => {
    const { host } = await rig.withTab();
    await rig.call({ code: "state.kept = 'yes'; return 1" });
    const pid = host.pid;
    const t0 = Date.now();
    const r = await rig.call({ code: "while (true) await page.click('#x')", timeout_s: 1 });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringContaining("timed out after 1 s") });
    expect(r.error).not.toContain(RUN_STATE_LOST);
    expect(Date.now() - t0).toBeLessThan(1_000 + RUN_ABORT_GRACE_MS - 1_000);
    expect(await rig.call({ code: "return state.kept" })).toMatchObject({ ok: true, data: "yes" });
    expect(host.pid).toBe(pid);
  }, 20_000);

  it("code that turns focus emulation off and times out on a hidden tab reports visibility_state hidden and the R2 sentence (through Task 6's runner)", async () => {
    const { tab } = await rig.withTab();
    // The tab reads hidden, as it does for code that left focus emulation (P4: the probe runs in the call).
    rig.backend.answer("Runtime.evaluate", () => ({ result: { value: "hidden" } }));
    const r = await rig.call({ code: "while (true) await page.click('#covered')", timeout_s: 1 });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", visibility_state: "hidden", hints: [HIDDEN_NOTE] });
    expect(r.next_steps).toEqual(expect.arrayContaining([`Send the call again; only if the tab is hidden again: browser_tabs show ${tab} (it comes in front of what the user is doing).`]));
    // F9: no pop-up sentence in the timeout's text.
    expect(String(r.error)).not.toMatch(/pop-?up/i);
  }, 20_000);

  it("a timeout while the module is still being prepared says the code never started, and forks nothing", async () => {
    const { host } = await rig.withTab({ playwrightDir: () => new Promise((r) => setTimeout(() => r(fakeDir), 2_500)) });
    const t0 = Date.now();
    const r = await rig.call({ code: "return 1", timeout_s: 1 });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringContaining("the code had not started yet") });
    expect(Date.now() - t0).toBeLessThan(2_400);
    await new Promise((x) => setTimeout(x, 1_800));
    expect(host.pid).toBeUndefined();
  }, 20_000);

  // ---- restarts ---------------------------------------------------------------------------------------------------

  it("after restart --relay the next browser_run starts a new child (P2), with engine.restarted and the note", async () => {
    const { host } = await rig.withTab();
    await rig.call({ code: "state.kept = 1; return 1" });
    const first = host.pid!;
    await rig.sessions.restart({ relay: true });
    // The gate closed the child's connection: it says so and exits.
    await waitFor(() => !isAlive(first), 15_000);
    const r = await rig.call({ code: "return state.kept ?? null" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, data: null, note: expect.stringContaining(RUN_STATE_LOST) });
    expect(r.browser_events).toEqual(expect.arrayContaining([expect.objectContaining({ "engine.restarted": true, engine: "browser_run" })]));
    expect(host.pid).not.toBe(first);
  }, 30_000);

  it("after 10 minutes idle (here: idleMs) the child exits; the next call starts a new one", async () => {
    const { host } = await rig.withTab({ idleMs: 300 });
    await rig.call({ code: "return 1" });
    const first = host.pid!;
    await waitFor(() => !isAlive(first), 10_000);
    await waitFor(() => !host.alive(), 5_000);
    expect(await rig.call({ code: "return 2" })).toMatchObject({ ok: true, data: 2, note: expect.stringContaining(RUN_STATE_LOST) });
    expect(host.pid).not.toBe(first);
  }, 20_000);

  it("browser_tabs reset stops a running call with the reset's reason and the child; the next call has a new one", async () => {
    const { ts, host } = await rig.withTab();
    await rig.call({ code: "return 1" });
    const first = host.pid!;
    const running = rig.call({ code: "await new Promise(() => {})", timeout_s: 60 });
    await waitFor(() => ts.queue.status().running !== undefined, 10_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(await ts.reset()).toEqual(["browser_run"]);
    const r = await running;
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", error: expect.stringContaining("reset by browser_tabs reset"), retry: true });
    expect(isAlive(first)).toBe(false);
    expect(await rig.call({ code: "return 3" })).toMatchObject({ ok: true, data: 3, note: expect.stringContaining(RUN_STATE_LOST) });
  }, 20_000);

  it("a reset whose killed child never reports its exit still ends the running call (bounded), so the line is freed", async () => {
    const { ts, host } = await rig.withTab();
    await rig.call({ code: "return 1" });
    const running = rig.call({ code: "await new Promise(() => {})", timeout_s: 60 });
    await waitFor(() => ts.queue.status().running !== undefined, 10_000);
    await new Promise((r) => setTimeout(r, 200));
    // The exit event the host waits on never comes (a process the kill could not end in time).
    (host as unknown as { child: { exited: Promise<void> } }).child.exited = new Promise<void>(() => {});
    const t0 = Date.now();
    await ts.reset();
    const r = await running;
    expect(r).toMatchObject({ ok: false, cause: "engine_failed" });
    expect(Date.now() - t0).toBeLessThan(10_000);
    await waitFor(() => ts.queue.status().running === undefined, 5_000);
  }, 30_000);

  it("the session's end closes the child and removes the run folder; a host made after the end is refused and forks nothing", async () => {
    const { ts, host } = await rig.withTab();
    await rig.call({ code: "return 1" });
    const pid = host.pid!;
    const runDir = host.runDir!;
    expect(isAlive(pid)).toBe(true);
    await ts.close();
    // Windows may still answer for the pid a moment after the exit was seen (the process object outlives it under load).
    await waitFor(() => !isAlive(pid), 3_000);
    expect(existsSync(runDir)).toBe(false);
    expect(() => new RunHost(ts, { core: rig.core, childScript: script, playwrightDir: async () => fakeDir })).not.toThrow();
    expect(() => runHostOf(ts, rig.core, { childScript: script, playwrightDir: async () => fakeDir, tmpRoot: rig.tmpRoot })).toThrow(/has ended/);
  }, 20_000);

  it("a close that runs while a call runs ends the call and is bounded", async () => {
    const { ts, host } = await rig.withTab();
    await rig.call({ code: "return 1" });
    const running = rig.call({ code: "while (true) {}", timeout_s: 60 });
    await waitFor(() => ts.queue.status().running !== undefined, 10_000);
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    await host.close();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await running).toMatchObject({ ok: false, cause: "engine_failed" });
    expect(host.alive()).toBe(false);
  }, 20_000);
});

// =====================================================================================================================

describe.skipIf(!findBrowser() || !HAS_ALLOW_NET)("sandbox, a real child on this Node (real playwright-core, a headless dedicated browser)", () => {
  let cleanups: Array<() => Promise<void> | void> = [];
  let ts: ToolSession;
  let core: Awaited<ReturnType<typeof testCore>>;
  let server: Server;
  let base = "";

  beforeAll(async () => {
    core = await testCore();
    const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: async () => await import("playwright-core") });
    const sessions = new ControlSessions(core, () => undefined, {
      hold: (id) => session.hold(id),
      dedicated: async () => { await session.get({ visible: true }); return session.controlBackend(); },
    });
    const gate = new CdpGate(core, (x) => sessions.bySecret(x));
    await gate.listen();
    const control = makeControl(core, gate, sessions);
    const tools = new ToolSessions(control, { queue: core.queue, unreceived: () => [], core });
    server = createServer((_q, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<title>sandboxed</title><p>hi</p>"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ts = await tools.open({ client: "route|test", name: "default" });
    const tab = await ts.session.openTab(`${base}/`);
    ts.use(tab.tabId);
    cleanups.push(async () => {
      await sessions.close();
      await gate.close();
      await session.close();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      await core.close();
      rmSync(core.paths.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
  }, 120_000);
  afterAll(async () => { for (const f of cleanups.reverse()) await f(); cleanups = []; });

  it("sandbox, a real child on this Node: connectOverCDP to the test gate works, a write outside the allows and a worker are refused", async () => {
    const host = runHostOf(ts, core, { childScript: script, playwrightDir: async () => REAL_PLAYWRIGHT, permissions: () => "sandbox", tmpRoot: tmpDir("run-host-real-") });
    const targetId = ts.session.ownedTabs()[0]!.targetId;
    const running = { id: "c1", signal: new AbortController().signal, step: () => {} };
    const outside = join(core.paths.home, "outside.txt");
    const inside = join(core.paths.workspace, "inside.txt");
    const code = `
      const fs = process.getBuiltinModule("node:fs");
      const out = { title: await page.title() };
      const tryIt = (name, fn) => { try { fn(); out[name] = "allowed"; } catch (e) { out[name] = e.code ?? e.message; } };
      tryIt("writeOutside", () => fs.writeFileSync(${JSON.stringify(outside)}, "x"));
      tryIt("writeWorkspace", () => fs.writeFileSync(${JSON.stringify(inside)}, "x"));
      tryIt("worker", () => new (process.getBuiltinModule("node:worker_threads").Worker)("1", { eval: true }));
      tryIt("childProcess", () => process.getBuiltinModule("node:child_process").spawnSync(process.execPath, ["-v"]));
      return out;`;
    const r = await host.run({ code, args: null, files: {}, timeoutMs: 60_000, onDialogCode: false, targetId, running });
    expect(JSON.parse(r.value)).toEqual({ title: "sandboxed", writeOutside: "ERR_ACCESS_DENIED", writeWorkspace: "allowed", worker: "ERR_ACCESS_DENIED", childProcess: "ERR_ACCESS_DENIED" });
    await host.close();
  }, 90_000);
});
