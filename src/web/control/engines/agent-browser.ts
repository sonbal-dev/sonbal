// The agent-browser runner (B2 Task 15, design 5 6.3 and 12): one `agent-browser` command line per call, on the tool
// session's own engine alias, in a daemon process agent-browser keeps per session. Sonbal picks the tab (by target id,
// with --pin-tab so the daemon stays on it), confines the engine's files and settings to its own home, and turns a
// failure of the engine itself (not of the command) into engine_failed with a redacted stderr tail.
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import type { Core } from "../../../core/index.js";
import { SonbalError } from "../../../core/types.js";
import { ensureAgentBrowser, installedAgentBrowser, type AgentBrowserBin } from "./fetch.js";
import { wholeLines } from "./stderr-window.js";
import { notOwned, type EngineProc, type ToolSession } from "../tool-session.js";

/** How many of the engine's last stderr lines an engine_failed carries. */
export const AB_STDERR_LINES = 20;
/** `--idle-timeout`: under --cdp the engine's own 1 h idle exit does not apply, so the session's idle time is given (F2). */
export const AB_IDLE_TIMEOUT = "30m";
/** How long `close` may take (the session's end and the daemon's start: best effort, P2). */
export const AB_CLOSE_MS = 2_000;
/** How long a killed process may take to be gone before the runner stops waiting for it. */
const KILL_WAIT_MS = 2_000;
/** The most output of one command the runner keeps (a runaway command is stopped, not buffered without end). */
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const STDERR_KEEP_BYTES = 64 * 1024;
const STDERR_LINE_MAX = 1_000;
/** How many orphaned sessions are closed at once at daemon start. */
const ORPHAN_PARALLEL = 4;
const NAME = "agent-browser";

export interface AbResult { ok: boolean; data?: unknown; error?: string; raw: string; ms: number }

/** What the runner starts a process with (node's `spawn` by default; tests give their own). */
export type AbSpawn = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

const engineFailed = (message: string, extra: { retry: boolean; stderr_tail?: string[]; next_steps?: string[] }): SonbalError =>
  new SonbalError("engine_failed", message, extra);

// ---- the engine's --json output --------------------------------------------------------------------------------------

type Answer = Record<string, unknown> & { success: boolean };
const isAnswer = (v: unknown): v is Answer => typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { success?: unknown }).success === "boolean";

/** The answer in `stdout`: the whole text, else its last non-empty line (the engine may print a note first); undefined when it is none. */
function answerOf(stdout: string): Answer | Answer[] | undefined {
  const text = stdout.trim();
  const candidates = text === "" ? [] : [text, text.split(/\r?\n/).filter((l) => l.trim() !== "").at(-1)!];
  for (const c of candidates) {
    let v: unknown;
    try { v = JSON.parse(c); } catch { continue; }
    if (isAnswer(v)) return v;
    if (Array.isArray(v) && v.length > 0 && v.every(isAnswer)) return v;
  }
  return undefined;
}

/** The daemon's first commands carry `data.lifecycle` (its start-up notes); it is not part of the command's answer. */
function stripLifecycle(data: unknown): unknown {
  if (typeof data !== "object" || data === null || Array.isArray(data) || !("lifecycle" in data)) return data;
  const { lifecycle: _lifecycle, ...rest } = data as Record<string, unknown>;
  return rest;
}

/**
 * agent-browser's `--json` output (F2): a success is exit 0 with `{"success": true, "data": {...}}`; a failure is exit 1
 * with `{"success": false, "error": "<sentence>"}`; a `batch` answers an array. Anything else is not an answer
 * (`ok: false`, with an error saying so). `ms` is the runner's to fill.
 */
export function parseAbOutput(stdout: string, code: number | null): AbResult {
  const a = answerOf(stdout);
  if (a === undefined) {
    return { ok: false, error: stdout.trim() === "" ? "agent-browser printed nothing" : "agent-browser's output is not a JSON answer", raw: stdout, ms: 0 };
  }
  const list = Array.isArray(a) ? a : [a];
  const ok = code === 0 && list.every((x) => x.success);
  const failed = list.find((x) => !x.success);
  const reason = typeof failed?.error === "string" && failed.error !== "" ? failed.error : undefined;
  const error = ok ? undefined : reason ?? (code !== 0 ? `agent-browser exited with code ${code}` : "the command failed");
  const data = Array.isArray(a) ? a.map((x) => ({ ...x, data: stripLifecycle(x.data) })) : stripLifecycle(a.data);
  return { ok, ...(ok || (data !== null && data !== undefined) ? { data } : {}), ...(error !== undefined ? { error } : {}), raw: stdout, ms: 0 };
}

