import { describe, expect, it } from "vitest";
import { removeAtOf } from "../../src/filter/filter.js";
import { segment } from "../../src/filter/segment.js";
import { applyFilter, orphanCandidates, type RuleView, type Scores } from "../../src/filter/remove.js";

// Design: docs/design/2026-12-22-context-filter.md (나누기, 지우는 방법).
const POL: RuleView = { name: "정치", do: "remove", removeAt: 0.7, unsureAt: 0.5 };
const AD: RuleView = { name: "광고", do: "remove", removeAt: 0.7, unsureAt: 0.5 };

/** Scores by words in the unit's text: a unit holding the word gets that probability for the rule at that index. */
const by = (md: string, words: Array<[string, number, number?]>): Scores => {
  const s = new Map<number, number[]>();
  for (const u of segment(md).units) {
    const row: number[] = [];
    for (const [w, p, rule] of words) if (u.text.includes(w)) row[rule ?? 0] = p;
    if (row.length > 0) s.set(u.id, row);
  }
  return s;
};
const run = (md: string, words: Array<[string, number, number?]>, rules: RuleView[] = [POL], orphans: ReadonlySet<number> = new Set()) => {
  const doc = segment(md);
  return applyFilter(doc, rules, by(md, words), orphans);
};
const sentences = (md: string): string[] => segment(md).units.map((u) => u.text.trim());

it("goes at 0.7 unless the rule says otherwise", () => {
  expect([removeAtOf({ name: "a", text: "b", do: "remove" }), removeAtOf({ name: "a", text: "b", do: "remove", remove_at: 0.85 })]).toEqual([0.7, 0.85]);
});

describe("segment", () => {
  it("cuts a paragraph into sentences, not at numbers, dates, abbreviations or initials", () => {
    expect(sentences("금리는 3.5%로 유지됐다. 다음 회의는 2026. 12. 24. 열린다. Dr. Kim met J. Park at Apple Inc. offices. 끝이다!"))
      .toEqual(["금리는 3.5%로 유지됐다.", "다음 회의는 2026. 12. 24. 열린다.", "Dr. Kim met J. Park at Apple Inc. offices.", "끝이다!"]);
  });
  it("keeps a quotation with its speaker, a link, inline code and bold text in one piece", () => {
    expect(sentences('그는 "나가겠다. 꼭 이긴다."라고 말했다. 다음 줄이다.')).toEqual(['그는 "나가겠다. 꼭 이긴다."라고 말했다.', "다음 줄이다."]);
    expect(sentences("[첫째. 둘째.](https://a.test/x?y=1. 2) 뒤다. `a. b` 코드다. **굵게 하나. 굵게 둘.** 끝."))
      .toEqual(["[첫째. 둘째.](https://a.test/x?y=1. 2) 뒤다.", "`a. b` 코드다.", "**굵게 하나. 굵게 둘.** 끝."]);
  });
  it("does not ask about separators, table headers and pieces without words", () => {
    const d = segment("| 이름 | 값 |\n|---|---|\n| 총선 | 3 |\n| 12 | 34 |\n\n---\n\n![](https://a.test/p.png)\n");
    expect(d.units.filter((u) => u.ask).map((u) => u.text.trim())).toEqual(["| 총선 | 3 |"]);
  });
  it("the pieces cover the text: what is outside them is only white space", () => {
    const md = "# 제목\r\n\r\n첫 문장. 둘째 문장.  \r\n셋째 줄\n- 하나\n  - 둘\n\n> 인용. 두 번째.\n\n```js\na. b\n\nc\n```\n1. 번호\n\n| a | b |\n|:-|-:|\n| x | y |\n마지막";
    const d = segment(md);
    let at = 0, gaps = "";
    for (const u of d.units) { expect(u.start).toBeGreaterThanOrEqual(at); gaps += md.slice(at, u.start); expect(md.slice(u.start, u.end)).toBe(u.text); at = u.end; }
    gaps += md.slice(at);
    expect(segment("[\n\n가나\n\n](https://a.test/1)[\n\n다라\n\n](https://a.test/2)").units.map((u) => u.text.trim())).toEqual(["가나", "다라"]);
    expect(gaps.replace(/[\s|:-]/g, "")).toBe("");
  });
});

