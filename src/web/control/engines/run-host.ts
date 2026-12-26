// browser_run's host (B2 Task 20, design 5 7.2; RB3, RB4, F6, P2, P15, P24): the daemon's side of the session's
// Playwright child (run-child.ts, bundled to dist/browser-run-child.mjs; the protocol is run-protocol.ts).
//
// - The child is forked on first use with a clean environment (RUN_ENV_KEYS only), its cwd, TEMP and TMP a folder of the
//   host's own (mkdtemp, 0o700, checked) outside the Sonbal home, and, under browser.run.permissions: sandbox, Node's permission model (childArgs). It
//   learns the gate's browser_run alias and the Playwright module folder from the IPC init alone.
// - A call's files are read in the daemon (readRunFiles: Task 13's rule with the workspace exempt, UTF-8, the caps) and
//   sent as text; its steps go to the call's progress; its helper requests (checkUpload here, the call's sonbal.* helpers
//   from browser_run) are answered by the daemon, each under the call's limit: its deadline is the call's end, and its
//   signal aborts when the call is stopped (the timeout, the line's end, a reset).
// - At timeout_s the call is aborted; a child that does not answer done within RUN_ABORT_GRACE_MS is killed. The call
//   settles only after done or the kill, so the session's line is released only then (RB4).
// - A child that is gone (killed, crashed, closed after RUN_IDLE_MS idle, cut off by the gate's restart, reset) is started
//   anew by the next call, which logs engine.restarted and says the state was lost.
import { Script } from "node:vm";
import { CODE_LINES_BEFORE } from "./run-code.js";
import { fork, type ChildProcess } from "node:child_process";
import { readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "../../../brand.js";
import type { Core } from "../../../core/index.js";
import { masterKeyFilePath } from "../../../core/masterkey.js";
import { makePrivateDir, stillOwnFolder } from "../../../core/private-dir.js";
import { ensureModule, PLAYWRIGHT_CORE } from "../../../core/modules.js";
import { CAUSES, SonbalError, type Cause } from "../../../core/types.js";
import type { EnvelopeImage } from "../../../mcp/toolset.js";
import { permissionFlag } from "../../convert/hwp5.js";
import { localPathNextSteps, localPathRefusalOf, normalPath, ownHosts, pathComparers, REAL_FS, resolveLocalPath, type LocalFileRule } from "../local-files.js";
import { isInputStep } from "../autofill.js";
import type { RunningCall } from "../queue.js";
import type { EngineProc, ToolSession } from "../tool-session.js";
import { wholeLines } from "./stderr-window.js";
import { CHECK_UPLOAD, RUN_CHILD_FILE, type RunError, type RunFromChild, type RunHelper as RunHelperMessage, type RunToChild } from "./run-protocol.js";
import { errorText, isRecord } from "../../../core/util.js";

/** A child with no call for this long exits (design 7.2: 10 minutes). */
export const RUN_IDLE_MS = 10 * 60_000;
/** One file of `files`, at most. */
export const RUN_FILE_MAX = 5 * 1024 * 1024;
/** All files of a call together, at most. */
export const RUN_FILES_MAX = 10 * 1024 * 1024;
/** How long an aborted call's code has to settle before its child is killed (RB4). */
export const RUN_ABORT_GRACE_MS = 5_000;
/** The only environment keys the child gets (TEMP and TMP point at its run folder). */
export const RUN_ENV_KEYS = ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA"] as const;
/** What a call says when the child it runs in is not the one the earlier calls ran in. */
export const RUN_STATE_LOST = "the browser_run state was lost";
/** The engine's name (ToolSession.engines, diagnosis, engine.restarted). */
export const RUN_ENGINE = "browser_run";

/** How many of the child's last stderr lines a failure carries. */
const STDERR_LINES = 20;
const STDERR_KEEP_CHARS = 64 * 1024;
const STDERR_LINE_MAX = 1_000;
/** How long a killed child may take to be gone before the host stops waiting for it. */
const KILL_WAIT_MS = 2_000;
/** How long after a child's exit its last stderr is waited for. */
const STDERR_WAIT_MS = 500;
/** Node's notes about its experimental flags (--allow-net under sandbox): not the child's own words. */
const NODE_WARNING = /ExperimentalWarning|--trace-warnings/;
const TIMEOUT_STEP = "Call again with a longer timeout_s (at most 300), or split the work into shorter calls.";

export type RunPermissions = "full" | "sandbox";

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", message, next ? { next_steps: next } : {});
const seconds = (ms: number): string => String(Math.round(ms / 100) / 10);
const megabytes = (bytes: number): string => String(Math.round(bytes / 104_857.6) / 10);

// ---- the child's start: its arguments and environment ---------------------------------------------------------------

/**
 * The child's Node flags (F6, Node 26.13.1). `full`: none. `sandbox`: the permission model, one --allow-fs-read per path
 * (a comma list in one flag is not honoured): the Playwright module folder, the child script, files.dirs, the workspace
 * (Playwright reads an upload itself) and the run folder; --allow-fs-write for the workspace and the run folder
 * (Playwright writes its artifacts under the temp folder, and removing them needs read too); and --allow-net, without
 * which connectOverCDP fails even to the loopback gate. No child-process, worker or addon allow. --allow-net cannot name
 * hosts, so sandbox limits files and processes, not the network. A Node without --allow-net is refused (bad_request).
 */
export function childArgs(o: {
  permissions: RunPermissions; playwrightDir: string; childScript: string; filesDirs: string[]; workspace: string; runDir: string;
  home: string; masterKeyFile?: string; allowed?: ReadonlySet<string>; version?: string; platform?: NodeJS.Platform;
}): string[] {
  if (o.permissions === "full") return [];
  const allowed = o.allowed ?? process.allowedNodeEnvironmentFlags;
  if (!allowed.has("--allow-net")) {
    throw bad(`browser.run.permissions: sandbox needs Node's --allow-net, which Node ${o.version ?? process.version} does not have; use a Node that has it (26 does), or permissions: full`);
  }
  const dirs = sandboxFilesDirs(o.filesDirs, {
    home: o.home, workspace: o.workspace, ...(o.masterKeyFile !== undefined ? { masterKeyFile: o.masterKeyFile } : {}), ...(o.platform !== undefined ? { platform: o.platform } : {}),
  }).keep;
  const reads = [o.playwrightDir, o.childScript, ...dirs, o.workspace, o.runDir];
  return [
    permissionFlag(allowed),
    ...reads.map((p) => `--allow-fs-read=${p}`),
    `--allow-fs-write=${o.workspace}`, `--allow-fs-write=${o.runDir}`,
    "--allow-net",
  ];
}

/**
 * The files.dirs entries the sandbox may read (I2 of the final review), as the paths to give Node. Node reads an allow
 * flag by its own rules (a `*` is a wildcard, a relative path is the child's, the run folder's), so under sandbox an
 * entry is left out, with the reason, when it:
 * - has a `*`, is not a full path, starts with `~`, or is a share, device or stream form (local-files.ts's kinds);
 * - is the Sonbal home or above it (an allow flag cannot leave a subfolder out), is inside it other than in its
 *   workspace, or holds the master key file (compared resolved, `\` as `/`, in any case on Windows and macOS, as written
 *   and by its real path).
 * A kept entry is given as the path that was checked (its real path when it exists, else resolved), never as written.
 */
export function sandboxFilesDirs(dirs: readonly string[], o: { home: string; workspace: string; masterKeyFile?: string; platform?: NodeJS.Platform }): {
  keep: string[]; dropped: { dir: string; why: string }[];
} {
  const platform = o.platform ?? process.platform;
  const native = platform === process.platform;
  const P = platform === "win32" ? win32 : posix;
  const { under } = pathComparers(platform);
  /** The path Node is given: the real path of the resolved one when it exists. */
  const checked = (p: string): string => {
    const full = native ? resolve(p) : P.normalize(p);
    if (!native) return full;
    try { return realpathSync.native(full); } catch { return full; }
  };
  const forms = (p: string): string[] => [...new Set([normalPath(p), normalPath(checked(p))])];
  const home = forms(o.home);
  const workspace = forms(o.workspace);
  const key = o.masterKeyFile !== undefined ? forms(o.masterKeyFile) : [];
  const rule = {
    home: o.home, workspace: o.workspace, uploadDirs: [], fileUrls: "allow" as const, platform,
    ...(o.masterKeyFile !== undefined ? { masterKeyFile: o.masterKeyFile } : {}), ...(native ? { fs: REAL_FS } : {}),
    purpose: "file" as const, relative: "refuse" as const,
  };
  const keep: string[] = [];
  const dropped: { dir: string; why: string }[] = [];
  for (const dir of dirs) {
    let why: string | undefined;
    if (dir.includes("*")) why = "it has a * wildcard, which Node reads as any name (it could reach the Sonbal home)";
    else {
      const r = localPathRefusalOf(dir, rule);
      switch (r?.kind) {
        case "relative": why = "it is a relative path (Node would read it from the run folder, not from where it was checked)"; break;
        case "tilde": why = "it starts with ~ (not expanded; give the full path)"; break;
        case "empty": why = "it is empty"; break;
        case "file_url": why = "it is a file: address (give the folder's path)"; break;
        // Whatever browser.network_files says: a share may be this computer's own disk, home and all, under another name.
        case "network": case "own_share": why = "it is on a network share, which the sandbox does not read"; break;
        case "odd_form": case "unresolvable": why = `it is ${r.reason}`; break;
        case "protected": case "upload_dirs": case "missing": case "not_a_file": case "unreadable": case undefined: break;
      }
    }
    if (why === undefined) {
      const d = forms(dir);
      const any = (xs: string[], test: (a: string, b: string) => boolean): boolean => d.some((a) => xs.some((b) => test(a, b)));
      if (any(home, (a, b) => under(b, a))) why = `it holds the ${BRAND.product} home (its vault and keys), and a sandbox read cannot leave a subfolder out`;
      else if (any(home, (a, b) => under(a, b)) && !any(workspace, (a, b) => under(a, b))) why = `it is inside the ${BRAND.product} home (only its workspace may be read)`;
      else if (any(key, (a, b) => under(b, a))) why = "it holds the master key file";
    }
    if (why !== undefined) dropped.push({ dir, why });
    else keep.push(checked(dir));
  }
  return { keep, dropped };
}

/**
 * The child's environment: the keys of RUN_ENV_KEYS this process has (Windows names them in any case; they are given
 * as RUN_ENV_KEYS spells them), with TEMP and TMP set to the run folder. Nothing else: no Sonbal variable, no gate
 * address, no module path (RB3).
 */
export function childEnv(runDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const fold = (k: string): string => (platform === "win32" ? k.toUpperCase() : k);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const name = (RUN_ENV_KEYS as readonly string[]).includes(k) ? k : RUN_ENV_KEYS.find((x) => fold(x) === fold(k));
    if (name === undefined || fold(name) === "TEMP" || fold(name) === "TMP") continue;
    if (Object.keys(out).some((x) => fold(x) === fold(name))) continue;
    out[name] = v;
  }
  out.TEMP = runDir;
  out.TMP = runDir;
  return out;
}

