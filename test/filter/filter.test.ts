import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { configTool } from "../../src/mcp/tools/config.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { onSite, shown } from "../../src/filter/filter.js";
import { segment } from "../../src/filter/segment.js";
import { fakeClock } from "../helpers/clock.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

// Design: docs/design/2026-12-22-context-filter.md. The models are answered here by words: a sentence with 총선 is
// politics, one with 쿠폰 is an advertisement.
const RULES = `filters:
  models: [{ id: "perplexity/pplx-decider-v1.3:free", free_only: true }, { id: respan/span-01-lite, free_only: true }, { id: typesafe/jev-1.16 }]
  rules:
    - { name: 정치, text: "정당과 선거 이야기", do: remove }
`;
const [ONE, TWO, THREE] = ["perplexity/pplx-decider-v1.3:free", "respan/span-01-lite", "typesafe/jev-1.16"];
interface Body { model: string; state: string; questions: Record<string, { type: string; instructions: string }> }
type Model = (b: Body) => FakeReply | undefined;

const lineOf = (b: Body, key: string): string => new RegExp(`^\\[${key.slice(1)}\\] (.*)$`, "m").exec(b.state)?.[1] ?? "";
const judge = (b: Body, cost = 0): FakeReply => ({
  status: 200,
  json: {
    answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { type: "noul", noul: k.startsWith("N") ? 0.9 : lineOf(b, k).includes(k[0] === "P" ? "총선" : "쿠폰") ? 0.95 : 0.02 }])),
    usage: { cost },
  },
});

const cores: Core[] = [];
afterEach(async () => { while (cores.length > 0) await cores.pop()!.close(); });

async function open(o: { config?: string; models?: Record<string, Model>; prices?: Record<string, string>; page?: string; key?: boolean } = {}) {
  const asked: Body[] = [];
  const clock = fakeClock();
  const core = await testCore({
    clock, builtinDir: REPO_CONNECTORS, config: o.config ?? RULES, ...(o.key === false ? {} : { secrets: { "openrouter.default.api_key": "sk-or-test-0123456789abcdef" } }),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    respond: (r: Recorded) => {
      if (r.url.pathname === "/api/v1/models") {
        return { status: 200, json: { data: [ONE, TWO, THREE].map((id) => ({ id, pricing: { prompt: o.prices?.[id] ?? (id === THREE ? "0.00000002" : "0"), completion: "0" } })) } };
      }
      if (r.url.pathname === "/api/v1/decisions") {
        const b = JSON.parse(r.body!) as Body;
        asked.push(b);
        return o.models?.[b.model]?.(b) ?? judge(b, b.model === THREE ? 0.4 : 0);
      }
      return { status: 200, text: o.page ?? "", headers: { "content-type": "text/html; charset=utf-8" } };
    },
  });
  cores.push(core);
  const text = (markdown: string, more: { title?: string; url?: string } = {}) => core.filter.text({ markdown, url: more.url ?? "https://news.example.test/a", session: TEST_SESSION, ...(more.title !== undefined ? { title: more.title } : {}) });
  return { core, asked, clock, text, models: () => asked.map((b) => b.model) };
}
const fails = (status: number): Model => () => ({ status, json: { error: { code: status, message: "down" } } });

describe("sites and what the model reads", () => {
  it("a rule holds on the hosts it names", () => {
    expect([onSite(undefined, "a.test"), onSite(["*"], "a.test"), onSite(["example.com"], "www.example.com"), onSite(["example.com"], "badexample.com")]).toEqual([true, true, true, false]);
    expect([onSite(["!mail.example.com"], "mail.example.com"), onSite(["!mail.example.com"], "a.test"), onSite(["*", "!example.com"], "www.example.com")]).toEqual([false, true, false]);
  });
  it("numbers in brackets of the page cannot pass for a sentence number, and link addresses stay out", () => {
    const d = segment("각주[12]와 [링크](https://a.test/very/long)와 ![표지](https://a.test/p.png) 이야기다.");
    expect(shown(d.units[0]!, d)).toBe("각주(12)와 링크와 (그림: 표지) 이야기다.");
  });
});

