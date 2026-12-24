// Judgements kept per sentence: what was judged within 30 days is not asked about again, on a page or on a screen.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../src/core/index.js";
import { fakeClock } from "../helpers/clock.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const MODEL = "perplexity/pplx-decider-v1.3:free";
const config = (model = MODEL): string => `filters:\n  models: [{ id: "${model}" }]\n  rules:\n    - { name: 정치, text: "정당과 선거 이야기", do: remove }\n`;
interface Body { state: string; questions: Record<string, unknown> }
const cores: Core[] = [];
afterEach(async () => { while (cores.length > 0) await cores.pop()!.close(); });

async function open(o: { saved?: string; model?: string; clock?: ReturnType<typeof fakeClock> } = {}) {
  const asked: Body[] = [];
  const clock = o.clock ?? fakeClock();
  const core = await testCore({
    clock, builtinDir: REPO_CONNECTORS, config: config(o.model), secrets: { "openrouter.default.api_key": "sk-or-test-0123456789abcdef" },
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    respond: (r: Recorded) => {
      if (r.url.pathname !== "/api/v1/decisions") return { status: 200, json: { data: [] } };
      const b = JSON.parse(r.body!) as Body;
      asked.push(b);
      const line = (k: string): string => new RegExp(`^\\[${k.slice(1)}\\] (.*)$`, "m").exec(b.state)?.[1] ?? "";
      return { status: 200, json: { answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { noul: line(k).includes("총선") ? 0.95 : 0.02 }])), usage: { cost: 0 } } };
    },
  });
  cores.push(core);
  if (o.saved !== undefined) writeFileSync(join(core.paths.state, "filter-scores.json"), o.saved);   // read when first needed
  const url = "https://news.example.test/a";
  const read = async (markdown: string, u = url): Promise<string> => (await core.filter.text({ markdown, url: u, session: TEST_SESSION })).markdown;
  const screen = (texts: string[], u = url) => core.filter.pieces({ texts, url: u, session: TEST_SESSION });
  /** The sentences the models were asked about since the last look. */
  const questions = (): string[] => asked.splice(0).flatMap((b) => Object.keys(b.questions).map((k) => new RegExp(`^\\[${k.slice(1)}\\] (.*)$`, "m").exec(b.state)![1]!));
  return { core, clock, read, screen, questions, asked };
}
const PAGE = "# 오늘의 여러 가지 소식 모음\n\n비가 온다는 예보가 나왔다. 총선 이야기가 길게 이어졌다. 내일은 날이 맑다고 한다.\n\n- [경제](https://news.example.test/e)\n";

describe("a sentence is judged once in 30 days", () => {
  it("a page that changed a little asks only about what is new, with its neighbours beside it", async () => {
    const { read, questions, asked } = await open();
    expect(await read(PAGE)).not.toContain("총선");
    expect(questions()).toHaveLength(5);
    const out = await read(PAGE.replace("내일은 날이 맑다고 한다.", "내일은 눈이 많이 내린다."));
    expect(asked[0]!.state).toContain("총선 이야기가 길게 이어졌다.");
    expect(questions()).toEqual(["내일은 눈이 많이 내린다."]);
    expect(out).toContain("비가 온다는 예보가 나왔다. 내일은 눈이 많이 내린다.");
  });

  it("a screenshot of a page that was read asks nothing, and the other way round", async () => {
    const { read, screen, questions } = await open();
    await read(PAGE);
    questions();
    const r = await screen(["비가 온다는 예보가 나왔다. 총선 이야기가 길게 이어졌다.", "경제"]);
    expect(r.cuts.map((c) => c.length)).toEqual([1, 0]);
    expect(questions()).toEqual([]);
    await screen(["새로 문을 연 식당이 붐빈다."]);
    questions();
    await read("**새로 문을 연** 식당이 붐빈다.");
    expect(questions()).toEqual([]);
  });

  it("a label counts on its own site only, a sentence that points back only after the same one", async () => {
    const { read, questions } = await open();
    await read("경제\n\n총선 후보가 입장을 냈다. 그는 이를 거부했다고 한다.");
    questions();
    await read("경제", "https://other.example.test/");
    expect(questions()).toEqual(["경제"]);
    await read("요리사가 새 식당을 열었다. 그는 이를 거부했다고 한다.");
    expect(questions()).toEqual(["요리사가 새 식당을 열었다.", "그는 이를 거부했다고 한다."]);
  });

  it("is written in the background every few minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { core, read } = await open();
      await read(PAGE);
      const file = join(core.paths.state, "filter-scores.json");
      expect(existsSync(file)).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8")).scores.length).toBeGreaterThanOrEqual(5));
    } finally { vi.useRealTimers(); }
  });

  it("is kept over a restart for 30 days, without a word of the page; other models judge anew", async () => {
    const clock = fakeClock();
    const first = await open({ clock });
    await first.read(PAGE);
    await first.core.close();
    cores.length = 0;
    const saved = readFileSync(join(first.core.paths.state, "filter-scores.json"), "utf8");
    expect(saved).not.toMatch(/총선|경제|정치/);
    const second = await open({ saved, clock });
    expect(await second.read(PAGE)).not.toContain("총선");
    expect(second.questions()).toEqual([]);
    clock.advance(29 * 24 * 3600_000);
    await second.read(PAGE);
    expect(second.questions()).toEqual([]);
    clock.advance(2 * 24 * 3600_000);
    await second.read(PAGE);
    expect(second.questions()).toHaveLength(5);
    clock.advance(-31 * 24 * 3600_000);
    const third = await open({ saved, clock, model: "typesafe/jev-1.16" });
    await third.read(PAGE);
    expect(third.questions()).toHaveLength(5);
  });
});
