import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { globalFetch } from "../../src/core/http.js";
import { ensureModule, loadModule, MODULE_REGISTRY_ENV, moduleSource, moduleState, requireModule, type ModuleSpec } from "../../src/core/modules.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { testCore } from "../helpers/test-core.js";

function header(name: string, size: number, type: string): Uint8Array {
  const h = new Uint8Array(512);
  h.set(new TextEncoder().encode(name).subarray(0, 100), 0);
  h.set(new TextEncoder().encode("0000644\0"), 100);
  h.set(new TextEncoder().encode(size.toString(8).padStart(11, "0") + "\0"), 124);
  h[156] = type.charCodeAt(0);
  return h;
}
function entry(name: string, text: string, type = "0"): Uint8Array {
  const data = new TextEncoder().encode(text);
  const pad = new Uint8Array(Math.ceil(data.length / 512) * 512);
  pad.set(data);
  const out = new Uint8Array(512 + pad.length);
  out.set(header(name, data.length, type)); out.set(pad, 512);
  return out;
}
function tar(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + 1024);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const sha = (b: Uint8Array): string => `sha512-${createHash("sha512").update(b).digest("base64")}`;

let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
});

async function serve(body: Uint8Array): Promise<{ url: string; hits: () => number }> {
  let n = 0;
  server = createServer((_q, res) => { n++; setTimeout(() => { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(body); }, 20); });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/m.tgz`, hits: () => n };
}
const goodTgz = gzipSync(tar([
  entry("package/package.json", '{"name":"fake","main":"lib/main.mjs"}'),
  entry("package/lib/main.mjs", "export const answer = 42;\n"),
  entry("package/ignored.txt", "x"),
]));
const spec = (url: string, integrity: string): ModuleSpec => ({ name: "fake", version: "1.0.0", tarball: url, integrity, label: "browser module", sizeMB: 14, downloadMB: 3 });

describe("ensureModule", () => {
  it("installs, returns the dir, loads it, and a second call does not fetch", async () => {
    const s = await serve(goodTgz);
    const core = await testCore({ fetch: globalFetch });
    const sp = spec(s.url, sha(goodTgz));
    expect(moduleState(core, sp)).toBe("missing");
    const msgs: string[] = [];
    const dir = await ensureModule(core, sp, { onProgress: (m) => msgs.push(m) });
    expect(dir).toBe(join(core.paths.modules, "fake@1.0.0", "package"));
    expect(msgs).toEqual(["preparing the browser module (3 MB to download)"]);
    expect(moduleState(core, sp)).toBe("installed");
    expect(readFileSync(join(dir, "lib", "main.mjs"), "utf8")).toContain("42");
    expect((await loadModule<{ answer: number }>(dir)).answer).toBe(42);
    expect(await ensureModule(core, sp)).toBe(dir);
    expect(s.hits()).toBe(1);
    expect(readdirSync(core.paths.modules)).toEqual(["fake@1.0.0"]);
    await core.close();
  });

  it("a wrong integrity is bad_request and leaves nothing installed", async () => {
    const s = await serve(goodTgz);
    const core = await testCore({ fetch: globalFetch });
    const e = await ensureModule(core, spec(s.url, sha(new Uint8Array([1])))).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(e.message).toContain("integrity mismatch");
    expect(e.message).toContain("fake@1.0.0");
    expect(existsSync(core.paths.modules) ? readdirSync(core.paths.modules) : []).toEqual([]);
    await core.close();
  });

  it("refuses a ../ entry and leaves nothing behind", async () => {
    const evil = gzipSync(tar([entry("package/package.json", "{}"), entry("package/../../evil.txt", "x")]));
    const s = await serve(evil);
    const core = await testCore({ fetch: globalFetch });
    const e = await ensureModule(core, spec(s.url, sha(evil))).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(e.message).toContain("unsafe path");
    expect(existsSync(join(core.paths.home, "evil.txt"))).toBe(false);
    expect(existsSync(core.paths.modules) ? readdirSync(core.paths.modules) : []).toEqual([]);
    await core.close();
  });

  it.each([["absolute", "/abs/evil.txt"], ["drive letter", "C:\\x"], ["backslash traversal", "package\\..\\..\\x"], ["alternate stream", "package/a:b"], ["trailing dot", "package/a."]])(
    "refuses an unsafe path (%s) and leaves nothing behind",
    async (_n, path) => {
      const evil = gzipSync(tar([entry("package/package.json", "{}"), entry(path, "x")]));
      const s = await serve(evil);
      const core = await testCore({ fetch: globalFetch });
      const e = await ensureModule(core, spec(s.url, sha(evil))).catch((x) => x);
      expect(e).toMatchObject({ cause: "bad_request" });
      expect(e.message).toContain("unsafe path");
      expect(existsSync(core.paths.modules) ? readdirSync(core.paths.modules) : []).toEqual([]);
      await core.close();
    },
  );

  it("repairs a damaged install that still has a valid .ok", async () => {
    const s = await serve(goodTgz);
    const core = await testCore({ fetch: globalFetch });
    const sp = spec(s.url, sha(goodTgz));
    const root = join(core.paths.modules, "fake@1.0.0");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, ".ok"), sp.integrity);
    expect(moduleState(core, sp)).toBe("damaged");
    const dir = await ensureModule(core, sp);
    expect(moduleState(core, sp)).toBe("installed");
    expect((await loadModule<{ answer: number }>(dir)).answer).toBe(42);
    expect(readdirSync(core.paths.modules)).toEqual(["fake@1.0.0"]);
    await core.close();
  });

  it("concurrent calls fetch once", async () => {
    const s = await serve(goodTgz);
    const core = await testCore({ fetch: globalFetch });
    const sp = spec(s.url, sha(goodTgz));
    const [a, b, c] = await Promise.all([ensureModule(core, sp), ensureModule(core, sp), ensureModule(core, sp)]);
    expect(a).toBe(b); expect(b).toBe(c);
    expect(s.hits()).toBe(1);
    await core.close();
  });

  it("reads GNU long names and pax path records", async () => {
    const long = "package/" + "d".repeat(60) + "/" + "f".repeat(60) + ".txt";
    const long2 = "package/" + "p".repeat(120) + ".txt";
    let paxLen = 0;
    for (let n = 0; n < 5; n++) paxLen = new TextEncoder().encode(`${paxLen} path=${long2}
`).length;   // length includes its own digits
    const rec = `${paxLen} path=${long2}
`;
    const tgz = gzipSync(tar([
      entry("package/package.json", "{}"),
      entry("././@LongLink", long + "\0", "L"), entry("package/trunc", "gnu"),
      entry("PaxHeader/x", rec, "x"), entry("package/trunc2", "pax"),
    ]));
    const s = await serve(tgz);
    const core = await testCore({ fetch: globalFetch });
    const dir = await ensureModule(core, spec(s.url, sha(tgz)));
    expect(readFileSync(join(dir, "..", long), "utf8")).toBe("gnu");
    expect(readFileSync(join(dir, "..", long2), "utf8")).toBe("pax");
    await core.close();
  });

  it("a missing registry is unreachable and names the module", async () => {
    const core = await testCore({ fetch: globalFetch });
    const e = await ensureModule(core, spec("http://127.0.0.1:1/m.tgz", sha(goodTgz))).catch((x) => x);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect(e.message).toContain("fake@1.0.0");
    await core.close();
  });
});

describe("the test-only registry override (MODULE_REGISTRY_ENV)", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const pinned = spec("https://registry.npmjs.org/fake/-/fake-1.0.0.tgz", sha(new Uint8Array([9])));

  it("without it the pinned tarball and integrity apply; with it, that registry and that integrity", () => {
    expect(moduleSource(pinned, {})).toEqual(pinned);
    expect(moduleSource(pinned, { [MODULE_REGISTRY_ENV]: `http://127.0.0.1:5/reg/#${sha(goodTgz)}` }))
      .toEqual({ ...pinned, tarball: "http://127.0.0.1:5/reg/fake/-/fake-1.0.0.tgz", integrity: sha(goodTgz) });
  });

  it.each([["no integrity", "http://127.0.0.1:5"], ["not sha512", "http://127.0.0.1:5#md5-x"], ["not http", "file:///x#sha512-x"]])(
    "a malformed value (%s) is bad_request naming the variable",
    (_n, v) => {
      expect(() => moduleSource(pinned, { [MODULE_REGISTRY_ENV]: v })).toThrow(expect.objectContaining({ cause: "bad_request", message: expect.stringContaining(MODULE_REGISTRY_ENV) }));
    },
  );

  it("takes only a loopback registry: any other host is ignored with a warning, and the pinned tarball and integrity apply", () => {
    for (const base of ["http://localhost:5", "http://[::1]:5/r", "http://127.0.0.1:5"]) {
      expect(moduleSource(pinned, { [MODULE_REGISTRY_ENV]: `${base}#${sha(goodTgz)}` }).integrity, base).toBe(sha(goodTgz));
    }
    for (const base of ["https://registry.example.com", "http://10.0.0.5:4873", "http://127.0.0.2", "http://localhost.example.com"]) {
      const warned: string[] = [];
      expect(moduleSource(pinned, { [MODULE_REGISTRY_ENV]: `${base}#${sha(goodTgz)}` }, (m) => warned.push(m)), base).toEqual(pinned);
      expect(warned, base).toEqual([expect.stringMatching(new RegExp(`^${MODULE_REGISTRY_ENV} is ignored: .*loopback.*the pinned fake@1\\.0\\.0 is used$`))]);
    }
  });

  it("bypass forms: a user-info prefix, a loopback-looking subdomain and a trailing dot are not loopback; an uppercase name is", () => {
    for (const base of ["http://127.0.0.1@evil.example/", "http://localhost@evil.example", "http://127.0.0.1.evil.example/", "http://localhost.", "http://localhost.:5"]) {
      const warned: string[] = [];
      expect(moduleSource(pinned, { [MODULE_REGISTRY_ENV]: `${base}#${sha(goodTgz)}` }, (m) => warned.push(m)), base).toEqual(pinned);
      expect(warned, base).toHaveLength(1);
    }
    // The URL parser lowercases the host: LOCALHOST is localhost, still on this computer.
    const upper = moduleSource(pinned, { [MODULE_REGISTRY_ENV]: `http://LOCALHOST:5/r#${sha(goodTgz)}` });
    expect(upper.integrity).toBe(sha(goodTgz));
    expect(new URL(upper.tarball).hostname).toBe("localhost");
  });

  it("with a non-loopback override, ensureModule downloads the pinned tarball and checks the pinned integrity", async () => {
    const s = await serve(goodTgz);
    const core = await testCore({ fetch: globalFetch });
    const sp = spec(s.url, sha(goodTgz));
    vi.stubEnv(MODULE_REGISTRY_ENV, `https://registry.example.com#${sha(new Uint8Array([7]))}`);
    const dir = await ensureModule(core, sp);
    expect(s.hits()).toBe(1);
    expect(readFileSync(join(dir, "..", ".ok"), "utf8")).toBe(sp.integrity);
    expect(moduleState(core, sp)).toBe("installed");
    await core.close();
  });

  it("installs from the given registry, checked against the given integrity; the pinned one then sees a damaged install", async () => {
    let path = "";
    server = createServer((q, res) => { path = q.url ?? ""; res.writeHead(200); res.end(goodTgz); });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const core = await testCore({ fetch: globalFetch });
    vi.stubEnv(MODULE_REGISTRY_ENV, `http://127.0.0.1:${(server.address() as AddressInfo).port}#${sha(goodTgz)}`);
    const dir = await ensureModule(core, pinned);
    expect(path).toBe("/fake/-/fake-1.0.0.tgz");
    expect(moduleState(core, pinned)).toBe("installed");
    expect((await loadModule<{ answer: number }>(dir)).answer).toBe(42);
    vi.unstubAllEnvs();
    expect(moduleState(core, pinned)).toBe("damaged");   // its marker holds the test integrity, not the pinned one
    await core.close();
  });
});

