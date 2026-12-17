import { buildSync } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ManifestError, readManifest } from "../../src/plugins/manifest.js";
import { PluginCallError, PluginRunner } from "../../src/plugins/runner.js";
import { PluginStore } from "../../src/plugins/store.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A plugin folder with this manifest text and entry code. */
export function pluginDir(yaml: string, code = "export async function render(req) { return { final_url: req.url, status: 200, challenge: \"none\", kind: \"html\", html: \"<p>hi</p>\" }; }", entry = "index.mjs"): string {
  const dir = tmpDir("plugin-src-");
  writeFileSync(join(dir, "plugin.yaml"), yaml);
  writeFileSync(join(dir, entry), code);
  return dir;
}

describe("plugin.yaml", () => {
  it("reads a manifest with its defaults", () => {
    const d = pluginDir("id: demo\nkind: web_renderer\nentry: index.mjs\nkeys:\n  token: { label: API token }\n");
    expect(readManifest(d, "id: demo\nkind: web_renderer\nentry: index.mjs\nkeys:\n  token: { label: API token }\n"))
      .toEqual({ id: "demo", kind: "web_renderer", label: "demo", entry: "index.mjs", keys: { token: { label: "API token" } }, timeout_ms: 60_000, network: "local", uses: [] });
  });

  it.each([
    ["id: Bad\nkind: web_renderer\nentry: index.mjs\n", /id must be/],
    ["id: demo\nkind: connector\nentry: index.mjs\n", /kind must be web_renderer/],
    ["id: demo\nkind: web_renderer\nentry: ../x.mjs\n", /inside the plugin folder/],
    ["id: demo\nkind: web_renderer\nentry: index.py\n", /\.mjs or \.js/],
    ["id: demo\nkind: web_renderer\nentry: other.mjs\n", /not in the folder/],
    ["id: demo\nkind: web_renderer\nentry: index.mjs\nextra: 1\n", /plugin.yaml/],
  ])("refuses %j", (yaml, why) => {
    const d = pluginDir(yaml);
    expect(() => readManifest(d, yaml)).toThrow(why);
  });
});

describe("PluginStore", () => {
  it("installs, lists by install time, confirms, replaces (keeping the confirmation) and removes", () => {
    const home = tmpDir("plugins-home-");
    let t = Date.parse("2026-12-11T00:00:00Z");
    const s = new PluginStore(join(home, "plugins"), join(home, "state", "plugins.json"), () => (t += 1000));
    const b = pluginDir("id: bbb\nkind: web_renderer\nentry: index.mjs\n");
    const a = pluginDir("id: aaa\nkind: web_renderer\nentry: index.mjs\n");
    s.install(b);
    s.install(a);
    expect(s.scan().plugins.map((p) => p.manifest.id)).toEqual(["bbb", "aaa"]);
    expect(() => s.install(a)).toThrow(/--replace/);
    expect(s.confirm("aaa").confirmed_at).toBeDefined();
    expect(s.install(a, true).replaced).toBe(true);
    expect(s.get("aaa")?.confirmed_at).toBeDefined();
    mkdirSync(join(home, "plugins", "broken"));
    expect(s.scan().broken.map((x) => x.id)).toEqual(["broken"]);
    expect(s.remove("bbb")).toBe(true);
    expect(s.scan().plugins.map((p) => p.manifest.id)).toEqual(["aaa"]);
    expect(() => s.confirm("zzz")).toThrow(ManifestError);
  });
});

