import { describe, expect, it } from "vitest";
import { calendarDays, japaneseDays, koreanDays, koreanFeasts, longRests } from "../../connectors/nagerdate/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const row = (date: string, localName: string) => ({ date, localName, name: localName, global: true });
const days = (rows: ReturnType<typeof row>[], year: number, name: string) => koreanDays(rows, year).filter((r) => String(r.localName).startsWith(name)).map((r) => `${String(r.date)} ${String(r.localName)}`);

describe("Korean holidays: what the source leaves out is put back", () => {
  it("설날 on a Sunday: its three days, and the substitute named as one (2027)", () => {
    expect(days([row("2027-02-06", "설날"), row("2027-02-09", "설날"), row("2027-02-08", "설날")], 2027, "설날"))
      .toEqual(["2027-02-06 설날", "2027-02-07 설날", "2027-02-08 설날", "2027-02-09 설날 대체공휴일"]);
  });
  it("a complete one stays as it is (추석 2027)", () => {
    const rows = [row("2027-09-14", "추석"), row("2027-09-15", "추석"), row("2027-09-16", "추석")];
    expect(koreanDays(rows, 2027)).toEqual(rows);
  });
  it("a fixed date on a Sunday comes back beside its substitute; one the source does not have at all is not made up", () => {
    expect(days([row("2027-08-16", "광복절")], 2027, "광복절")).toEqual(["2027-08-15 광복절", "2027-08-16 광복절 대체공휴일"]);
    expect(koreanDays([row("2027-01-01", "새해")], 2027)).toHaveLength(1);
  });
  it("says which day is the feast itself and how long the days off run", () => {
    const rows = koreanDays([row("2027-02-06", "설날"), row("2027-02-09", "설날"), row("2027-02-08", "설날")], 2027);
    expect(koreanFeasts(rows, 2027)).toBe("설날 itself is 2027-02-07 (일); days off 2027-02-06 (토) to 2027-02-09 (화)");
  });
});

describe("Japan: the days off its law makes are added", () => {
  const off = (rows: ReturnType<typeof row>[], year: number) => japaneseDays(rows, year).map((r) => `${String(r.date).slice(5)} ${String(r.localName)}`);
  it("the Monday after a holiday on a Sunday (22 March 2027)", () => {
    expect(off([row("2027-03-21", "春分の日")], 2027)).toEqual(["03-21 春分の日", "03-22 休日"]);
  });
  it("the source's 6 May for 憲法記念日 is the day in lieu, and a day between two holidays is off (2026)", () => {
    expect(off([row("2026-05-04", "みどりの日"), row("2026-05-05", "こどもの日"), row("2026-05-06", "憲法記念日"), row("2026-09-21", "敬老の日"), row("2026-09-23", "秋分の日")], 2026))
      .toEqual(["05-03 憲法記念日", "05-04 みどりの日", "05-05 こどもの日", "05-06 休日", "09-21 敬老の日", "09-22 休日", "09-23 秋分の日"]);
  });
});

it("long rests are counted from the days off, with the day of leave that joins two", () => {
  expect(longRests(["2027-03-21", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05", "2027-08-11"], 2027)).toEqual([
    { startDate: "2027-03-20", endDate: "2027-03-22", dayCount: 3, needBridgeDay: false, bridgeDays: [] },
    { startDate: "2027-04-29", endDate: "2027-05-05", dayCount: 7, needBridgeDay: true, bridgeDays: ["2027-04-30"] },
    { startDate: "2027-05-01", endDate: "2027-05-05", dayCount: 5, needBridgeDay: false, bridgeDays: [] },
  ]);
});

describe("a country the first source does not have", () => {
  const ICS = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20270413", "DESCRIPTION:Public holiday", "SUMMARY:Song", " kran", "END:VEVENT", "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20270214",
    "DESCRIPTION:Observance\\nTo hide observances\\, go to Google", "SUMMARY:Valentine's Day", "END:VEVENT", "BEGIN:VEVENT", "DTSTART;VALUE=DATE:20260413", "SUMMARY:Songkran", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  const ask = async (country: string, ics = ICS) => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => (r.url.hostname === "calendar.google.com" ? { status: 200, text: ics, headers: { "content-type": "text/calendar; charset=UTF-8" } } : { status: 204, text: "" }) });
    return core.registry.get("nagerdate")!.module.tools!.holidays!.handler({ country, year: 2027 }, core.pipeline.context("nagerdate", undefined, GET));
  };
  it("comes from Google's holiday calendar, with what is a day off and what is not", async () => {
    expect(calendarDays(ICS, 2027)).toHaveLength(2);
    expect(await ask("TH")).toMatchObject({ ok: true, data: [{ date: "2027-02-14", name: "Valentine's Day", day_off: false }, { date: "2027-04-13", name: "Songkran", day_off: true }] });
  });
  it("is told when neither has it, instead of an empty answer", async () => {
    expect(await ask("NP")).toMatchObject({ ok: false, cause: "not_found" });
    expect(await ask("TH", "BEGIN:VCALENDAR")).toMatchObject({ ok: false, cause: "not_found" });
  });
});

it("nagerdate_lunar turns days both ways without a request: Seollal in Korea, leap months, moving days, a birthday each year", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const ask = async (args: Record<string, unknown>) => core.registry.get("nagerdate")!.module.tools!.lunar!.handler(args, core.pipeline.context("nagerdate", undefined, GET));
  expect((await ask({ solar: "2027-02-07" })).data).toMatchObject([{ lunar: "2027-01-01", weekday: "일", leap_month: false }]);
  expect((await ask({ lunar: "2027-08-15" })).data).toMatchObject([{ solar: "2027-09-15" }]);
  expect((await ask({ lunar: "2025-06-01", leap: true })).data).toMatchObject([{ solar: "2025-07-25", leap_month: true }]);
  expect((await ask({ lunar: "2025-06-01" })).data).toMatchObject([{ solar: "2025-06-25" }]);
  expect(((await ask({ solar: "2027-01", moving_days: true })).data as { solar: string; lunar: string }[]).map((r) => `${r.solar} ${r.lunar.slice(5)}`)).toEqual(["2027-01-06 11-29", "2027-01-07 11-30", "2027-01-16 12-09", "2027-01-17 12-10", "2027-01-26 12-19", "2027-01-27 12-20"]);
  expect((await ask({ lunar: "08-15" })).data).toHaveLength(5);
  expect((await ask({ solar: "2027-01" })).data).toHaveLength(31);
  expect(String((await ask({ lunar: "2027-03-01", leap: true })).hints)).toContain("no leap month");
  for (const bad of [{}, { solar: "2027-13" }, { solar: "2027-02-30" }, { lunar: "2027-13-01" }, { solar: "1800-01-01" }]) expect((await ask(bad)).ok, JSON.stringify(bad)).toBe(false);
  expect(core.requests).toHaveLength(0);
});
