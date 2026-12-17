// The agent-browser engine (design 12): a pinned native binary installed on first use under
// `<home>/engines/agent-browser/<version>/`, with its tarball checked against a sha512 integrity and the extracted
// binary against a SHA-256, both from engines.json. The binary is hashed again before it is used (cached by size,
// mtime and inode), so a file swapped after the install is never run.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAND } from "../../../brand.js";
import type { Core } from "../../../core/index.js";
import { extractTarball, installHttp, installTarball, LOOPBACK_HOSTS, type TarballError } from "../../../core/modules.js";
import { SonbalError, type FetchLike } from "../../../core/types.js";
import engineFile from "../engines.json" with { type: "json" };

/**
 * Tests only: a loopback registry base URL (`http://127.0.0.1:<port>`). The pinned tarball paths are fetched from it,
 * and the pinned integrity and binary hashes still apply, so it cannot supply any other file. Any other base is
 * ignored with a warning, and the pinned registry applies (whoever sets the daemon's environment could otherwise have
 * their own executable installed).
 */
export const ENGINE_REGISTRY_ENV = `${BRAND.envPrefix}_ENGINE_REGISTRY`;

/**
 * The :browser image bakes the pinned engine into a read-only folder (`<dir>/agent-browser/<version>/`, laid out as the
 * home's `engines/` folder). It is used when its marker and binary hash match the pinned ones; otherwise the engine is
 * installed under the home as before. Only the pinned build can come from it.
 */
export const ENGINES_DIR_ENV = `${BRAND.envPrefix}_ENGINES_DIR`;

const REGISTRY = "https://registry.npmjs.org";

export interface EnginePackage { package: string; tarball: string; integrity: string; downloadMB?: number; bin: string; binSha256: string }
export interface LicenseFile { tarball: string; integrity: string; path: string; /** Pinned versions only. */ sha256?: string }
export interface AgentBrowserManifest {
  version: string; license: string; licenseFile: LicenseFile;
  platforms: Record<string, EnginePackage | { sameAs: string }>;
}

export const ENGINES_MANIFEST = engineFile["agent-browser"] as AgentBrowserManifest;

export interface AgentBrowserBin { bin: string; version: string; pinned: boolean; notice?: string }

const engineFail = (message: string): SonbalError => new SonbalError("engine_failed", message);

// ---- platform ------------------------------------------------------------------------------------------------------

/** Whether this Linux uses musl, by upstream's rule (its scripts/native.js): the process report, else the loader file. */
export function detectMusl(arch: string = process.arch, deps: { sharedObjects?: () => string[]; exists?: (p: string) => boolean } = {}): boolean {
  const objects = deps.sharedObjects ?? ((): string[] => {
    try { return ((process.report?.getReport() as { sharedObjects?: string[] } | undefined)?.sharedObjects) ?? []; } catch { return []; }
  });
  if (objects().some((p) => /(?:^|\/)ld-musl-|libc\.musl-/.test(p))) return true;
  return (deps.exists ?? existsSync)(`/lib/ld-musl-${arch === "arm64" ? "aarch64" : "x86_64"}.so.1`);
}

/** One of the manifest's 8 platform keys. win32-arm64 is a key of its own that points at the x64 package. */
export function enginePlatform(platform: string = process.platform, arch: string = process.arch, o: { musl?: boolean } = {}): string {
  if ((platform === "win32" || platform === "darwin") && (arch === "x64" || arch === "arm64")) return `${platform}-${arch}`;
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) return `linux-${arch}-${(o.musl ?? detectMusl(arch)) ? "musl" : "gnu"}`;
  throw engineFail(`agent-browser has no build for ${platform}-${arch}`);
}

function packageFor(m: AgentBrowserManifest, key: string): EnginePackage {
  let e = m.platforms[key];
  if (e && "sameAs" in e) e = m.platforms[e.sameAs];
  if (!e || "sameAs" in e) throw engineFail(`agent-browser has no build for ${key}`);
  return e;
}