describe("PluginRunner", () => {
  let host = "";
  const runners: PluginRunner[] = [];
  beforeAll(() => {
    host = join(tmpDir("plugin-host-"), "plugin-host.mjs");
    buildSync({ entryPoints: [join(REPO, "src", "plugins", "host.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: host, logLevel: "silent" });
  });
  afterEach(async () => { for (const r of runners.splice(0)) await r.kill(); });
  const runner = (code: string): PluginRunner => {
    const d = pluginDir("id: t\nkind: web_renderer\nentry: index.mjs\n", code);
    const r = new PluginRunner("t", join(d, "index.mjs"), join(d, "state"), host);
    runners.push(r);
    return r;
  };

  it("calls render with the call's keys and passes a file's bytes back", async () => {
    const r = runner("export async function render(req, ctx) { return { url: req.url, keys: ctx.keys, state: typeof ctx.stateDir, bytes: new Uint8Array([1, 2, 3]) }; }");
    const out = await r.call("render", { url: "https://e.test/" }, { token: "abc" }, 10_000) as { url: string; keys: unknown; state: string; bytes: Uint8Array };
    expect(out.url).toBe("https://e.test/");
    expect(out.keys).toEqual({ token: "abc" });
    expect(out.state).toBe("string");
    expect([...out.bytes]).toEqual([1, 2, 3]);
  });

  it("sandboxed (policy.plugin_sandbox on): reads its folder and writes its state; no other files and no child process unless declared", async () => {
    const code = `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const tryIt = (f) => { try { f(); return "ok"; } catch (e) { return e.code ?? e.message; } };
export async function render(req, ctx) {
  return {
    own: tryIt(() => readFileSync(new URL("./plugin.yaml", import.meta.url))),
    state: tryIt(() => writeFileSync(join(ctx.stateDir, "x.txt"), "x")),
    outside: tryIt(() => writeFileSync(join(ctx.stateDir, "..", "..", "escape.txt"), "x")),
    child: tryIt(() => execFileSync(process.execPath, ["-e", "1"])),
  };
}`;
    const make = (uses: Array<"child_process">) => {
      const d = pluginDir("id: t\nkind: web_renderer\nentry: index.mjs\n", code);
      const r = new PluginRunner("t", join(d, "index.mjs"), join(d, "state"), host, { dir: d, uses });
      runners.push(r);
      return r;
    };
    const out = await make([]).call("render", {}, {}, 20_000) as Record<string, string>;
    expect(out).toMatchObject({ own: "ok", state: "ok", outside: "ERR_ACCESS_DENIED", child: "ERR_ACCESS_DENIED" });
    expect((await make(["child_process"]).call("render", {}, {}, 20_000) as Record<string, string>).child).toBe("ok");
  });

  it("reports the plugin's error with its cause and retry time", async () => {
    const r = runner("export async function render() { throw Object.assign(new Error('quota used'), { sonbalCause: 'rate_limited', retryInS: 60 }); }");
    await expect(r.call("render", {}, {}, 10_000)).rejects.toMatchObject({ message: "quota used", shape: { cause: "rate_limited", retry_in_s: 60, kind: "plugin" } });
  });

  it("restarts a plugin that does not answer in time", async () => {
    const r = runner("export async function render(p) { if (p.hang) await new Promise(() => {}); return process.pid; }");
    const first = await r.call("render", {}, {}, 10_000);
    await expect(r.call("render", { hang: true }, {}, 1_000)).rejects.toMatchObject({ shape: { kind: "timeout" } });
    expect(r.running).toBe(false);
    expect(await r.call("render", {}, {}, 10_000)).not.toBe(first);   // a fresh process
  });

  it("fails the call of a plugin that exits, and starts again on the next", async () => {
    const r = runner("export async function render(p) { if (p.die) process.exit(3); return 'ok'; }");
    await expect(r.call("render", { die: true }, {}, 10_000)).rejects.toBeInstanceOf(PluginCallError);
    expect(await r.call("render", {}, {}, 10_000)).toBe("ok");
  });

  it("fails to start a plugin whose entry throws on load", async () => {
    const r = runner("throw new Error('broken at load');");
    await expect(r.call("render", {}, {}, 10_000)).rejects.toThrow(/stopped/);
  });

  it("a call whose read ended while the process started is not sent", async () => {
    const r = runner("await new Promise((res) => setTimeout(res, 500)); export async function render() { return 'sent'; }");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await expect(r.call("render", {}, {}, 10_000, ac.signal)).rejects.toThrow();
  });

  it("cancels a call when its signal aborts", async () => {
    const r = runner("export async function render(p, ctx) { await new Promise((res) => ctx.signal.addEventListener('abort', res)); return 'late'; }");
    const ac = new AbortController();
    const p = r.call("render", {}, {}, 10_000, ac.signal);
    setTimeout(() => ac.abort(), 200);
    await expect(p).rejects.toThrow();
  });
});
