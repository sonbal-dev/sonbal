// Optional modules (and, through installTarball, the browser engines): pinned npm tarballs downloaded on first use into `<home>/modules/<name>@<version>/`, verified
// against a sha512 integrity, extracted safely (no absolute paths, no `..`) and marked installed with a `.ok` file.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "fflate";
import { BRAND } from "../brand.js";
import engines from "../web/control/engines.json" with { type: "json" };
import type { Core } from "./index.js";
import { HttpSender } from "./http.js";
import { readTar } from "./tar.js";
import { SonbalError, type FetchLike } from "./types.js";

export interface ModuleSpec { name: string; version: string; tarball: string; integrity: string; label: string; sizeMB: number; downloadMB: number }
// label: what the user is told is being prepared; downloadMB: the tarball size; sizeMB: the unpacked size.

export const PLAYWRIGHT_CORE: ModuleSpec = {
  name: "playwright-core", version: engines["playwright-core"].version,
  tarball: engines["playwright-core"].tarball, integrity: engines["playwright-core"].integrity,
  label: "browser module", sizeMB: 14, downloadMB: 3,
};

/** The HWP 5 converter (W2): MIT, a WASM reader run in a sandboxed child process (web/convert/hwp5.ts). */
export const HWPJS: ModuleSpec = {
  name: "@ohah/hwpjs", version: "0.1.2",
  tarball: "https://registry.npmjs.org/@ohah/hwpjs/-/hwpjs-0.1.2.tgz",
  integrity: "sha512-3ys2LTT5DsRJV+6s1UdtCcRIm53WA4U4yHA6HuIjpafqP0DmdNRRxNtlu9LYI5hFAw6tXX/uN6S63NOdqrDEWQ==",
  label: "HWP converter module", sizeMB: 16, downloadMB: 4,
};

/**
 * Tests only (the end-to-end test): `<base URL>#<sha512 integrity>` downloads the optional modules from that registry
 * (the tarball's path kept, put under the base) and checks them against that integrity instead of the pinned one, so a
 * locally packed tarball can stand in for the published one without the network. Only a loopback registry
 * (127.0.0.1, ::1, localhost) is taken: whoever sets the daemon's environment (an MCP client's `env` block reaches it
 * through the shim) could otherwise have their own code loaded into the daemon. Any other base is ignored with a
 * warning, and the pinned registry and integrity apply.
 */
export const MODULE_REGISTRY_ENV = `${BRAND.envPrefix}_MODULE_REGISTRY`;

/** The :browser image's read-only folder of prefetched modules (laid out as the home's `modules/` folder); used when its marker matches. */
export const MODULES_DIR_ENV = `${BRAND.envPrefix}_MODULES_DIR`;

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The spec as installed: the pinned one, or a loopback test registry's (MODULE_REGISTRY_ENV). Throws on a malformed
 * value; a well-formed one that is not on loopback is ignored, told to `warn`.
 */
export function moduleSource(spec: ModuleSpec, env: NodeJS.ProcessEnv = process.env, warn?: (msg: string) => void): ModuleSpec {
  const v = env[MODULE_REGISTRY_ENV];
  if (!v) return spec;
  const at = v.indexOf("#");
  const base = at < 0 ? v : v.slice(0, at);
  const integrity = at < 0 ? "" : v.slice(at + 1);
  let host: string | undefined;
  try { host = /^https?:\/\/[^/]/.test(base) ? new URL(base).hostname.toLowerCase() : undefined; } catch { /* malformed below */ }
  if (host === undefined || !/^sha512-[A-Za-z0-9+/]+=*$/.test(integrity)) {
    throw new SonbalError("bad_request", `${MODULE_REGISTRY_ENV} (tests only) must be "<http(s) loopback base URL>#sha512-<integrity>"`);
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    warn?.(`${MODULE_REGISTRY_ENV} is ignored: it is for tests only and must name a loopback registry (127.0.0.1, ::1, localhost), not ${host}; the pinned ${spec.name}@${spec.version} is used`);
    return spec;
  }
  return { ...spec, tarball: `${base.replace(/\/+$/, "")}${new URL(spec.tarball).pathname}`, integrity };
}

const MAX_DOWNLOAD = 30 * 1048576;
const MAX_UNPACKED = 200 * 1048576;
const DOWNLOAD_TIMEOUT_MS = 120_000;

function rootDir(core: Core, spec: ModuleSpec): string { return join(core.paths.modules, `${spec.name}@${spec.version}`); }

function verified(root: string, spec: ModuleSpec): boolean {
  try { return readFileSync(join(root, ".ok"), "utf8").trim() === spec.integrity; } catch { return false; }
}

/** installed: verified marker and package present; damaged: something is there but not usable; missing: nothing. */
export function moduleState(core: Core, pinned: ModuleSpec): "installed" | "missing" | "damaged" {
  let spec = pinned;
  try { spec = moduleSource(pinned); } catch { /* a malformed test override: ensureModule reports it */ }
  return stateOf(core, spec);
}