// ---- registry address (tests) ----------------------------------------------------------------------------------------

/** The loopback test registry's base URL, or undefined (unset, or ignored with a warning). Throws on a malformed value. */
export function engineRegistry(env: NodeJS.ProcessEnv = process.env, warn?: (msg: string) => void): string | undefined {
  const v = env[ENGINE_REGISTRY_ENV];
  if (!v) return undefined;
  let host: string | undefined;
  try { host = /^https?:\/\/[^/]/.test(v) ? new URL(v).hostname.toLowerCase() : undefined; } catch { /* malformed below */ }
  if (host === undefined) throw new SonbalError("bad_request", `${ENGINE_REGISTRY_ENV} (tests only) must be an http(s) loopback base URL`);
  if (!LOOPBACK_HOSTS.has(host)) {
    warn?.(`${ENGINE_REGISTRY_ENV} is ignored: it is for tests only and must name a loopback registry (127.0.0.1, ::1, localhost), not ${host}; the pinned registry is used`);
    return undefined;
  }
  return v.replace(/\/+$/, "");
}

// ---- the binary check ------------------------------------------------------------------------------------------------

export const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

const verdicts = new Map<string, string>();   // bin -> the identity of the file last found to match

/**
 * Whether the file at `bin` has SHA-256 `expected`. A match is remembered by the file's size, mtime and inode (on
 * Windows the file id): while all three are unchanged it is not hashed again, and when any changes it is.
 * Returns the identity of the matching file, or undefined (missing, or a different hash).
 */
export function binaryVerdict(bin: string, expected: string, hash: (path: string) => string = sha256File): string | undefined {
  let st;
  try { st = statSync(bin, { bigint: true }); } catch { verdicts.delete(bin); return undefined; }
  const id = `${expected}:${st.size}:${st.mtimeNs}:${st.ino}`;
  if (verdicts.get(bin) === id) return id;
  let sha: string;
  try { sha = hash(bin); } catch { verdicts.delete(bin); return undefined; }
  if (sha !== expected) { verdicts.delete(bin); return undefined; }
  verdicts.set(bin, id);
  return id;
}

// ---- install ---------------------------------------------------------------------------------------------------------

interface Target {
  version: string; pkg: string; tarball: string; integrity: string; bin: string; downloadMB?: number;
  /** The pinned binary hash; unset for `latest`, whose first install records it (trust on first use). */
  binSha256?: string; license: LicenseFile;
}

const enginesDir = (core: Core): string => join(core.paths.home, "engines", "agent-browser");
const dirOf = (core: Core, t: Target): string => join(enginesDir(core), t.version);
const binOf = (core: Core, t: Target): string => join(dirOf(core, t), ...t.bin.split("/"));
const SHA256 = /^[0-9a-f]{64}$/;

function readMarker(dir: string): { integrity: string; binSha: string } | undefined {
  try {
    const [integrity, binSha] = readFileSync(join(dir, ".ok"), "utf8").split("\n").map((l) => l.trim());
    return integrity && binSha && SHA256.test(binSha) ? { integrity, binSha } : undefined;
  } catch { return undefined; }
}

const inflight = new Map<string, Promise<void>>();

export interface EnsureOptions {
  fetch?: FetchLike;
  onProgress?: (msg: string) => void;
  choice?: "pinned" | "latest";
  /** Runs `<bin> --version` and returns what it printed (default: a real spawn). */
  probe?: (bin: string) => Promise<string>;
  /** false: do not run `--version` at all (the hash check still runs). */
  spawnCheck?: boolean;
  /** Tests only: a manifest other than engines.json's (fake tarballs cannot match the pinned hashes). */
  manifest?: AgentBrowserManifest;
  /** Tests only: a hash function that counts or fails. */
  hash?: (path: string) => string;
  platform?: { platform: string; arch: string; musl?: boolean };
  /** The environment ENGINES_DIR is read from (default: the process's). */
  env?: NodeJS.ProcessEnv;
}

