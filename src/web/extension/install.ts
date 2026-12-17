// Installing and updating the browser extension's files (design 4, 5.1 and 7): the daemon keeps a copy of the built
// extension (dist/extension, next to its own bundle) in `<home>/extension`, the folder the user loads unpacked into
// their browser once. A newer build is copied there at start; the extension reads the daemon's port and this run's
// handshake secret from the same folder (DAEMON_FILE) on every connect, and the daemon tells a connected extension with
// an older build to reload.
import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "../../brand.js";
import type { FoundBrowser } from "../browser/find.js";
import type { Connection, ExtensionHub } from "./hub.js";
import { browserEnv, type SpawnLike } from "./launch.js";
import { AUTO_ACCEPT_MS } from "./pairings.js";
import { BUILD_FILE, DAEMON_FILE, DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT, dialogKeyOf, FILE_ACCESS_FACTS, isDialogToken, type BrowserName } from "./wire.js";
import { writeDurable } from "../../core/durable.js";

/** A build id as build.mjs writes it: the version, "+", 12 hex digits of the files' hash. */
const BUILD_ID = /^[0-9A-Za-z.-]{1,80}\+[0-9a-f]{12}$/;

/** Whether `v` is a build id of extension files (a manifest version alone is not: such files have no build.json). */
export const isBuildId = (v: unknown): v is string => typeof v === "string" && BUILD_ID.test(v);

/** The build id in `<dir>/build.json`, or undefined when there is none (or it is not a build id). */
export function readBuild(dir: string): string | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(join(dir, BUILD_FILE), "utf8"));
    const build = typeof v === "object" && v !== null ? (v as { build?: unknown }).build : undefined;
    return isBuildId(build) ? build : undefined;
  } catch { return undefined; }
}

/**
 * The built extension that belongs to this daemon: `extension/` next to the daemon bundle (dist/daemon.mjs), or, when
 * running from source, the repo's dist/extension. Undefined when it is not there (tests from source, nothing built).
 */
export function extensionSource(moduleUrl: string = import.meta.url): string | undefined {
  const here = dirname(fileURLToPath(moduleUrl));
  const fromSource = basename(fileURLToPath(moduleUrl)).endsWith(".ts");
  const dir = fromSource ? join(here, "..", "..", "..", "dist", "extension") : join(here, "extension");
  return readBuild(dir) !== undefined && existsSync(join(dir, "manifest.json")) ? dir : undefined;
}

/** Writes `file` whole or not at all (a temporary sibling, then a rename over it); `mode` for a new file. */
function writeAtomic(file: string, data: string | Buffer, mode?: number): void {
  writeDurable(file, data, mode !== undefined ? { mode } : {});
}

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => statSync(join(dir, f)).isFile());
}

/** DAEMON_FILE's contents: the admin port the extension connects to and this run's handshake secret. */
const daemonFileText = (port: number, secret: string): string => JSON.stringify({ port, secret }) + "\n";
/** DAEMON_FILE is readable by the user only, where the system has such modes (on Windows the user's profile folder is). */
const DAEMON_FILE_MODE = 0o600;

/** Writes `<dir>/DAEMON_FILE`: only the user's own programs, and the extension, can read the secret. */
export function writeDaemonFile(dir: string, port: number, secret: string): void {
  writeAtomic(join(dir, DAEMON_FILE), daemonFileText(port, secret), DAEMON_FILE_MODE);
}

export interface SyncResult {
  /** The installed folder. */
  dir: string;
  /** The built extension it was compared with (undefined: none next to the daemon). */
  source?: string;
  /** The build installed now, when known. */
  build?: string;
  /** The build that was there before, when it differs from `build`. */
  previous?: string;
  /** Files were copied (the installed build differed or was missing). */
  copied: boolean;
  /** DAEMON_FILE (port and secret) was written (always, when the folder exists). */
  port_written: boolean;
}

/** The staging folder of a first copy is `<dir><STAGING><random>`, next to it. */
const STAGING = ".tmp-";

