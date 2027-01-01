// kobus_timetable: names to terminal codes, every bus of the day, and what it says when there is none.
import { describe, expect, it } from "vitest";
import { terminals } from "../../connectors/kobus.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteAnswer } from "../../src/core/site-request.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const route = (deprCd: string, deprNm: string, arvlCd: string, arvlNm: string) => ({ deprCd, deprNm, arvlCd, arvlNm, takeTime: "255" });
const ROUTES = [route("010", "서울경부", "700", "부산"), route("010", "서울경부", "703", "부산사상"), route("032", "동서울", "700", "부산"), route("010", "서울경부", "300", "대전복합"), route("700", "부산", "010", "서울경부")];
const bus = (t: string, extra = {}) => ({ DEPR_TIME: t, BUS_CLS_NM: "우등", CACM_MN: "(주)동양고속", ADLT_FEE: "47100", CHLD_FEE: "23600", RMN_SATS_NUM: "0", TOT_SATS_NUM: "28", ...extra });
const answer = (o: unknown): SiteAnswer => ({ status: 200, headers: { "content-type": "application/json;charset=UTF-8" }, body_base64: Buffer.from(JSON.stringify(o)).toString("base64"), final_url: "https://www.kobus.co.kr/", elapsed_ms: 5 });
/** `known`: "at once", "after the page" (the visit must open the timetable page first, as the site wants) or "never". */
async function ask(args: Record<string, unknown>, known = "at once") {
  const sent: string[] = [];
  let opened = false;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  core.siteSender = { send: async (r) => {
    if (new URL(r.url).pathname.endsWith("/oprnAlcnInqr.ajax")) return answer({ len: ROUTES.length, rotInfList: ROUTES });
    if (r.method === "GET") { opened = true; return answer("<html></html>"); }
    const f = new URLSearchParams(String(r.body)); sent.push(`${f.get("deprCd")}>${f.get("arvlCd")} ${f.get("deprDtm")}`);
    if (known === "one late" && f.get("deprCd") === "032" && sent.filter((x) => x.startsWith("032")).length < 2) return answer({ rotVldChc: "F" });
    if (known === "never" || (known === "after the page" && !opened)) return answer({ rotVldChc: "F" });
    return answer({ rotVldChc: "Y", alcnAllList: f.get("deprCd") === "032" ? [bus("093000")] : [bus("060000"), bus("240000", { BUS_CLS_NM: "심야우등" }), bus("010000")] });
  } };
  const env = await core.registry.get("kobus")!.module.tools!.timetable!.handler(args, core.pipeline.context("kobus", undefined, { tool: "kobus_timetable", session: TEST_SESSION, mode: "get" }));
  return { env, sent };
}
const DAY = new Date(Date.now() + 9 * 36e5 + 3 * 864e5).toISOString().slice(0, 10);

describe("kobus_timetable", () => {
  it("a city stands for its terminals; every bus of the day comes in order of time", async () => {
    const { env, sent } = await ask({ from: "서울", to: "부산", date: DAY });
    const d = DAY.replace(/-/g, "");
    expect(sent.sort()).toEqual([`010>700 ${d}`, `010>703 ${d}`, `032>700 ${d}`]);
    expect((env.data as { departs: string }[]).map((x) => x.departs)).toEqual(["01:00", "01:00", "06:00", "06:00", "09:30", "24:00", "24:00"]);
    expect((env.data as object[])[0]).toEqual({ departs: "01:00", from: "서울경부", to: "부산", class: "우등", company: "(주)동양고속", fare_won: 47100, child_fare_won: 23600, seats_left: 0, seats: 28 });
    expect(env.note).toContain("동서울 → 부산: 1 bus, first 09:30, last 09:30, about 255 minutes");
  });

  it("a route the visit does not know is asked again after the timetable page, and never told as no bus", async () => {
    const late = await ask({ from: "동서울", to: "부산", date: DAY }, "after the page");
    expect([late.env.ok, late.sent.length, (late.env.data as unknown[]).length]).toEqual([true, 2, 1]);
    const never = await ask({ from: "동서울", to: "부산", date: DAY }, "never");
    expect(never.env).toMatchObject({ ok: false, cause: "upstream_error", error: "the site did not take the route: this says nothing about its buses" });
  });

  it("one route refused beside others that are answered is asked once more", async () => {
    const { env, sent } = await ask({ from: "서울", to: "부산", date: DAY }, "one late");
    expect(sent.filter((x) => x.startsWith("032"))).toHaveLength(2);
    expect(env.note).toContain("동서울 → 부산: 1 bus"); expect(env.note).not.toContain("not answered");
  });

  it("one terminal by its name is one route", async () => {
    expect((await ask({ from: "동서울터미널", to: "부산", date: DAY })).sent).toHaveLength(1);
    const names = ["서울경부", "센트럴시티(서울)", "동서울", "부산", "춘천"];
    expect(terminals("고속버스터미널", names)).toEqual(["서울경부", "센트럴시티(서울)"]);
    expect(terminals("서울특별시", names)).toEqual(["서울경부", "센트럴시티(서울)", "동서울"]);
    expect(terminals("춘천시", names)).toEqual(["춘천"]);
    expect(terminals("Paris", names)).toEqual([]);
  });

  it("no route, an unknown name, a past day or no day are said, and no timetable is asked for", async () => {
    for (const [args, says] of [[{ from: "대전", to: "부산" }, "대전"], [{ from: "부산", to: "대전", date: DAY }, "no express bus goes from 부산"], [{ from: "서울", to: "제주", date: DAY }, "제주"], [{ from: "서울", to: "부산", date: "2020-01-01" }, "is past"], [{ from: "서울", to: "부산", date: "내일" }, "is no day"]] as const) {
      const { env, sent } = await ask(args);
      expect([env.ok, sent], JSON.stringify(args)).toEqual([false, []]);
      expect(env.error).toContain(says);
    }
    expect((await ask({ from: "부산", to: "대전", date: DAY })).env.next_steps).toEqual(expect.arrayContaining([expect.stringContaining("서울경부")]));
  });
});