function stateOf(core: Core, spec: ModuleSpec): "installed" | "missing" | "damaged" {
  const root = rootDir(core, spec);
  if (!existsSync(root)) return "missing";
  return verified(root, spec) && existsSync(join(root, "package", "package.json")) ? "installed" : "damaged";
}

const inflight = new Map<string, Promise<string>>();

/** The module's `package` directory, downloading and installing it first when needed. Concurrent calls share one run. */
export function ensureModule(core: Core, pinned: ModuleSpec, o: { fetch?: FetchLike; onProgress?: (msg: string) => void; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  let spec: ModuleSpec;
  try { spec = moduleSource(pinned, process.env, (m) => core.log.warn(m)); } catch (e) { return Promise.reject(e); }
  const baked = (o.env ?? process.env)[MODULES_DIR_ENV];
  if (baked) {
    const prefetched = join(baked, `${spec.name}@${spec.version}`);
    if (verified(prefetched, spec) && existsSync(join(prefetched, "package", "package.json"))) return Promise.resolve(join(prefetched, "package"));
  }
  const root = rootDir(core, spec);
  if (stateOf(core, spec) === "installed") return Promise.resolve(join(root, "package"));
  const pending = inflight.get(root);
  if (pending) return pending;
  const run = install(core, spec, root, o).finally(() => { inflight.delete(root); });
  inflight.set(root, run);
  return run;
}

function fail(spec: ModuleSpec, cause: "unreachable" | "bad_request", why: string): SonbalError {
  return new SonbalError(cause, `could not install the ${spec.name}@${spec.version} module: ${why}`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Removes leftover `<name>@<version>.tmp-*` siblings of interrupted installs (older than 10 minutes). */
function sweepTemp(root: string): void {
  const parent = dirname(root);
  const prefix = `${basename(root)}.tmp-`;
  try {
    for (const n of readdirSync(parent)) {
      if (!n.startsWith(prefix)) continue;
      const p = join(parent, n);
      try { if (Date.now() - statSync(p).mtimeMs > 600_000) rmSync(p, { recursive: true, force: true }); } catch { /* in use or gone */ }
    }
  } catch { /* no modules folder yet */ }
}

/** Renames with backoff over transient Windows errors (antivirus or indexers holding the folder). */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; } catch (e) {
      const code = (e as { code?: string }).code;
      if (i >= 4 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) throw e;
      await sleep(100 * 2 ** i);
    }
  }
}

async function install(core: Core, spec: ModuleSpec, root: string, o: { fetch?: FetchLike; onProgress?: (msg: string) => void }): Promise<string> {
  o.onProgress?.(`preparing the ${spec.label} (${spec.downloadMB} MB to download)`);
  await installTarball(core, spec, root, {
    fetch: o.fetch, what: "module files", error: (kind, why) => fail(spec, kind, why), isInstalled: () => stateOf(core, spec) === "installed",
  });
  return join(root, "package");
}

/** What a tarball install needs to know: the file (checked against `integrity`) and a name for messages. */
export interface TarballSpec { name: string; version: string; tarball: string; integrity: string }
export type TarballError = (kind: "unreachable" | "bad_request", why: string) => SonbalError;

export interface ExtractOptions {
  fetch?: FetchLike;
  /** Which archive paths are written (default: everything under `package/`, where npm tarballs keep their files). */
  keep?: (path: string) => boolean;
  /** Archive paths that get mode 0755 (off Windows): tar entries carry no mode here, so a binary has to be named. */
  executable?: readonly string[];
  /** How a failure is worded and classed (default: a bare SonbalError). */
  error?: TarballError;
  /** What a failed write calls the files ("could not write the <what>"). */
  what?: string;
  maxDownload?: number;
}

export function installHttp(core: Core, fetch?: FetchLike): HttpSender {
  return fetch ? new HttpSender(fetch, { privateGuard: (h) => core.isPrivateHost(h), now: () => core.clock.now(), selfOrigins: () => core.selfOrigins }) : core.http;
}

const defaultError: TarballError = (kind, why) => new SonbalError(kind, why);

/**
 * The one extraction path, for modules and engines alike: downloads `spec.tarball`, checks its sha512 `integrity`,
 * unpacks it into `into` (created) refusing absolute, `..`, drive-letter, stream and trailing-dot paths, and caps the
 * download and the unpacked size. Nothing is written when the integrity or a path is wrong.
 */