function realProbe(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, ["--version"], { env: { ...process.env, AGENT_BROWSER_NO_VERSION_CHECK: "1" }, timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err); else resolve(`${stdout}\n${stderr}`);
    });
  });
}

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A request for registry JSON, through the same sender as the tarballs. */
async function getJson(core: Core, url: string, fetch: FetchLike | undefined): Promise<Record<string, unknown>> {
  let r;
  try {
    r = await installHttp(core, fetch).send(url, { method: "GET", headers: { accept: "application/json" } }, "any", () => true, undefined, { maxBytes: 2 * 1048576, timeoutMs: 30_000 });
  } catch (e) { throw engineFail(`the registry could not be reached (${reasonOf(e)})`); }
  if (r.status !== 200) throw engineFail(`the registry answered HTTP ${r.status} for ${new URL(url).pathname}`);
  try { return JSON.parse(new TextDecoder().decode(r.bytes)) as Record<string, unknown>; } catch { throw engineFail("the registry's answer is not JSON"); }
}

/** The registry's newest version of the platform package, with the registry's own integrity for it. */
async function resolveLatest(core: Core, m: AgentBrowserManifest, key: string, o: EnsureOptions, at: (url: string) => string): Promise<Target> {
  const dist = (j: Record<string, unknown>): { integrity: string; tarball: string } => {
    const d = j.dist as { integrity?: unknown; tarball?: unknown } | undefined;
    if (!d || typeof d.integrity !== "string" || typeof d.tarball !== "string") throw engineFail("the registry's metadata has no dist.integrity");
    return { integrity: d.integrity, tarball: d.tarball };
  };
  const main = await getJson(core, at(`${REGISTRY}/agent-browser/latest`), o.fetch);
  const version = main.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw engineFail("the registry's latest metadata has no version");
  const pinned = packageFor(m, key);
  const pkg = await getJson(core, at(`${REGISTRY}/${pinned.package}/${version}`), o.fetch);
  const p = dist(pkg);
  const lic = dist(main);
  return {
    version, pkg: pinned.package, tarball: p.tarball, integrity: p.integrity, bin: pinned.bin,
    license: { tarball: lic.tarball, integrity: lic.integrity, path: m.licenseFile.path },
  };
}

export async function ensureAgentBrowser(core: Core, o: EnsureOptions = {}): Promise<AgentBrowserBin> {
  const m = o.manifest ?? ENGINES_MANIFEST;
  const key = o.platform ? enginePlatform(o.platform.platform, o.platform.arch, { musl: o.platform.musl }) : enginePlatform();
  const registry = engineRegistry(process.env, (w) => core.log.warn(w));
  // A loopback test registry keeps the path of the pinned address and replaces the origin.
  const at = (url: string): string => (registry ? `${registry}${new URL(url).pathname}` : url);
  const pe = packageFor(m, key);
  const pinned: Target = { version: m.version, pkg: pe.package, tarball: pe.tarball, integrity: pe.integrity, bin: pe.bin, downloadMB: pe.downloadMB, binSha256: pe.binSha256, license: m.licenseFile };

  let notice: string | undefined;
  if (o.choice === "latest") {
    let latestVersion = "latest";
    try {
      const t = await resolveLatest(core, m, key, o, at);
      latestVersion = t.version;
      if (t.version !== pinned.version) {
        const bin = await useTarget(core, t, o, at);
        return { bin, version: t.version, pinned: false, notice: `agent-browser ${t.version} (latest) is in use; it is not a pinned build, so its hash was recorded when it was installed and is checked on every use` };
      }
    } catch (e) {
      notice = `agent-browser ${latestVersion} (latest) did not start (${reasonOf(e)}); the pinned ${pinned.version} is used`;
    }
  }
  const bin = await useTarget(core, pinned, o, at);
  return { bin, version: pinned.version, pinned: true, ...(notice ? { notice } : {}) };
}