// ---- files and uploads (Task 13's rule, P15) ------------------------------------------------------------------------

/** The local file rule as the session's guards apply it (J11, J15), from the daemon's paths and config. */
function fileRuleOf(core: Pick<Core, "paths" | "config">): LocalFileRule {
  const cfg = core.config.get().browser;
  const masterKeyFile = masterKeyFilePath();
  return {
    home: core.paths.home, workspace: core.paths.workspace, uploadDirs: cfg.upload_dirs, fileUrls: cfg.file_urls, networkFiles: cfg.network_files, ownHosts,
    platform: process.platform, fs: REAL_FS, ...(masterKeyFile ? { masterKeyFile } : {}),
  };
}

/**
 * A call's `files` ({name: path}) read in the daemon as UTF-8 text: each path by Task 13's rule for files the daemon
 * reads (the Sonbal home refused but its workspace, a relative path the workspace's, a missing file or a folder refused:
 * blocked_by_policy), at most RUN_FILE_MAX each and RUN_FILES_MAX in all (bad_request, checked before anything is read).
 */
export function readRunFiles(core: Pick<Core, "paths" | "config">, files: unknown): Record<string, string> {
  if (files === undefined) return {};
  if (!isRecord(files)) throw bad(`files must be {"name": "path"} (got ${JSON.stringify(files)}); nothing was done.`);
  const rule = { ...fileRuleOf(core), purpose: "file" as const };
  const found: { name: string; path: string; full: string; size: number }[] = [];
  let total = 0;
  for (const [name, path] of Object.entries(files)) {
    if (typeof path !== "string") throw bad(`files.${name} must be a file path (got ${JSON.stringify(path)}); nothing was done.`);
    const r = localPathRefusalOf(path, rule);
    if (r !== undefined) throw new SonbalError("blocked_by_policy", `files.${name}: ${path}: ${r.reason}`, { next_steps: localPathNextSteps(r, path, rule) });
    const full = resolveLocalPath(path, rule)!;
    let size: number;
    try { size = statSync(full).size; } catch (e) { throw new SonbalError("blocked_by_policy", `files.${name}: ${path}: the file cannot be read (${errorText(e)})`); }
    if (size > RUN_FILE_MAX) throw bad(`files.${name} (${path}) is ${megabytes(size)} MB; one file may be at most 5 MB; nothing was done.`);
    total += size;
    if (total > RUN_FILES_MAX) throw bad(`files are more than 10 MB in all (at most 10 MB, 5 MB each); nothing was done.`);
    found.push({ name, path, full, size });
  }
  const out: Record<string, string> = {};
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (const f of found) {
    let bytes: Buffer;
    try { bytes = readFileSync(f.full); } catch (e) { throw new SonbalError("blocked_by_policy", `files.${f.name}: ${f.path}: the file cannot be read (${errorText(e)})`); }
    try { out[f.name] = utf8.decode(bytes); } catch { throw bad(`files.${f.name} (${f.path}) is not UTF-8 text; nothing was done.`, ["files takes text files; fetch other files with sonbal.fetchFile or read_url."]); }
  }
  return out;
}

