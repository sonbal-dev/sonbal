import { describe, expect, it } from "vitest";
import { koreanDays, koreanFeasts } from "../../connectors/nagerdate/index.js";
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