export async function extractTarball(core: Core, spec: TarballSpec, into: string, o: ExtractOptions = {}): Promise<void> {
  const error = o.error ?? defaultError;
  const http = installHttp(core, o.fetch);
  let r;
  try {
    r = await http.send(spec.tarball, { method: "GET", headers: {} }, "any", () => true, undefined, { maxBytes: o.maxDownload ?? MAX_DOWNLOAD, timeoutMs: DOWNLOAD_TIMEOUT_MS });
  } catch (e) {
    throw error(e instanceof SonbalError && e.cause === "bad_request" ? "bad_request" : "unreachable", e instanceof Error ? e.message : String(e));
  }
  if (r.status !== 200) throw error("unreachable", `the registry answered HTTP ${r.status}`);
  const bytes = r.bytes;
  const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== spec.integrity) throw error("bad_request", "integrity mismatch (the download is not the pinned version)");
  let tar: Uint8Array;
  try { tar = gunzipSync(bytes); } catch { throw error("bad_request", "the archive is not valid gzip"); }
  if (tar.length > MAX_UNPACKED) throw error("bad_request", "the unpacked archive is too large");
  let entries;
  try { entries = readTar(tar); } catch (e) { throw error("bad_request", e instanceof Error ? e.message : String(e)); }
  const base = resolve(into);
  mkdirSync(base, { recursive: true });
  const keep = o.keep ?? ((p: string) => p.startsWith("package/"));
  for (const en of entries) {
    const p = en.path.replace(/\\/g, "/");
    if (p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.split("/").some((s) => s === ".." || s.includes(":") || /[. ]$/.test(s) && s !== ".")) {
      throw error("bad_request", `the archive has an unsafe path (${en.path})`);
    }
    if (!keep(p)) continue;
    const dest = resolve(base, p);
    if (dest !== base && !dest.startsWith(base + sep)) throw error("bad_request", `the archive has an unsafe path (${en.path})`);
    if (en.type === "dir") { mkdirSync(dest, { recursive: true }); continue; }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, en.data);
    if (process.platform !== "win32" && o.executable?.includes(p)) chmodSync(dest, 0o755);
  }
}

/**
 * Installs a tarball into `dir`: extracted into a sibling temp folder, `finalize` (checks on the extracted files; it
 * returns the marker text, default the integrity) run, `.ok` written last, then the folder renamed into place. A
 * failure leaves nothing behind. `isInstalled` says whether `dir` already holds a good install (another process won
 * the rename); `requirePackageJson` is on unless it is false.
 */
export async function installTarball(
  core: Core, spec: TarballSpec, dir: string,
  o: ExtractOptions & { finalize?: (tmp: string) => string | Promise<string>; isInstalled?: () => boolean; requirePackageJson?: boolean } = {},
): Promise<void> {
  const error = o.error ?? defaultError;
  sweepTemp(dir);
  const tmp = `${dir}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await extractTarball(core, spec, tmp, o);
    if (o.requirePackageJson !== false && !existsSync(join(tmp, "package", "package.json"))) throw error("bad_request", "the archive has no package/package.json");
    const marker = o.finalize ? await o.finalize(tmp) : spec.integrity;
    writeFileSync(join(tmp, ".ok"), marker);   // last: the marker means everything above is in place
    try {
      await renameRetry(tmp, dir);
    } catch (e) {
      // The target exists (another process installed first, or an earlier install left it damaged): keep a good one,
      // replace a damaged one. Two processes repairing the same damaged folder at once can still race here; the loser
      // fails and the next call finds the winner's install.
      if (o.isInstalled?.()) return;
      if (!existsSync(dir)) throw e;
      rmSync(dir, { recursive: true, force: true });
      await renameRetry(tmp, dir);
    }
  } catch (e) {
    if (e instanceof SonbalError) throw e;
    const code = (e as { code?: unknown } | null)?.code;
    throw error("unreachable", `could not write the ${o.what ?? "files"} (${typeof code === "string" ? code : e instanceof Error ? e.message : String(e)})`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Imports a module installed by `ensureModule`: `index.mjs`, else the package's `main`. */
export async function loadModule<T>(dir: string): Promise<T> {
  let file = join(dir, "index.mjs");
  if (!existsSync(file)) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { main?: string };
    file = join(dir, pkg.main ?? "index.js");
  }
  return (await import(pathToFileURL(file).href)) as T;
}

/**
 * Loads a CommonJS package installed by `ensureModule` with `require` (its `main`, else `index.js`). `fresh` first drops
 * every cached file of that folder, so a reinstalled package loads from its new files. An ESM import cannot do that:
 * it keeps a failed import's error (and every file it reached) for the life of the process.
 */
export function requireModule<T>(dir: string, o: { fresh?: boolean } = {}): T {
  const req = createRequire(join(dir, "package.json"));
  if (o.fresh) {
    const norm = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
    // The cache goes by the resolved path: a home behind a link kept the old files.
    const bases = [resolve(dir), realpathSync(dir)].map((p) => norm(p + sep));
    for (const k of Object.keys(req.cache)) if (bases.some((b) => norm(k).startsWith(b))) delete req.cache[k];
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { main?: string };
  return req(`./${pkg.main ?? "index.js"}`) as T;
}