describe("requireModule", () => {
  it("loads a CommonJS package; fresh drops its cached files so reinstalled files load", async () => {
    const dir = join(tmpHome().modules, "cjs@1.0.0", "package");
    const put = (v: string, broken: boolean): void => {
      mkdirSync(join(dir, "lib"), { recursive: true });
      writeFileSync(join(dir, "package.json"), '{"name":"cjs"}');
      writeFileSync(join(dir, "index.js"), "const v = require('./lib/v.js'); module.exports = { v, a: require('./lib/a.js') };\n");
      writeFileSync(join(dir, "lib", "v.js"), `module.exports = "${v}";\n`);
      writeFileSync(join(dir, "lib", "a.js"), broken ? "module.exports = {;\n" : "module.exports = 1;\n");
    };
    put("v1", true);
    expect(() => requireModule(dir)).toThrow();
    put("v2", false);
    expect(requireModule<{ v: string }>(dir).v).toBe("v1");   // lib/v.js loaded in the failed try is still cached
    expect(requireModule<{ v: string }>(dir, { fresh: true }).v).toBe("v2");
    // The same through a link to the folder (a home on macOS's /var, a home moved to another drive).
    const link = `${dir}-link`; symlinkSync(dir, link, "junction");
    put("v3", false);
    expect(requireModule<{ v: string }>(link, { fresh: true }).v).toBe("v3");
  });
});