/**
 * The milliseconds of a plain `wait <ms>`, which Sonbal waits itself. agent-browser drains the page's CDP events only
 * between commands, into a buffer of 4096; a command that holds the daemon longer while a page sends more (a chat that
 * streams its answer, a console flood) overflows it, and the daemon's overflow warning to a stderr its starter already
 * closed ends the command with no answer on Windows ("Invalid response: EOF", agent-browser 0.44 and 0.45). A wait
 * that needs nothing from the page does not hold the daemon at all.
 */
export function plainWaitMs(argv: readonly string[]): number | undefined {
  if (argv.length !== 2 || argv[0] !== "wait" || !/^\d{1,9}$/.test(argv[1]!)) return undefined;
  return Number(argv[1]);
}

/**
 * What to do when agent-browser lost a command's answer ("Invalid response: EOF"): seen when the page sends a very large
 * number of events (console messages, network chunks) while the command runs. Undefined for any other failure.
 */
/** The command reached the engine's daemon but its answer never came back (EOF, a read timeout such as os error 10060). */
const answerLost = (error: string | undefined): error is string =>
  error !== undefined && /Invalid response: EOF|daemon may be busy or unresponsive|no response came back|os error 10060/.test(error);

export function lostAnswerSteps(error: string | undefined): string[] | undefined {
  if (!answerLost(error)) return undefined;
  return [
    "agent-browser lost the answer: the page is likely sending a very large number of events (console messages, a streaming answer). The command may or may not have run.",
    "Read the page's state (get url, get title, snapshot) before repeating a command that changes it; once the page is calmer, commands answer again.",
    "Prefer short commands and plain waits (wait <ms>, which Sonbal waits itself) while the page streams.",
  ];
}

const isTabGone = (r: AbResult): boolean => !r.ok && /tab_gone/.test(`${r.error ?? ""} ${r.raw}`);

/**
 * The engine's wait as the page runs it: nothing for `cap` 0, and nothing in a frame too small to see. The browser runs a
 * frame nobody sees at one timer a second, so the wait took a second there however short it was meant to be.
 */
export function scrollWaitIn(declaration: string, cap: number): string {
  if (cap === 0) return "function () { return 'idle'; }";
  return `function (cap, quiet) { if (window !== window.top && (innerWidth < 8 || innerHeight < 8)) return 'idle'; return (${declaration})(cap, quiet); }`;
}

/** Keys that scroll a page; any other key or text leaves it where it is. */
const SCROLL_KEY = /^(?:PageUp|PageDown|Home|End|Space| |Arrow(?:Up|Down|Left|Right)|Tab)$/i;
/** The engine waits after its commands until nothing scrolls any more, 3 s at most. */
const SCROLL_WAIT_MS = 1_000;

/**
 * How long the engine may wait for the page to stop scrolling after `argv`. A page with a part that keeps moving (Google
 * Docs, a ticker) used the whole wait up at every key: typing a line of keys took a minute. Typing scrolls nothing worth
 * a wait, and what does scroll is still within a second.
 */
export function scrollWaitMs(argv: readonly string[]): number {
  const typed = argv[0] === "keyboard" || argv[0] === "keydown" || argv[0] === "keyup" || (argv[0] === "press" && !SCROLL_KEY.test((argv[1] ?? "").split("+").pop() ?? ""));
  return typed ? 0 : SCROLL_WAIT_MS;
}

// ---- the engine's home --------------------------------------------------------------------------------------------------

const engineHome = (core: Pick<Core, "paths">): string => join(core.paths.home, "engines", "agent-browser");
const stateDir = (core: Pick<Core, "paths">): string => join(engineHome(core), "state");