/** Removes staging folders that a first copy cut off midway (a crash, a full disk) left next to `dir`. */
function removeStaleStaging(dir: string): void {
  const parent = dirname(dir), prefix = `${basename(dir)}${STAGING}`;
  let names: string[];
  try { names = readdirSync(parent); } catch { return; }
  for (const n of names) if (n.startsWith(prefix)) rmSync(join(parent, n), { recursive: true, force: true });
}

type WriteFile = (file: string, data: string | Buffer, mode?: number) => void;

/** A new dialog token (wire.ts isDialogToken): 24 random hex digits. */
export const freshDialogToken = (): string => randomBytes(12).toString("hex");

/**
 * This install's dialog token (wire.ts isDialogToken), kept in `file` (`<home>/state/extension-token`): the one already
 * there, or a new one that is kept (a command that installs without a daemon start uses it, so it does not rotate the
 * token). The daemon makes a new token at each start instead (freshDialogToken, written by syncExtension).
 */
export function dialogToken(file: string): string {
  try {
    const t = readFileSync(file, "utf8").trim();
    if (isDialogToken(t)) return t;
  } catch { /* none yet */ }
  const t = freshDialogToken();
  // A token that could not be kept still serves this copy (its files agree); the next copy makes another one.
  keepToken(file, t, writeAtomic);
  return t;
}

/**
 * Keeps `token` in `file`; false when it cannot be kept (best effort: the copy still works, but build.json is then removed,
 * so the next sync copies again).
 */
function keepToken(file: string, token: string, write: WriteFile): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    write(file, `${token}\n`, 0o600);
    return true;
  } catch { return false; }
}

/**
 * The build id of files installed with `token`: the source build's version and a hash of the source build and the token.
 * A new token makes a new id, so the installed build differs from what a running extension reports and the hub's reload
 * of an outdated extension (hub.ts reloadOutdated) loads the files with the new token.
 */
export function installedBuildId(sourceBuild: string, token: string | undefined): string {
  if (token === undefined) return sourceBuild;
  return `${sourceBuild.slice(0, sourceBuild.lastIndexOf("+"))}+${createHash("sha256").update(sourceBuild).update("\0").update(token).digest("hex").slice(0, 12)}`;
}

/** A file's bytes as installed: a script that holds DIALOG_TOKEN_SLOT or DIALOG_KEY_SLOT gets `token` and its key in their place, and the source build id becomes the installed one. */
function installedBytes(file: string, bytes: Buffer, o: Fill): Buffer {
  if (o.token === undefined || !file.endsWith(".js")) return bytes;
  const text = bytes.toString("utf8");
  if (!text.includes(DIALOG_TOKEN_SLOT) && !text.includes(DIALOG_KEY_SLOT) && !text.includes(o.sourceBuild)) return bytes;
  const filled = text.split(DIALOG_TOKEN_SLOT).join(o.token).split(DIALOG_KEY_SLOT).join(dialogKeyOf(o.token));
  return Buffer.from(filled.split(o.sourceBuild).join(o.build), "utf8");
}

/** What a copy fills in: the token, the build ids and where to keep the token. */
interface Fill { token: string | undefined; sourceBuild: string; build: string; tokenFile?: string }

/**
 * Copies every file of `source` into `dir` (the dialog token and installed build id filled in), then keeps the token in
 * its file, then build.json (which marks a finished copy) last; returns the other files' relative paths.
 */
function copyFiles(source: string, dir: string, write: WriteFile, fill: Fill): string[] {
  const files = filesUnder(source).filter((f) => f !== BUILD_FILE);
  for (const f of files) {
    const to = join(dir, f);
    mkdirSync(dirname(to), { recursive: true });
    write(to, installedBytes(f, readFileSync(join(source, f)), fill));
  }
  // A token that could not be kept marks no finished copy: build.json is removed, so the next sync (a CLI install
  // with the kept token too) copies again instead of taking scripts that carry another token for a finished copy.
  if (fill.token !== undefined && fill.tokenFile !== undefined && !keepToken(fill.tokenFile, fill.token, write)) {
    rmSync(join(dir, BUILD_FILE), { force: true });
    return files;
  }
  write(join(dir, BUILD_FILE), fill.token === undefined ? readFileSync(join(source, BUILD_FILE)) : JSON.stringify({ build: fill.build }) + "\n");
  return files;
}