describe("the text filter", () => {
  it("without a rule for the site nothing is asked and the text is the same", async () => {
    const a = await open({ config: "" });
    expect(await a.text("총선이다. 끝.")).toEqual({ markdown: "총선이다. 끝.", removed: [] });
    const b = await open({ config: RULES.replace("do: remove", 'do: remove, sites: ["other.test"]') });
    expect((await b.text("총선이다. 끝.")).markdown).toBe("총선이다. 끝.");
    expect([...a.asked, ...b.asked]).toEqual([]);
  });
  it("asks once with the title and every sentence, and removes what fits", async () => {
    const { text, asked } = await open();
    const r = await text("비가 온다. 총선이 다가온다.", { title: "총선 소식" });
    expect(r).toMatchObject({
      markdown: "비가 온다.",
      report: { rules: [{ rule: "정치", removed: 1, unsure: 0 }], models: [ONE] },
      removed: [{ rule: "정치", text: "총선 소식" }, { rule: "정치", text: "총선이 다가온다." }],
    });
    expect(r).not.toHaveProperty("title");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.state).toContain("[0] 총선 소식\n[1] 비가 온다.\n[2] 총선이 다가온다.");
    expect(Object.keys(asked[0]!.questions)).toEqual(["P0", "P1", "P2"]);
  });
  it("a sentence that only continues a removed one is asked about once more and goes with it", async () => {
    const { text, asked } = await open();
    expect((await text("총선에 나선다. 그는 곧 뜻을 밝힌다. 비가 온다.")).markdown).toBe("비가 온다.");
    expect(asked).toHaveLength(2);
    expect(asked[1]!.state).toContain("앞: 총선에 나선다.");
  });
  it("a sentence that comes twice is asked about once and treated the same in both places", async () => {
    const { text, asked } = await open();
    expect((await text("총선 후보가 나왔다고 한다.\n\n비가 온다.\n\n총선 후보가 나왔다고 한다.\n")).markdown).toBe("비가 온다.\n");
    expect(Object.keys(asked[0]!.questions)).toEqual(["P1", "P2"]);
  });
  it("the same text is judged once (the next part of a long answer costs nothing)", async () => {
    const { text, asked } = await open();
    await text("총선이다."); await text("총선이다.");
    expect(asked).toHaveLength(1);
  });
  it("a long text goes in parts of 50 sentences, each with the five sentences before it", async () => {
    const { text, asked } = await open();
    const r = await text(Array.from({ length: 450 }, (_, i) => (i === 205 ? "총선이다." : `문장 번호 ${i}이다.`)).join("\n\n"));
    asked.sort((a, b) => Number(Object.keys(a.questions)[0]!.slice(1)) - Number(Object.keys(b.questions)[0]!.slice(1)));   // sent side by side
    expect(asked.map((b) => Object.keys(b.questions).length)).toEqual(Array.from({ length: 9 }, () => 50));
    expect(asked[1]!.state).toContain("[46] 문장 번호 45이다.");
    expect(asked[1]!.questions).not.toHaveProperty("P46");
    expect([r.removed.length, r.markdown.includes("총선"), r.markdown.split("\n\n").length]).toEqual([1, false, 449]);
  });
});

describe("the switches", () => {
  it("a filter switched off, or a rule switched off, asks nothing and changes nothing; the other rules go on", async () => {
    const all = await open({ config: RULES.replace("filters:\n", "filters:\n  enabled: false\n") });
    expect((await all.text("총선이다. 끝.")).markdown).toBe("총선이다. 끝.");
    const one = await open({ config: `filters:
  rules:
    - { name: 정치, text: "정당과 선거", enabled: false }
    - { name: 광고, text: "쿠폰" }
    - { name: 결제, action: "돈이 나가는 버튼", enabled: false }
` });
    expect([one.core.filter.textRules("https://a.test/").map((r) => r.name), one.core.filter.guards, one.core.filter.actionRules("https://a.test/")]).toEqual([["광고"], false, []]);
    expect(all.asked).toEqual([]);
  });
});