describe("applyFilter", () => {
  it("returns the text unchanged, character for character, when nothing is hit", () => {
    const md = "# 제목\r\n\n문장 하나.  \n둘.\n\n\n- 가\n- 나\n";
    const r = run(md, []);
    expect(r.markdown).toBe(md);
    expect(r).toMatchObject({ removed: [], counts: [] });
  });
  it("takes neighbouring sentences out without a trace and keeps the rest as written", () => {
    const r = run("비가 온다. 총선이 다가온다. 총선 후보가 나왔다. 내일은 맑다.", [["총선", 0.95]]);
    expect(r.markdown).toBe("비가 온다. 내일은 맑다.");
    expect(r.counts).toEqual([{ rule: "정치", removed: 2, unsure: 0 }]);
    expect(r.removed.map((x) => x.text)).toEqual(["총선이 다가온다.", "총선 후보가 나왔다."]);
  });
  it("neighbours hit by different rules are counted for each", () => {
    const r = run("총선이다. 쿠폰을 드려요. 끝이다.", [["총선", 0.97], ["쿠폰", 0.9, 1]], [POL, AD]);
    expect(r.markdown).toBe("끝이다.");
    expect(r.counts.map((c) => [c.rule, c.removed])).toEqual([["정치", 1], ["광고", 1]]);
  });
  it("a sentence between two removed ones goes too when it is at least unsure, and stays when it is clearly not", () => {
    expect(run("총선 하나. 사이 문장이다. 총선 둘.", [["총선", 0.97], ["사이", 0.6]]).markdown).toBe("");
    expect(run("총선 하나. 사이 문장이다. 총선 둘.", [["총선", 0.97], ["사이", 0.2]]).markdown).toBe("사이 문장이다.");
  });
  it("an unsure sentence stays as written and is only counted", () => {
    const r = run("총선 이야기 같다. 끝.", [["총선", 0.6]]);
    expect(r.markdown).toBe("총선 이야기 같다. 끝.");
    expect(r.counts).toEqual([{ rule: "정치", removed: 0, unsure: 1 }]);
  });
  it("a label of a word or two has to be surer than a sentence", () => {
    const md = "- [경제](https://a.test/politics/economy)\n- 총선\n\n총선이다.\n";
    expect(run(md, [["경제", 0.85], ["총선", 0.89]]).markdown).toBe("- [경제](https://a.test/politics/economy)\n- 총선\n");
    expect(run(md, [["경제", 0.89], ["총선", 0.9]]).markdown).toBe("- [경제](https://a.test/politics/economy)\n");
  });
  it("do: mark keeps the text and only notes it", () => {
    expect(run("총선이다. 끝.", [["총선", 0.97]], [{ ...POL, do: "mark" }]).markdown).toBe("총선이다. [필터 표시: 정치] 끝.");
  });
  it("finds the sentence that points back to a removed one, and removes it when the model says it cannot stand alone", () => {
    const md = "총선에 나선다. 그는 곧 뜻을 밝힌다. 이에 대해 말이 많다. 비가 온다. 하지만 춥다.";
    const doc = segment(md), s = by(md, [["총선", 0.97]]);
    const c = orphanCandidates(doc, [POL], s);
    expect(c.map((x) => [doc.units[x.id]!.text.trim(), doc.units[x.after]!.text.trim()]))
      .toEqual([["그는 곧 뜻을 밝힌다.", "총선에 나선다."], ["이에 대해 말이 많다.", "그는 곧 뜻을 밝힌다."]]);
    expect(applyFilter(doc, [POL], s, new Set(c.map((x) => x.id))).markdown).toBe("비가 온다. 하지만 춥다.");
  });
  it("a sentence does not go when the one it points back to stayed", () => {
    const md = "총선에 나선다. 그는 곧 뜻을 밝힌다. 이에 대해 말이 많다.";
    expect(applyFilter(segment(md), [POL], by(md, [["총선", 0.97]]), new Set([2])).markdown).toBe("그는 곧 뜻을 밝힌다. 이에 대해 말이 많다.");
  });
  it("a heading goes with its emptied section", () => {
    const r = run("# 뉴스\n\n날씨가 맑다.\n\n## 오늘의 여의도\n\n총선 하나.\n\n총선 둘. 총선 셋.\n\n## 경제\n\n금리가 올랐다.\n", [["총선", 0.97]]);
    expect(r.markdown).toBe("# 뉴스\n\n날씨가 맑다.\n\n## 경제\n\n금리가 올랐다.\n");
  });
  it("a hit heading over a section that stays goes alone", () => {
    expect(run("## 총선 특집\n\n금리가 올랐다.\n", [["총선", 0.97]]).markdown).toBe("금리가 올랐다.\n");
  });
  it("a heading with nothing under it stays unless it is hit itself", () => {
    expect(run("총선이다.\n\n## 빈 제목\n", [["총선", 0.97]]).markdown).toBe("## 빈 제목\n");
  });
  it("list items: the numbers of the rest stay, a parent with children left keeps its place", () => {
    expect(run("1. 날씨\n2. 총선 가\n3. 총선 나\n4. 경제\n", [["총선", 0.97]]).markdown).toBe("1. 날씨\n4. 경제\n");
    expect(run("- 총선 묶음\n  - 금리\n  - 총선 후보\n- 날씨\n", [["총선", 0.97]]).markdown)
      .toBe("-\n  - 금리\n- 날씨\n");
    expect(run("- 총선 묶음\n  - 총선 후보\n- 날씨\n", [["총선", 0.97]]).markdown).toBe("- 날씨\n");
  });
  it("table rows go and the header stays; an emptied table goes as a whole", () => {
    const t = "| 제목 | 조회 |\n|---|---|\n| 총선 | 1 |\n| 날씨 | 2 |\n| 총선 둘 | 3 |\n\n끝.\n";
    expect(run(t, [["총선", 0.97]]).markdown).toBe("| 제목 | 조회 |\n|---|---|\n| 날씨 | 2 |\n\n끝.\n");
    expect(run("앞.\n\n| 제목 |\n|---|\n| 총선 |\n\n끝.\n", [["총선", 0.97]]).markdown).toBe("앞.\n\n끝.\n");
  });
  it("a marked row is noted below the table, never inside it", () => {
    expect(run("| 제목 |\n|---|\n| 총선 |\n| 날씨 |\n", [["총선", 0.97]], [{ ...POL, do: "mark" }]).markdown).toBe("| 제목 |\n|---|\n| 총선 |\n| 날씨 |\n\n[필터 표시: 정치, 표 1행째]\n");
  });
  it("the line right after a table stays where it was", () => {
    expect(run("| 제목 |\n|---|\n| 총선 |\n| 날씨 |\n이어진 줄.\n", [["총선", 0.97]]).markdown).toBe("| 제목 |\n|---|\n| 날씨 |\n이어진 줄.\n");
  });
  it("a link spread over several lines (a news card) goes with what it holds", () => {
    const card = (t: string, n: number): string => `[\n\n${t}\n\n](https://a.test/${n})`;
    expect(run(`앞.\n\n${card("총선 하나", 1)}${card("총선 둘", 2)}\n\n${card("날씨 셋", 3)}\n`, [["총선", 0.97]]).markdown).toBe(`앞.\n\n${card("날씨 셋", 3)}\n`);
    expect(run("[**총선 제목**\n\n총선 본문이다.\n\n](https://a.test/1)\n\n끝.\n", [["총선", 0.97]]).markdown).toBe("끝.\n");
    // Something of the card stays: so does its link.
    expect(run(`${card("총선 하나\n\n날씨다.", 1)}\n`, [["총선", 0.97]]).markdown).toBe("[\n\n날씨다.\n\n](https://a.test/1)\n");
  });
  it("a paragraph inside a list item takes its indentation along", () => {
    expect(run("-   \n\n    총선 하나.\n\n    12:47 기자\n", [["총선", 0.97]]).markdown).toBe("-   \n\n    12:47 기자\n");
  });
  it("code and a quotation stay or go as a whole", () => {
    expect(run("```\n총선. 코드\n둘째\n```\n끝.\n", [["총선", 0.97]]).markdown).toBe("끝.\n");
    expect(run("> 총선이다.\n> 둘째 줄.\n\n끝.\n", [["총선", 0.97]]).markdown).toBe("끝.\n");
  });
  it("closes the gap: the last sentence, one between two lines, a block between two others, the end of the text", () => {
    const cut = (md: string): string => run(md, [["총선", 0.97]]).markdown;
    expect(cut("비가 온다. 총선이다.")).toBe("비가 온다.");
    expect(cut("비가 온다. 총선이다.\n\n끝.\n")).toBe("비가 온다.\n\n끝.\n");
    expect(cut("비가 온다. 총선이다.\n내일은 맑다.\n")).toBe("비가 온다.\n내일은 맑다.\n");
    expect(cut("비가 온다.\n\n```\n총선\n```\n\n끝.\n")).toBe("비가 온다.\n\n끝.\n");
    expect(cut("비가 온다.\n```\n총선\n```\n끝.\n")).toBe("비가 온다.\n\n끝.\n");
    expect(cut("- 날씨\n- 총선\n\n끝.\n")).toBe("- 날씨\n\n끝.\n");
    expect(cut("비가 온다.\n\n총선이다.\n")).toBe("비가 온다.\n");
    expect(cut("비가 온다.\r\n\r\n총선이다.\r\n\r\n끝.\r\n")).toBe("비가 온다.\r\n\r\n끝.\r\n");
  });
  it("writes the notes in English when no rule has Korean in its name", () => {
    expect(run("Vote now. Rain today.", [["Vote", 0.9]], [{ ...POL, name: "politics", do: "mark" }]).markdown).toBe("Vote now. [filter note: politics] Rain today.");
  });
  it("whatever goes, every piece that stays is there as written, in order, and headers and code fences stay whole", () => {
    const md = "# 가나\n\n첫째 문장. 둘째 문장! 셋째 문장?\n이어진 줄.\n\n- 하나 항목\n  - 둘 항목\n    - 셋 항목\n- 넷 항목\n\n## 다라\n\n| 이름 | 수 |\n|---|---|\n| 갑을 | 1 |\n| 병정 | 2 |\n\n```\n코드 하나.\n```\n\n> 인용 문장.\n\n### 마바\n\n끝 문장. 진짜 끝.\n";
    const doc = segment(md);
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let n = 0; n < 500; n++) {
      const s = new Map(doc.units.filter((u) => u.ask).map((u) => [u.id, [rnd() < 0.4 ? 0.97 : 0.1]]));
      const r = applyFilter(doc, [POL], s, new Set());
      const goneTexts = r.removed.map((x) => x.text);
      let at = 0;
      for (const u of doc.units) {
        const t = u.text.trim();
        if (goneTexts.includes(t) || !u.ask) continue;
        const found = r.markdown.indexOf(t, at);
        expect(found, `${t} in\n${r.markdown}`).toBeGreaterThanOrEqual(0);
        at = found + t.length;
      }
      for (const t of goneTexts) expect(r.markdown).not.toContain(t);
      expect((r.markdown.match(/```/g)?.length ?? 0) % 2).toBe(0);
      expect(r.markdown.includes("| 이름 | 수 |")).toBe(r.markdown.includes("|---|---|"));
      expect(r.markdown).not.toMatch(/\n{4,}/);
      expect(r.markdown).not.toMatch(/필터|filter|[ \t]\n(?!.)|^\n/);
      if (r.markdown !== "") expect(r.markdown.endsWith("\n")).toBe(md.endsWith("\n"));
    }
  });
});

describe("a rule's name in a note", () => {
  it("cannot end the note early or turn it into a link", () => {
    const rule: RuleView = { ...POL, name: "정당, 선거 [국회]", do: "mark" };
    expect(run("총선이 열린다. 날씨는 맑다.", [["총선", 0.97]], [rule]).markdown).toBe("총선이 열린다. [필터 표시: 정당, 선거 (국회)] 날씨는 맑다.");
  });
});
