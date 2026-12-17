import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.js";
import { ensureModule, MODULE_REGISTRY_ENV, MODULES_DIR_ENV, PLAYWRIGHT_CORE } from "../../../src/core/modules.js";
import type { FetchLike } from "../../../src/core/types.js";
import {
  binaryVerdict, detectMusl, ENGINE_REGISTRY_ENV, ENGINES_DIR_ENV, engineRegistry, ENGINES_MANIFEST, enginePlatform, ensureAgentBrowser, sha256File,
  type AgentBrowserManifest,
} from "../../../src/web/control/engines/fetch.js";
import engineFile from "../../../src/web/control/engines.json" with { type: "json" };
import { tmpDir } from "../../helpers/tmp-dir.js";
import { testCore } from "../../helpers/test-core.js";

// ---- fake tarballs and a fake registry -----------------------------------------------------------------------------

function entry(name: string, data: Uint8Array | string): Uint8Array {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const h = new Uint8Array(512);
  h.set(new TextEncoder().encode(name).subarray(0, 100), 0);
  h.set(new TextEncoder().encode("0000755\0"), 100);
  h.set(new TextEncoder().encode(bytes.length.toString(8).padStart(11, "0") + "\0"), 124);
  h[156] = "0".charCodeAt(0);
  const out = new Uint8Array(512 + Math.ceil(bytes.length / 512) * 512);
  out.set(h); out.set(bytes, 512);
  return out;
}
function tgz(files: Record<string, string>): Uint8Array {
  const parts = Object.entries(files).map(([n, d]) => entry(n, d));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + 1024);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return gzipSync(out);
}
const sri = (b: Uint8Array): string => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const sha = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");

const REG = "https://registry.npmjs.org";
const BIN = "package/bin/agent-browser.exe";
const LICENSE_TEXT = "Apache License fake text\n";

interface Fake { manifest: AgentBrowserManifest; files: Map<string, Uint8Array | string>; requests: string[]; fetch: FetchLike }

