// browser_run's helpers (B2 Task 21, design 7.2): the daemon's side of sonbal.goto, fetchFile, events, dialog and
// screenshot through the browser_run tool (the real child bundle with a stand-in playwright that connects to the gate for
// real, a FakeBackend scripting the browser), the run's limit on a helper (its deadline, and its signal at the abort),
// and collectScroll's virtual-list walk in a real headless browser (P29: skipped without Chrome or Edge).
import { scrollUntil } from "../../../src/web/control/scroll-until.js";
import type { ToolSession } from "../../../src/web/control/tool-session.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { EDITOR_HINT } from "../../../src/web/control/editor.js";
import { HELPER_STEPS, makeSonbal, type SonbalHelpers } from "../../../src/web/control/engines/run-helpers.js";
import { buildRunChild, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

/** A PNG with a real header of the given size. */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

let script = "";
let fakeDir = "";
beforeAll(() => {
  script = buildRunChild();
  fakeDir = writeFakePlaywright(join(tmpDir("run-helpers-fake-"), "playwright-core"));
});

describe("the daemon's sonbal helpers through browser_run", () => {
  let rig: RunRig;
  let tab = 0;
  beforeEach(async () => {
    rig = await runRig({ childScript: script, playwrightDir: fakeDir });
    tab = (await rig.withTab()).tab;
    rig.backend.answer("Page.getLayoutMetrics", () => ({
      cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900, scale: 1 },
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900 },
      cssContentSize: { x: 0, y: 0, width: 1280, height: 900 },
      visualViewport: { clientWidth: 1280 },
    }));
    rig.backend.answer("Page.captureScreenshot", () => ({ data: png(1280, 900).toString("base64") }));
  });
  afterEach(async () => { await rig.close(); });

  it("screenshot twice adds two images to the call and answers {width, height}; a sixth in one call is bad_request", async () => {
    const r = await rig.raw({ code: "const a = await sonbal.screenshot(); const b = await sonbal.screenshot({ fullPage: true }); return [a, b]" });
    const env = JSON.parse((r.content[0] as { text: string }).text) as Record<string, any>;
    expect(env).toMatchObject({ ok: true, data: [{ width: 1280, height: 900 }, { width: 1280, height: 900 }] });
    expect(r.content.filter((c) => c.type === "image")).toHaveLength(2);
    expect(rig.backend.sent.filter((s) => s.method === "Page.captureScreenshot")).toHaveLength(2);

    const six = await rig.call({ code: "for (let i = 0; i < 6; i++) await sonbal.screenshot(); return 1" });
    expect(six).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("at most 5") });
    expect(rig.backend.sent.filter((s) => s.method === "Page.captureScreenshot")).toHaveLength(7);
    // A screenshot option the tool refuses is refused here too.
    expect(await rig.call({ code: "return await sonbal.screenshot({ scale: 7 })" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("goto into a quiet address fails as quiet_mode before navigating, and the call's engine is not reset", async () => {
    await rig.close();
    rig = await runRig({ childScript: script, playwrightDir: fakeDir, core: { config: "browser:\n  quiet_sites:\n    - example.test\n" } });
    await rig.withTab();
    const r = await rig.call({ code: "return await sonbal.goto('https://example.test/')" });
    expect(r).toMatchObject({ ok: false, cause: "quiet_mode" });
    expect(rig.backend.sent.some((s) => s.method === "Page.navigate")).toBe(false);
  });

  it("goto is the daemon's navigation of the call's tab: Page.navigate, the load waited for, the page's answer", async () => {
    const r = await rig.call({ code: "return await sonbal.goto('https://next.example/page', { waitForChallenge: false })" });
    // The stand-in browser does not report the new address to the session: the address answered is the tab's as the session knows it.
    expect(r).toMatchObject({ ok: true, data: { tab, url: expect.any(String), title: expect.any(String), status: 0 } });
    expect(rig.backend.sent.filter((s) => s.method === "Page.navigate").map((s) => [s.tabId, (s.params as { url: string }).url])).toEqual([[tab, "https://next.example/page"]]);
    expect(await rig.call({ code: "return await sonbal.goto(42)" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("fetchFile saves the tab's file into the file folder and answers {path, name, size, mime}", async () => {
    rig.backend.answer("Network.loadNetworkResource", () => ({ resource: { success: true, httpStatusCode: 200, stream: "S1", headers: { "Content-Type": "text/csv; charset=utf-8" } } }));
    let reads = 0;
    rig.backend.answer("IO.read", () => (++reads === 1 ? { data: "a,b\n", base64Encoded: false, eof: false } : { data: Buffer.from("1,2\n").toString("base64"), base64Encoded: true, eof: true }));
    const r = await rig.call({ code: "return await sonbal.fetchFile('https://work.example/files/data.csv')" });
    expect(r).toMatchObject({ ok: true, data: { name: "data.csv", size: 8, mime: "text/csv" } });
    expect(readFileSync(r.data.path as string, "utf8")).toBe("a,b\n1,2\n");
    expect((r.data.path as string).startsWith(rig.core.paths.workspace)).toBe(true);
    const sent = rig.backend.sent.find((s) => s.method === "Network.loadNetworkResource")!;
    expect(sent).toMatchObject({ tabId: tab, params: { frameId: `T${tab}`, url: "https://work.example/files/data.csv", options: { disableCache: false, includeCredentials: true } } });
    // A file: address is the browser's refusal, answered bad_request.
    expect(await rig.call({ code: "return await sonbal.fetchFile('file:///C:/x.txt')" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("events are the session's condensed events since the call began, not before", async () => {
    const ts = await rig.tools.open({ client: "local|claude-code", name: "default" });
    ts.session.report("window.shown", { tabId: tab, front: true });
    rig.backend.answer("Page.navigate", (tabId) => {
      ts.session.report("window.shown", { tabId, front: false });
      rig.backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { name: "load", loaderId: "L2" } });
      return { frameId: `T${tabId}`, loaderId: "L2" };
    });
    const r = await rig.call({ code: "await sonbal.goto('https://next.example/'); return await sonbal.events()" });
    expect(r.ok).toBe(true);
    expect((r.data as Record<string, unknown>[]).filter((e) => "window_shown" in e)).toEqual([{ window_shown: tab, front: false }]);
  });

  it("dialog sets the session's dialog policy (browser_dialog policy's rule); a bad policy is bad_request", async () => {
    const r = await rig.call({ code: "return await sonbal.dialog({ alert: 'dismiss', prompt: { text: 'yes' } })" });
    expect(r).toMatchObject({ ok: true, data: { policy: { alert: "dismiss", prompt: { text: "yes" } } } });
    const ts = await rig.tools.open({ client: "local|claude-code", name: "default" });
    expect(ts.session.dialogs.policyFor("alert", "https://work.example/")).toBe("dismiss");
    expect(ts.session.dialogs.policyFor("prompt", "https://work.example/")).toEqual({ text: "yes" });
    expect(await rig.call({ code: "return await sonbal.dialog({ alert: 'maybe' })" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a helper runs under the run's limit: its deadline is the call's end, and its signal aborts when the call times out", async () => {
    const { ts, host } = await rig.withTab();
    const targetId = ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId!;
    const seen: { deadline?: number; aborted?: number } = {};
    const start = Date.now();
    const run = host.run({
      code: "return await sonbal.goto('https://slow.example/')", args: null, files: {}, timeoutMs: 3_000, onDialogCode: false, targetId,
      running: { id: "r-limit", signal: new AbortController().signal, step: () => {} },
      helpers: {
        goto: async (_a, cx) => {
          seen.deadline = cx.deadline;
          await new Promise<void>((r) => cx.signal.addEventListener("abort", () => r(), { once: true }));
          seen.aborted = Date.now();
          return null;
        },
      },
    });
    await expect(run).rejects.toMatchObject({ cause: "engine_failed", message: expect.stringContaining("timed out") });
    expect(seen.deadline! - start).toBeGreaterThanOrEqual(2_900);
    expect(seen.deadline! - start).toBeLessThanOrEqual(3_500);
    expect(seen.aborted! - start).toBeLessThan(6_000);
  });

  it("a call's helpers cannot replace the host's own upload check", async () => {
    const { ts, host } = await rig.withTab();
    const targetId = ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId!;
    const missing = join(rig.core.paths.workspace, "not-there.txt");
    const run = host.run({
      code: `await page.setInputFiles("#f", ${JSON.stringify(missing)}); return 1`, args: null, files: {}, timeoutMs: 10_000, onDialogCode: false, targetId,
      running: { id: "r-upload", signal: new AbortController().signal, step: () => {} },
      helpers: { checkUpload: async () => ({ paths: [missing] }) },
    });
    await expect(run).rejects.toMatchObject({ cause: "blocked_by_policy" });
  });
});

// =====================================================================================================================

/** A virtual list of `n` rows of 30 px in a 400 px box that keeps only the rows in view (and a few more) in the DOM. */
const VIRTUAL = (n: number, delayMs = 0): string => `<!doctype html><title>virtual</title>
<div id="box" style="height:400px;overflow:auto;position:relative"><div id="spacer" style="height:${n * 30}px;position:relative"></div></div>
<script>{
  const box = document.getElementById("box"), spacer = document.getElementById("spacer");
  const render = () => {
    const first = Math.floor(box.scrollTop / 30);
    spacer.replaceChildren();
    for (let i = first; i < Math.min(${n}, first + 20); i++) {
      const row = document.createElement("div");
      row.className = "row"; row.dataset.id = String(i); row.textContent = "Row " + i;
      row.style.cssText = "position:absolute;height:30px;top:" + i * 30 + "px";
      spacer.append(row);
    }
  };
  box.addEventListener("scroll", ${delayMs} > 0 ? () => setTimeout(render, ${delayMs}) : render);
  render();
}</script>`;

const browserPath = findBrowser()?.path;

describe.skipIf(!browserPath)("collectScroll in a real browser (headless)", () => {
  let browser: any;
  let page: any;
  let sonbal: SonbalHelpers;

  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    page = await browser.newPage();
    sonbal = makeSonbal({
      page,
      ask: async () => { throw new Error("no daemon in this test"); },
      targetOf: async () => undefined,
      fail: (cause, message) => Object.assign(new Error(message), { name: cause, sonbalCause: cause }),
    });
  }, 60_000);
  afterAll(async () => { await browser?.close(); }, 60_000);   // closing Chrome can take a while on a busy PC

  it("a virtual list of 300 rows that keeps 20 in the DOM gives 300 unique items, in order, from the top", async () => {
    await page.setContent(VIRTUAL(300));
    // Scrolled down first: collectScroll starts from the top.
    await page.evaluate(() => { document.getElementById("box")!.scrollTop = 3000; });
    const items = await sonbal.collectScroll(".row", { key: "data-id" }) as { key: string; text: string }[];
    expect(items).toHaveLength(300);
    expect(items.map((i) => i.key)).toEqual(Array.from({ length: 300 }, (_v, i) => String(i)));
    expect(items[299]).toEqual({ key: "299", text: "Row 299" });
    expect(await page.evaluate(() => document.querySelectorAll(".row").length)).toBeLessThanOrEqual(20);
  });

  it("a list that renders its rows late (as a loaded page does) is still walked to the end", async () => {
    await page.setContent(VIRTUAL(300, 400));
    const items = await sonbal.collectScroll(".row", { key: "data-id" }) as { key: string }[];
    expect(items).toHaveLength(300);
  }, 120_000);

  it("key text de-duplicates by the item's text; max stops early; a smaller step still sees every row", async () => {
    await page.setContent(VIRTUAL(300));
    expect(await sonbal.collectScroll(".row", { key: "text" })).toHaveLength(300);
    const first = await sonbal.collectScroll(".row", { key: "data-id", max: 50 }) as { key: string }[];
    expect(first.map((i) => i.key)).toEqual(Array.from({ length: 50 }, (_v, i) => String(i)));
    expect(await sonbal.collectScroll(".row", { key: "data-id", step: 0.3 })).toHaveLength(300);
  });

  it("a page that scrolls as a whole is walked through the window; no item at all is an empty list", async () => {
    await page.setContent(`<!doctype html>${Array.from({ length: 120 }, (_v, i) => `<p class="p" style="height:40px;margin:0">Para ${i}</p>`).join("")}`);
    expect(await sonbal.collectScroll(".p", { key: "text" })).toHaveLength(120);
    expect(await sonbal.collectScroll(".none", { key: "text" })).toEqual([]);
  });

  it("a page that adds rows as its end comes into view, and keeps them all, is collected whole", async () => {
    await page.setContent(`<!doctype html><div id="l"></div><div id="end">Loading</div><script>{
      let n = 0; const more = () => { for (let i = 0; i < 20 && n < 137; i++) { const d = document.createElement("div"); d.className = "it"; d.style.height = "60px"; d.textContent = "Cup " + n++; l.append(d); } };
      new IntersectionObserver((e) => { if (e[0].isIntersecting && n < 137) setTimeout(more, 300); }).observe(end); more();
    }</script>`);
    expect(await sonbal.collectScroll(".it")).toHaveLength(137);
  }, 60_000);

  it("without a key the items are told apart by their text", async () => {
    await page.setContent(VIRTUAL(60));
    expect(await sonbal.collectScroll(".row")).toHaveLength(60);
  });

  it("scroll until finds a text a feed loads later, never one in a script, and knows the page's end", async () => {
    await page.setContent(`<body style="margin:0"><script>var hidden = "Row 45 here";</script><div id="f"></div><script>
      let n = 0; const add = () => { for (let i = 0; i < 10 && n < 60; i++) { const d = document.createElement("div"); d.style.height = "120px"; d.textContent = "Row " + (n++) + " here"; f.append(d); } };
      add(); addEventListener("scroll", () => { if (innerHeight + scrollY > document.body.scrollHeight - 50) setTimeout(add, 100); });
    </script></body>`);
    const ts = { session: { clock: { now: () => Date.now() }, command: async (_t: number, _m: string, p: { expression: string }) => ({ result: { value: await page.evaluate(p.expression) } }) } } as unknown as ToolSession;
    const o = () => ({ signal: new AbortController().signal, deadline: Date.now() + 20_000 });
    expect(await scrollUntil(ts, 1, { text: "Row 45 here" }, o())).toMatchObject({ found: "Row 45 here" });
    expect(await page.evaluate(() => { const r = [...document.querySelectorAll("#f div")].find((d) => d.textContent === "Row 45 here")!.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })).toBe(true);
    await expect(scrollUntil(ts, 1, { text: "Row 99 here" }, o())).rejects.toThrow("scrolled to its end");
    await expect(scrollUntil(ts, 1, { text: "x", selector: "#none" }, o())).rejects.toThrow("nothing on the page matches");
  }, 30_000);

  it("a selector or key that is not a string, or a step outside (0, 1], is bad_request", async () => {
    await expect(sonbal.collectScroll(1 as unknown as string, { key: "text" })).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.collectScroll(".p", { key: 1 as unknown as string })).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.collectScroll(".p", { key: "text", step: 2 })).rejects.toMatchObject({ sonbalCause: "bad_request" });
  });
});

describe("sonbal.fill (the child's side, a stand-in locator)", () => {
  const fail = (cause: string, message: string): Error => Object.assign(new Error(message), { name: cause, sonbalCause: cause });
  const rig = (): { sonbal: SonbalHelpers; asked: [string, unknown][]; log: string[] } => {
    const asked: [string, unknown][] = [];
    const log: string[] = [];
    const page = {};
    const locator = { fill: async (v: string) => { log.push(`fill:${v}`); }, page: () => page, toString: () => "locator('#p')" };
    const sonbal = makeSonbal({ page, ask: async (n, a) => { asked.push([n, a]); return { entered: ["demo.password"], origin: "https://demo.example", verified: true }; }, targetOf: async (p) => (p === page ? "T1" : undefined), fail });
    (sonbal as unknown as { locator: unknown }).locator = locator;
    return { sonbal, asked, log };
  };

  it("clears the field, then asks the daemon with the placeholder text and the page's target id", async () => {
    const { sonbal, asked, log } = rig();
    const loc = (sonbal as unknown as { locator: Parameters<SonbalHelpers["fill"]>[0] }).locator;
    expect(await sonbal.fill(loc, "{{secret:demo.password}}", { mode: "keys" })).toMatchObject({ entered: ["demo.password"], verified: true });
    expect(log).toEqual(["fill:"]);
    expect(asked).toEqual([["fill", { text: "{{secret:demo.password}}", targetId: "T1", mode: "keys" }]]);
    expect(HELPER_STEPS.fill([loc, "{{ secret: demo.password }}"])).toBe("sonbal.fill locator('#p') (secret demo.password)");
    expect(HELPER_STEPS.fill([loc, "a {{secret:demo.password}} {{secret:demo.username}}"])).toBe("sonbal.fill locator('#p') (secret demo.password, demo.username)");
  });

  it("refuses plain text and bad arguments before touching the field", async () => {
    const { sonbal, asked, log } = rig();
    const loc = (sonbal as unknown as { locator: Parameters<SonbalHelpers["fill"]>[0] }).locator;
    for (const t of ["plain", 5 as unknown as string]) await expect(sonbal.fill(loc, t)).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.fill(loc, "{{secret:demo.password}}", { mode: "x" as never })).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.fill({} as never, "{{secret:demo.password}}")).rejects.toMatchObject({ sonbalCause: "bad_request" });
    expect(log).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("sonbal.keys, paste, holdClick and setEditorText (the child's side, a stand-in page)", () => {
  const fail = (cause: string, message: string): Error => Object.assign(new Error(message), { name: cause, sonbalCause: cause });
  const rig = (evaluate: (...a: unknown[]) => Promise<unknown> = async () => { throw new Error("the page was not expected to run code"); }, answer: unknown = { ok: true }) => {
    const asked: [string, any][] = [];
    const page = { evaluate: vi.fn(evaluate) };
    const sonbal = makeSonbal({ page, ask: async (n, a) => { asked.push([n, a]); return answer; }, targetOf: async (p) => (p === page ? "T1" : undefined), fail });
    return { sonbal, asked, page };
  };
  const SECRET = "{{secret:demo.password}}";

  it("keys asks input with the page's target id and the options as given (a placeholder text stays a placeholder)", async () => {
    const { sonbal, asked } = rig();
    await sonbal.keys({ text: "ab", mode: "physical" });
    await sonbal.keys({ text: `user ${SECRET}`, mode: "text" });
    expect(asked).toEqual([
      ["input", { tab: "T1", keys: { text: "ab", mode: "physical" } }],
      ["input", { tab: "T1", keys: { text: `user ${SECRET}`, mode: "text" } }],
    ]);
    await expect(sonbal.keys("ab" as never)).rejects.toMatchObject({ sonbalCause: "bad_request" });
    expect(asked).toHaveLength(2);
  });

  it("paste asks input with the text (mixed plain and placeholder text as written); a non-string is bad_request", async () => {
    const { sonbal, asked } = rig();
    await sonbal.paste(`login: ${SECRET}!`);
    expect(asked).toEqual([["input", { tab: "T1", paste: { text: `login: ${SECRET}!` } }]]);
    await expect(sonbal.paste(5 as never)).rejects.toMatchObject({ sonbalCause: "bad_request" });
    expect(asked).toHaveLength(1);
  });

  it("holdClick is a click held 120 ms by default, or as long as asked; bad numbers are refused", async () => {
    const { sonbal, asked } = rig();
    await sonbal.holdClick(5, 6);
    await sonbal.holdClick(7, 8, 300);
    expect(asked).toEqual([
      ["input", { tab: "T1", mouse: { x: 5, y: 6, action: "click", hold_ms: 120 } }],
      ["input", { tab: "T1", mouse: { x: 7, y: 8, action: "click", hold_ms: 300 } }],
    ]);
    await expect(sonbal.holdClick("5" as never, 6)).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.holdClick(5, 6, -1)).rejects.toMatchObject({ sonbalCause: "bad_request" });
    expect(asked).toHaveLength(2);
  });

  it("the steps of keys, paste and holdClick never hold the typed text", () => {
    expect(HELPER_STEPS.keys([{ text: "hunter2-visible", mode: "physical" }])).toBe("sonbal.keys (physical, 15 characters)");
    expect(HELPER_STEPS.keys([{ combo: "Ctrl+A", mode: "physical" }])).toBe("sonbal.keys (physical, combo)");
    expect(HELPER_STEPS.paste(["hunter2-visible"])).toBe("sonbal.paste (15 characters)");
    expect(HELPER_STEPS.paste(["x"])).toBe("sonbal.paste (1 character)");
    expect(HELPER_STEPS.holdClick([5, 6])).toBe("sonbal.holdClick 120 ms");
    expect(HELPER_STEPS.holdClick([5, 6, 300])).toBe("sonbal.holdClick 300 ms");
    for (const text of ["hunter2-visible", SECRET]) {
      expect(HELPER_STEPS.keys([{ text, mode: "text" }])).not.toContain(text.slice(0, 7));
      expect(HELPER_STEPS.paste([text])).not.toContain(text.slice(0, 7));
    }
  });

  it("an editor the page does not know: the daemon pastes (mode paste, the selector and text), the answer's editor is paste", async () => {
    const { sonbal, asked } = rig(async () => ({ editor: "unknown", focused: true }), { editor: "paste", length: 5, verified: true });
    expect(await sonbal.setEditorText("hello", { selector: "#e" })).toEqual({ editor: "paste", length: 5, verified: true });
    expect(asked).toEqual([["editorText", { mode: "paste", text: "hello", selector: "#e", focused: true, targetId: "T1" }]]);
  });

  it("a paste that did not read back as the text carries the hint; the daemon's hints pass on", async () => {
    const { sonbal } = rig(async () => ({ editor: "unknown", focused: false }), { editor: "paste", length: 4, verified: false, hints: ["a note"] });
    expect(await sonbal.setEditorText("hello")).toEqual({ editor: "paste", length: 4, verified: false, hint: EDITOR_HINT, hints: ["a note"] });
  });

  it("a known editor is set in the page and the daemon is not asked", async () => {
    const { sonbal, asked } = rig(async () => ({ editor: "monaco", back: "x(" }));
    expect(await sonbal.setEditorText("x(", { selector: "#m" })).toEqual({ editor: "monaco", length: 2, verified: true });
    expect(asked).toEqual([]);
  });

  it("a placeholder stays in the daemon: one editorText ask, and no page.evaluate carries the text", async () => {
    const { sonbal, asked, page } = rig(undefined, { editor: "monaco", length: 14, verified: true });
    expect(await sonbal.setEditorText(`pw=${SECRET} ok`, { selector: "#m" })).toEqual({ editor: "monaco", length: 14, verified: true });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(asked).toEqual([["editorText", { text: `pw=${SECRET} ok`, selector: "#m", targetId: "T1" }]]);
  });
});
