// krairport_flights: a day's flight board of a Korean airport, shared flights as one.
import { describe, expect, it } from "vitest";
import { airportOf, flightsOf } from "../../connectors/krairport/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const row = (o: Record<string, unknown>) => ({ STD: "0630", ETD: "0638", AIR_FLN: "KE1104", AIR_KOR: "대한항공", CITY: "GMP", VIA_KOR: "서울/김포", VIA_ENG: "GIMPO", RMK_KOR: "출발", GATE: "3", LINE: "D", CDSR_YN: "N", CDSR_MST_FL_NM: null, ...o });
const BOARD = [
  row({ STD: "1550", AIR_FLN: "LJ7048", AIR_KOR: "진에어", CITY: "KPO", VIA_KOR: "포항/포항경주", VIA_ENG: "POHANG GYEONGJU", RMK_KOR: "결항", ETD: "1550", CDSR_YN: "Y", CDSR_MST_FL_NM: "LJ7048" }),
  row({ STD: "1550", AIR_FLN: "KE5048", RMK_KOR: "결항", CDSR_YN: "Y", CDSR_MST_FL_NM: "LJ7048" }),
  row({}),
  row({ STD: "2240", AIR_FLN: "ZE885", CITY: "TPE", VIA_KOR: "타이페이/타오위안", VIA_ENG: "TAOYUAN", RMK_KOR: null, GATE: null, LINE: "I" }),
];
async function run(args: Record<string, unknown>, answer: unknown = { data: { list2: [], list: BOARD } }) {
  const forms: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => { forms.push(r.body!); return { status: 200, text: JSON.stringify(answer), headers: { "content-type": "application/json" } }; } });
  const env = await c.registry.get("krairport")!.module.tools!.flights!.handler(args, c.pipeline.context("krairport", undefined, { tool: "krairport_flights", session: TEST_SESSION, mode: "get" }));
  return { env, data: env.data as Record<string, any>, form: Object.fromEntries(new URLSearchParams(forms[0] ?? "")), sent: forms.length };
}

describe("krairport_flights", () => {
  it("counts a day's flights by status, a shared flight once, and lists them by time", async () => {
    const { env, data, form } = await run({ airport: "제주공항" });
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(form).toMatchObject({ pInoutGbn: "O", pAirport: "CJU", pActDate: "2023-11-15" });
    expect(data).toMatchObject({ airport: "CJU", date: "2023-11-15", flights: 3, by_status: { 출발: 1, 결항: 1, 예정: 1 } });
    expect(data.list[0]).toEqual({ time: "06:30", expected: "06:38", flight: "KE1104", airline: "대한항공", to: "서울/김포", status: "출발", gate: "3", international: false });
    expect(data.list[1]).toMatchObject({ flight: "LJ7048", also: ["KE5048"], status: "결항" });
    expect(data.list[2]).toMatchObject({ status: "예정", gate: null, international: true });
  });
  it("narrows by status, city and flight number, and counts what was asked about", async () => {
    expect((await run({ airport: "CJU", status: "cancelled" })).data).toMatchObject({ flights: 3, list: [{ flight: "LJ7048" }] });
    expect((await run({ airport: "CJU", city: "김포" })).data).toMatchObject({ flights: 1, by_status: { 출발: 1 } });
    expect((await run({ airport: "CJU", city: "타이페이" })).data.list).toHaveLength(1);
    expect((await run({ airport: "CJU", flight: "ke 5048" })).data.list[0].flight).toBe("LJ7048");
    const none = await run({ airport: "CJU", flight: "KE9999" });
    expect(none.env).toMatchObject({ ok: true, note: expect.stringContaining("no such flight") });
    expect((await run({ airport: "CJU", limit: 1 })).env.note).toContain("the first 1 of 3");
  });
  it("says that a coming day has no cancellations yet", async () => {
    const { env, form } = await run({ airport: "김포", direction: "arrivals", date: "2023-11-16" });
    expect(form).toMatchObject({ pInoutGbn: "I", pAirport: "GMP", pActDate: "2023-11-16" });
    expect(env.note).toContain("not known until the day itself");
  });
  it("asks nothing for an airport it does not have, and says so when the site answers with something else", async () => {
    const icn = await run({ airport: "인천" });
    expect(icn).toMatchObject({ sent: 0, env: { ok: false, cause: "bad_request", error: expect.stringContaining("tineo_flight_status_lookup") } });
    expect((await run({ airport: "하네다" })).env.error).toContain("김포, 김해, 제주");
    expect((await run({ airport: "제주", date: "내일" })).env.error).toContain("YYYY-MM-DD");
    expect((await run({ airport: "제주" }, { result: "x" })).env).toMatchObject({ ok: false, cause: "upstream_error" });
  });
  it("knows the airports by name and code, and keeps a shared number whose own flight is not on the board", () => {
    expect(["김포공항", "부산", "cju", "Jeju Airport", "포항", "인천"].map(airportOf)).toEqual(["GMP", "PUS", "CJU", "CJU", "KPO", undefined]);
    expect(flightsOf([row({ AIR_FLN: "KE1", CDSR_YN: "Y", CDSR_MST_FL_NM: "LJ1" })])).toHaveLength(1);
  });
});
