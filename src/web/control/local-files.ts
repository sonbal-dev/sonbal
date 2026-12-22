// Which local files the browser tools may not read (B1, design 5 9.5; rulings J11, J15): a file under the Sonbal home,
// the master key files and /proc, whether a page opens it (a file: address) or a command hands it to a page (a file
// input, a drag). With browser.file_urls deny every file: address is refused.
//
// Uploads and the files the daemon reads for a page script (B2, 7.5, gap 6, P15) follow the same rule with three changes:
// the home's workspace folder (answers, downloads, fetched files) is exempt, a relative path names a workspace file, and
// a missing file is said to be missing. browser.upload_dirs, when set, narrows uploads to those folders.
//
// A string compare alone is not enough on Windows, which reads one file under many names: an 8.3 short name, an admin
// share, a stream name (`::$DATA`), a trailing dot or space, a device path (`\\.\`, `\\?\`). So on Windows the forms a
// plain path never needs fail closed, and every path is also compared by its real path (links and short names resolved)
// and the key files by their file identity (hard links).
import { realpathSync, statSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import { BRAND } from "../../brand.js";
import { isPrivateIp } from "../../core/netaddr.js";

/** What the rule asks of the file system (a fake one in tests; without one only the strings are compared). */
export interface FileSystemView {
  /** The real path (links, junctions and short names resolved); throws like fs.realpathSync (with `code`). */
  realpath(p: string): string;
  /** A file's identity (device and inode), undefined when it cannot be read. */
  identity(p: string): string | undefined;
  /** What is at `p` (its final link followed, as the browser reads it). Without it no path is said to be missing. */
  entry?(p: string): FileEntry;
}

/** What a path names: a file, a folder, something else, nothing, or what could not be read. */
export type FileEntry = "file" | "dir" | "other" | "missing" | "unreadable";

export const REAL_FS: FileSystemView = {
  realpath: (p) => realpathSync.native(p),
  identity: (p) => {
    try { const s = statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return undefined; }
  },
  // statSync follows the final link: a link to a file is judged by the file it names, as the browser reads that file.
  entry: (p) => {
    try {
      const s = statSync(p);
      return s.isFile() ? "file" : s.isDirectory() ? "dir" : "other";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
    }
  },
};

/** What decides whether a local file is protected (J15). */
export interface LocalFileRule {
  /** The Sonbal home. */
  home: string;
  /** The secret file the master key may be read from (masterkey.ts masterKeyFilePath). */
  masterKeyFile?: string;
  fileUrls: "allow" | "deny";
  /** browser.network_files: files in network folders (`\\\\server\\share`, Windows): of servers at home (private), of any, or none (the default here). */
  networkFiles?: "private" | "any" | "off";
  /** The names and addresses this computer has on the network (REAL: ownHosts): its own files under such a name stay refused. */
  ownHosts?: () => readonly string[];
  platform: NodeJS.Platform;
  /** The real file system of this computer (only when `platform` is this process's): real paths and identities compare too. */
  fs?: FileSystemView;
  /**
   * The home's workspace folder (core.paths.workspace): exempt from the home refusal for uploads and files (gap 6), and
   * where a relative path of theirs is. Without it nothing in the home is exempt and a relative path is refused.
   */
  workspace?: string;
  /** browser.upload_dirs: when non-empty, uploads come only from these folders (the workspace too only when listed). */
  uploadDirs?: readonly string[];
}

/**
 * How a path is checked. `purpose`: `upload` (a file handed to a page) or `file` (a file the daemon reads for a page
 * script) turns on the workspace exemption, the workspace resolution of relative paths and the missing-file check;
 * browser.upload_dirs applies to `upload` only. Without it B1's rule applies as it was. `relative: "refuse"` keeps a
 * relative path refused (the gate: the browser would read it from where it runs, not from the workspace).
 */
export interface LocalPathCheck { purpose?: "upload" | "file"; relative?: "workspace" | "refuse" }

const VIEW_SOURCE = /^\s*view-source:/i;
const FILE_SCHEME = /^\s*file:/i;
/** The master key files the home holds (masterkey.ts), compared by identity as well. */
const HOME_KEY_FILES = ["master.key", "master.key.bak", "master.dpapi", "master.dpapi.bak"];

/** `\` read as `/`, `.` and `..` resolved, no trailing `/`. */
function norm(s: string): string {
  const n = posix.normalize(s.replace(/\\/g, "/"));
  return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
}

/**
 * A Windows path form a plain local path never needs, which Windows may read as a protected file under another name: a
 * UNC, device or extended path (`//server/`, `//./`, `//?/`), a `:` after the drive letter (a stream name), a component
 * that ends in a dot or a space.
 */
function oddWindowsForm(s: string): boolean {
  if (s.startsWith("//")) return true;
  const afterDrive = /^[A-Za-z]:/.test(s) ? s.slice(2) : s;
  if (afterDrive.includes(":")) return true;
  return s.split("/").some((c) => c !== "." && c !== ".." && (c.endsWith(".") || c.endsWith(" ")));
}

/** This computer's names and addresses on the network. */
export function ownHosts(): string[] {
  const out = [hostname()];
  for (const l of Object.values(networkInterfaces())) for (const a of l ?? []) out.push(a.address.replace(/%.*$/, ""));
  return out;
}

const HOME_NAME = /\.(?:local|lan|home|internal|home\.arpa)$/;
const shareName = (h: string): string => h.toLowerCase().replace(/@.*$/, "").replace(/\.$/, "").replace(/^\[|\]$/g, "").replace(/^([0-9a-f-]+)(?:s[0-9a-z]+)?\.ipv6-literal\.net$/, (_, a: string) => a.replaceAll("-", ":"));

/**
 * Why the network folder path `s` (`//server/share/...`) may not be used; undefined: it may. By its words only: asking a
 * server that is off would hold the whole daemon up. A folder named as the Sonbal home, or a file named as its key, is
 * refused on every server (this computer may have names not known here).
 */
function shareRefusal(s: string, o: LocalFileRule): PathRefusal | undefined {
  const [server = "", ...rest] = s.slice(2).split("/");
  // `//./C:/x` reaches here as `//C:/x` (a URL drops the dot): a drive, not a server. Only an address in brackets has a colon.
  if (server === "" || server === "." || server === "?" || (server.includes(":") && !/^\[[0-9a-f:.]+\]$/i.test(server)) || oddWindowsForm(`/${rest.join("/")}`)) return refusal("odd_form", ODD_WINDOWS_REASON);
  const mode = o.networkFiles ?? "off";
  if (mode === "off") return refusal("network", "in a network folder, and browser.network_files is off");
  const host = shareName(server);
  const v4 = /^\d+\.\d+\.\d+\.\d+$/.test(host), ip = v4 || host.includes(":");
  // A bare number is an address in disguise (2130706433 is 127.0.0.1).
  if (!v4 && /^(?:0x[0-9a-f]+|[\d.]+)$/.test(host)) return refusal("odd_form", ODD_WINDOWS_REASON);
  if (host === "localhost" || host === "::1" || (v4 && /^(?:127|0)\./.test(host)) || (o.ownHosts?.() ?? []).some((h) => { const own = h.toLowerCase(); return own === host || host.split(".")[0] === own; })) {
    return refusal("own_share", "this computer under its network name");
  }
  const guarded = [basename(o.home), ...HOME_KEY_FILES, ...(o.masterKeyFile ? [basename(o.masterKeyFile)] : [])].map((x) => x.toLowerCase());
  if (rest.some((c) => guarded.includes(c.toLowerCase()))) return refusal("protected", `a ${BRAND.product} home folder or master key file on a network folder`);
  if (mode === "any" || (!server.includes("@") && (ip ? isPrivateIp(host) : !host.includes(".") || HOME_NAME.test(host)))) return undefined;
  return refusal("network", `on ${host}, a server outside the home network (browser.network_files is private)`);
}

/** Protected real paths (and the workspace's), worked out once per home, key file and workspace. */
interface Protected { homeReal: string | undefined; keyReal: string | undefined; keyFiles: string[]; workspaceReal: string | undefined }
const cache = new WeakMap<FileSystemView, Map<string, Protected>>();

/** The real path of `p`, or of its deepest existing parent with the rest appended; "error" when it cannot be read. */
function realish(p: string, fs: FileSystemView): string | "error" {
  try { return fs.realpath(p); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return "error";
    const parent = dirname(p);
    if (parent === p) return p;
    const r = realish(parent, fs);
    return r === "error" ? r : join(r, basename(p));
  }
}

function protectedOf(o: LocalFileRule, fs: FileSystemView): Protected {
  let byRule = cache.get(fs);
  if (!byRule) { byRule = new Map(); cache.set(fs, byRule); }
  const k = JSON.stringify([o.home, o.masterKeyFile ?? "", o.workspace ?? ""]);
  let p = byRule.get(k);
  if (!p) {
    const real = (x: string | undefined): string | undefined => {
      if (x === undefined || x === "") return undefined;
      const r = realish(x, fs);
      return r === "error" ? undefined : norm(r);
    };
    const keyFiles = [...HOME_KEY_FILES.map((f) => join(o.home, "vault", f)), ...(o.masterKeyFile ? [o.masterKeyFile] : [])];
    p = { homeReal: real(o.home), keyReal: real(o.masterKeyFile), keyFiles, workspaceReal: real(o.workspace) };
    byRule.set(k, p);
  }
  return p;
}

/** Path comparison as the platform names files: Windows and macOS (APFS and HFS+ by default) in any case (m5). */
function comparers(platform: NodeJS.Platform): { under(path: string, dir: string | undefined): boolean; same(a: string, b: string | undefined): boolean } {
  const insensitive = platform === "win32" || platform === "darwin";
  const fold = (x: string): string => (insensitive ? x.toLowerCase() : x);
  return {
    under: (path, dir) => {
      if (dir === undefined || dir === "" || dir === ".") return false;
      const d = fold(dir);
      const f = fold(path);
      return f === d || f.startsWith(d.endsWith("/") ? d : `${d}/`);
    },
    same: (a, b) => b !== undefined && b !== "" && fold(a) === fold(b),
  };
}

/** For rules elsewhere that compare paths the way this file does (browser_run's sandbox reads). */
export { comparers as pathComparers, norm as normalPath };

const KEY_REASON = "the master key file";
const PROC_REASON = "/proc (the processes' own files)";
const HOME_REASON = `inside the ${BRAND.product} home`;

/**
 * Why a path may not be used, and which kind of refusal it is (what the caller can do next depends on it):
 * - `protected`: the home (but its workspace), a master key file, /proc;
 * - `unresolvable`: the file system will not resolve it;
 * - `odd_form`: a Windows share, device or stream form;
 * - `network`: a network folder browser.network_files does not allow; `own_share`: this computer by its network name;
 * - `relative`, `tilde`, `file_url`, `empty`: not a full path;
 * - `upload_dirs`: outside browser.upload_dirs;
 * - `missing`, `not_a_file`, `unreadable`: nothing readable there.
 */
export interface PathRefusal {
  reason: string;
  kind: "protected" | "unresolvable" | "odd_form" | "network" | "own_share" | "relative" | "tilde" | "file_url" | "empty" | "upload_dirs" | "missing" | "not_a_file" | "unreadable";
}

const refusal = (kind: PathRefusal["kind"], reason: string): PathRefusal => ({ kind, reason });

/**
 * Why the normalized path `p` is protected, if it is: under the home, the key file, or /proc, by string and then for
 * real. `purpose` exempts the workspace, by string and by real path, so a link or junction from the workspace into the
 * rest of the home is refused. A hard link is refused only when it is one of a master key file (B1's identity check):
 * other home files are protected by their path, as everywhere else on the PC, and a page cannot make a hard link.
 */
function protectedReason(p: string, o: LocalFileRule, purpose: LocalPathCheck["purpose"]): PathRefusal | undefined {
  const { under, same } = comparers(o.platform);
  const workspace = purpose !== undefined && o.workspace ? norm(o.workspace) : undefined;
  const homeWhy = refusal("protected", workspace === undefined ? HOME_REASON : `${HOME_REASON} (only its workspace folder may be ${purpose === "upload" ? "uploaded" : "read"})`);
  const inWorkspace = under(p, workspace);
  if (under(p, norm(o.home)) && !inWorkspace) return homeWhy;
  if (same(p, o.masterKeyFile ? norm(o.masterKeyFile) : undefined)) return refusal("protected", KEY_REASON);
  if (under(p, "/proc")) return refusal("protected", PROC_REASON);
  const fs = o.fs;
  if (!fs) return undefined;
  const real = realish(p, fs);
  // A path the file system will not resolve (a device name, a character it refuses, no permission): not read, so blocked.
  if (real === "error") return refusal("unresolvable", "a path the file system cannot resolve");
  const r = norm(real);
  const prot = protectedOf(o, fs);
  const reallyInWorkspace = workspace !== undefined && under(r, prot.workspaceReal);
  if (under(r, prot.homeReal) && !reallyInWorkspace) {
    return inWorkspace ? refusal("protected", `a link from the workspace into the rest of the ${BRAND.product} home`) : homeWhy;
  }
  if (same(r, prot.keyReal)) return refusal("protected", KEY_REASON);
  if (under(r, "/proc")) return refusal("protected", PROC_REASON);
  // A hard link of a key file is the key file.
  const id = fs.identity(p);
  if (id !== undefined && prot.keyFiles.some((f) => fs.identity(f) === id)) return refusal("protected", `${KEY_REASON} (a hard link of it)`);
  return undefined;
}

/** A decoded path of a file: URL ("/C:/..." or "//server/..." on Windows) checked as the rule says; the workspace may be shown. */
function urlPathRefusal(raw: string, o: LocalFileRule): PathRefusal | undefined {
  let s = raw.replace(/\\/g, "/");
  if (o.platform === "win32") {
    if (/^\/[A-Za-z]:(\/|$)/.test(s)) s = s.slice(1);
    if (s.startsWith("//")) return shareRefusal(s, o);
    if (oddWindowsForm(s)) return refusal("odd_form", ODD_WINDOWS_REASON);
  }
  return protectedReason(norm(s), o, "file");
}

/** Whether `path` starts with `~` as a folder (`~`, `~/x`, `~\x`): a home folder shorthand nothing here expands. */
const tildePath = (path: string): boolean => /^~(?=$|[\\/])/.test(path);

/**
 * Whether a frame on `url` may not be read (J15): a file: address of a protected file (see the module comment), and with
 * `fileUrls: "deny"` every file: address. The address is decoded, `..` resolved and `\` read as `/`; paths compare
 * case-insensitively on Windows. A file: address that cannot be parsed or decoded is blocked; one that names a server goes
 * by `networkFiles`. A
 * view-source: page of a file is that file.
 */
export function localFileBlocked(url: string, o: LocalFileRule): boolean { return localFileRefusal(url, o) !== undefined; }

/** Why localFileBlocked holds, with the setting that decides it when there is one. */
export function localFileRefusal(url: string, o: LocalFileRule): (PathRefusal & { setting?: string }) | undefined {
  let s = url;
  while (VIEW_SOURCE.test(s)) s = s.replace(VIEW_SOURCE, "");
  if (!FILE_SCHEME.test(s)) return undefined;
  if (o.fileUrls === "deny") return { ...refusal("network", "a local file, and browser.file_urls is deny"), setting: "browser.file_urls" };
  let u: URL;
  try { u = new URL(s.trim()); } catch { return refusal("odd_form", "a file address that cannot be read"); }
  if (u.protocol !== "file:") return undefined;
  // WHATWG gives localhost the empty host; any other host is a share or a server, which only Windows opens.
  if (u.host !== "" && o.platform !== "win32") return refusal("odd_form", "a file address on another computer");
  let decoded: string;
  try { decoded = decodeURIComponent(u.pathname); } catch { return refusal("odd_form", "a file address that cannot be read"); }
  const r = urlPathRefusal(u.host !== "" ? `//${u.host}${decoded}` : decoded, o);
  return r?.kind === "network" ? { ...r, setting: "browser.network_files" } : r;
}

const ODD_WINDOWS_REASON = "a path form Windows may read as another file (a share, device or stream name, a trailing dot or space)";
const RELATIVE_REASON = "a relative path (give the full path: the browser would read it from where it runs)";

/** Whether `path` is a full path on `platform` (a drive and a root, or a share, on Windows; a root elsewhere). */
function fullPath(path: string, platform: NodeJS.Platform): boolean {
  const s = path.replace(/\\/g, "/");
  return platform === "win32" ? /^[A-Za-z]:\//.test(s) || s.startsWith("//") : s.startsWith("/");
}

/**
 * The full path `path` names for an upload or a file (P15): a full path as it is, a plain relative one in the workspace.
 * Undefined when it names none: a Windows drive-relative (`D:a.txt`) or rooted (`\\a.txt`) path, a `~` path, an empty
 * one, or a relative one without a workspace. The caller checks and sends this path, so the browser reads the file checked.
 */
export function resolveLocalPath(path: string, o: Pick<LocalFileRule, "platform" | "workspace">): string | undefined {
  if (fullPath(path, o.platform)) return path;
  const s = path.replace(/\\/g, "/");
  const plain = path !== "" && !tildePath(path) && !s.startsWith("/") && !(o.platform === "win32" && /^[A-Za-z]:/.test(s));
  if (!plain || !o.workspace) return undefined;
  return (o.platform === "win32" ? win32 : posix).join(o.workspace, path);
}

/** Whether the normalized `p` lies in one of browser.upload_dirs, by string and, with the file system, for real. */
function inUploadDirs(p: string, dirs: readonly string[], o: LocalFileRule): boolean {
  const { under } = comparers(o.platform);
  const fs = o.fs;
  const real = fs ? realish(p, fs) : undefined;
  if (real === "error") return false;
  return dirs.some((d) => {
    if (!fullPath(d, o.platform) || !under(p, norm(d))) return false;
    if (!fs || real === undefined) return true;
    const dReal = realish(d, fs);
    return dReal !== "error" && under(norm(real), norm(dReal));
  });
}

/**
 * Why a local path a command hands to a page (a file input, a drag; J11), or a file the daemon reads for a page script,
 * may not be used; undefined when it may. Without `purpose` it is B1's rule: a protected file is refused, and a relative
 * path too (the browser would resolve it from where it runs). With `purpose` (see LocalPathCheck) the workspace is
 * exempt, a relative path is the workspace's, browser.upload_dirs applies to uploads, and a missing file, a folder or
 * another kind of entry is refused. browser.file_urls does not apply: it is about pages, not uploads.
 */
export function localPathRefusal(path: string, o: LocalFileRule & LocalPathCheck): string | undefined {
  return localPathRefusalOf(path, o)?.reason;
}

/** localPathRefusal with the kind of refusal (localPathNextSteps says what to do about it). */
export function localPathRefusalOf(path: string, o: LocalFileRule & LocalPathCheck): PathRefusal | undefined {
  const purpose = o.purpose;
  if (FILE_SCHEME.test(path)) {
    if (purpose !== undefined) return refusal("file_url", "a file: address (give the file's path)");
    return localFileBlocked(path, { ...o, fileUrls: "allow" }) ? refusal("protected", "a protected file: address") : undefined;
  }
  if (path === "") return refusal("empty", "an empty path");
  if (tildePath(path)) return refusal("tilde", "a path starting with ~ (give the full path: ~ is not expanded)");
  const full = purpose !== undefined && (o.relative ?? "workspace") === "workspace" ? resolveLocalPath(path, o) : fullPath(path, o.platform) ? path : undefined;
  if (full === undefined) return refusal("relative", RELATIVE_REASON);
  const s = full.replace(/\\/g, "/");
  const share = o.platform === "win32" && s.startsWith("//");
  if (o.platform === "win32" && !share && oddWindowsForm(s)) return refusal("odd_form", ODD_WINDOWS_REASON);
  const p = norm(s);
  // A network folder is judged by its words: no file system call may wait for a server.
  if (share) { const { fs: _, ...words } = o; o = words; }
  const why = share ? shareRefusal(s, o) : protectedReason(p, o, purpose);
  if (why !== undefined || purpose === undefined) return why;
  if (purpose === "upload" && o.uploadDirs && o.uploadDirs.length > 0 && !inUploadDirs(p, o.uploadDirs, o)) {
    return refusal("upload_dirs", "outside browser.upload_dirs (the folders the user allows uploads from)");
  }
  switch (o.fs?.entry?.(p)) {
    case undefined: case "file": return undefined;
    case "missing": return refusal("missing", "no such file");
    case "dir": return refusal("not_a_file", "a folder, not a file");
    case "other": return refusal("not_a_file", "not a regular file");
    case "unreadable": return refusal("unreadable", "the file cannot be read");
  }
}

/**
 * What to do about refusal `r` of `path` (B1's "use another file", and copying the file into the workspace, or into a
 * folder of browser.upload_dirs, where that would make it allowed). A protected file is never offered a copy.
 */
export function localPathNextSteps(r: PathRefusal, path: string, o: LocalFileRule & LocalPathCheck): string[] {
  const { same } = comparers(o.platform);
  const dirs = o.purpose === "upload" ? o.uploadDirs ?? [] : [];
  const ws = o.workspace;
  const wsListed = ws !== undefined && (dirs.length === 0 || dirs.some((d) => same(norm(d), norm(ws))));
  const copy = wsListed ? `Copy the file into the workspace folder (${ws}) and give that path.`
    : dirs.length > 0 ? `Copy the file into one of browser.upload_dirs (${dirs.join(", ")}) and give that path.` : undefined;
  const another = "Use another file.";
  switch (r.kind) {
    case "network": return [`Only the user can allow it: browser.network_files, on the ${BRAND.product} settings page, Allowed (${BRAND.cli} open allow).`, ...(copy !== undefined ? [copy] : [])];
    case "own_share": return ["Give the file's path on this computer (C:\\...), not its network name."];
    case "protected": return [`${another} The ${BRAND.product} home is never handed to a page, except its workspace folder; nor are the master key file and /proc.`];
    case "relative": {
      const full = resolveLocalPath(path, o);
      return [full !== undefined ? `Give the full path: as a workspace file it is ${full}.` : "Give the full path of the file."];
    }
    case "tilde": case "empty": return ["Give the full path of the file."];
    case "file_url": return ["Give the file's path instead of a file: address."];
    case "odd_form": case "unresolvable": case "unreadable": return [...(copy !== undefined ? [copy] : []), "Use the file's plain full path, or another file."];
    case "upload_dirs": return [...(copy !== undefined ? [copy] : []), "Ask the user whether the file should be allowed: only the user changes browser.upload_dirs, in config.yaml."];
    case "missing": return [`Check the path${ws !== undefined ? `; files ${BRAND.product} saved or downloaded are in the workspace folder (${ws})` : ""}.`, another];
    case "not_a_file": return ["Give a file, not a folder.", another];
  }
}

/** Whether a local path may not be used (localPathRefusal gives the reason). */
export function localPathBlocked(path: string, o: LocalFileRule & LocalPathCheck): boolean {
  return localPathRefusal(path, o) !== undefined;
}