/**
 * Brings `dir` up to date with `source` and writes the admin port and this run's handshake secret into it (DAEMON_FILE,
 * at every start: the secret is new each run). The browser loads whatever files the folder holds (it does not read
 * build.json), so:
 * - the first copy (no folder yet) is made in a staging folder next to it, renamed to `dir` only once whole; a copy
 *   cut off midway leaves no `dir` (its staging folder is removed at the next sync);
 * - an update copies only when the builds differ, each file whole (a temporary file renamed over the old one) and
 *   build.json last, then removes the files the new build no longer has. One cut off midway keeps the old build.json,
 *   so the next start copies again, before any extension is told to reload.
 * Without a built extension (tests from source) nothing is copied; DAEMON_FILE is still written into a folder installed
 * before.
 */
export function syncExtension(o: {
  source: string | undefined; dir: string; port: number; secret: string; log: { info(m: string): void };
  /**
   * The dialog token filled into the scripts copied now (the daemon passes a new one at each start: freshDialogToken).
   * The installed build id then depends on it, so a changed token is a changed build: copied, and a running extension is
   * told to reload.
   */
  token?: string;
  /** Where to keep `token` (written after the scripts, before build.json). */
  tokenFile?: string;
  /** Writes one file whole (default: a temporary sibling renamed over it); tests make it fail. */
  write?: WriteFile;
}): SyncResult {
  const write = o.write ?? writeAtomic;
  removeStaleStaging(o.dir);
  const before = readBuild(o.dir);
  const sourceBuild = o.source === undefined ? undefined : readBuild(o.source);
  if (o.source === undefined || sourceBuild === undefined) {
    o.log.info(`no built ${BRAND.product} extension next to the daemon (dist/extension); ${o.dir} is not updated`);
    const there = existsSync(o.dir);
    if (there) writeDaemonFile(o.dir, o.port, o.secret);
    return { dir: o.dir, ...(before !== undefined ? { build: before } : {}), copied: false, port_written: there };
  }
  const build = installedBuildId(sourceBuild, o.token);
  const fill: Fill = { token: o.token, sourceBuild, build, ...(o.tokenFile !== undefined ? { tokenFile: o.tokenFile } : {}) };
  if (!existsSync(o.dir)) {
    const staging = `${o.dir}${STAGING}${randomBytes(4).toString("hex")}`;
    try {
      copyFiles(o.source, staging, write, fill);
      write(join(staging, DAEMON_FILE), daemonFileText(o.port, o.secret), DAEMON_FILE_MODE);
      renameSync(staging, o.dir);
    } catch (e) {
      rmSync(staging, { recursive: true, force: true });
      throw e;
    }
    o.log.info(`installed the ${BRAND.product} extension build ${build} in ${o.dir}`);
    return { dir: o.dir, source: o.source, build, copied: true, port_written: true };
  }
  let copied = false;
  if (before !== build) {
    const files = copyFiles(o.source, o.dir, write, fill);
    const keep = new Set([...files, BUILD_FILE, DAEMON_FILE].map((f) => f.split(/[\\/]/).join(sep)));
    for (const f of filesUnder(o.dir)) {
      if (!keep.has(f)) rmSync(join(o.dir, f), { force: true });
    }
    copied = true;
    o.log.info(`installed the ${BRAND.product} extension build ${build} in ${o.dir}${before !== undefined ? ` (was ${before})` : ""}`);
  }
  writeDaemonFile(o.dir, o.port, o.secret);
  return { dir: o.dir, source: o.source, build, ...(copied && before !== undefined ? { previous: before } : {}), copied, port_written: true };
}

