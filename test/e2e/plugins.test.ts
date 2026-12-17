// Renderer plugins end to end: the real daemon (dist/) in a temporary home, a plugin added with the CLI, and read_url
// rendering through it in the plugin's own process (dist/plugin-host.mjs).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { tmpDir } from "../helpers/tmp-dir.js";
import { cleanup, client, freshHome, runCli } from "./helpers.js";

const PARA = "A paragraph the plugin's renderer gave, long enough to be read as the page's main text by the converter. ";

afterAll(async () => { await cleanup(); });

describe("renderer plugins (e2e)", () => {
  it("plugin add, then read_url via plugin:<id> renders in the plugin's process; list and remove", async () => {
    const home = freshHome();
    const src = tmpDir("e2e-plugin-");
    writeFileSync(join(src, "plugin.yaml"), "id: echo-r\nkind: web_renderer\nlabel: Echo renderer\nentry: index.mjs\n");
    writeFileSync(join(src, "index.mjs"), `export async function render(req) {
  if (req.url.endsWith("/fail")) throw Object.assign(new Error("the service is busy"), { sonbalCause: "rate_limited", retryInS: 30 });
  return { final_url: req.url, status: 200, kind: "html", html: "<html><head><title>Echo " + process.pid + "</title></head><body><article><h1>Echo</h1>" + "<p>${PARA}</p>".repeat(6) + "</article></body></html>" };
}`);
    const c = client("PLUG", home);
    await c.init();
    try {
      const add = await runCli(home, ["plugin", "add", src]);
      expect(add.code, add.stderr).toBe(0);
      expect(add.stdout).toContain("Installed plugin echo-r");
      const r = await c.tool("read_url", { url: "https://example.com/page", via: "plugin:echo-r" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.title).toMatch(/^Echo \d+$/);
      expect(r.data).toContain("plugin's renderer gave");
      expect(r.steps[0]).toMatchObject({ step: "render", via: "plugin:echo-r", ok: true });
      const f = await c.tool("read_url", { url: "https://example.com/fail", via: "plugin:echo-r" });
      expect(f).toMatchObject({ ok: false, cause: "rate_limited" });
      expect(JSON.stringify(f)).toContain("the service is busy");
      const list = await runCli(home, ["plugin", "list"]);
      expect(list.stdout).toMatch(/echo-r\s+Echo renderer\s+on/);
      const rm = await runCli(home, ["plugin", "remove", "echo-r"]);
      expect(rm.code, rm.stderr + rm.stdout).toBe(0);
      const gone = await c.tool("read_url", { url: "https://example.com/page", via: "plugin:echo-r" });
      expect(gone).toMatchObject({ ok: false, cause: "bad_request" });
    } finally {
      await c.close();
    }
  }, 120_000);
});