/** A manifest for win32-x64 only, with tarballs whose hashes it carries, and a fetch that serves them by address. */
function fake(binText = "BINARY-v1", version = "0.44.0"): Fake {
  const platform = tgz({ [BIN]: binText, "package/package.json": "{}" });
  const main = tgz({ "package/LICENSE": LICENSE_TEXT, "package/package.json": "{}" });
  const pkgUrl = `${REG}/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-${version}.tgz`;
  const mainUrl = `${REG}/agent-browser/-/agent-browser-${version}.tgz`;
  const manifest: AgentBrowserManifest = {
    version, license: "Apache-2.0",
    licenseFile: { tarball: mainUrl, integrity: sri(main), path: "package/LICENSE", sha256: sha(LICENSE_TEXT) },
    platforms: {
      "win32-x64": { package: "@agent-browser/cli-win32-x64-msvc", tarball: pkgUrl, integrity: sri(platform), downloadMB: 9, bin: BIN, binSha256: sha(binText) },
      "win32-arm64": { sameAs: "win32-x64" },
    },
  };
  const files = new Map<string, Uint8Array | string>([[new URL(pkgUrl).pathname, platform], [new URL(mainUrl).pathname, main]]);
  const requests: string[] = [];
  const f: FetchLike = async (url) => {
    requests.push(url);
    const body = files.get(new URL(url).pathname);
    const bytes = body === undefined ? new Uint8Array(0) : typeof body === "string" ? new TextEncoder().encode(body) : body;
    return {
      status: body === undefined ? 404 : 200,
      headers: { get: () => null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    };
  };
  return { manifest, files, requests, fetch: f };
}

/** The registry's metadata and tarballs for a newer version 0.45.0 (the "latest" dist-tag). */
function addLatest(fk: Fake, binText: string): { version: string; binSha: string } {
  const version = "0.45.0";
  const platform = tgz({ [BIN]: binText });
  const main = tgz({ "package/LICENSE": "newer license\n" });
  fk.files.set(`/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-${version}.tgz`, platform);
  fk.files.set(`/agent-browser/-/agent-browser-${version}.tgz`, main);
  fk.files.set("/agent-browser/latest", JSON.stringify({ version, dist: { integrity: sri(main), tarball: `${REG}/agent-browser/-/agent-browser-${version}.tgz` } }));
  fk.files.set(`/@agent-browser/cli-win32-x64-msvc/${version}`, JSON.stringify({ version, dist: { integrity: sri(platform), tarball: `${REG}/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-${version}.tgz` } }));
  return { version, binSha: sha(binText) };
}

const win = { platform: "win32", arch: "x64" };
const publicLookup = async (): Promise<Array<{ address: string; family: number }>> => [{ address: "93.184.216.34", family: 4 }];
const core = () => testCore({ fetch: async () => { throw new Error("unused"); }, lookup: publicLookup });

/** A probe that records what the file contained when it was spawned. */
function recorder(version = "0.44.0"): { calls: Array<{ bin: string; sha: string }>; probe: (bin: string) => Promise<string> } {
  const calls: Array<{ bin: string; sha: string }> = [];
  return { calls, probe: async (bin) => { calls.push({ bin, sha: sha256File(bin) }); return `agent-browser ${version}\n`; } };
}

const envBefore = process.env[ENGINE_REGISTRY_ENV];
afterEach(() => {
  if (envBefore === undefined) delete process.env[ENGINE_REGISTRY_ENV]; else process.env[ENGINE_REGISTRY_ENV] = envBefore;
});

const dirOf = (c: { paths: { home: string } }, v = "0.44.0"): string => join(c.paths.home, "engines", "agent-browser", v);

// ---- tests ---------------------------------------------------------------------------------------------------------

describe("ensureAgentBrowser: install", () => {
  it("installs the pinned platform tarball and marks it with both hashes", async () => {
    const c = await core();
    const fk = fake();
    const msgs: string[] = [];
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe, onProgress: (m) => msgs.push(m) });
    expect(r).toMatchObject({ version: "0.44.0", pinned: true });
    expect(r.notice).toBeUndefined();
    expect(r.bin).toBe(join(dirOf(c), "package", "bin", "agent-browser.exe"));
    expect(existsSync(r.bin)).toBe(true);
    const pe = fk.manifest.platforms["win32-x64"] as { integrity: string; binSha256: string };
    expect(readFileSync(join(dirOf(c), ".ok"), "utf8")).toBe(`${pe.integrity}\n${pe.binSha256}`);
    expect(msgs).toEqual(["downloading agent-browser 0.44.0 (9 MB)"]);
    await c.close();
  });

  it("a tarball integrity mismatch is never used", async () => {
    const c = await core();
    const fk = fake();
    fk.files.set(new URL((fk.manifest.platforms["win32-x64"] as { tarball: string }).tarball).pathname, tgz({ [BIN]: "OTHER" }));
    const e = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe }).catch((x) => x);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e.message).toContain("integrity mismatch (the download is not the pinned version)");
    expect(existsSync(dirOf(c))).toBe(false);
    await c.close();
  });

  it("an extracted binary whose SHA-256 differs is never used", async () => {
    const c = await core();
    const fk = fake();
    (fk.manifest.platforms["win32-x64"] as { binSha256: string }).binSha256 = sha("something else");
    const rec = recorder();
    const e = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: rec.probe }).catch((x) => x);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e.message).toContain("the agent-browser binary does not match the pinned hash");
    expect(existsSync(dirOf(c))).toBe(false);
    expect(rec.calls).toEqual([]);
    await c.close();
  });

  it("the LICENSE comes from the main tarball, is checked against its SHA-256, and sits next to the binary", async () => {
    const c = await core();
    const fk = fake();
    await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe });
    expect(readFileSync(join(dirOf(c), "LICENSE"), "utf8")).toBe(LICENSE_TEXT);
    expect(readdirSync(dirOf(c)).sort()).toEqual([".ok", "LICENSE", "package"]);

    const c2 = await core();
    const bad = fake();
    (bad.manifest.licenseFile as { sha256: string }).sha256 = sha("not it");
    const e = await ensureAgentBrowser(c2, { fetch: bad.fetch, manifest: bad.manifest, platform: win, probe: recorder().probe }).catch((x) => x);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e.message).toContain("LICENSE does not match its pinned SHA-256");
    expect(existsSync(dirOf(c2))).toBe(false);
    await c.close(); await c2.close();
  });

  it("two callers share one install", async () => {
    const c = await core();
    const fk = fake();
    const opts = { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe };
    const [a, b] = await Promise.all([ensureAgentBrowser(c, opts), ensureAgentBrowser(c, opts)]);
    expect(a.bin).toBe(b.bin);
    expect(fk.requests.filter((u) => u.includes("cli-win32-x64-msvc"))).toHaveLength(1);
    await c.close();
  });

  it("a missing binary under a valid .ok is installed once again", async () => {
    const c = await core();
    const fk = fake();
    const opts = { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe };
    const r = await ensureAgentBrowser(c, opts);
    (await import("node:fs")).rmSync(r.bin);
    expect(existsSync(join(dirOf(c), ".ok"))).toBe(true);
    await ensureAgentBrowser(c, opts);
    expect(existsSync(r.bin)).toBe(true);
    expect(fk.requests.filter((u) => u.includes("cli-win32-x64-msvc"))).toHaveLength(2);
    await c.close();
  });
});