/** The browser's own page that lists its extensions (where "Load unpacked" is). */
export function extensionsPage(kind: BrowserName): string {
  return kind === "edge" ? "edge://extensions" : "chrome://extensions";
}

/**
 * Opens the extensions page in `found`: a plain start of the browser with the address (no debugging port, no profile
 * flag: it opens in the window the user last used), detached and without the daemon's own variables.
 */
export function openExtensionsPage(found: FoundBrowser, o: { spawn?: SpawnLike; env?: NodeJS.ProcessEnv; onError?: (e: Error) => void } = {}): string {
  const page = extensionsPage(found.kind);
  const spawn: SpawnLike = o.spawn ?? nodeSpawn;
  const child = spawn(found.path, [page], { detached: true, stdio: "ignore", env: browserEnv(o.env ?? process.env) });
  child.on("error", (e) => o.onError?.(e));
  child.unref();
  return page;
}

/** What the user is told to do, in the admin page's languages (the command line uses "en"). */
export interface InstallGuide {
  /** Load it in the browser profile whose sign-ins should be used. */
  profile: string;
  steps: [string, string, string];
  /** What the browser's permission lines mean. */
  permissions: string[];
  /** "Allow access to file URLs": on for an unpacked extension, what the gate still refuses, what turning it off changes. */
  fileAccess: string;
  /** After an update: the reload, and that a new permission applies only after it. */
  update: string;
}

/**
 * The steps, for `platform` (default: this computer's). On macOS the folder picker of "Load unpacked" hides folders
 * whose name starts with a dot (the home folder is ~/.sonbal), so step 3 says how to get to it.
 */