describe("apps", () => {
  it("the whole filter and one rule each hold for their apps only", async () => {
    const { core, asked } = await open({ config: `filters:
  apps: ["!Muse"]
  rules:
    - { name: 정치, text: "정당과 선거" }
    - { name: 광고, text: "쿠폰", apps: [Main] }
` });
    const rules = (s: { client: string; route: "remote" | "attached"; pc?: string }): string[] => core.filter.textRules("https://a.test/", s).map((r) => r.name);
    expect(rules({ client: "claude-code via Main", route: "attached", pc: "Main" })).toEqual(["정치", "광고"]);
    expect(rules({ client: "Pickle (personal)", route: "remote" })).toEqual(["정치"]);
    expect(rules({ client: "Muse (7Fxs)", route: "remote" })).toEqual([]);
    const muse = await core.filter.text({ markdown: "총선이다. 비가 온다.", url: "https://a.test/", session: { id: "m", client: "Muse (7Fxs)", route: "remote", capabilities: {} } });
    expect([muse.markdown, asked]).toEqual(["총선이다. 비가 온다.", []]);
    expect([...core.filter.seen].sort()).toEqual(["Main", "Muse", "Pickle"]);
  });
});

describe("statistics", () => {
  it("counts calls, failures, cost and the pages judged, not the ones from the cache; they are kept for the month", async () => {
    const { core, text, clock } = await open({ models: { [ONE]: fails(500), [TWO]: fails(500) } });
    await text("총선 하나. 비가 온다."); await text("총선 하나. 비가 온다.");
    const s = core.filter.judge.stats.month();
    expect(s).toMatchObject({ pages: 1, removed: 1, models: { [ONE]: { failed: 1 }, [THREE]: { calls: 1, failed: 0, questions: 2, usd: 0.4 } } });
    clock.advance(32 * 86_400_000);
    expect(core.filter.judge.stats.month()).toEqual({ pages: 0, page_ms: 0, removed: 0, models: {} });
  });
  it("the price list gives the models to choose from, free ones first", async () => {
    const { core } = await open();
    expect((await core.filter.judge.choices(TEST_SESSION)).map((m) => [m.id, m.usd_per_million])).toEqual([[ONE, 0], [TWO, 0], [THREE, 0.02]]);
  });
});