describe("ensureAgentBrowser: the binary is checked before every use", () => {
  it("a binary swapped after install is never spawned; a second mismatch is engine_failed", async () => {
    const c = await core();
    const fk = fake();
    const rec = recorder();
    const opts = { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: rec.probe };
    const r = await ensureAgentBrowser(c, opts);
    expect(rec.calls).toHaveLength(1);
    const pinnedSha = (fk.manifest.platforms["win32-x64"] as { binSha256: string }).binSha256;

    writeFileSync(r.bin, "EVIL");   // swapped after install
    const again = await ensureAgentBrowser(c, opts);
    expect(again.bin).toBe(r.bin);
    expect(fk.requests.filter((u) => u.includes("cli-win32-x64-msvc"))).toHaveLength(2);   // one reinstall
    expect(rec.calls.every((x) => x.sha === pinnedSha)).toBe(true);   // nothing that was not the pinned binary ran

    // the reinstalled file hashes differently again: engine_failed, and still nothing unchecked is run
    (fk.manifest.platforms["win32-x64"] as { binSha256: string }).binSha256 = sha("swapped again");
    const callsBefore = rec.calls.length;
    const e = await ensureAgentBrowser(c, opts).catch((x) => x);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e.message).toContain("the agent-browser binary does not match the pinned hash");
    expect(rec.calls).toHaveLength(callsBefore);
    await c.close();
  });

  it("the cached verdict hashes again after the mtime changes; it does not with nothing changed", () => {
    const dir = tmpDir("engine-verdict-");
    const bin = join(dir, "bin");
    writeFileSync(bin, "x");
    let hashes = 0;
    const hash = (p: string): string => { hashes++; return sha256File(p); };
    const want = sha("x");
    expect(binaryVerdict(bin, want, hash)).toBeDefined();
    expect(binaryVerdict(bin, want, hash)).toBeDefined();
    expect(hashes).toBe(1);
    const t = new Date(Date.now() + 60_000);
    utimesSync(bin, t, t);
    expect(binaryVerdict(bin, want, hash)).toBeDefined();
    expect(hashes).toBe(2);
    writeFileSync(bin, "y");
    expect(binaryVerdict(bin, want, hash)).toBeUndefined();
    expect(binaryVerdict(join(dir, "missing"), want, hash)).toBeUndefined();
  });

  it("the probe must name the version exactly, not as part of another number", async () => {
    for (const out of ["agent-browser 10.44.0", "agent-browser 0.44.01", "agent-browser 0.44.0.1"]) {
      const c = await core();
      const fk = fake();
      const e = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: async () => out }).catch((x) => x);
      expect(e, out).toMatchObject({ cause: "engine_failed" });
      await c.close();
    }
    const c = await core();
    const fk = fake();
    await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: async () => "agent-browser 0.44.0 " });
    await c.close();
  });

  it("the probe must name the version", async () => {
    const c = await core();
    const fk = fake();
    const e = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: async () => "agent-browser 9.9.9" }).catch((x) => x);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e.message).toContain("version check (--version) did not name 0.44.0");
    await c.close();
  });
});

