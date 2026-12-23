import { describe, expect, it } from "vitest";
import { koreanDays, koreanFeasts } from "../../connectors/nagerdate/index.js";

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