describe("the three models", () => {
  it("a failure goes to the next model, and the failed one rests a minute, then five", async () => {
    const { text, models, clock } = await open({ models: { [ONE]: fails(500) } });
    expect((await text("총선 하나.")).report!.models).toEqual([TWO]);
    await text("총선 둘.");
    expect(models().filter((m) => m === ONE).length).toBeGreaterThanOrEqual(1);
    const before = models().filter((m) => m === ONE).length;
    clock.advance(61_000);
    await text("총선 셋.");
    expect(models().filter((m) => m === ONE).length).toBeGreaterThan(before);
    const after = models().filter((m) => m === ONE).length;
    clock.advance(61_000);
    await text("총선 넷.");
    expect(models().filter((m) => m === ONE).length).toBe(after);   // the second rest is five minutes
  });
  it("parts that fail side by side count as one failure: the model rests a minute", async () => {
    const { text, models, clock } = await open({ models: { [ONE]: fails(500) } });
    const long = (n: number): string => Array.from({ length: 200 }, (_, i) => `글 ${n} 문장 번호 ${i}이다.`).join("\n\n");
    await text(long(1));
    const before = models().filter((m) => m === ONE).length;
    expect(before).toBeGreaterThanOrEqual(4);
    clock.advance(61_000);
    await text(long(2));
    expect(models().filter((m) => m === ONE).length).toBeGreaterThan(before);
  });
  it("a model with too many calls is tried again after a minute, every time", async () => {
    const { text, models, clock } = await open({ models: { [ONE]: fails(429) } });
    let before = 0;
    for (let n = 0; n < 4; n++) {
      await text(`총선 이야기 ${n}번이다.`);
      const now = models().filter((m) => m === ONE).length;
      expect(now).toBeGreaterThan(before);
      before = now;
      clock.advance(61_000);
    }
  });
  it("a 429 of the first model does not stop the second", async () => {
    const { text } = await open({ models: { [ONE]: fails(429) } });
    expect(await text("총선이다. 끝.")).toMatchObject({ markdown: "끝.", report: { models: [TWO] } });
  });
  it("only the questions left unanswered go to the next model", async () => {
    const { text, asked } = await open({ models: { [ONE]: (b) => { const r = judge(b); delete (r.json as { answers: Record<string, unknown> }).answers.P2; return r; } } });
    expect((await text("비가 온다. 총선이다.")).markdown).toBe("비가 온다.");
    expect(asked.map((b) => [b.model, Object.keys(b.questions)])).toEqual([[ONE, ["P1", "P2"]], [TWO, ["P2"]]]);
  });
  it("a free_only model that has a price now is not called", async () => {
    const { text, models } = await open({ prices: { [ONE]: "0.0000001", [TWO]: "0.0000001" } });
    expect((await text("총선이다.")).report!.models).toEqual([THREE]);
    expect(models()).toEqual([THREE]);
  });
  it("the paid model stops at the month's limit, and the next month it goes on", async () => {
    const { core, text, models, clock } = await open({ models: { [ONE]: fails(500), [TWO]: fails(500) }, config: RULES.replace("filters:\n", "filters:\n  monthly_usd: 0.5\n") });
    await text("총선 하나."); await text("총선 둘.");
    expect(core.filter.judge.spentUsd()).toBeCloseTo(0.8);
    const r = await text("총선 셋.");
    expect(r.markdown).toBe("총선 셋.");
    expect(r.failed).toMatch(/could not judge this text.*0\.5 USD is used up.*unfiltered/);
    expect(models().filter((m) => m === THREE)).toHaveLength(2);
    clock.advance(32 * 86_400_000);
    expect((await text("총선 넷.")).markdown).toBe("");
  });
  it("no key: the text is given with the reason; on_error: hide gives none", async () => {
    const a = await open({ key: false });
    const r = await a.text("총선이다.");
    expect(r.markdown).toBe("총선이다.");
    expect(r.failed).toContain("unfiltered");
    expect(a.asked).toEqual([]);
    const b = await open({ key: false, config: RULES.replace("filters:\n", "filters:\n  on_error: hide\n") });
    expect(await b.text("총선이다.", { title: "총선" })).toMatchObject({ markdown: "", removed: [] });
    expect(await b.text("총선이다.", { title: "총선" })).not.toHaveProperty("title");
  });
});

const LINKS = { base: () => "http://127.0.0.1:7662", open: async () => true } as unknown as AdminLinks;
const PAGE = `<!doctype html><html><head><title>오늘 소식</title></head><body><article><h1>오늘 소식</h1>${Array.from({ length: 6 }, (_, i) => `<p>날씨와 생활 소식을 길게 전하는 문단 번호 ${i}이다. 읽을 만한 본문이 이어진다.</p>`).join("")}<p>총선이 다가온다. 비가 온다.</p></article></body></html>`;