/**
 * The pinned agent-browser binary when it is already installed and its hash holds; undefined otherwise. It installs and
 * downloads nothing and never runs the binary (the daemon-start cleanup of orphaned sessions, P26: a PC that never used
 * the engine gets no 20 MB download from it).
 */
export function installedAgentBrowser(core: Core, o: { manifest?: AgentBrowserManifest; platform?: { platform: string; arch: string; musl?: boolean }; hash?: (path: string) => string } = {}): string | undefined {
  try {
    const m = o.manifest ?? ENGINES_MANIFEST;
    const key = o.platform ? enginePlatform(o.platform.platform, o.platform.arch, { musl: o.platform.musl }) : enginePlatform();
    const pe = packageFor(m, key);
    const t: Target = { version: m.version, pkg: pe.package, tarball: pe.tarball, integrity: pe.integrity, bin: pe.bin, binSha256: pe.binSha256, license: m.licenseFile };
    const baked = prefetchedBin(t, { ...(o.hash ? { hash: o.hash } : {}) });
    if (baked) return baked.bin;
    const dir = dirOf(core, t);
    const ok = readMarker(dir);
    if (!ok || ok.integrity !== t.integrity || ok.binSha !== t.binSha256) return undefined;
    const bin = binOf(core, t);
    return binaryVerdict(bin, pe.binSha256, o.hash ?? sha256File) !== undefined ? bin : undefined;
  } catch { return undefined; }
}

/** The pinned binary in the ENGINES_DIR folder when its marker and its hash are the pinned ones; undefined otherwise. */
function prefetchedBin(t: Target, o: EnsureOptions): { bin: string; id: string } | undefined {
  const root = (o.env ?? process.env)[ENGINES_DIR_ENV];
  if (!root || t.binSha256 === undefined) return undefined;   // a `latest` build is never baked in
  const dir = join(root, "agent-browser", t.version);
  const ok = readMarker(dir);
  if (!ok || ok.integrity !== t.integrity || ok.binSha !== t.binSha256) return undefined;
  const bin = join(dir, ...t.bin.split("/"));
  const id = binaryVerdict(bin, t.binSha256, o.hash ?? sha256File);
  return id === undefined ? undefined : { bin, id };
}

/** Installs `t` when needed, checks its binary against its hash, and probes it once per run. Returns the binary's path. */
async function useTarget(core: Core, t: Target, o: EnsureOptions, at: (url: string) => string): Promise<string> {
  const baked = prefetchedBin(t, o);
  if (baked !== undefined) {
    if (o.spawnCheck !== false) await probeOnce(baked.bin, `${t.version}:${baked.id}`, t.version, o.probe ?? realProbe);
    return baked.bin;
  }
  const dir = dirOf(core, t);
  const bin = binOf(core, t);
  const hash = o.hash ?? sha256File;
  /** The hash the binary must have: the pinned one, or the one recorded when this version was installed. */
  const expected = (): string | undefined => t.binSha256 ?? readMarker(dir)?.binSha;
  const inspect = (): "missing" | "bad" | string => {
    if (!existsSync(dir)) return "missing";
    const ok = readMarker(dir);
    const want = expected();
    if (!ok || ok.integrity !== t.integrity || !want || (t.binSha256 !== undefined && ok.binSha !== t.binSha256)) return "bad";
    return binaryVerdict(bin, want, hash) ?? "bad";
  };

  const run = (): Promise<void> => {
    const pending = inflight.get(dir);
    if (pending) return pending;
    const p = (async () => {
      const st = inspect();
      if (st !== "missing" && st !== "bad") return;
      if (st === "bad") rmSync(dir, { recursive: true, force: true });   // swapped, damaged or half-installed: start over once
      await install(core, t, dir, o, at);
    })().finally(() => { inflight.delete(dir); });
    inflight.set(dir, p);
    return p;
  };
  await run();
  const id = inspect();
  if (id === "missing" || id === "bad") throw engineFail("the agent-browser binary does not match the pinned hash");

  if (o.spawnCheck !== false) await probeOnce(bin, `${t.version}:${id}`, t.version, o.probe ?? realProbe);
  return bin;
}