/**
 * The environment of every engine process, and nothing else. All the engine's files go to Sonbal's own folder
 * (`AGENT_BROWSER_SOCKET_DIR`), and its settings come from one empty file Sonbal writes (`AGENT_BROWSER_CONFIG`), so the
 * user's own `~/.agent-browser/config.json` (plugins, extensions, a proxy) and a `./agent-browser.json` in the workspace
 * are not merged in (F2). HOME and USERPROFILE stay (P26). The engine sends no usage statistics, so there is no variable
 * to turn them off; its only automatic outbound request is the Chrome CVE check, which the last variable turns off.
 */
function engineEnv(core: Pick<Core, "paths">): Record<string, string> {
  const dir = stateDir(core);
  mkdirSync(dir, { recursive: true });
  const config = join(engineHome(core), "config.json");
  let have: string | undefined;
  try { have = readFileSync(config, "utf8"); } catch { have = undefined; }
  if (have?.trim() !== "{}") writeFileSync(config, "{}\n");
  const env: Record<string, string> = {};
  for (const k of ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  env.AGENT_BROWSER_SOCKET_DIR = dir.endsWith(sep) ? dir : dir + sep;
  env.AGENT_BROWSER_CONFIG = config;
  env.AGENT_BROWSER_NO_VERSION_CHECK = "1";
  return env;
}

/** Deletes a session's files in the engine's socket folder (`<id>.config/.engine/.lock/.pid/.port/.stream/.target/.version`). */
function removeSessionFiles(core: Pick<Core, "paths" | "log">, id: string): void {
  const dir = stateDir(core);
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.startsWith(`${id}.`)) continue;
    try { rmSync(join(dir, n), { force: true }); } catch (e) { core.log.warn(`agent-browser: could not remove ${n} of the engine's state folder: ${e instanceof Error ? e.message : String(e)}`); }
  }
}

// ---- processes ----------------------------------------------------------------------------------------------------------

/** Ends the process and what it started. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => { try { child.kill(); } catch { /* gone */ } });
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
}

type Ran =
  | { kind: "exit"; code: number | null; stdout: string; tail: string[] }
  | { kind: "stopped"; why: "timeout" | "abort" | "reset" | "overflow"; reason?: string; stdout: string; tail: string[] }
  | { kind: "spawn"; error: Error };

interface RunSpec {
  spawn: AbSpawn; core: Core; bin: string; args: string[]; timeoutMs: number; signal?: AbortSignal;
  /** Called once the process exists: `stop(reason)` ends it (browser_tabs reset, the session's end). */
  onStart?: (stop: (reason: string) => void) => void;
}

function runProcess(c: RunSpec): Promise<Ran> {
  return new Promise<Ran>((resolve) => {
    let child: ChildProcess;
    try {
      child = c.spawn(c.bin, c.args, {
        cwd: c.core.paths.workspace, env: engineEnv(c.core), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        ...(process.platform === "win32" ? {} : { detached: true }),
      });
    } catch (e) { resolve({ kind: "spawn", error: e instanceof Error ? e : new Error(String(e)) }); return; }
    let stdout = "";
    let err = "";
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    // The window of stderr kept starts mid-line once it filled: that first line may hold half a value, so it is left out.
    // Lines are masked before they are cut to size, for the same reason.
    let cut = false;
    const tail = (): string[] => wholeLines(err, cut).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l !== "")
      .slice(-AB_STDERR_LINES).map((l) => c.core.redactor.redact(l).slice(0, STDERR_LINE_MAX));
    const finish = (r: Ran): void => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(kill);
      c.signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    /** Set once the process was told to end: its `close` then answers with this, not with the exit it was killed with. */
    let stopping: Ran | undefined;
    const stop = (why: "timeout" | "abort" | "reset" | "overflow", reason?: string): void => {
      if (done || stopping) return;
      stopping = { kind: "stopped", why, ...(reason !== undefined ? { reason } : {}), stdout, tail: tail() };
      killTree(child);
      // The process is given a moment to be gone, so a caller that sees the failure may rely on it.
      kill = setTimeout(() => finish(stopping!), KILL_WAIT_MS);
    };
    const onAbort = (): void => stop("abort");
    child.stdout?.on("data", (d: Buffer | string) => {
      stdout += d.toString();
      if (stdout.length > OUTPUT_MAX_BYTES) stop("overflow");
    });
    child.stderr?.on("data", (d: Buffer | string) => {
      err += d.toString();
      if (err.length > STDERR_KEEP_BYTES) { err = err.slice(-STDERR_KEEP_BYTES); cut = true; }
    });
    child.once("error", (e) => finish({ kind: "spawn", error: e }));
    child.once("close", (code) => finish(stopping ?? { kind: "exit", code, stdout, tail: tail() }));
    timer = setTimeout(() => stop("timeout"), c.timeoutMs);
    if (c.signal?.aborted) onAbort(); else c.signal?.addEventListener("abort", onAbort, { once: true });
    c.onStart?.((reason) => stop("reset", reason));
  });
}