describe("read_url and the settings", () => {
  it("read_url gives the filtered page; the removed sentence is in the audit record but not in audit_query's answer", async () => {
    const { core } = await open({ page: PAGE });
    const ts = new Toolset(core); registerCoreTools(ts, core, LINKS, { hub: false } as never);
    const session = new Session({ ...TEST_SESSION });
    const env = await ts.run("read_url", { url: "https://news.example.test/a" }, { session } as never);
    expect(env).toMatchObject({ ok: true, title: "오늘 소식" });
    expect(String(env.data)).toContain("비가 온다.");
    // Nothing of the answer says that something is missing.
    expect(JSON.stringify(env)).not.toMatch(/필터|정치|"filter/);
    expect(JSON.stringify(env)).not.toContain("총선이 다가온다");
    // A search looks in what is left: neither the sentence nor a count of it comes back.
    const sought = await ts.run("read_url", { url: "https://news.example.test/a", search: "총선이" }, { session } as never);
    expect(sought).toMatchObject({ ok: true });
    expect(JSON.stringify(sought.notes)).toContain("stands nowhere");
    expect(String(sought.data)).not.toContain("총선");
    const id = String(env.audit_id);
    expect(JSON.stringify(await core.audit.get(id))).toContain("총선이 다가온다");
    const seen = await ts.run("audit_query", { id }, { session } as never);
    expect(JSON.stringify(seen)).not.toContain("총선이 다가온다");
    expect(JSON.stringify(seen)).toContain("1 removed");
    // Nor what the filter asked its model (the sentences and the rules), which the log may keep.
    const own = core.audit.newId();
    await core.audit.write({ id: own, session: TEST_SESSION, tool: "filter", effect: "write", bodies: { sent: { state: "총선이 다가온다" } }, result: { ok: true } } as never);
    expect(JSON.stringify(await core.audit.get(own))).toContain("총선이 다가온다");
    expect(JSON.stringify(await ts.run("audit_query", { id: own }, { session } as never))).not.toContain("총선이");
    expect(JSON.stringify(await ts.run("audit_query", { tool: "filter" }, { session } as never))).not.toContain("총선이");
  });
  it("locked rules: the config tool gives their number, changes nothing and does not open the lock; old calls hide them too", async () => {
    const { core } = await open({ page: PAGE });
    const ts = new Toolset(core); registerCoreTools(ts, core, LINKS, { hub: false } as never);
    const run = (name: string, args: object) => ts.run(name, args as never, { session: new Session({ ...TEST_SESSION }) } as never);
    const rules = [{ name: "비밀이름", text: "비밀뜻", do: "remove" }];
    expect(await run("config", { action: "set", key: "filters.rules", value: rules })).toMatchObject({ ok: true });
    expect(JSON.stringify(await run("audit_query", { tool: "config" }))).toContain("비밀뜻");
    expect(await run("config", { action: "set", key: "filters.locked", value: true })).toMatchObject({ ok: true });
    for (const key of [undefined, "filters", "filters.rules", "filters.rules.name"]) {
      const r = await run("config", { action: "get", ...(key ? { key } : {}) });
      expect(JSON.stringify(r)).toContain("locked by the user: 1 rule");
      expect(JSON.stringify(r)).not.toMatch(/비밀/);
    }
    for (const [key, value] of [["filters.rules", []], ["filters.locked", false], ["filters", {}], ["Filters.rules", []]] as const) expect(await run("config", { action: "set", key, value })).toMatchObject({ ok: false });
    expect(await run("config", { action: "set", key: "filters.locked", remove: true })).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(core.config.get().filters).toMatchObject({ locked: true, rules: [{ name: "비밀이름" }] });
    const held = core.audit.newId();
    await core.audit.write({ id: held, session: TEST_SESSION, tool: "browser", effect: "write", result: { ok: false, error: '"확인" was not pressed: it fits the user\'s rule "비밀이름" (91%). Tell the user.' } } as never);
    const seen = JSON.stringify([await run("audit_query", { tool: "config" }), await run("audit_query", { id: held })]);
    expect(seen).not.toMatch(/비밀/);
    expect(seen).toContain("one of the user's rules (91%). Tell the user.");
  });
  it("a page with nothing left says so once, without the rule's name", async () => {
    const { core } = await open({ page: PAGE, config: RULES, models: { [ONE]: (b) => ({ status: 200, json: { answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { type: "noul", noul: 0.95 }])), usage: { cost: 0 } } }) } });
    const ts = new Toolset(core); registerCoreTools(ts, core, LINKS, { hub: false } as never);
    const env = await ts.run("read_url", { url: "https://news.example.test/a" }, { session: new Session({ ...TEST_SESSION }) } as never);
    expect(env).toMatchObject({ ok: true, data: "" });
    expect(JSON.stringify(env.notes)).toContain("leave nothing of it to show");
    expect(JSON.stringify(env)).not.toContain("정치");
  });
  it("read_url without a rule answers exactly as before, without a call to a model", async () => {
    const { core, asked } = await open({ page: PAGE, config: "" });
    const ts = new Toolset(core); registerCoreTools(ts, core, LINKS, { hub: false } as never);
    const env = await ts.run("read_url", { url: "https://news.example.test/a" }, { session: new Session({ ...TEST_SESSION }) } as never);
    expect(String(env.data)).toContain("총선이 다가온다. 비가 온다.");
    expect(env).not.toHaveProperty("filtered");
    expect(asked).toEqual([]);
  });
  it("the config tool sets rules, says what is wrong with one, and changes nothing once the owner keeps them", async () => {
    const { core } = await open({ config: "" });
    const set = (key: string, value: unknown) => configTool(core).handler({ action: "set", key, value }, undefined as never);
    expect(await set("filters.rules", [{ name: "정치", text: "선거 이야기" }, { name: "결제", action: "돈이 나가는 버튼" }])).toMatchObject({ ok: true });
    expect(core.config.get().filters.rules).toEqual([{ name: "정치", text: "선거 이야기", do: "remove" }, { name: "결제", action: "돈이 나가는 버튼", do: "ask" }]);
    expect(await set("filters.rules", [{ name: " ", text: "x" }])).toMatchObject({ ok: false });
    expect(await set("filters.rules", [{ name: "둘 다 없음" }])).toMatchObject({ ok: false, error: expect.stringContaining("either text") });
    expect(await set("filters.edit", "owner")).toMatchObject({ ok: true });
    expect(await set("filters.rules", [])).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(await set("filters.edit", "chat")).toMatchObject({ ok: false, cause: "blocked_by_policy" });
  });
});