describe("ensureAgentBrowser: latest", () => {
  it("resolves from the registry metadata and keeps its first hash", async () => {
    const c = await core();
    const fk = fake();
    const l = addLatest(fk, "BINARY-v2");
    const rec = recorder("0.45.0");
    const opts = { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: rec.probe, choice: "latest" as const };
    const r = await ensureAgentBrowser(c, opts);
    expect(r).toMatchObject({ version: "0.45.0", pinned: false });
    expect(r.notice).toMatch(/hash was recorded when it was installed/);
    const platformTgz = fk.files.get("/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-0.45.0.tgz") as Uint8Array;
    expect(readFileSync(join(dirOf(c, "0.45.0"), ".ok"), "utf8")).toBe(`${sri(platformTgz)}\n${l.binSha}`);

    // every later use is checked against that recorded hash
    writeFileSync(r.bin, "EVIL");
    await ensureAgentBrowser(c, opts);
    expect(rec.calls.every((x) => x.sha === l.binSha)).toBe(true);
    expect(readFileSync(r.bin, "utf8")).toBe("BINARY-v2");
    await c.close();
  });

  it("a latest that fails to start falls back to the pinned one, with the notice", async () => {
    const c = await core();
    const fk = fake();
    addLatest(fk, "BINARY-v2");
    const probe = async (bin: string): Promise<string> => { if (readFileSync(bin, "utf8") === "BINARY-v2") throw new Error("boom"); return "agent-browser 0.44.0"; };
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe, choice: "latest" });
    expect(r).toMatchObject({ version: "0.44.0", pinned: true });
    expect(r.notice).toBe("agent-browser 0.45.0 (latest) did not start (agent-browser 0.45.0: the version check (--version) failed (boom)); the pinned 0.44.0 is used");
    await c.close();
  });

  it("an unreachable registry falls back to the pinned one too", async () => {
    const c = await core();
    const fk = fake();   // no latest metadata: 404
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe, choice: "latest" });
    expect(r).toMatchObject({ version: "0.44.0", pinned: true });
    expect(r.notice).toContain("the pinned 0.44.0 is used");
    await c.close();
  });
});

describe("platforms", () => {
  it("an unknown platform fails engine_failed naming it", () => {
    expect(() => enginePlatform("freebsd", "x64")).toThrowError(/agent-browser has no build for freebsd-x64/);
    expect(() => enginePlatform("win32", "ia32")).toThrowError(/agent-browser has no build for win32-ia32/);
    try { enginePlatform("sunos", "x64"); } catch (e) { expect(e).toMatchObject({ cause: "engine_failed" }); }
  });

  it("the keys follow upstream's", () => {
    expect(enginePlatform("win32", "x64")).toBe("win32-x64");
    expect(enginePlatform("darwin", "arm64")).toBe("darwin-arm64");
    expect(enginePlatform("linux", "x64", { musl: false })).toBe("linux-x64-gnu");
    expect(enginePlatform("linux", "arm64", { musl: true })).toBe("linux-arm64-musl");
  });

  it("win32-arm64 installs the x64 package", async () => {
    const c = await core();
    const fk = fake();
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: { platform: "win32", arch: "arm64" }, probe: recorder().probe });
    expect(r.pinned).toBe(true);
    expect(fk.requests.some((u) => u.includes("cli-win32-x64-msvc"))).toBe(true);
    await c.close();
  });

  it("a musl Linux picks the musl package and glibc the gnu one", async () => {
    const asked: string[] = [];
    const notFound = fake().fetch;
    const spy: FetchLike = (u, i) => { asked.push(u); return notFound(u, i); };
    for (const [musl, want] of [[true, "cli-linux-x64-musl"], [false, "cli-linux-x64-gnu"]] as const) {
      asked.length = 0;
      const c = await core();
      await ensureAgentBrowser(c, { fetch: spy, platform: { platform: "linux", arch: "x64", musl }, probe: recorder().probe }).catch(() => undefined);
      expect(asked[0], String(musl)).toContain(want);
      await c.close();
    }
  });

  it("musl is detected by upstream's rule: the process report's objects, else the loader file", () => {
    expect(detectMusl("x64", { sharedObjects: () => ["/lib/ld-musl-x86_64.so.1"], exists: () => false })).toBe(true);
    expect(detectMusl("x64", { sharedObjects: () => ["/usr/lib/libc.musl-x86_64.so.1"], exists: () => false })).toBe(true);
    expect(detectMusl("x64", { sharedObjects: () => ["/lib/x86_64-linux-gnu/libc.so.6"], exists: () => false })).toBe(false);
    const seen: string[] = [];
    expect(detectMusl("arm64", { sharedObjects: () => [], exists: (p) => { seen.push(p); return true; } })).toBe(true);
    expect(seen).toEqual(["/lib/ld-musl-aarch64.so.1"]);
  });
});