/** `<bin> --session <id> close`: stops that session's daemon only, no CDP command (F2). Whether it ended in time and cleanly. */
async function closeSession(core: Core, spawn: AbSpawn, bin: string, id: string, closeMs: number): Promise<boolean> {
  const r = await runProcess({ spawn, core, bin, args: ["--session", id, "close"], timeoutMs: closeMs });
  if (r.kind === "exit") return r.code === 0;
  core.log.warn(r.kind === "spawn" ? `agent-browser: closing session ${id} failed: ${r.error.message}` : `agent-browser: closing session ${id} did not finish within ${closeMs} ms`);
  return false;
}

/**
 * At daemon start: sends `close` to the agent-browser session of each stored browser session once (the daemons the last
 * run left behind), and removes their files in the engine's state folder. Best effort and logged. It runs only when the
 * pinned binary is installed and its hash holds, and never installs (P26).
 */
export async function closeOrphanSessions(core: Core, ids: readonly string[], o: { installed?: () => string | undefined; spawn?: AbSpawn; closeMs?: number } = {}): Promise<void> {
  if (ids.length === 0) return;
  const bin = (o.installed ?? ((): string | undefined => installedAgentBrowser(core)))();
  if (bin !== undefined) {
    const spawn = o.spawn ?? nodeSpawn;
    const queue = [...ids];
    let closed = 0;
    await Promise.all(Array.from({ length: Math.min(ORPHAN_PARALLEL, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        if (await closeSession(core, spawn, bin, id, o.closeMs ?? AB_CLOSE_MS).catch(() => false)) closed++;
      }
    }));
    core.log.info(`agent-browser: closed ${closed} of ${ids.length} sessions the last run left behind`);
  }
  for (const id of ids) removeSessionFiles(core, id);
}

// ---- the runner ---------------------------------------------------------------------------------------------------------

export class AgentBrowser implements EngineProc {
  readonly name = NAME;
  lastAnswer: number | undefined;
  private readonly spawn: AbSpawn;
  private readonly closeMs: number;
  /** The target id agent-browser was last given with `tab <targetId>` (it is on that tab while pinned). */
  private selected: string | undefined;
  /** The tab of `selected`. */
  private selectedTab: number | undefined;
  /** The pinned tab left the session while a command ran: the daemon is closed before the next one. */
  private closeBeforeNext = false;
  /** An engine call failed hard (a crash, a timeout, a kill): the next call says the engine restarted. */
  private crashed = false;
  /** The daemon has answered since it was last closed. */
  private up = false;
  /** The binary started once, so a later spawn failure means it was damaged or removed since. */
  private started = false;
  private lastBin: string | undefined;
  private alias: { ws: string; http: string } | undefined;
  private running: { stop(reason: string): void } | undefined;
  private ending: Promise<void> | undefined;

  constructor(private readonly ts: ToolSession, private readonly o: { core: Core; bin: () => Promise<AgentBrowserBin>; spawn?: AbSpawn; closeMs?: number }) {
    this.spawn = o.spawn ?? nodeSpawn;
    this.closeMs = o.closeMs ?? AB_CLOSE_MS;
  }

  alive(): boolean { return this.ending === undefined && (this.running !== undefined || (this.up && !this.crashed)); }