// ---- the host ---------------------------------------------------------------------------------------------------------

/**
 * A helper the child's code may ask for (sonbal.*, given by browser_run; checkUpload is the host's own and cannot be
 * replaced). `cx.deadline` (epoch ms, the core's clock) is the call's end (timeout_s); `cx.signal` aborts when the call is
 * stopped; `cx.images` are the call's images (a helper adds its own).
 */
export type RunHelper = (args: unknown, cx: { signal: AbortSignal; deadline: number; images: EnvelopeImage[] }) => Promise<unknown>;
export type RunHelpers = Record<string, RunHelper>;

export interface RunHostOptions {
  core: Core;
  /** The child's bundle (default: browser-run-child.mjs next to the daemon's bundle). */
  childScript?: string;
  /** Where playwright-core is installed (default: ensureModule, which installs it on first use). */
  playwrightDir?: () => Promise<string>;
  /** browser.run.permissions, read at each start (default: the config's). */
  permissions?: () => RunPermissions;
  /** The folder the run folders go in (default: the OS temp folder). */
  tmpRoot?: string;
  idleMs?: number;
  graceMs?: number;
  /** Node's allowed flags (childArgs), for tests. */
  allowed?: ReadonlySet<string>;
}

export interface RunOptions {
  /** An async function body. */
  code: string;
  args: unknown;
  /** The texts readRunFiles read (name → content). */
  files: Record<string, string>;
  /** The call's time limit (timeout_s): at its end the call is aborted. */
  timeoutMs: number;
  /** Playwright's default action timeout for the call (timeout_ms, P24); 0 or none: Playwright's own. */
  actionTimeoutMs?: number;
  onDialogCode: boolean;
  /** The CDP target id of the call's tab. */
  targetId: string;
  running: RunningCall;
  helpers?: RunHelpers;
}

/** What a call answered: the value as JSON text, the images its helpers made, and notes (the state-lost one). */
export interface RunOutcome { value: string; images: EnvelopeImage[]; notes: string[] }

interface ChildRec {
  proc: ChildProcess;
  permissions: RunPermissions;
  stderr: string;
  /** The kept window of stderr filled and was cut at its front: its first line may be half a line. */
  stderrCut?: true;
  gone: boolean;
  /** The host stopped it (kill, idle, reset, close): its exit says nothing new. */
  expected: boolean;
  /** It said it cannot go on (fatal: its browser connection closed); it exits once its call is done. */
  closing: boolean;
  exited: Promise<void>;
}

/** How a stopped call ended: its code stopped at the abort, its child was killed for it, or it was never sent to a child. */
type StopHow = "stopped" | "killed" | "unsent";

interface Active {
  id: string;
  o: RunOptions;
  notes: string[];
  images: EnvelopeImage[];
  /** The child the call was sent to. */
  child?: ChildRec;
  /** The child this call forked and waits for (its start). */
  starting?: ChildRec;
  /** Set once the call is being stopped: the error it ends with, by how it ended. */
  stopping?: (how: StopHow) => SonbalError;
  settled: boolean;
  /** When the call's time limit ends (epoch ms): its helpers' deadline. */
  deadline: number;
  /** Aborted when the call is stopped or settles: its helpers stop with it. */
  helpers: AbortController;
  resolve(r: RunOutcome): void;
  reject(e: unknown): void;
  timers: NodeJS.Timeout[];
  offSignal(): void;
}