export function installGuide(lang: "en" | "ko", dir: string, page: string, platform: NodeJS.Platform = process.platform): InstallGuide {
  const mac = platform === "darwin";
  if (lang === "ko") {
    return {
      profile: `평소 쓰는 프로필의 창에서 설치하세요. ${BRAND.product}는 그 프로필의 로그인으로 페이지를 읽습니다.`,
      steps: [
        `${page} 페이지에서 "개발자 모드"를 켭니다.`,
        `"압축해제된 확장 프로그램을 로드합니다"(Load unpacked)를 누릅니다.`,
        `이 폴더를 고릅니다: ${dir}${mac ? " (macOS의 폴더 선택 창은 점으로 시작하는 폴더를 숨깁니다: Cmd+Shift+. 를 누르면 보이고, Cmd+Shift+G를 누른 뒤 이 경로를 붙여 넣어도 됩니다)" : ""}`,
      ],
      permissions: [
        `"모든 웹사이트에 있는 내 데이터 읽기 및 변경"(Read and change all your data on all websites): 어시스턴트가 읽으라고 한 페이지를 ${BRAND.product} 전용 탭에서 내 로그인으로 엽니다. 쿠키 값은 절대 읽지 않습니다. 읽기는 자신이 열지 않은 탭을 건드리지 않습니다. 예외는 하나입니다: 브라우저 제어 세션이 가져간 탭은 Chrome의 "디버깅 중" 표시줄이 보여 줍니다.`,
        `"모든 페이지의 콘텐츠 차단"(Block content on any page): ${BRAND.product}가 연 읽기 탭이 관리 화면이나 web.browser.exclude의 사이트로 가지 못하게 막는 데만 씁니다. 내 탭은 막지 않습니다.`,
        `"페이지 디버거 백엔드에 액세스"(Access the page debugger backend): 브라우저 제어 세션이 가져간 탭을 어시스턴트가 조작하는 데만 씁니다(탭에 Chrome의 "디버깅 중" 표시줄이 뜹니다). 세션이 가져가지 않은 탭에는 붙지 않습니다.`,
        `"콘텐츠 설정"(contentSettings): 제어 세션의 사이트에 한해 팝업 허용 설정을 바꾸는 데 씁니다.`,
        `"offscreen": 클립보드 기능을 위한 숨은 문서에 씁니다.`,
        `"clipboardWrite": 그 숨은 문서가 붙여넣기용 텍스트를 클립보드에 쓰는 데만 씁니다(없으면 Chrome이 복사를 거절합니다. 실측). 클립보드를 읽지는 않습니다. Chrome 문서에는 설치 경고가 없는 권한으로 적혀 있지만 실제 설치 화면에서는 확인하지 않았습니다.`,
        `위 항목들 가운데 경고 문구가 있는 것의 Chrome 설치 화면 표시는 실제 설치 화면에서 확인하지 않았습니다.`,
      ],
      update: `업데이트한 뒤: ${BRAND.product}가 시작하면 새 파일을 폴더에 복사하고, 연결된 확장에는 스스로 다시 불러오라고 알립니다. 그때 연결되어 있지 않았거나(브라우저가 꺼져 있었음) 확장이 옛 빌드로 남아 있으면 ${page}에서 ${BRAND.product} 확장의 다시 불러오기(새로고침) 단추를 누르세요. 새 권한(예: 브라우저 제어가 더한 clipboardWrite, debugger)은 다시 불러온 뒤에야 적용됩니다. 그 전에는 붙여넣기처럼 그 권한이 필요한 기능이 실패합니다.`,
      fileAccess: `Chrome과 Edge는 압축 해제로 넣은 확장("Load unpacked")에 "파일 URL에 대한 액세스 허용"(Allow access to file URLs)을 켜 둡니다. 켜져 있으면 확장이 file: 페이지를 열고 조작할 수 있고, ${BRAND.product}의 문은 그때도 ${BRAND.product} 홈, /proc, 마스터 키 파일을 거절합니다. 확장 페이지에서 끄면 모든 file: 페이지가 확장에서 멀어지고, 올리기는 페이지를 거쳐 갑니다(모두 합쳐 50 MB).`,
    };
  }
  return {
    profile: `Load it in the window of the browser profile you use every day: ${BRAND.product} reads pages with that profile's sign-ins.`,
    steps: [
      `On ${page}, turn on "Developer mode".`,
      `Click "Load unpacked".`,
      `Choose this folder: ${dir}${mac ? " (the macOS folder picker hides folders whose name starts with a dot: press Cmd+Shift+. to show them, or press Cmd+Shift+G and paste this path)" : ""}`,
    ],
    permissions: [
      `"Read and change all your data on all websites": ${BRAND.product} opens the pages your assistant asks to read in its own tabs, with your sign-ins. It never reads cookie values. Reads never touch tabs it did not open; the one exception is a tab that a browser control session takes, which Chrome's debugging bar shows.`,
      `"Block content on any page": used only to stop ${BRAND.product}'s own reading tabs from going to its admin page or to hosts in web.browser.exclude. Your own tabs are never blocked.`,
      `"Access the page debugger backend" (\`debugger\`): used only to operate the tabs that a browser control session takes, for your assistant (Chrome shows its "is debugging this browser" bar on them). It does not attach to tabs no session has taken.`,
      `\`contentSettings\`: used to allow pop-ups for the sites of control sessions only.`,
      `\`offscreen\`: used for a hidden document that the clipboard feature needs.`,
      `\`clipboardWrite\`: used only by that hidden document to put the text of a paste on the clipboard (without it Chrome refuses the copy: measured). It never reads the clipboard. The Chrome documentation lists it as a permission without an install warning; that was not observed on a real install screen.`,
      `The exact Chrome wording of the install warnings has not been checked on a real install screen.`,
    ],
    fileAccess: FILE_ACCESS_FACTS,
    update: `After an update: ${BRAND.product} copies the new files into the folder when it starts and tells a connected extension to reload itself. If it was not connected then (the browser was closed), or it still runs the older build, click the reload button of the ${BRAND.product} extension on ${page}. A new permission (such as clipboardWrite or debugger, added by browser control) applies only after that reload; until then the features that need it fail (a paste, for example).`,
  };
}

