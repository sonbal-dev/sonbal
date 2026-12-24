// How far the context filter goes beside a page's words (filters.cover): searches by words, the AI's own code, page
// sources, link addresses, and an attached PC that follows its hub's settings. 총선 fits the rule here.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import type { PiecesAnswer } from "../../src/filter/filter.js";
import { filterAsides } from "../../src/filter/asides.js";
import { hideLinks, spelled } from "../../src/filter/links.js";
import { plainDoc } from "../../src/filter/segment.js";
import { filterValue } from "../../src/filter/value.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { disguised, hiddenWords, soughtIn } from "../../src/web/control/sought.js";
import type { ToolSession } from "../../src/web/control/tool-session.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const run = async (texts: string[]): Promise<PiecesAnswer> => {
  const doc = plainDoc(texts);
  return { cuts: doc.blocks.map((b) => b.units.map((id) => doc.units[id]!).filter((u) => u.text.includes("총선") || /election/i.test(u.text)).map((u) => ({ start: u.start - b.start, end: u.end - b.start, rule: "정치" }))) };
};
const T = "이번 총선에서 여당이 이겼다.";

describe("what code and page sources bring back", () => {
  it("the page's words in a script's data, a comment, a field's name or an id go too; names for programs stay", async () => {
    const html = `<div class="총선-카드"><script type="application/ld+json">{"headline":"${T}","id":7}</script><script>var a={"t":"\\uc774\\ubc88 \\ucd1d\\uc120 \\uc774\\ubaa8\\uc800\\ubaa8","n":"weather"};go('x')</script><!-- ${T} --><p>눈이 온다.</p></div>`;
    const out = (await filterValue(html, run)).value as string;
    expect(out).toContain('{"headline":"","id":7}');
    expect(out).toContain('var a={"t":"","n":"weather"};go(\'x\')');
    expect(out).toContain("<p>눈이 온다.</p>");
    expect(out.replace('class="총선-카드"', "")).not.toMatch(/총선|ucd1d/);
    expect((await filterValue({ id: T, "총선 투표율": 61, "강수 확률": 80, role: "link", selector: "text=총선" }, run)).value).toEqual({ id: "", "강수 확률": 80, role: "link", selector: "text=총선" });
    expect((await filterValue(encodeURIComponent(`${T} 눈이 온다.`), run)).value).toBe(encodeURIComponent("눈이 온다.").replace(/^/, ""));
  });

  it("an error of the AI's own code is judged whole; a word the call asked for is said again", async () => {
    const at = (): { key: string; run: typeof run } => ({ key: "k", run });
    const mine = { ok: false, error: `Error: ${T}`, next_steps: ["snapshot -i"] };
    await filterAsides(mine, "https://a.test/", at, { code: true });
    expect(mine.error).not.toContain("총선");
    const find = { ok: false, error: 'none match name "총선 이야기". Names seen: "총선 결과", "날씨 보기"' };
    await filterAsides(find, "https://a.test/", at, { asked: 'find role link click --name "총선 이야기"' });
    expect(find.error).toBe('none match name "총선 이야기". Names seen: "", "날씨 보기"');
  });
});

describe("link addresses", () => {
  it("only an address that spells words out is asked about, and is cut to its site", async () => {
    expect([spelled("https://n.a.test/article/001/0012345678"), spelled("https://a.test/a1b2c3?id=9")]).toEqual(["", ""]);
    const v = { href: "/news/%EC%B4%9D%EC%84%A0-%EA%B2%B0%EA%B3%BC", md: "[보기](https://a.test/2026/election-results-seoul) [날씨](https://a.test/weather-for-the-weekend)", num: "https://a.test/article/12", cmd: "open https://a.test/총선-결과" };
    expect((await hideLinks(v, run)).value).toEqual({ href: "/", md: "[보기](https://a.test/) [날씨](https://a.test/weather-for-the-weekend)", num: "https://a.test/article/12", cmd: "open https://a.test/총선-결과" });
    expect((await filterValue(v, run)).value).toMatchObject({ href: v.href });
  });
});