/** Whether `out` contains `version` as a whole version number (not inside "10.44.0" or "0.44.01"). */
function namesVersion(out: string, version: string): boolean {
  for (let at = out.indexOf(version); at >= 0; at = out.indexOf(version, at + 1)) {
    if (!/[\d.]/.test(out[at - 1] ?? " ") && !/[\d.]/.test(out[at + version.length] ?? " ")) return true;
  }
  return false;
}

const probed = new Map<string, string>();   // bin -> the file identity (and version) last probed successfully

async function probeOnce(bin: string, identity: string, version: string, probe: (bin: string) => Promise<string>): Promise<void> {
  if (probed.get(bin) === identity) return;
  let out: string;
  try { out = await probe(bin); } catch (e) { throw engineFail(`agent-browser ${version}: the version check (--version) failed (${reasonOf(e)})`); }
  if (!namesVersion(out, version)) throw engineFail(`agent-browser ${version}: the version check (--version) did not name ${version}`);
  probed.set(bin, identity);
}

async function install(core: Core, t: Target, dir: string, o: EnsureOptions, at: (url: string) => string): Promise<void> {
  o.onProgress?.(`downloading agent-browser ${t.version}${t.downloadMB ? ` (${t.downloadMB} MB)` : ""}`);
  const error: TarballError = (_kind, why) => engineFail(`could not install agent-browser ${t.version}: ${why}`);
  const hash = o.hash ?? sha256File;
  await installTarball(core, { name: t.pkg, version: t.version, tarball: at(t.tarball), integrity: t.integrity }, dir, {
    fetch: o.fetch, error, keep: (p) => p === t.bin, executable: [t.bin], requirePackageJson: false,
    isInstalled: () => {
      const want = t.binSha256 ?? readMarker(dir)?.binSha;
      return want !== undefined && readMarker(dir)?.integrity === t.integrity && binaryVerdict(join(dir, ...t.bin.split("/")), want, hash) !== undefined;
    },
    finalize: async (tmp) => {
      const file = join(tmp, ...t.bin.split("/"));
      if (!existsSync(file)) throw error("bad_request", `the archive has no ${t.bin}`);
      const sha = hash(file);
      if (t.binSha256 !== undefined && sha !== t.binSha256) throw error("bad_request", "the agent-browser binary does not match the pinned hash (the download is not the pinned build)");
      await installLicense(core, t.license, tmp, o, at, error);
      return `${t.integrity}\n${sha}`;
    },
  });
}

/** The LICENSE of the main package (no platform tarball has one), checked against its SHA-256 when pinned. */
async function installLicense(core: Core, lic: LicenseFile, tmp: string, o: EnsureOptions, at: (url: string) => string, error: TarballError): Promise<void> {
  const scratch = join(tmp, ".license");
  await extractTarball(core, { name: "agent-browser", version: "license", tarball: at(lic.tarball), integrity: lic.integrity }, scratch, { fetch: o.fetch, keep: (p) => p === lic.path, error });
  const file = join(scratch, ...lic.path.split("/"));
  if (!existsSync(file)) throw error("bad_request", `the main package has no ${lic.path}`);
  const text = readFileSync(file);
  if (lic.sha256 !== undefined && createHash("sha256").update(text).digest("hex") !== lic.sha256) {
    throw error("bad_request", "the LICENSE does not match its pinned SHA-256");
  }
  writeFileSync(join(tmp, "LICENSE"), text);
  rmSync(scratch, { recursive: true, force: true });
}
