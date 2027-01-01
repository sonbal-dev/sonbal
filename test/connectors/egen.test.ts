// egen_open_now: only what is open now, the nearest first, and no page more than needed.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { closedByRemark } from "../../connectors/egen/remark.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const row = (TITLE: string, DISTANCE2: number, OPERATIONYN = "Y") => ({ TITLE, DISTANCE2, OPERATIONYN, TOTAL_CNT: 40, TEL: "02-1", ADDRROAD: "길 1", TUESDAY: "09:00~18:00", WEDNESDAY: "09:00~22:00", CATEGORY2: "의원" });
async function run(args: Record<string, unknown>, pages: unknown[][], holidays: unknown[] = []) {
  const forms: Array<Record<string, string>> = [], paths: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey123456" }, respond: (r) => {
    if (r.url.host.includes("kakao")) return { status: 200, json: { documents: r.url.searchParams.get("query") === "없는곳" ? [] : [{ place_name: "화곡역", address_name: "서울 강서구", x: "126.84", y: "37.54" }] } };
    paths.push(r.url.pathname); forms.push(Object.fromEntries(new URLSearchParams(r.body!)));
    return { status: 200, json: { list: pages[forms.length - 1] ?? [] } };
  } });
  c.pipeline.setToolRunner(async () => ({ ok: true, data: holidays }));
  const env = await c.registry.get("egen")!.module.tools!.open_now!.handler(args, c.pipeline.context("egen", undefined, { tool: "egen_open_now", session: TEST_SESSION, mode: "get" }));
  return { env, data: env.data as Record<string, any>, forms, paths };
}

describe("egen_open_now", () => {
  it("lists the open ones nearest first and stops at the first closed one", async () => {
    const full = Array.from({ length: 10 }, (_, i) => row(`p${i}`, 3 - i / 10));
    const { env, data, forms, paths } = await run({ lat: 37.5, lon: 126.8 }, [full, [row("near", 0.2), row("shut", 0.1, "N")], [row("never", 0)]]);
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(paths[0]).toBe("/egen/retrieve_pharmacy_list.do");
    expect(forms.map((f) => f.currentPageNum)).toEqual(["1", "2"]);
    expect(data).toMatchObject({ open_now: 11, of: 40 });
    expect(data.list[0]).toMatchObject({ name: "near", km: 0.2, hours_today: "09:00~22:00" });
    expect(JSON.stringify(data)).not.toContain("shut");
  });
  it("finds a place by its name, and a clinic by its department", async () => {
    const { data, forms } = await run({ place: "화곡역", kind: "hospital", department: "소아과" }, [[row("c", 1)]]);
    expect(forms[0]).toMatchObject({ lat: "37.54", lon: "126.84", prtcode: "D002" });
    expect(data.near).toContain("화곡역");
  });
  it("names the ones that open first when nothing is open now", async () => {
    const later = (n: string, km: number, hours: string) => ({ ...row(n, km, "N"), TUESDAY: hours, WEDNESDAY: hours, THURSDAY: hours });
    const { data, forms } = await run({ lat: 1, lon: 1 }, [[row("x", 1, "N")], [later("ten", 0.1, "10:00~18:00"), later("nine", 0.9, "09:00~18:00"), later("over", 0.2, "00:00~00:01"), later("none", 0.3, "")]]);
    expect(forms.at(-1)).toMatchObject({ order: "distance" });
    expect(data.opens_next.map((r: { name: string }) => r.name)).toEqual(["nine", "ten"]);
  });
  it("goes by the hours for holidays on a public holiday", async () => {
    const day = (await testCore({ builtinDir: REPO_CONNECTORS })).clock.now(), date = new Date(day + 9 * 36e5).toISOString().slice(0, 10);
    const all = (n: string, HOLIDAY: string | null) => ({ ...row(n, 1, "N"), MONDAY: "09:00~18:00", TUESDAY: "09:00~18:00", WEDNESDAY: "09:00~18:00", THURSDAY: "09:00~18:00", HOLIDAY });
    const { env, data, forms } = await run({ lat: 1, lon: 1 }, [[row("x", 1, "N")], [all("shut", null), all("open", "23:50~23:59")]], [{ date, localName: "새해", name: "New Year's Day" }]);
    expect(forms.at(-1)).toMatchObject({ order: "distance", holidayY: "Y" });
    expect(data.opens_next).toMatchObject([{ name: "open", hours_today: "23:50~23:59" }]); expect(data.opens_next).toHaveLength(1);
    expect(env.note).toContain("Today is a public holiday (새해)");
  });
  it("says what to do when nothing is open, and refuses what it cannot look up", async () => {
    expect((await run({ lat: 1, lon: 1 }, [[row("x", 1, "N")]])).env).toMatchObject({ ok: true, data: { open_now: 0, list: [] }, note: expect.stringMatching(/119/) });
    for (const a of [{}, { place: "없는곳" }, { lat: 1, lon: 1, km: 5 }, { lat: 1, lon: 1, kind: "hospital", department: "점집" }]) expect((await run(a, [])).env, JSON.stringify(a)).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

// Remarks as places wrote them on 1 January 2027.
it("a place that says itself that it is closed today is not listed as open", async () => {
  const shut = ["주말 및 공휴일은 방문 전 전화 확인 휴게시간 13:00-13:50 1월 1일 / 구정 당일 / 추석 당일만 휴무", "신정, 설, 추석 운영하지 않음."];
  const open = ["토요일이 공휴일인 경우 토요일 진료시간이 적용됩니다. 공휴일에도 정상진료합니다.", "설/추석 당일은 휴무입니다.", "설날 및 추석 연휴 휴무. 그 밖의 공휴일은 정상진료.", "점심시간 13:00~14:00 2018년 3월1일부터 수요일,일요일(2일) 휴무",
    "12월25일(성탄절)은 휴무", "점심시간 12:30~13:30 08/15 광복절 휴무", "1월 1일 정상진료, 설날 휴무", "11월 1일 휴진", "휴게시간 13:00-14:00"];
  for (const r of shut) expect(closedByRemark(r, "2027-01-01", "새해"), r).toBe(true); for (const r of open) expect(closedByRemark(r, "2027-01-01", "새해"), r).toBe(false);
  expect(closedByRemark(open[1]!, "2027-02-07", "설날")).toBe(true); expect(closedByRemark("건설, 시설 휴무", "2027-02-07", "설날")).toBe(false);
  expect(closedByRemark(open[4]!, "2026-12-25", "크리스마스")).toBe(true); expect(closedByRemark(open[5]!, "2027-08-15", "광복절")).toBe(true);
  const date = new Date((await testCore({ builtinDir: REPO_CONNECTORS })).clock.now() + 9 * 36e5).toISOString().slice(0, 10), says = `${Number(date.slice(5, 7))}월 ${Number(date.slice(8))}일 휴무`;
  const list = [{ ...row("shut", 0.1), OPN_BIGO: says, HOLIDAY: "00:00~24:00" }, { ...row("open", 0.5), HOLIDAY: "00:00~24:00" }, row("no", 1, "N")];
  const { env, data } = await run({ lat: 1, lon: 1 }, [list], [{ date, localName: "새해" }]);
  expect(data).toMatchObject({ open_now: 1, list: [{ name: "open" }], remark_says_closed_today: [{ name: "shut", remark: says }] }); expect(env.note).toContain("remark_says_closed_today");
  expect((await run({ lat: 1, lon: 1 }, [list])).data).toMatchObject({ open_now: 2 });
});
