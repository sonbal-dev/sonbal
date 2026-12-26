// seoulair_days: a month per request of the city's statistics page, put together to days with the ministry's grades.
import { describe, expect, it } from "vitest";
import { gradeOf } from "../../connectors/seoulair/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const MONTHS: Record<string, unknown[]> = {
  "202301": [{ msrstename: "서울시 평균", day1: 30, day2: 81, day31: 151 }, { msrstename: "강남구", day1: 10 }],
  "202302": [{ msrstename: "서울시 평균", day1: 95, day3: 80 }, { msrstename: "강남구" }],
};
async function run(args: Record<string, unknown>) {
  const seen: Array<Record<string, unknown>> = [];
  const c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => { const b = JSON.parse(r.body!) as Record<string, unknown>; seen.push(b); return { status: 200, text: JSON.stringify({ paging: "", list: MONTHS[String(b.searchDate)] ?? [] }), headers: { "content-type": "text/html;charset=UTF-8" } }; },
  });
  const env = await c.registry.get("seoulair")!.module.tools!.days!.handler(args, c.pipeline.context("seoulair", undefined, { tool: "seoulair_days", session: TEST_SESSION, mode: "get" }));
  return { env, seen, data: env.data as Record<string, any> };
}

describe("seoulair_days", () => {
  it("counts the days of each grade over the months, and lists only the bad ones when asked", async () => {
    const { env, seen, data } = await run({ from: "2023-01", to: "2023-02", only: "나쁨" });
    expect(env, String(env.error)).toMatchObject({ ok: true, unit: "µg/m³" });
    expect(seen.map((b) => [b.searchDate, b.pollutantType])).toEqual([["202301", "pm10"], ["202302", "pm10"]]);
    expect(data).toMatchObject({ days_counted: 5, days_by_grade: { 좋음: 1, 보통: 1, 나쁨: 2, "매우 나쁨": 1 }, highest: { date: "2023-01-31", value: 151 } });
    expect(data.days).toEqual([{ date: "2023-01-02", value: 81, grade: "나쁨" }, { date: "2023-01-31", value: 151, grade: "매우 나쁨" }, { date: "2023-02-01", value: 95, grade: "나쁨" }]);
    expect(env.note).toMatch(/of all 5 days/);
  });
  it("keeps to the days asked, takes a district, and says which month has no values", async () => {
    expect((await run({ from: "2023-01-02", to: "2023-02-01" })).data.days.map((d: { date: string }) => d.date)).toEqual(["2023-01-02", "2023-01-31", "2023-02-01"]);
    const gu = await run({ from: "2023-01", to: "2023-02", place: "강남구" });
    expect(gu.data.days).toEqual([{ date: "2023-01-01", value: 10, grade: "좋음" }]);
    expect(gu.env.note).toContain("no values for 2023-02");
    expect(gu.env.note).toContain("30 days have no value: 2023-01-02 to 2023-01-31");
    expect((await run({ from: "2023-01-31", to: "2023-02-04" })).env.note).toContain("2 days have no value: 2023-02-02, 2023-02-04");
  });
  it("refuses a place it does not have with the ones it has, and too many months before asking", async () => {
    expect((await run({ from: "2023-01", to: "2023-01", place: "부산" })).env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("서울시 평균, 강남구") });
    const long = await run({ from: "2020-01", to: "2024-01" });
    expect(long.env).toMatchObject({ ok: false, error: expect.stringContaining("at most 36") });
    expect(long.seen).toEqual([]);
    expect((await run({ from: "2023-01", item: "o3", only: "나쁨" })).env.ok).toBe(false);
  });
  it("grades as the ministry does", () => {
    expect([30, 31, 80, 81, 150, 151].map((v) => gradeOf("pm10", v))).toEqual(["좋음", "보통", "보통", "나쁨", "나쁨", "매우 나쁨"]);
    expect([15, 16, 35, 36, 75, 76].map((v) => gradeOf("pm25", v))).toEqual(["좋음", "보통", "보통", "나쁨", "나쁨", "매우 나쁨"]);
    expect(gradeOf("o3", 0.1)).toBeUndefined();
  });
});
