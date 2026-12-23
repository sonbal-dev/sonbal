// The page's words beside a result: tab titles, dialogs, failures.
import { describe, expect, it } from "vitest";
import type { Envelope } from "../../src/core/types.js";
import { filterAsides, type RunFor } from "../../src/filter/asides.js";
import type { PiecesAnswer } from "../../src/filter/filter.js";
import { plainDoc } from "../../src/filter/segment.js";

const setup = () => {
  const asked: string[][] = [];
  const run = async (texts: string[]): Promise<PiecesAnswer> => {
    asked.push(texts);
    const doc = plainDoc(texts);
    return { cuts: doc.blocks.map((b) => b.units.map((id) => doc.units[id]!).filter((u) => u.text.includes("총선")).map((u) => ({ start: u.start - b.start, end: u.end - b.start, rule: "r" }))) };
  };
  const runFor: RunFor = (url) => (url.includes("free.example") ? undefined : { key: "r", run });
  return { asked, runFor };
};

describe("the page's words beside a result", () => {
  it("tab titles go, with the address that spells them; other tabs and sites without a rule stay", async () => {
    const { asked, runFor } = setup();
    const env = { ok: true, data: { tabs: [
      { tab: 1, url: "https://wiki.example/w/%EC%B4%9D%EC%84%A0", title: "총선 - 위키" },
      { tab: 2, url: "https://news.example/a/1", title: "총선 판세 분석" },
      { tab: 3, url: "https://cook.example/1", title: "김치찌개 끓이는 법" },
      { tab: 4, url: "https://free.example/1", title: "총선 이야기" },
    ] }, hints: ["browser_tabs use <tab> makes it current."] } as unknown as Envelope;
    expect(await filterAsides(env, "", runFor)).toBeUndefined();
    expect(env.data).toEqual({ tabs: [
      { tab: 1, url: "https://wiki.example/" },
      { tab: 2, url: "https://news.example/a/1" },
      { tab: 3, url: "https://cook.example/1", title: "김치찌개 끓이는 법" },
      { tab: 4, url: "https://free.example/1", title: "총선 이야기" },
    ] });
    expect(asked).toHaveLength(1);   // one question for all tabs the same rules hold for
    expect(asked[0]).not.toContain("총선 이야기");
  });

  it("what a dialog says, a downloaded file's name and what stands in a field", async () => {
    const { runFor } = setup();
    const env = { ok: true, data: { filled: "#a", value_now: "총선 후보 이름" }, browser_events: [{ dialog: "alert", message: "총선 특집이 열렸습니다", tab: 1 }, { download: "총선 공약집.pdf", path: "C:\\w\\a.pdf", size: 3 }],
      open_dialogs: [{ dialog_id: "d1", type: "confirm", message: "신청할까요?" }] } as unknown as Envelope;
    await filterAsides(env, "https://news.example/", runFor);
    expect(env.browser_events).toEqual([{ dialog: "alert", message: "", tab: 1 }, { download: "", path: "C:\\w\\a.pdf", size: 3 }]);
    expect(env.data).toEqual({ filled: "#a", value_now: "" });
    expect(env.open_dialogs).toEqual([{ dialog_id: "d1", type: "confirm", message: "신청할까요?" }]);
  });

  it("in a failure only what it quotes of the page is judged; Sonbal's own words stay", async () => {
    const { asked, runFor } = setup();
    const env = { ok: false, cause: "engine_failed", error: "strict mode violation: locator('a') resolved to 2 elements:\n 1) <a href=\"/1\">총선 후보 토론회 열려 오늘 밤</a>\n 2) <a href=\"/2\">김치찌개를 맛있게 끓이는 방법</a>",
      next_steps: ['Something lies over the element: <div id="c">총선 특집 페이지 바로 가기 안내</div>. Close it first.'] } as unknown as Envelope;
    await filterAsides(env, "https://news.example/", runFor);
    expect(env.error).toBe("strict mode violation: locator('a') resolved to 2 elements:\n 1) <a href=\"/1\"></a>\n 2) <a href=\"/2\">김치찌개를 맛있게 끓이는 방법</a>");
    expect(env.next_steps).toEqual(['Something lies over the element: <div id="c"></div>. Close it first.']);
    expect(asked.flat().join()).not.toMatch(/strict mode|Close it first/);
    const gone = { ok: false, cause: "upstream_error", error: "the site answered 404: 총선 기사를 찾을 수 없습니다. 홈으로 가기.", steps: [{ step: "fetch", ok: false, detail: "404: 총선 기사를 찾을 수 없습니다." }] } as unknown as Envelope;
    await filterAsides(gone, "https://news.example/", runFor);
    expect(gone.error).toBe("the site answered 404: 홈으로 가기.");
    expect(gone.steps).toEqual([{ step: "fetch", ok: false, detail: "404: " }]);
  });

  it("asks about nothing where no rule holds or nothing of the page is said", async () => {
    const { asked, runFor } = setup();
    const env = { ok: true, data: { clicked: "@e3", found: 'button "OK"' }, hints: [] } as unknown as Envelope;
    await filterAsides(env, "https://news.example/", runFor);
    await filterAsides({ ok: true, data: { title: "총선 이야기" } } as unknown as Envelope, "https://free.example/", runFor);
    expect(asked).toHaveLength(0);
  });
});