describe("a command that looks for words", () => {
  it("knows the words it looks for, not the ones it types", () => {
    const of = (l: string[]): string[] => soughtIn(l);
    expect([of(["find", "text", "총선", "click"]), of(["find", "role", "link", "text", "--name", "총선"]), of(["wait", "--text", "총선"]), of(["get", "count", "text=총선"]), of(["click", 'a:has-text("총선")']), of(["scroll", "until", "총선"])]).toEqual(Array(6).fill(["총선"]));
    expect([of(["fill", "#q", "text=총선"]), of(["click", "@e3"]), of(["get", "text", "#main"])]).toEqual([[], [], []]);
  });
  it("runs with other words and answers with the asked ones", () => {
    const d = disguised(["find", "text", '"총선"', "text"], ["총선"]);
    expect(d.argv.join(" ")).not.toContain("총선");
    const word = d.argv[2]!.replace(/"/g, "");
    expect(d.back({ a: [`no "${word}"`] })).toEqual({ a: ['no "총선"'] });
    expect(d.error(new SonbalError("upstream_error", `no ${word}`, { next_steps: [word] }))).toMatchObject({ message: "no 총선", cause: "upstream_error", extra: { next_steps: ["총선"] } });
  });
});

const chrome = findBrowser();
describe.skipIf(!chrome)("words on a page (installed Chrome, temporary profile)", () => {
  let context: import("playwright-core").BrowserContext;
  let ts: ToolSession;
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    context = await chromium.launchPersistentContext(tmpDir("sought-"), { executablePath: chrome!.path, headless: true });
    const page = context.pages()[0] ?? await context.newPage();
    await page.setContent(`<meta charset=utf-8><p>${T.replace("총선", "<b>총</b><b>선</b>")} 여당 대표가 눈을 치웠다.</p><p>눈이 온다.</p><img alt="총선 유세"><div id=h></div><script>document.getElementById("h").attachShadow({mode:"open"}).innerHTML="<i>총선 그림자</i>";var x="대통령"</script>`);
    const cdp = await context.newCDPSession(page);
    ts = { quiet: { isQuiet: () => false }, session: { textFilter: () => run, command: (_t: number, m: string, p: object) => cdp.send(m as "Runtime.evaluate", p as { expression: string }) } } as unknown as ToolSession;
  }, 60_000);
  afterAll(async () => { await context?.close(); }, 60_000);
  it("are hidden when only removed texts hold them; others are counted where they stay", async () => {
    const r = await hiddenWords(ts, 1, ["총선", "여당", "눈이", "대통령", "없는말"]);
    expect(r.hidden).toEqual(["총선"]);
    expect([...r.kept]).toEqual([["총선", 0], ["여당", 1], ["눈이", 1]]);
  });
});

describe("an attached PC", () => {
  const open: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const f of open.splice(0)) await f(); });
  it("goes by its hub's settings, not by its own; the rules' words stay on the hub", async () => {
    const hub = await testCore({ config: `filters:\n  cover: { links: true }\n  apps: [Pickle]\n  rules:\n    - { name: 비밀 이름, text: "비밀 뜻", sites: [a.test] }\n    - { name: 결제, action: "돈" }\n` });
    const pc = await testCore({ config: "" });
    open.push(() => hub.close(), () => pc.close());
    const gate = hub.filter.forPc();
    expect(JSON.stringify(gate)).not.toMatch(/비밀|돈|결제/);
    expect(pc.filter.textRules("https://a.test/")).toEqual([]);
    const stop = pc.filter.follow(async () => gate);
    await new Promise((r) => setTimeout(r, 0));
    stop();
    expect([pc.filter.textRules("https://a.test/").length, pc.filter.textRules("https://b.test/").length, pc.filter.guards, pc.filter.cover.links]).toEqual([1, 0, true, true]);
    expect(pc.filter.textRules("https://a.test/", { client: "hub:Muse", route: "local" })).toEqual([]);
    // The hub is away: a read here says that it was not filtered, instead of passing for a clean one.
    expect(await pc.filter.text({ markdown: T, url: "https://a.test/", session: { ...TEST_SESSION, client: "hub:Pickle" } })).toMatchObject({ markdown: T, failed: expect.stringContaining("did not answer") });
  });
});