/** Playwright colours its call log for a terminal. */
const ANSI = /\u001b\[[0-9;]*m/g;
/** The lines of Playwright's call log kept from its start and its end. */
const LOG_HEAD = 6, LOG_TAIL = 4;
/** What covered the element, from a call log: `<div class="backdrop"></div> ... intercepts pointer events`. */
const COVERED = /(<[^\n]*?) (?:from <[^\n]* )?(?:subtree )?intercepts pointer events/;
/**
 * A failed action's message without the call log's repeats: Playwright writes every retry of a click it could not make
 * (dozens of lines saying the same), so each distinct line is kept once, and the middle of what is left is counted.
 */
export function shortLog(message: string): string {
  const at = message.indexOf("\nCall log:");
  if (at < 0) return message;
  const seen = new Set<string>(), lines: string[] = [];
  for (const line of message.slice(at + 1).split("\n").slice(1)) {
    const same = line.replace(/^[\s-]*/, "").replace(/^\d+ × /, "").trim();
    if (same === "" || seen.has(same)) continue;
    seen.add(same);
    lines.push(line);
  }
  const left = lines.length - LOG_HEAD - LOG_TAIL;
  const kept = left > 0 ? [...lines.slice(0, LOG_HEAD), `  ... ${left} more lines`, ...lines.slice(-LOG_TAIL)] : lines;
  return `${message.slice(0, at)}\nCall log:\n${kept.join("\n")}`;
}
/** The way out of the mistakes that come up again and again. */
export function whatToDo(message: string): string | undefined {
  const global = /^(document|window|location|localStorage|innerWidth|devicePixelRatio|getComputedStyle) is not defined/.exec(message)?.[1];
  if (global !== undefined) return `The code runs in Node, not in the page: read ${global} inside page.evaluate(() => ...).`;
  if (/Failed to parse URL from \//.test(message)) return "The code runs in Node, not in the page, where an address needs its host: give the whole address, or fetch inside page.evaluate(() => fetch(...)) to use the page's own sign-in.";
  const cover = COVERED.exec(message)?.[1];
  if (cover !== undefined) return `Something lies over the element: ${cover.slice(0, 160)}. Close it first (Escape, or its own close button), or wait until it is gone; force: true would click what lies on top.`;
  const many = /strict mode violation: ([^\n]+?) resolved to (\d+) elements/.exec(message);
  if (many) return `${many[1]!.slice(0, 160)} matches ${many[2]} elements and this action takes one: add .first(), .nth(i) or a narrower selector, or read them all with .allInnerTexts().`;
  if (/^(require|module|process\.mainModule) is not defined/.test(message)) return "There is no require here: the code has page, context, browser, args, state, sonbal and files; a Node built-in comes with await import(\"node:fs/promises\").";
  // Waited for an element that never came: the log says so by naming no element at all.
  const none = /\n\s*- waiting for (?!navigation)((?:locator|getBy)[^\n]+)/.exec(message)?.[1];
  if (none !== undefined && /Timeout \d+ms exceeded/.test(message) && !/locator resolved to/.test(message)) {
    return `Nothing on the page matched ${none.slice(0, 160)} in that time: look at what is there (browser_read, or browser snapshot -i), it may be in a frame (page.frameLocator) or not loaded yet. A shorter timeout_ms fails sooner.`;
  }
  // The element is there but hidden: a page folds its search field or menu away in a narrow window, or has the same field twice.
  if (/Timeout \d+ms exceeded/.test(message) && /element is not visible|locator resolved to hidden </.test(message)) {
    const what = /waiting for ((?:locator|getBy)[^\n]+?)(?: to be visible)?(?:\n|$)/.exec(message)?.[1]?.slice(0, 160) ?? "The element";
    const more = /locator resolved to (\d+) elements/.exec(message)?.[1];
    return `${what} is on the page but hidden${more ? `, and it is only the first of ${more} matches: take the shown one with .locator("visible=true").first()` : ""}. ${more ? "If none is shown, click" : "Click"} the button that opens it first (a search or menu icon; browser snapshot -i lists what is shown), or open the address it leads to (a search is often ?q=...). Trying the same again fails the same way.`;
  }
  // A page function is sent as text: the code's own variables do not go with it.
  const outer = /evaluate\w*: ReferenceError: (\S+) is not defined/.exec(message)?.[1];
  if (outer !== undefined) return `${outer} is a variable of the code, or one the page does not have: a function given to evaluate runs in the page and sees only what it is given. Pass it: page.evaluate((${outer}) => ..., ${outer}); several as one object: page.evaluate(({ a, b }) => ..., { a, b }).`;
  if (/Unexpected token '<'.*is not valid JSON/s.test(message)) return "The answer is an HTML page, not JSON (often a sign-in page, an error page or a wrong address): look at it first, its status and the start of its text (await r.text()), before JSON.parse or .json().";
  if (/^(?:Error: )?Too many arguments\. If you need to pass more than 1 argument/.test(message)) return "evaluate takes one value for the page: put several into one object, page.evaluate(({ a, b }) => ..., { a, b }).";
  if (/Execution context was destroyed/.test(message)) return "The page moved on while it was being read: wait for the new page first (page.waitForLoadState or a locator of it), then read. What the page was sent before that may have gone through. If the code puts its own HTML there with setContent, open an empty page first (page.goto(\"about:blank\")): scripts of the site it was on may still move it.";
  return undefined;
}

/** Where the call's code cannot be read as JavaScript, as `line 3: return page.title(`; undefined when it can. */
export function syntaxLine(code: string): string | undefined {
  try { new Script(`(async () => {\n${code}\n})`, { filename: "the-code" }); return undefined; } catch (e) {
    const n = Number(/^the-code:(\d+)/.exec((e as Error).stack ?? "")?.[1]) - 1, lines = code.split("\n");
    if (!Number.isFinite(n) || n < 1) return undefined;
    // Past its end: something opened is never closed.
    if (n > lines.length) return `after line ${lines.length}: a bracket, quote or brace opened before is not closed`;
    const text = lines[n - 1]!.trim();
    return `line ${n}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;
  }
}

const CODE_LINE = /<anonymous>:(\d+):\d+/;
/** The line of the call's own code an error came from, as `line 3: await page.click("#go")`. */
export function codeLine(stack: string, code: string): string | undefined {
  const at = CODE_LINE.exec(stack)?.[1];
  if (at === undefined) return undefined;
  const n = Number(at) - CODE_LINES_BEFORE, text = code.split("\n")[n - 1]?.trim();
  return text ? `line ${n}: ${text.length > 200 ? `${text.slice(0, 200)}…` : text}` : undefined;
}

const engineFailed = (message: string, extra: Record<string, unknown> = {}): SonbalError => new SonbalError("engine_failed", message, { retry: true, ...extra });

export class RunHost implements EngineProc {
  readonly name = RUN_ENGINE;
  lastAnswer: number | undefined;
  private child: ChildRec | undefined;
  private active: Active | undefined;
  /** Why the next child is not the one earlier calls ran in (`report`: log engine.restarted for it). */
  private lost: { why: string; report: boolean } | undefined;
  private started = false;
  private idle: NodeJS.Timeout | undefined;
  private ending: Promise<void> | undefined;
  private alias: { ws: string; http: string } | undefined;
  private nextId = 0;

  constructor(private readonly ts: ToolSession, private readonly o: RunHostOptions) {}

  /** The running child's process id (tests and diagnosis). */
  get pid(): number | undefined { return this.child && !this.child.gone ? this.child.proc.pid : undefined; }

  alive(): boolean { return this.ending === undefined && this.child !== undefined && !this.child.gone; }

  /**
   * The host's run folder, once a child started: the child's cwd, TEMP and TMP, outside the Sonbal home. A new folder of
   * the host's own (I3 of the final review: mkdtemp, 0o700, the lstat owner and not-a-link check), kept for the host's
   * children and removed by close(); made again if it went away meanwhile.
   */
  get runDir(): string | undefined { return this.folder; }
  private folder: string | undefined;

  private async runFolder(): Promise<string> {
    // Gone, or no longer this user's own plain folder (removed by a temp cleaner and made again by someone else): a new one.
    if (this.folder !== undefined && stillOwnFolder(this.folder)) return this.folder;
    this.folder = await makePrivateDir(this.o.tmpRoot ?? tmpdir(), `${BRAND.cli}-run-`);
    return this.folder;
  }

  /** Runs one call in the session's child (see the file head). It settles only once the code settled or its child was killed. */
  async run(o: RunOptions): Promise<RunOutcome> {
    if (this.ending !== undefined || this.ts.closed) throw bad(`the browser session "${this.ts.session.label}" has ended`);
    if (this.active !== undefined) throw bad("a browser_run call is already running in this browser session");
    clearTimeout(this.idle);
    let resolve!: (r: RunOutcome) => void;
    let reject!: (e: unknown) => void;
    const settled = new Promise<RunOutcome>((res, rej) => { resolve = res; reject = rej; });
    const a: Active = {
      id: o.running.id || `run_${++this.nextId}`, o, notes: [], images: [], settled: false, deadline: this.o.core.clock.now() + o.timeoutMs,
      helpers: new AbortController(), resolve, reject, timers: [], offSignal: () => {},
    };
    this.active = a;
    try {
      const t = setTimeout(() => this.stop(a, (how) => timeoutError(o.timeoutMs, how, this.graceMs, this.tail(a.child ?? a.starting))), o.timeoutMs);
      t.unref?.();
      a.timers.push(t);
      const onAbort = (): void => {
        const r: unknown = o.running.signal.reason;
        this.stop(a, (how) => {
          const base = r instanceof SonbalError ? r : engineFailed(`the call was stopped (${errorText(r)})`);
          return how === "killed" ? new SonbalError(base.cause, `${base.message}; its code did not stop, so its child process was stopped and ${RUN_STATE_LOST}`, base.extra) : base;
        });
      };
      if (o.running.signal.aborted) onAbort();
      else {
        o.running.signal.addEventListener("abort", onAbort, { once: true });
        a.offSignal = () => o.running.signal.removeEventListener("abort", onAbort);
      }
      void this.begin(a);
      return await settled;
    } catch (e) {
      throw a.notes.length > 0 && e instanceof SonbalError ? new SonbalError(e.cause, e.message, { ...e.extra, note: a.notes.join(" ") }) : e;
    } finally {
      for (const t of a.timers) clearTimeout(t);
      a.offSignal();
      if (this.active === a) this.active = undefined;
      this.armIdle();
    }
  }

  private get graceMs(): number { return this.o.graceMs ?? RUN_ABORT_GRACE_MS; }

  /** Starts the child when there is none, then sends the call. */
  private async begin(a: Active): Promise<void> {
    try {
      const permissions = this.o.permissions?.() ?? this.o.core.config.get().browser.run.permissions;
      if (this.child && !this.child.gone && this.child.permissions !== permissions) {
        await this.stopChild(this.child, { why: "browser.run.permissions changed", report: true }, "kill");
      }
      // A child that said it cannot go on, or whose channel closed, is ending: its exit is waited for, then a new one starts.
      const ending = this.child;
      if (ending && !ending.gone && (ending.closing || !ending.proc.connected)) {
        if (!(await waitGone(ending, KILL_WAIT_MS))) await this.stopChild(ending, this.lost ?? { why: "its child process stopped answering", report: true }, "kill");
      }
      if (!this.child || this.child.gone) await this.start(a, permissions);
      if (a.stopping || a.settled) return;
      const child = this.child!;
      a.child = child;
      const m: RunToChild = {
        type: "run", id: a.id, code: a.o.code, args: a.o.args ?? null, files: a.o.files, timeoutMs: a.o.actionTimeoutMs ?? 0,
        targetId: a.o.targetId, onDialogCode: a.o.onDialogCode,
      };
      child.proc.send(m);
    } catch (e) {
      // A start the call's stop cut short fails with the stop's reason, not with the child's end it caused.
      this.finish(a, a.stopping ? a.stopping("unsent") : e);
    }
  }

  /** Forks a child and waits for its ready (the connection to the gate). A child that existed before is said to be lost. */
  private async start(a: Active, permissions: RunPermissions): Promise<void> {
    const core = this.o.core;
    const alias = this.ts.alias(RUN_ENGINE);
    this.alias = alias;
    const childScript = this.o.childScript ?? defaultChildScript();
    const playwrightDir = await (this.o.playwrightDir ?? (() => ensureModule(core, PLAYWRIGHT_CORE)))();
    if (a.stopping || a.settled) return;
    const runDir = await this.runFolder();
    if (a.stopping || a.settled) return;
    const filesDirs = core.config.get().files.dirs;
    const masterKeyFile = masterKeyFilePath();
    const execArgv = childArgs({
      permissions, playwrightDir, childScript, filesDirs, workspace: core.paths.workspace, runDir, home: core.paths.home,
      ...(masterKeyFile !== undefined ? { masterKeyFile } : {}), ...(this.o.allowed ? { allowed: this.o.allowed } : {}),
    });
    if (permissions === "sandbox") {
      const { dropped } = sandboxFilesDirs(filesDirs, { home: core.paths.home, workspace: core.paths.workspace, ...(masterKeyFile !== undefined ? { masterKeyFile } : {}) });
      for (const d of dropped) a.notes.push(`files.dirs entry ${d.dir} is not readable in browser.run.permissions: sandbox: ${d.why}.`);
    }
    if (this.started) {
      const lost = this.lost ?? { why: "its child process had ended", report: true };
      if (lost.report) this.ts.session.report("engine.restarted", { engine: RUN_ENGINE, reason: lost.why });
      a.notes.push(`${RUN_STATE_LOST} (${lost.why}): this call ran in a new child process, so state is empty.`);
    }
    this.lost = undefined;
    this.started = true;
    const proc = fork(childScript, [], {
      execPath: process.execPath, execArgv, cwd: runDir, env: childEnv(runDir), stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
    });
    let exitedOk!: () => void;
    const rec: ChildRec = { proc, permissions, stderr: "", gone: false, expected: false, closing: false, exited: new Promise<void>((r) => { exitedOk = r; }) };
    this.child = rec;
    a.starting = rec;
    // Its stderr is complete only once its streams closed (shortly after the exit).
    const closed = new Promise<void>((r) => { proc.once("close", () => r()); });
    proc.stderr?.setEncoding("utf8").on("data", (d: string) => {
      rec.stderr += d;
      if (rec.stderr.length > STDERR_KEEP_CHARS) { rec.stderr = rec.stderr.slice(-STDERR_KEEP_CHARS); rec.stderrCut = true; }
    });
    let readyFn!: () => void;
    let failFn!: (e: SonbalError) => void;
    const ready = new Promise<void>((res, rej) => { readyFn = res; failFn = rej; });
    ready.catch(() => {});
    let isReady = false;
    proc.on("message", (m: RunFromChild) => {
      if (m?.type === "ready") { isReady = true; this.lastAnswer = core.clock.now(); readyFn(); return; }
      if (m?.type === "fatal") {
        if (!isReady) failFn(engineFailed(`browser_run could not connect to the browser: ${this.mask(m.error?.message ?? "no reason given")}`, { stderr_tail: this.tail(rec) }));
        else {
          rec.closing = true;
          this.lost ??= { why: "its connection to the browser closed (the gate restarted, or the browser went away)", report: true };
        }
        return;
      }
      this.onMessage(rec, m);
    });
    // On, not once: a send to a child that just died reports here too (ERR_IPC_CHANNEL_CLOSED), and must not go unheard.
    proc.on("error", (e) => {
      if (!isReady) failFn(engineFailed(`browser_run's child process could not be started: ${this.mask(e.message)}`, { stderr_tail: this.tail(rec) }));
    });
    proc.once("exit", (code, signal) => {
      rec.gone = true;
      exitedOk();
      if (this.child === rec) this.child = undefined;
      const how = signal ? `was stopped (${signal})` : `exited (code ${code})`;
      if (!rec.expected) this.lost ??= { why: `its child process ${how}`, report: true };
      if (!isReady) failFn(engineFailed(`browser_run's child process ${how} before it connected to the browser`, { stderr_tail: this.tail(rec) }));
      const act = this.active;
      if (act && act.child === rec && !act.stopping) {
        void waitFor(closed, STDERR_WAIT_MS).then(() => {
          this.finish(act, engineFailed(`browser_run's child process ${how} while the call ran, and ${RUN_STATE_LOST}`, { stderr_tail: this.tail(rec) }));
        });
      }
    });
    proc.send({ type: "init", cdp: alias.ws, playwrightDir } satisfies RunToChild);
    await ready;
  }

  private onMessage(rec: ChildRec, m: RunFromChild): void {
    const a = this.active;
    switch (m?.type) {
      case "step":
        if (a && a.id === m.id && !a.stopping) {
          a.o.running.step(this.mask(m.what));
          // An input action may reveal an autofilled value or move one: the watch looks a moment after it ran.
          if (isInputStep(m.what)) { const tab = a.o.running.tab ?? this.ts.current(); if (tab !== undefined) this.ts.autofill.poke(tab); }
        }
        return;
      case "helper":
        void this.onHelper(rec, m);
        return;
      case "done": {
        this.lastAnswer = this.o.core.clock.now();
        if (!a || a.id !== m.id) return;
        if (a.stopping) { this.finish(a, a.stopping("stopped")); return; }
        if (m.ok) this.finish(a, undefined, { value: this.mask(m.value ?? "null"), images: a.images, notes: a.notes });
        else this.finish(a, this.codeError(m.error, rec, a.o.code));
        return;
      }
    }
  }

  /** A helper request of the running call, answered by the daemon. */
  private async onHelper(rec: ChildRec, m: RunHelperMessage): Promise<void> {
    const a = this.active;
    const reply = (r: { ok: true; value: unknown } | { ok: false; error: { message: string; cause?: string; next_steps?: string[] } }): void => {
      if (!rec.gone && rec.proc.connected) rec.proc.send({ type: "helper-result", id: m.id, hid: m.hid, ...r } satisfies RunToChild);
    };
    if (!a || a.id !== m.id || a.stopping) { reply({ ok: false, error: { message: "the browser_run call has ended" } }); return; }
    const helpers: RunHelpers = { ...a.o.helpers, [CHECK_UPLOAD]: (args) => this.checkUpload(args) };
    const h = Object.hasOwn(helpers, m.name) ? helpers[m.name] : undefined;
    if (h === undefined) { reply({ ok: false, error: { message: `there is no helper named ${m.name}` } }); return; }
    try {
      const signal = AbortSignal.any([a.o.running.signal, a.helpers.signal]);
      reply({ ok: true, value: await h(m.args, { signal, deadline: a.deadline, images: a.images }) });
    } catch (e) {
      const err = e instanceof SonbalError ? e : undefined;
      const next = err && Array.isArray(err.extra.next_steps) ? { next_steps: err.extra.next_steps as string[] } : {};
      reply({ ok: false, error: { message: this.mask(errorText(e)), ...(err ? { cause: err.cause } : {}), ...next } });
    }
  }

  /**
   * checkUpload (S5, F6, P15): the paths the code hands Playwright's setInputFiles, FileChooser.setFiles or Locator.drop,
   * by Task 13's upload rule on the real file system (the home refused but its workspace, browser.upload_dirs, a missing
   * file refused); a relative path is the workspace's. Answers the full paths Playwright is to read.
   */
  private async checkUpload(args: unknown): Promise<{ paths: string[] }> {
    const paths = isRecord(args) ? args.paths : undefined;
    if (!Array.isArray(paths)) throw new SonbalError("blocked_by_policy", "the upload check got no list of paths");
    const rule = { ...fileRuleOf(this.o.core), purpose: "upload" as const };
    return {
      paths: paths.map((p) => {
        if (typeof p !== "string") throw new SonbalError("blocked_by_policy", `${JSON.stringify(p)}: not a path`, { next_steps: ["Give each file as its full path."] });
        const r = localPathRefusalOf(p, rule);
        if (r !== undefined) throw new SonbalError("blocked_by_policy", `${p}: ${r.reason}`, { next_steps: localPathNextSteps(r, p, rule) });
        return resolveLocalPath(p, rule)!;
      }),
    };
  }

  /** A failure of the code itself: a Sonbal cause stays it; anything else is engine_failed with the error's own name and message. */
  private codeError(e: RunError | undefined, rec: ChildRec, code: string): SonbalError {
    const name = e?.name ?? "Error";
    const whole = this.mask(e?.message ?? "the code failed").replace(ANSI, "");
    const message = shortLog(whole);
    if (e?.cause !== undefined && (CAUSES as readonly string[]).includes(e.cause)) {
      return new SonbalError(e.cause as Cause, message, e.next_steps ? { next_steps: e.next_steps.map((s) => this.mask(s)) } : {});
    }
    // A SyntaxError is the code's own only when the code cannot be read; JSON.parse throws one too, while the code runs.
    const unread = name === "SyntaxError" ? syntaxLine(code) : undefined;
    const at = unread ?? (e?.stack ? codeLine(e.stack, code) : undefined);
    return new SonbalError("engine_failed", message.startsWith(`${name}: `) ? message : `${name}: ${message}`, {
      retry: name === "TimeoutError", error_name: name, ...(at !== undefined ? { code_at: this.mask(at) } : {}), stderr_tail: this.tail(rec),
      next_steps: [unread !== undefined ? `The code is not valid JavaScript (${this.mask(unread)}), so none of it ran: correct that and call again.` : whatToDo(whole) ?? "The code threw: fix it and call again (the error is the code's own, from Playwright or the page)."],
    });
  }

  /**
   * Stops call `a` with the error `err` gives: the child is told to abort; without done within the grace it is killed, and
   * the call settles once it is gone. A child that is still starting is killed at once. Once per call.
   */
  private stop(a: Active, err: (how: StopHow) => SonbalError): void {
    if (a.settled || a.stopping) return;
    a.stopping = err;
    a.helpers.abort(err("stopped"));
    const child = a.child;
    if (child === undefined) {
      // Not sent yet. A child this call is starting is of no use to it (and starting another costs as much); a child that
      // was there before is left alone: the call never reached it.
      const starting = a.starting;
      if (starting && !starting.gone) void this.stopChild(starting, { why: "it was stopped while it started", report: true }, "kill").then(() => this.finish(a, err("unsent")));
      else this.finish(a, err("unsent"));
      return;
    }
    if (!child.gone && child.proc.connected) child.proc.send({ type: "abort", id: a.id } satisfies RunToChild);
    const t = setTimeout(() => {
      if (a.settled) return;
      void this.stopChild(child, { why: "its code did not stop after the abort, so it was killed", report: true }, "kill").then(() => this.finish(a, err("killed")));
    }, this.graceMs);
    t.unref?.();
    a.timers.push(t);
  }

  private finish(a: Active, e: unknown, r?: RunOutcome): void {
    if (a.settled) return;
    a.settled = true;
    if (!a.helpers.signal.aborted) a.helpers.abort(engineFailed("the browser_run call has ended"));
    if (r !== undefined && e === undefined) a.resolve(r);
    else a.reject(e);
  }

  /** Ends a child: `kill` at once, `quit` by closing its IPC (it exits), killed if it is still there after the grace. */
  private async stopChild(rec: ChildRec, lost: { why: string; report: boolean }, how: "kill" | "quit"): Promise<void> {
    if (rec.gone) return;
    rec.expected = true;
    this.lost = lost;
    if (how === "quit" && rec.proc.connected) {
      try { rec.proc.disconnect(); } catch { /* gone */ }
      if (await waitGone(rec, this.graceMs)) return;
    }
    try { rec.proc.kill("SIGKILL"); } catch { /* gone */ }
    await waitGone(rec, KILL_WAIT_MS);
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    const rec = this.child;
    if (this.ending !== undefined || !rec || rec.gone) return;
    const ms = this.o.idleMs ?? RUN_IDLE_MS;
    this.idle = setTimeout(() => {
      if (this.active === undefined && this.child === rec) void this.stopChild(rec, { why: `its child process was closed after ${ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${ms} ms`} idle`, report: true }, "quit");
    }, ms);
    this.idle.unref?.();
  }

  /** The child's last stderr lines, masked; Node's notes about its own flags left out. */
  private tail(rec: ChildRec | undefined): string[] {
    if (!rec) return [];
    // A window cut at its front starts mid-line: that first line (or the whole window, with no line break) is left out.
    return wholeLines(rec.stderr, rec.stderrCut === true).split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l !== "" && !NODE_WARNING.test(l))
      .slice(-STDERR_LINES).map((l) => this.mask(l).slice(0, STDERR_LINE_MAX));   // masked before the cut: a value cut in half no longer matches
  }

  /** Masks the engine alias and every vault value in text from the child. */
  private mask(text: string): string {
    let t = text;
    for (const s of [this.alias?.ws, this.alias?.http]) if (s) t = t.split(s).join("***");
    return this.o.core.redactor.redact(t);
  }

  /** browser_tabs reset: a running call fails with `reason`, the child is killed; the next call starts a new one. */
  async reset(reason?: string): Promise<void> {
    const why = reason ?? "browser_run was restarted";
    const a = this.active;
    if (a) this.stopNow(a, engineFailed(why));
    if (this.child) await this.stopChild(this.child, { why, report: false }, "kill");
  }

  /** The session's end, the daemon's stop: the call (if any) fails, the child is killed, the run folder removed. Bounded. */
  close(): Promise<void> {
    this.ending ??= (async () => {
      clearTimeout(this.idle);
      const a = this.active;
      if (a) this.stopNow(a, engineFailed("the browser session ended", { retry: false }));
      if (this.child) await this.stopChild(this.child, { why: "the browser session ended", report: false }, "kill");
      const dir = this.folder;
      if (dir !== undefined) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch (e) {
          this.o.core.log.warn(`browser_run: could not remove the run folder ${dir}: ${errorText(e)}`);
        }
      }
    })();
    return this.ending;
  }

  /** The tool session's last resort when close() did not settle in time: the child is killed at once. */
  kill(): void {
    const rec = this.child;
    if (rec && !rec.gone) { rec.expected = true; try { rec.proc.kill("SIGKILL"); } catch { /* gone */ } }
  }

  /** Fails a running call at once (its child is being killed by the caller). */
  private stopNow(a: Active, err: SonbalError): void {
    if (a.settled) return;
    a.stopping ??= () => err;
    if (!a.helpers.signal.aborted) a.helpers.abort(err);
    const child = a.child ?? this.child;
    // Bounded: a child whose exit is never reported (the kill's wait timed out) must not hold the call and its line.
    if (child && !child.gone) void waitFor(child.exited, KILL_WAIT_MS * 2).then(() => this.finish(a, err));
    else this.finish(a, err);
  }
}

/** Waits for `p`, at most `ms`. */
async function waitFor(p: Promise<void>, ms: number): Promise<void> {
  let t: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((r) => { t = setTimeout(r, ms); t.unref?.(); })]);
  clearTimeout(t);
}

/** Waits until the child is gone, at most `ms`; whether it is. */
async function waitGone(rec: ChildRec, ms: number): Promise<boolean> {
  if (rec.gone) return true;
  let t: NodeJS.Timeout | undefined;
  const late = new Promise<false>((r) => { t = setTimeout(() => r(false), ms); t.unref?.(); });
  try { return await Promise.race([rec.exited.then(() => true as const), late]); } finally { clearTimeout(t); }
}

/** The timeout's failure (RB4; F9: no pop-up sentence), by how the call ended. */
function timeoutError(ms: number, how: StopHow, graceMs: number, stderrTail: string[]): SonbalError {
  const what = how === "killed"
    ? `the code did not stop within ${seconds(graceMs)} s of the abort, so its child process was stopped and ${RUN_STATE_LOST}`
    : how === "stopped" ? "the code stopped at the abort" : "the code had not started yet (its child process was still starting)";
  return engineFailed(`browser_run timed out after ${seconds(ms)} s (timeout_s); ${what}`, { stderr_tail: stderrTail, next_steps: [TIMEOUT_STEP] });
}

/** The child's bundle next to the daemon's (dist/browser-run-child.mjs). */
function defaultChildScript(): string {
  return fileURLToPath(new URL(`./${RUN_CHILD_FILE}`, import.meta.url));
}

/** The tool session's browser_run host: made and registered (`ts.engines`) on first use. */
export function runHostOf(ts: ToolSession, core: Core, o: Partial<Omit<RunHostOptions, "core">> = {}): RunHost {
  const known = ts.engines.get(RUN_ENGINE);
  if (known instanceof RunHost) return known;
  const host = new RunHost(ts, { core, ...o });
  ts.engines.set(RUN_ENGINE, host);
  return host;
}