describe("engines.json", () => {
  it("has the 8 platform keys, each with integrity and binSha256 (or sameAs)", () => {
    const keys = ["win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64", "linux-x64-gnu", "linux-arm64-gnu", "linux-x64-musl", "linux-arm64-musl"];
    expect(Object.keys(ENGINES_MANIFEST.platforms)).toEqual(keys);
    for (const k of keys) {
      const p = ENGINES_MANIFEST.platforms[k]!;
      if ("sameAs" in p) { expect(k).toBe("win32-arm64"); expect(p.sameAs).toBe("win32-x64"); continue; }
      expect(p.integrity, k).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
      expect(p.binSha256, k).toMatch(/^[0-9a-f]{64}$/);
      expect(p.tarball, k).toBe(`https://registry.npmjs.org/${p.package}/-/${p.package.split("/")[1]}-0.45.1.tgz`);
      expect(p.bin, k).toBe(k.startsWith("win32") ? "package/bin/agent-browser.exe" : "package/bin/agent-browser");
    }
    expect(ENGINES_MANIFEST).toMatchObject({ version: "0.45.1", license: "Apache-2.0", licenseFile: { path: "package/LICENSE", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  });

  it("ensureModule(PLAYWRIGHT_CORE) installs engines.json's tarball; the label and sizes are unchanged", async () => {
    const pw = engineFile["playwright-core"];
    const body = tgz({ "package/package.json": '{"name":"playwright-core"}' });
    const asked: string[] = [];
    const f: FetchLike = async (url) => {
      asked.push(url);
      return { status: 200, headers: { get: () => null }, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer };
    };
    // Without a test registry the pinned integrity from engines.json applies: a different file is refused.
    const c = await core();
    const e = await ensureModule(c, PLAYWRIGHT_CORE, { fetch: f }).catch((x) => x);
    expect(asked).toEqual([pw.tarball]);
    expect(e.message).toContain("integrity mismatch");
    // With a loopback test registry that vouches for the fake file, it installs from engines.json's tarball path.
    const prev = process.env[MODULE_REGISTRY_ENV];
    process.env[MODULE_REGISTRY_ENV] = `http://127.0.0.1:1#${sri(body)}`;
    try {
      asked.length = 0;
      const msgs: string[] = [];
      const dir = await ensureModule(c, PLAYWRIGHT_CORE, { fetch: f, onProgress: (m) => msgs.push(m) });
      expect(asked).toEqual([`http://127.0.0.1:1${new URL(pw.tarball).pathname}`]);
      expect(dir).toBe(join(c.paths.modules, `playwright-core@${pw.version}`, "package"));
      expect(msgs).toEqual(["preparing the browser module (3 MB to download)"]);
      expect(PLAYWRIGHT_CORE).toMatchObject({ label: "browser module", sizeMB: 14, downloadMB: 3 });
    } finally {
      if (prev === undefined) delete process.env[MODULE_REGISTRY_ENV]; else process.env[MODULE_REGISTRY_ENV] = prev;
    }
    await c.close();
  });
});

describe("the engine registry env", () => {
  it("is ignored unless it is loopback, with the warning", () => {
    const warns: string[] = [];
    expect(engineRegistry({ [ENGINE_REGISTRY_ENV]: "https://evil.example.test" }, (w) => warns.push(w))).toBeUndefined();
    expect(warns[0]).toContain("is ignored");
    expect(engineRegistry({ [ENGINE_REGISTRY_ENV]: "http://127.0.0.1:4873/" })).toBe("http://127.0.0.1:4873");
    expect(engineRegistry({ [ENGINE_REGISTRY_ENV]: "http://localhost:1" })).toBe("http://localhost:1");
    expect(engineRegistry({})).toBeUndefined();
    expect(() => engineRegistry({ [ENGINE_REGISTRY_ENV]: "not a url" })).toThrowError(/loopback base URL/);
  });

  it("a loopback registry serves the pinned paths, and the pinned hashes still apply", async () => {
    process.env[ENGINE_REGISTRY_ENV] = "http://127.0.0.1:4873";
    const c = await core();
    const fk = fake();
    await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe });
    expect(fk.requests.length).toBeGreaterThan(0);
    expect(fk.requests.every((u) => u.startsWith("http://127.0.0.1:4873/"))).toBe(true);
    await c.close();
  });
});

describe("config", () => {
  it("browser.engines.agent_browser defaults to pinned, accepts latest, and rejects anything else", () => {
    const store = (text: string): ConfigStore => {
      const f = join(tmpDir("engine-cfg-"), "config.yaml");
      writeFileSync(f, text);
      return new ConfigStore(f);
    };
    expect(store("").get().browser.engines).toEqual({ agent_browser: "pinned" });
    expect(store("browser:\n  engines:\n    agent_browser: latest\n").get().browser.engines.agent_browser).toBe("latest");
    expect(store("browser:\n  engines:\n    agent_browser: newest\n").errors()[0]).toMatchObject({ line: 3 });
  });
});

describe("prefetched engines and modules (B5 Task 6: the :browser image bakes them in)", () => {
  /** A prefetched folder as scripts/engines-fetch.mjs --out makes it: <root>/engines/agent-browser/<version>/ with the marker. */
  function prefetch(fk: Fake, binText = "BINARY-v1"): { root: string; env: NodeJS.ProcessEnv } {
    const root = tmpDir("engines-pre-");
    const pe = fk.manifest.platforms["win32-x64"] as { integrity: string; binSha256: string };
    const dir = join(root, "engines", "agent-browser", "0.44.0", "package", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent-browser.exe"), binText);
    writeFileSync(join(root, "engines", "agent-browser", "0.44.0", ".ok"), `${pe.integrity}\n${pe.binSha256}`);
    return { root, env: { [ENGINES_DIR_ENV]: join(root, "engines") } };
  }

  it("engines are taken from ENGINES_DIR when its hash matches, else fetched to home", async () => {
    const c = await core();
    const fk = fake();
    const ok = prefetch(fk);
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe, env: ok.env });
    expect(r.bin).toBe(join(ok.root, "engines", "agent-browser", "0.44.0", "package", "bin", "agent-browser.exe"));
    expect(fk.requests).toEqual([]);   // nothing downloaded
    expect(existsSync(dirOf(c))).toBe(false);

    const bad = prefetch(fk, "SWAPPED");   // the binary no longer has the pinned hash
    const r2 = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe, env: bad.env });
    expect(r2.bin).toBe(join(dirOf(c), "package", "bin", "agent-browser.exe"));
    expect(fk.requests.length).toBeGreaterThan(0);
    await c.close();
  });

  it("a folder named by ENGINES_DIR that holds nothing falls through to home", async () => {
    const c = await core();
    const fk = fake();
    const r = await ensureAgentBrowser(c, { fetch: fk.fetch, manifest: fk.manifest, platform: win, probe: recorder().probe, env: { [ENGINES_DIR_ENV]: tmpDir("engines-empty-") } });
    expect(r.bin).toBe(join(dirOf(c), "package", "bin", "agent-browser.exe"));
    await c.close();
  });

  it("a module is taken from MODULES_DIR when its marker matches the pinned integrity, else installed to home", async () => {
    const c = await core();
    const root = tmpDir("modules-pre-");
    const pkg = join(root, `${PLAYWRIGHT_CORE.name}@${PLAYWRIGHT_CORE.version}`);
    mkdirSync(join(pkg, "package"), { recursive: true });
    writeFileSync(join(pkg, "package", "package.json"), "{}");
    writeFileSync(join(pkg, ".ok"), PLAYWRIGHT_CORE.integrity);
    const dir = await ensureModule(c, PLAYWRIGHT_CORE, { fetch: async () => { throw new Error("no network"); }, env: { [MODULES_DIR_ENV]: root } });
    expect(dir).toBe(join(pkg, "package"));

    writeFileSync(join(pkg, ".ok"), "sha512-not-it");
    const e = await ensureModule(c, PLAYWRIGHT_CORE, { fetch: async () => { throw new Error("no network"); }, env: { [MODULES_DIR_ENV]: root } }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);   // fell through to home and tried to download
    await c.close();
  });
});
