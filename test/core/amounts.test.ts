import { describe, expect, it } from "vitest";
import { withAmounts, wonInWords } from "../../src/core/amounts.js";

describe("Korean amounts in words", () => {
  it("are said as people say them, from 만원, 억원 and 원", () => {
    expect(["2,180,000", 178500, " 24,700", "9,999", "10,000", 1_002_000, "0"].map((v) => wonInWords(v, 1e4)))
      .toEqual(["218억원", "17억 8,500만원", "2억 4,700만원", "9,999만원", "1억원", "100억 2,000만원", "0만원"]);
    expect([125754, "10657766", 9999, 10000].map((v) => wonInWords(v, 1e8))).toEqual(["12조 5,754억원", "1,065조 7,766억원", "9,999억원", "1조원"]);
    expect(wonInWords("-296,900,000,000")).toBe("-2,969억원");      // a loss
    expect(["12575449981500", "887700000000", 26442605, 950].map((v) => wonInWords(v))).toEqual(["12조 5,754억원", "8,877억원", "2,644만 2,605원", "950원"]);
  });

  it("are made for a whole market's rows without keeping the server from its other work", () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => ({ trPrc: String(i * 7_919_113), mrktTotAmt: String(1e12 + i * 1e6) })), t = performance.now();
    const out = withAmounts(rows, { trPrc: 1, mrktTotAmt: 1 }) as Array<Record<string, string>>;
    expect(out[59_999]).toMatchObject({ trPrc_read: "4,751억 3,886만원", mrktTotAmt_read: "1조 599억원" });
    expect(performance.now() - t).toBeLessThan(1_500);   // about 0.1 s; with a formatter made for each number, 2.7 s on a fast PC
  });

  it("are left out when the value is not a whole amount", () => {
    expect(["", " ", ",", "12.5", "-", "3-1", null, "3억", 1.5].map((v) => wonInWords(v))).toEqual(Array(9).fill(undefined));
    expect(withAmounts([{ cap: 125754, n: { cap: "" } }], { cap: 1e8 })).toEqual([{ cap: 125754, cap_read: "12조 5,754억원", n: { cap: "" } }]);
    expect(withAmounts([{ v: "20000", currency: "USD" }, { v: "20000", currency: "KRW" }], { v: 1 })).toEqual([{ v: "20000", currency: "USD" }, { v: "20000", currency: "KRW", v_read: "2만원" }]);
  });
});