/**
 * The first connection, made at `since` or later, of a pairing that was not connected then (`already`): the extension
 * the user just loaded. A pairing in `reloading` (told to load newer files) counts when it connects again. Undefined
 * after `ms` or on abort.
 */
export function waitForNewConnection(
  hub: Pick<ExtensionHub, "connected" | "onStatus">,
  o: { since: number; already: ReadonlySet<string>; reloading?: ReadonlySet<string>; ms?: number; signal?: AbortSignal },
): Promise<Connection | undefined> {
  const fresh = (c: Connection): boolean =>
    c.since >= o.since && (!o.already.has(c.pairing.id) || o.reloading?.has(c.pairing.id) === true);
  const now = hub.connected().find(fresh);
  if (now) return Promise.resolve(now);
  if (o.signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const done = (c: Connection | undefined): void => {
      clearTimeout(timer);
      off();
      o.signal?.removeEventListener("abort", onAbort);
      resolve(c);
    };
    const onAbort = (): void => done(undefined);
    const timer = setTimeout(() => done(undefined), o.ms ?? AUTO_ACCEPT_MS);
    const off = hub.onStatus((e) => { if (e.type === "connected" && fresh(e.connection)) done(e.connection); });
    o.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `browser status` and the admin page say this when a read started the browser and its extension still did not connect. */
export const STARTED_NOT_CONNECTED = "browser started but the extension did not connect (it may be installed in another profile, or the browser may be set not to keep running background apps when closed)";

/** The extension part of `browser status` and of the admin page: never a token or its hash. */
export interface ExtensionView {
  /** The installed folder and its build (undefined: not installed, or files without build.json). */
  dir: string;
  installed_build?: string;
  /** The admin port the extension connects to (what DAEMON_FILE says). */
  port: number;
  pairings: Array<{
    id: string; name: string; browser: BrowserName; version: string; profile?: string;
    connected: boolean; last_seen: number; pinned: boolean;
    /** Connected, and Chrome lets it into file: pages ("Allow access to file URLs" is on). */
    file_access?: true;
  }>;
  /** Extensions waiting for the user to accept them, oldest first (`browser status --accept <n>` counts from 1). */
  pending: Array<{ key: string; browser: BrowserName; version: string; at: number }>;
  /** STARTED_NOT_CONNECTED, when that is how the last wait for an away extension ended. */
  outcome?: string;
}

export function extensionView(
  hub: Pick<ExtensionHub, "connected" | "pending" | "lastWait" | "installedBuild"> & { pairings: Pick<ExtensionHub["pairings"], "list" | "pinned"> },
  o: { dir: string; port: number },
): ExtensionView {
  const live = new Set(hub.connected().map((c) => c.pairing.id));
  const fileAccess = new Set(hub.connected().filter((c) => c.fileAccess).map((c) => c.pairing.id));
  const pinned = hub.pairings.pinned();
  const last = hub.lastWait();
  const installed = hub.installedBuild();
  return {
    dir: o.dir, ...(installed !== undefined ? { installed_build: installed } : {}), port: o.port,
    pairings: hub.pairings.list().map((p) => ({
      id: p.id, name: p.name, browser: p.browser.name, version: p.browser.version, ...(p.profile !== undefined ? { profile: p.profile } : {}),
      connected: live.has(p.id), last_seen: p.last_seen, pinned: p.id === pinned, ...(fileAccess.has(p.id) ? { file_access: true as const } : {}),
    })),
    pending: sortedPending(hub).map((p) => ({ key: p.key, browser: p.browser.name, version: p.browser.version, at: p.at })),
    ...(last !== undefined && last.started && !last.connected ? { outcome: STARTED_NOT_CONNECTED } : {}),
  };
}

/** The pending extensions, oldest first. */
export function sortedPending(hub: Pick<ExtensionHub, "pending">): ReturnType<ExtensionHub["pending"]> {
  return hub.pending().sort((a, b) => a.at - b.at);
}