  /**
   * Runs one agent-browser command on `o.tab`. A failed command is a result (`ok: false`, the engine's sentence); a failure
   * of the engine itself (a crash, no answer, a stop) is engine_failed. Selecting the tab first (when the session's tab
   * changed since the engine was last given one) costs one more `tab <targetId>` command (F2: positional numbers fail).
   */
  async run(argv: string[], o: { timeoutMs: number; tab: number; signal: AbortSignal }): Promise<AbResult> {
    const cap = scrollWaitMs(argv);
    const off = this.ts.session.pipeline.add("guards", (c) => {
      if (c.method !== "Runtime.callFunctionOn" || typeof c.params.functionDeclaration !== "string" || !c.params.functionDeclaration.includes("agent-browser.scroll-settle")) return;
      const first = Array.isArray(c.params.arguments) ? c.params.arguments[0] as { value?: unknown } | undefined : undefined;
      if (typeof first?.value === "number" && first.value > cap) first.value = cap;
      c.params.functionDeclaration = scrollWaitIn(c.params.functionDeclaration, cap);
    });
    try { return await this.runOnTab(argv, o); } finally { off(); }
  }

  private async runOnTab(argv: string[], o: { timeoutMs: number; tab: number; signal: AbortSignal }): Promise<AbResult> {
    if (this.ending !== undefined || this.ts.closed) throw new SonbalError("bad_request", `the browser session "${this.ts.session.label}" has ended`);
    if (o.signal.aborted) throw engineFailed("the call was cancelled before agent-browser started", { retry: true });
    const alias = this.ts.alias("agent-browser");
    this.alias = alias;
    const deadline = Date.now() + o.timeoutMs;
    let bin = await this.o.bin();
    this.lastBin = bin.bin;
    if (this.closeBeforeNext) {
      this.closeBeforeNext = false;
      await this.sendClose();
    }
    if (this.crashed) {
      this.crashed = false;
      this.selected = undefined;
      this.selectedTab = undefined;
      this.ts.session.report("engine.restarted", { engine: NAME });
    }
    const waitMs = plainWaitMs(argv);
    if (waitMs !== undefined) return await this.plainWait(waitMs, o.tab, deadline, o.signal);
    let tab = o.tab;
    let retried = false;
    // Selecting a tab twice leaves it selected: a select whose answer was lost is sent once more (a click never is).
    let reselected = false;
    for (;;) {
      const target = this.targetOf(tab);
      if (this.selected !== target) {
        // A daemon that starts with --pin-tab opens a tab of its own (about:blank) and pins itself there until it is
        // given the session's tab: the tabs the session gained meanwhile are that one, closed once the pin moved.
        const before = this.up ? undefined : new Set(this.ts.session.ownedTabs().map((t) => t.tabId));
        const sel = await this.command(bin, alias.ws, ["tab", target], deadline, o);
        bin = sel.bin;
        if (!sel.result.ok) {
          if (isTabGone(sel.result) && !retried) { retried = true; tab = this.again(o.tab); continue; }
          if (answerLost(sel.result.error) && !reselected) { reselected = true; continue; }
          const lost = lostAnswerSteps(sel.result.error);
          throw engineFailed(`agent-browser could not select tab ${tab}: ${sel.result.error ?? "no reason given"}`, { retry: lost !== undefined, stderr_tail: [], ...(lost ? { next_steps: lost } : {}) });
        }
        this.selected = target;
        this.selectedTab = tab;
        if (before !== undefined) {
          await this.closeOwnTab(before, tab);
          // The daemon just connected: it turned auto-attach on before it listened, so the frames of a page loaded before
          // (cross-origin iframes) were announced to nobody. Announced again, its next command takes them in.
          this.ts.session.announceChildren(tab, new Set([NAME]));
        }
      }
      const ran = await this.command(bin, alias.ws, argv, deadline, o);
      bin = ran.bin;
      if (isTabGone(ran.result)) {
        // The pinned tab is gone: the daemon will not move to another one by itself. Select again, once.
        this.selected = undefined;
        this.selectedTab = undefined;
        if (!retried) { retried = true; tab = this.again(o.tab); continue; }
      }
      this.refusedUpload(argv, ran.result);
      return ran.result;
    }
  }

