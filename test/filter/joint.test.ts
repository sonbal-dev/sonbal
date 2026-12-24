// Rules that take out alike are asked about in one question per sentence; which of them it was is asked afterwards, for the user's list only.
import { afterEach, describe, expect, it } from "vitest";
import type { TextRule } from "../../src/filter/filter.js";
import { joinRules } from "../../src/filter/joint.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import type { Core } from "../../src/core/index.js";

const rule = (name: string, more: Partial<TextRule> = {}): TextRule => ({ name, text: `${name} 이야기`, do: "remove", ...more });
const cores: Core[] = [];
afterEach(async () => { while (cores.length > 0) await cores.pop()!.close(); });

/** A model that knows 총선 for 정치 and 쿠폰 for 광고, also when a rule names both. */
async function open(rules: string) {
  const core = await testCore({ config: `filters:\n  rules:\n${rules}` });
  cores.push(core);
  const asked: Array<{ state: string; questions: Record<string, string> }> = [];
  core.filter.judge.ask = async (q) => {
    asked.push(q);
    const words = (key: string): string[] => { const t = new RegExp(`^규칙 ${key}: (.*)$`, "m").exec(q.state)?.[1] ?? ""; return [...(t.includes("정치") ? ["총선"] : []), ...(t.includes("광고") ? ["쿠폰"] : [])]; };
    const answers = new Map(Object.keys(q.questions).map((k) => { const l = new RegExp(`^\\[${k.slice(1)}\\] (.*)$`, "m").exec(q.state)?.[1] ?? ""; return [k, words(k[0]!).some((w) => l.includes(w)) ? 0.97 : 0.02] as const; }));
    return { answers, models: ["m"], usd: 0, why: [] };
  };
  return { core, asked, read: (markdown: string) => core.filter.text({ markdown, url: "https://news.example.test/a", session: TEST_SESSION }) };
}
const PAGE = "비가 온다고 한다. 총선 후보가 나왔다. 쿠폰을 바로 드린다. 내일은 날이 맑다.";

describe("one question for rules that take out alike", () => {
  it("joins only what is removed at the same line, four at most; a marking rule stays alone", () => {
    const of = (r: TextRule[]): string[][] => joinRules(r).map((j) => j.of.map((x) => x.name));
    expect(of([rule("가"), rule("나", { do: "mark" }), rule("다"), rule("라", { remove_at: 0.9 })])).toEqual([["가", "다"], ["나"], ["라"]]);
    expect(of(["가", "나", "다", "라", "마"].map((n) => rule(n)))).toEqual([["가", "나", "다", "라"], ["마"]]);
    const one = rule("가");
    expect(joinRules([one])[0]!.rule).toBe(one);
    expect(joinRules([rule("가"), rule("나")])[0]!.rule.text).toBe("다음 가운데 하나에라도 해당하는 말이다. (1) 가 이야기 (2) 나 이야기");
    expect(joinRules([{ name: "a", text: "Politics.", do: "remove" }, { name: "b", text: "Ads.", do: "remove" }])[0]!.rule.text).toBe("It fits at least one of these. (1) Politics. (2) Ads.");
  });

  it("asks once per sentence, takes out what fits either, and names the rule when the user opens the list", async () => {
    const { core, asked, read } = await open('    - { name: 정치, text: "정치 이야기" }\n    - { name: 광고, text: "광고 이야기" }\n');
    const r = await read(PAGE);
    expect(r.markdown).toBe("비가 온다고 한다. 내일은 날이 맑다.");
    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0]!.questions)).toEqual(["P1", "P2", "P3", "P4"]);
    core.filter.remember("https://news.example.test/a", r.removed);
    expect(core.filter.recent[0]!.removed.map((x) => x.rule)).toEqual(["정치 · 광고", "정치 · 광고"]);
    expect(asked).toHaveLength(1);
    await core.filter.nameRecent(20);
    expect(core.filter.recent[0]!.removed.map((x) => x.rule)).toEqual(["정치", "광고"]);
    await core.filter.nameRecent(20);
    expect(asked).toHaveLength(2);
    expect(asked[1]!.state).not.toContain("비가 온다");
  });

  it("a mark names its own rule in the text, and a list whose rules cannot be told apart keeps both names", async () => {
    const { core, read } = await open('    - { name: 정치, text: "정치 이야기" }\n    - { name: 광고, text: "광고 이야기" }\n    - { name: 표시, text: "정치 이야기", do: mark }\n');
    const r = await read("쿠폰을 바로 드린다. 내일은 날이 맑다.");
    core.filter.judge.ask = async () => ({ answers: new Map(), models: [], usd: 0, why: ["down"] });
    core.filter.remember("https://news.example.test/a", r.removed);
    await core.filter.nameRecent(20);
    expect(core.filter.recent[0]!.removed[0]!.rule).toBe("정치 · 광고");
  });
});
