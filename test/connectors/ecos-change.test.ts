// ecos_change: every item of a Bank of Korea table over one span against the span a year (or just) before.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const NAMES: Record<string, [string, string]> = { "*AA": ["총지수", ""], "3AA": ["공산품", "*AA"], "31AA": ["반도체", "3AA"], "32AA": ["신발", "3AA"], "33AA": ["새 품목", "3AA"] };
const LEVEL: Record<string, [number, number]> = { "*AA": [100, 150], "3AA": [100, 150], "31AA": [100, 300], "32AA": [100, 80], "33AA": [0, 50] };
const months = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let n = Number(from.slice(0, 4)) * 12 + Number(from.slice(4)) - 1; n <= Number(to.slice(0, 4)) * 12 + Number(to.slice(4)) - 1; n++) out.push(`${Math.floor(n / 12)}${String(n % 12 + 1).padStart(2, "0")}`);
  return out;
};
async function ecos(args: Record<string, unknown>, now = Date.UTC(2026, 11, 25, 3)) {
  const asked: string[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "ecos.default.api_key": "fakeEcosKey123456" }, clock: fakeClock(now), respond: (r) => {
    const p = decodeURIComponent(r.url.pathname).split("/");
    if (p[2] === "StatisticItemList") return { status: 200, json: { StatisticItemList: { list_total_count: 5, row: Object.entries(NAMES).map(([c, [n, up]]) => ({ ITEM_CODE: c, ITEM_NAME: n, P_ITEM_CODE: up || null, P_ITEM_NAME: NAMES[up]?.[0] ?? null })) } } };
    const [from, to] = [p[10]!, p[11]!];
    asked.push(`${from}-${to}`);
    // The newest month out is 202611.
    const row = months(from, to).filter((m) => m <= "202611").flatMap((m) => Object.entries(LEVEL).filter(([, v]) => m >= "2026" || v[0] > 0)
      .map(([c, v]) => ({ STAT_NAME: "3.3.1.1.1. 수출금액지수", ITEM_CODE1: c, ITEM_NAME1: NAMES[c]![0], ITEM_CODE2: null, UNIT_NAME: "2020=100", TIME: m, DATA_VALUE: String(v[m >= "2026" ? 1 : 0]) })));
    return { status: 200, json: { StatisticSearch: { list_total_count: row.length, row } } };
  } });
  const env = await core.registry.get("ecos")!.module.tools!.change!.handler(args, core.pipeline.context("ecos", undefined, GET));
  return { env, asked };
}

describe("ecos_change", () => {
  it("ranks the single items of a table by their change on a year, over the months both years have", async () => {
    const { env, asked } = await ecos({ stat_code: "403y001" });
    expect(asked.sort()).toEqual(["202501-202512", "202601-202612"]);
    expect(env).toMatchObject({ ok: true, table: "수출금액지수", compared: "202601 to 202611 with 202501 to 202511", total: { change_pct: 50, value: 150, before: 100 }, items: 2 });
    expect(env.data).toEqual([
      { rank: 1, item: "반도체", code: "31AA", group: "공산품", change_pct: 200, value: 300, before: 100 },
      { rank: 2, item: "신발", code: "32AA", group: "공산품", change_pct: -20, value: 80, before: 100 },
    ]);
  });

  it("the groups with level all, the falls first, and the span just before", async () => {
    const all = await ecos({ stat_code: "403Y001", level: "all", order: "fall", limit: 2 });
    expect((all.env.data as { item: string }[]).map((r) => r.item)).toEqual(["신발", "공산품"]);
    const prev = await ecos({ stat_code: "403Y001", start: "202611", end: "202611", against: "previous" });
    expect(prev.asked.sort()).toEqual(["202610-202610", "202611-202611"]);
    expect(prev.env).toMatchObject({ compared: "202611 to 202611 with 202610 to 202610", total: { change_pct: 0 } });
  });

  it("a span in the wrong form or backwards is refused without a request; an empty one says so", async () => {
    for (const a of [{ start: "2026-01" }, { start: "202606", end: "202601" }]) {
      const { env, asked } = await ecos({ stat_code: "403Y001", ...a });
      expect(env).toMatchObject({ ok: false, cause: "bad_request" });
      expect(asked).toEqual([]);
    }
    expect((await ecos({ stat_code: "403Y001", start: "202612", end: "202612" })).env).toMatchObject({ ok: true, data: [], note: expect.stringContaining("ecos_items") });
  });
});

it("items it could not compare are counted", async () => {
  const { env } = await ecos({ stat_code: "403y001" });
  expect(env.note).toMatch(/1 item.*(?:no value|not compared)/);
});

it("in January, before any figure of the year is out, the year before is compared; end alone begins with its own year", async () => {
  const jan = Date.UTC(2027, 0, 1, 3), { env, asked } = await ecos({ stat_code: "403Y001" }, jan);
  expect(env).toMatchObject({ ok: true, compared: "202601 to 202611 with 202501 to 202511", items: 2 });
  expect(env.note).toMatch(/^no figures of 2027 are out yet/); expect(asked).toContain("202601-202612");
  expect((await ecos({ stat_code: "403Y001", end: "202611" }, jan)).env).toMatchObject({ compared: "202601 to 202611 with 202501 to 202511" });
  expect((await ecos({ stat_code: "403Y001", start: "202701" }, jan)).env).toMatchObject({ data: [] });
});