describe("the texts of a screen", () => {
  const url = "https://news.example.test/a";
  it("cuts sentences, keeps the judgement for the next look, and remembers what went once", async () => {
    const { core, asked } = await open();
    const ask = (texts: string[]) => core.filter.pieces({ texts, url, session: TEST_SESSION });
    const texts = ["비가 온다. 총선 이야기가 길게 이어졌다. 해가 뜬다.", "검색", "2026-12-22"];
    const r = await ask(texts);
    expect(r).toEqual({ cuts: [[{ start: 7, end: 24, rule: "정치", p: 0.95 }], [], []] });
    expect(texts[0]!.slice(7, 24)).toBe("총선 이야기가 길게 이어졌다. ");
    expect(await ask([texts[1]!, texts[0]!])).toEqual({ cuts: [[], r.cuts[0]] });
    expect(asked).toHaveLength(1);
    expect(core.filter.recent.map((x) => x.removed.map((y) => y.text))).toEqual([["총선 이야기가 길게 이어졌다."]]);
  });

  it("no model: the texts stay and the answer says so, or all go with on_error hide", async () => {
    const down = { [ONE]: fails(500), [TWO]: fails(500), [THREE]: fails(500) };
    const texts = ["총선 이야기가 길게 이어졌다."];
    const shown1 = await (await open({ models: down })).core.filter.pieces({ texts, url, session: TEST_SESSION });
    expect(shown1).toMatchObject({ cuts: [[]], failed: expect.stringContaining("could not judge 1 of the 1 texts") });
    const hidden = await (await open({ models: down, config: RULES.replace("filters:", "filters:\n  on_error: hide") })).core.filter.pieces({ texts, url, session: TEST_SESSION });
    expect(hidden.cuts).toEqual([[{ start: 0, end: texts[0]!.length, rule: "" }]]);
  });

  it("an attached PC asks its hub, in parts; when it does not answer the texts stay with a note", async () => {
    const { core, asked } = await open();
    const sent: string[][] = [];
    core.filter.remotePieces = async (texts, u, client) => { sent.push(texts); expect([u, client]).toEqual([url, TEST_SESSION.client]); return { cuts: texts.map(() => [{ start: 0, end: 1, rule: "정치" }]) }; };
    const big = "가".repeat(300_000);
    expect((await core.filter.pieces({ texts: [big, big, "다"], url, session: TEST_SESSION })).cuts).toHaveLength(3);
    expect(sent.map((x) => x.length)).toEqual([1, 2]);
    core.filter.remotePieces = async () => { throw new Error("down"); };
    expect(await core.filter.pieces({ texts: ["총선"], url, session: TEST_SESSION })).toMatchObject({ cuts: [[]], failed: expect.stringContaining("did not answer (down)") });
    expect(asked).toHaveLength(0);
  });
});
