import { buildSync } from "esbuild";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import type { SonbalError } from "../../src/core/types.js";
import { readUrl, type ReadArgs } from "../../src/web/read.js";
import { confirmWait, markdownNote } from "../../src/web/plugin-renderer.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PARA = "This paragraph came from the plugin's browser, long enough to read as the page's real content here. ";
const PAGE = `<html><head><title>Plugin page</title></head><body><article><h1>Plugin page</h1>${Array.from({ length: 8 }, () => `<p>${PARA}</p>`).join("")}</article></body></html>`;
const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs => ({ url, render: "auto", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });

let host = "";
beforeAll(() => {
  host = join(tmpDir("plugin-host-"), "plugin-host.mjs");
  buildSync({ entryPoints: [join(REPO, "src", "plugins", "host.ts")], bundle: true, platform: "node", format: "esm", target: "node22", outfile: host, logLevel: "silent" });
});
const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); });

/** A core with plugin `id` installed: its render answers with `code`'s body. */
async function setup(id: string, body: string, o: { yaml?: string; config?: string } = {}) {
  const core = await testCore({ pluginHost: host, ...(o.config ? { config: o.config } : {}) });
  cores.push(core);
  const src = tmpDir("plugin-src-");
  writeFileSync(join(src, "plugin.yaml"), `id: ${id}\nkind: web_renderer\nlabel: Demo\nentry: index.mjs\n${o.yaml ?? ""}`);
  writeFileSync(join(src, "index.mjs"), `const PAGE = ${JSON.stringify(PAGE)};\nexport async function render(req, ctx) { ${body} }`);
  core.plugins.store.install(src);
  return core;
}

describe("read_url with a plugin renderer", () => {
  it("via plugin:<id> renders in the plugin only, and its page is converted as any rendered page", async () => {
    const core = await setup("demo", "return { final_url: req.url, status: 200, challenge: 'none', kind: 'html', html: PAGE };");
    const res = await readUrl(core, args("https://example.com/app", { via: "plugin:demo" }), TEST_SESSION);
    expect(res.title).toBe("Plugin page");
    expect(res.steps.map((s) => s.step + ":" + s.via)).toEqual(["render:plugin:demo", expect.stringMatching(/^convert/)]);
    expect(res.markdown).toContain("came from the plugin's browser");
  });

  it("refuses a plugin that is not installed, naming the installed ones", async () => {
    const core = await setup("demo", "return null;");
    await expect(readUrl(core, args("https://example.com/", { via: "plugin:other" }), TEST_SESSION)).rejects.toThrow(/no renderer plugin named "other".*installed: demo/);
  });

  it("passes the plugin its keys from the vault and masks them in its failure", async () => {
    const core = await setup("keyed", "throw new Error('denied for token ' + ctx.keys.token);", { yaml: "keys:\n  token: { label: Token }\n" });
    const e = await readUrl(core, args("https://example.com/", { via: "plugin:keyed" }), TEST_SESSION).catch((x: SonbalError) => x);
    expect(String((e as SonbalError).message)).toMatch(/needs its key token/);
    await core.vault.set("plugin-keyed", "default", "token", "s3cret-token-value", { source: "cli", secret: true });
    const e2 = await readUrl(core, args("https://example.com/", { via: "plugin:keyed" }), TEST_SESSION).catch((x: SonbalError) => x) as SonbalError;
    expect(JSON.stringify(e2.extra.steps)).toContain("denied for token");
    expect(JSON.stringify(e2.extra.steps)).not.toContain("s3cret-token-value");
  });

  it("takes Markdown from a plugin and says the page's rules were not applied", async () => {
    const core = await setup("md", "return { final_url: req.url, status: 200, kind: 'markdown', markdown: '# From markdown\\n\\nPlain body text of the page.' };");
    const res = await readUrl(core, args("https://example.com/m", { via: "plugin:md" }), TEST_SESSION);
    expect(res.markdown).toContain("# From markdown");
    expect(res.notes).toContain(markdownNote("the Demo plugin"));
  });

  it("with policy.extensions confirm, waits for the owner's confirmation", async () => {
    const core = await setup("demo", "return { final_url: req.url, status: 200, kind: 'html', html: PAGE };", { config: "policy:\n  extensions: confirm\n" });
    const e = await readUrl(core, args("https://example.com/", { via: "plugin:demo" }), TEST_SESSION).catch((x: SonbalError) => x) as SonbalError;
    expect(JSON.stringify(e.extra.steps)).toContain(confirmWait("demo").slice(0, 40));
    core.plugins.store.confirm("demo");
    expect((await readUrl(core, args("https://example.com/", { via: "plugin:demo", fresh: true }), TEST_SESSION)).title).toBe("Plugin page");
  });

  it("orders plugin renderers by web.renderers, then by install time", async () => {
    const core = await setup("aaa", "return null;", { config: "web:\n  renderers: [ccc]\n" });
    for (const id of ["bbb", "ccc"]) {
      const src = tmpDir("plugin-src-");
      writeFileSync(join(src, "plugin.yaml"), `id: ${id}\nkind: web_renderer\nentry: index.mjs\n`);
      writeFileSync(join(src, "index.mjs"), "export async function render() { return null; }");
      core.plugins.store.install(src);
    }
    expect(core.plugins.renderers().map((r) => r.id)).toEqual(["plugin:ccc", "plugin:aaa", "plugin:bbb"]);
  });

  it("under network.private_addresses deny, a local plugin is not used (no address filter in its process)", async () => {
    const core = await setup("demo", "return { final_url: req.url, status: 200, kind: 'html', html: PAGE };", { config: "network:\n  private_addresses: deny\n" });
    const e = await readUrl(core, args("https://example.com/", { via: "plugin:demo" }), TEST_SESSION).catch((x: SonbalError) => x) as SonbalError;
    expect(JSON.stringify(e.extra.steps)).toContain("without the address filter");
  });
});
