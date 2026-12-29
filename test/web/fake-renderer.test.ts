import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pcCapabilities, PC_CAPABILITIES } from "../../src/attach/attach.js";
import { createCore } from "../../src/core/index.js";
import { FAKE_PAGE_TEXT, FakeRenderer, fakeRendererSelected, fakeWindow, fakeWindowFile, RENDERER_ENV } from "../../src/web/fake-renderer.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { tmpHome } from "../helpers/tmp-home.js";

const REQ = { url: "https://example.com/app?a=<b>", timeout_ms: 30_000, max_bytes: 1_000_000, denyPrivate: false };

async function core(env: NodeJS.ProcessEnv) {
  const key = Buffer.alloc(32, 7);
  return createCore({
    paths: tmpHome(), clock: fakeClock(), masterKey: { kind: "env", load: async () => key, create: async () => key }, notifier: async () => {},
    builtinDir: tmpDir("builtin-"), builtinModules: {}, env,
  });
}

describe(`the test-only renderer (${RENDERER_ENV}=fake)`, () => {
  it("is chosen only by the exact value fake, with a warning naming it either way", () => {
    const warned: string[] = [];
    expect(fakeRendererSelected({}, (m) => warned.push(m))).toBe(false);
    expect(fakeRendererSelected({ [RENDERER_ENV]: "" }, (m) => warned.push(m))).toBe(false);
    expect(warned).toEqual([]);
    for (const v of ["Fake", "fake ", "1", "local"]) expect(fakeRendererSelected({ [RENDERER_ENV]: v }, (m) => warned.push(m)), v).toBe(false);
    expect(warned).toHaveLength(4);
    expect(warned.every((m) => m.startsWith(`${RENDERER_ENV} is ignored: it is for tests only`))).toBe(true);
    expect(fakeRendererSelected({ [RENDERER_ENV]: "fake" }, (m) => warned.push(m))).toBe(true);
    expect(warned.at(-1)).toMatch(new RegExp(`^${RENDERER_ENV}=fake: .*tests only`));
  });

  it("answers every address with one fixed page that names it (escaped)", async () => {
    const r = await new FakeRenderer().render(REQ);
    expect(r).toMatchObject({ final_url: REQ.url, status: 200, challenge: "none", kind: "html", title: "Test renderer page" });
    expect(r.html).toContain(FAKE_PAGE_TEXT);
    expect(r.html).toContain("https://example.com/app?a=&lt;b&gt;");
    const ac = new AbortController();
    ac.abort();
    await expect(new FakeRenderer().render(REQ, ac.signal)).rejects.toThrow();
  });

  it("replaces the browsers of a core started with it (and only then); a PC with it advertises browser.read and browser.open", async () => {
    const fake = await core({ [RENDERER_ENV]: "fake" });
    const plain = await core({ [RENDERER_ENV]: "yes" });
    try {
      expect(fake.renderers.map((r) => r.id)).toEqual(["fake"]);
      expect(readFileSync(`${fake.paths.logs}/daemon.log`, "utf8")).toContain(`${RENDERER_ENV}=fake`);
      expect(plain.renderers.map((r) => r.id)).toEqual(["extension", "local"]);
      expect(readFileSync(`${plain.paths.logs}/daemon.log`, "utf8")).toContain(`${RENDERER_ENV} is ignored`);
      const none = () => undefined, typing = process.platform === "win32" ? ["room.nudge", "room.nudge.window"] : [];   // the wake line in a program's window
      expect(pcCapabilities(fake, none)).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert", "browser.read", "browser.open", ...typing]);
      expect(pcCapabilities(plain, none)).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert", ...typing]);
    } finally {
      await fake.close();
      await plain.close();
    }
  });

  it("has a dedicated window that records the addresses instead of showing them", async () => {
    const p = tmpHome();
    const w = fakeWindow(p);
    expect(await w.open("https://example.com/login")).toEqual({ url: "https://example.com/login", downloads: "" });
    await w.open("https://example.org/");
    const lines = readFileSync(fakeWindowFile(p), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string });
    expect(lines.map((l) => l.url)).toEqual(["https://example.com/login", "https://example.org/"]);
  });
});