  /** A plain `wait <ms>` on the session's tab, without the engine (plainWaitMs): reset and the call's cancel end it. */
  private async plainWait(ms: number, tab: number, deadline: number, signal: AbortSignal): Promise<AbResult> {
    this.targetOf(tab);
    const left = deadline - Date.now();
    if (ms > left) {
      return { ok: false, error: `wait ${ms} ms is longer than the ${Math.max(0, left)} ms time left of the call: wait less, or give the call a larger timeout_ms`, raw: "", ms: 0 };
    }
    const t0 = Date.now();
    await new Promise<void>((resolve, reject) => {
      const done = (e?: SonbalError): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.running = undefined;
        if (e) reject(e); else resolve();
      };
      const onAbort = (): void => done(engineFailed("the call was cancelled during its wait", { retry: true }));
      const timer = setTimeout(() => done(), ms);
      this.running = { stop: (reason) => done(engineFailed(reason, { retry: true })) };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return { ok: true, data: { ms, waited: "timeout" }, raw: "", ms: Date.now() - t0 };
  }

  /** Closes the tabs the session opened while the daemon connected (its own pinned tab), all but `keep`. Never throws. */
  private async closeOwnTab(before: Set<number>, keep: number): Promise<void> {
    for (const t of this.ts.session.ownedTabs()) {
      if (before.has(t.tabId) || t.tabId === keep || t.how !== "opened") continue;
      await this.ts.session.backend.closeTab(t.tabId).catch((e: unknown) => this.o.core.log.warn(`agent-browser: closing its own tab ${t.tabId} failed: ${String(e)}`));
    }
  }

  /** The tab to select again after tab_gone: the same one while the session holds it, else the session's fallback (resolveTab). */
  private again(tab: number): number {
    return this.ts.session.owns(tab) ? tab : this.ts.resolveTab(undefined).tab;
  }

  private targetOf(tab: number): string {
    const t = this.ts.session.ownedTabs().find((x) => x.tabId === tab);
    if (!t) throw notOwned(tab, this.ts.session.label);
    return t.targetId;
  }

  /** One engine command line, with the spawn-failure check and the failures of the engine itself. */
  private async command(bin: AgentBrowserBin, ws: string, argv: string[], deadline: number, o: { timeoutMs: number; signal: AbortSignal }): Promise<{ result: AbResult; bin: AgentBrowserBin }> {
    const args = ["--session", this.ts.session.id, "--cdp", ws, "--json", "--no-auto-dialog", "--pin-tab", "--idle-timeout", AB_IDLE_TIMEOUT, ...argv];
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw this.stopped("timeout", o, undefined, []);
    const t0 = Date.now();
    const go = (b: AgentBrowserBin): Promise<Ran> => runProcess({
      spawn: this.spawn, core: this.o.core, bin: b.bin, args, timeoutMs: remaining, signal: o.signal,
      onStart: (stop) => { this.running = { stop }; },
    }).finally(() => { this.running = undefined; });
    let ran = await go(bin);
    if (ran.kind === "spawn" && this.started) {
      // A binary that was fine before cannot be started: one check of the install (it reinstalls a damaged or removed one).
      bin = await this.o.bin();
      this.lastBin = bin.bin;
      ran = await go(bin);
    }
    if (ran.kind === "spawn") throw engineFailed(`agent-browser could not be started: ${this.mask(ran.error.message)}`, { retry: false, stderr_tail: [] });
    this.started = true;
    const tail = ran.tail.map((l) => this.mask(l));
    if (ran.kind === "stopped") throw this.stopped(ran.why, o, ran.reason, tail);
    const result = parseAbOutput(ran.stdout, ran.code);
    if (answerOf(ran.stdout) === undefined) {
      this.hardFailure();
      const how = ran.code === 0 || ran.code === null ? "printed no answer" : `exited with code ${ran.code} without an answer`;
      throw engineFailed(`agent-browser ${how}${result.error && ran.stdout.trim() !== "" ? ` (${this.mask(result.error)})` : ""}`, { retry: ran.code !== 0, stderr_tail: tail });
    }
    this.up = true;
    this.lastAnswer = this.o.core.clock.now();
    return {
      result: {
        ...result, ...(result.data !== undefined ? { data: this.maskDeep(result.data) } : {}),
        ...(result.error !== undefined ? { error: this.mask(result.error) } : {}), raw: this.mask(result.raw), ms: Date.now() - t0,
      },
      bin,
    };
  }

  private stopped(why: "timeout" | "abort" | "reset" | "overflow", o: { timeoutMs: number }, reason: string | undefined, tail: string[]): SonbalError {
    if (why !== "reset") this.hardFailure();
    switch (why) {
      case "timeout": return engineFailed(`agent-browser did not answer within ${o.timeoutMs} ms; it was stopped`, { retry: true, stderr_tail: tail });
      case "abort": return engineFailed("the call was cancelled; agent-browser was stopped", { retry: true, stderr_tail: tail });
      case "overflow": return engineFailed("agent-browser printed more output than Sonbal keeps; it was stopped", { retry: false, stderr_tail: tail });
      case "reset": return engineFailed(reason ?? "agent-browser was restarted", { retry: true, stderr_tail: tail });
    }
  }

  /** The engine stopped answering or died: its daemon may be gone with its pinned tab, so the next call selects again. */
  private hardFailure(): void {
    this.crashed = true;
    this.up = false;
    this.selected = undefined;
    this.selectedTab = undefined;
  }

  /**
   * An upload the gate refused (a protected file, a relative or missing path: J11, P15) reaches the engine as the
   * `<path>: <reason>` of blocked_by_policy. It comes back as that failure with the browser tools' next steps.
   */
  private refusedUpload(argv: string[], r: AbResult): void {
    if (r.ok || argv[0] !== "upload" || r.error === undefined) return;
    for (const word of argv.slice(1)) {
      for (const path of new Set([word, isAbsolute(word) ? word : join(this.o.core.paths.workspace, word)])) {
        const f = this.ts.session.uploadFailure(path);
        if (f !== undefined && r.error.includes(f.message)) throw new SonbalError("blocked_by_policy", this.mask(f.message), { next_steps: f.extra.next_steps ?? [] });
      }
    }
  }

  /** mask() on every string of an output (an object or a list), keys included. */
  private maskDeep(v: unknown): unknown {
    if (typeof v === "string") return this.mask(v);
    if (Array.isArray(v)) return v.map((x) => this.maskDeep(x));
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.mask(k), this.maskDeep(x)]));
    return v;
  }

  /** Masks the engine alias and every vault value in text that came from, or goes to, the engine. */
  private mask(text: string): string {
    let t = text;
    for (const a of [this.alias?.ws, this.alias?.http]) if (a) t = t.split(a).join("***");
    return this.o.core.redactor.redact(t);
  }

  /**
   * A tab left the session. A daemon pinned on it keeps agent-browser's pin lock on that tab (another session's engine is
   * refused it) and a target list without it (taking it back fails "no tab with target id"), so the daemon is closed;
   * the next call starts a new one. A command running now is left to finish first.
   */
  tabLeft(tabId: number): void {
    if (this.selectedTab !== tabId || this.selected === undefined) return;
    if (this.running) { this.closeBeforeNext = true; return; }
    void this.sendClose();
  }

  /** Stops a running command with `reason`, closes the daemon, and forgets the selected tab (browser_tabs reset). */
  async reset(reason?: string): Promise<void> {
    this.running?.stop(reason ?? "agent-browser was restarted");
    await this.sendClose();
    this.crashed = false;
    this.selected = undefined;
    this.selectedTab = undefined;
  }

  /** Stops the session's daemon and removes the session's files: the browser, its tabs and the gate stay as they are (F2). */
  close(): Promise<void> {
    this.ending ??= (async () => {
      this.running?.stop("the browser session ended");
      await this.sendClose();
      removeSessionFiles(this.o.core, this.ts.session.id);
    })();
    return this.ending;
  }

  private async sendClose(): Promise<void> {
    this.up = false;
    this.selected = undefined;
    this.selectedTab = undefined;
    // Nothing was ever started: there is no daemon to stop.
    if (!this.started || this.lastBin === undefined) return;
    await closeSession(this.o.core, this.spawn, this.lastBin, this.ts.session.id, this.closeMs).catch(() => false);
  }
}

/** The tool session's agent-browser runner: made and registered (`ts.engines`) on first use. */
export function agentBrowserOf(ts: ToolSession, core: Core, o: { bin?: () => Promise<AgentBrowserBin>; spawn?: AbSpawn; closeMs?: number } = {}): AgentBrowser {
  const known = ts.engines.get(NAME);
  if (known instanceof AgentBrowser) return known;
  const ab = new AgentBrowser(ts, {
    core,
    bin: o.bin ?? (() => ensureAgentBrowser(core, { choice: core.config.get().browser.engines.agent_browser })),
    ...(o.spawn ? { spawn: o.spawn } : {}),
    ...(o.closeMs !== undefined ? { closeMs: o.closeMs } : {}),
  });
  ts.engines.set(NAME, ab);
  return ab;
}
