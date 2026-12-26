import { describe, expect, it, vi, afterEach } from "vitest";
import { datagokr } from "../../connectors/datagokr.js";
import { provinceOfKb } from "../../connectors/kbland/index.js";
import { REGIONS, regionsNamed, replaced } from "../../connectors/datagokr-regions.js";

afterEach(() => { vi.useRealTimers(); });
const codes = (t: string): string[] => regionsNamed(t).map((r) => r.code);

describe("the districts", () => {
  it("are 256, each code once", () => {
    expect(REGIONS).toHaveLength(256);
    expect(new Set(REGIONS.map((r) => r.code)).size).toBe(256);
  });
  it("are found by the names people use", () => {
    expect(codes("서울 마포구")).toEqual(["11440"]);
    expect(codes("서울마포구")).toEqual(["11440"]);
    expect(codes("마포")).toEqual(["11440"]);
    expect(codes("성남 분당구")).toEqual(["41135"]);
    expect(codes("부산 남구")).toEqual(["26290"]);
    expect(codes("광주 남구")).toEqual(["12270"]);
    expect(codes("경기 광주시")).toEqual(["41610"]);
    expect(codes("서울")).toHaveLength(25);
    expect(codes("서울특별시")).toHaveLength(25);
    expect(codes("경기도")).toHaveLength(47);
    expect(codes("광주")).toEqual(["12210", "12240", "12270", "12300", "12330"]);
    expect(codes("전남")).toHaveLength(22);
    expect(codes("전북")).toHaveLength(15);
    expect(codes("전라북도")).toHaveLength(15);
    expect(codes("경남")).toHaveLength(22);
    expect(codes("수원시")).toHaveLength(4);
    expect(codes("중구").length).toBeGreaterThan(3);
    expect(codes("세종")).toEqual(["36110"]);
    expect(codes("없는구")).toEqual([]);
  });
  it("have the codes that took an old one's place", () => {
    const now = (c: string): string[] => replaced(c).map((r) => r.code);
    expect(now("29155")).toEqual(["12270"]);
    expect(now("28110")).toEqual(["28125", "28155"]);
    expect(now("42150")).toEqual(["51150"]);
    expect(now("46110")).toEqual(["12110"]);
    expect(now("41590")).toEqual(["41591", "41593", "41595", "41597"]);
    expect(now("41110")).toHaveLength(4);
    expect(now("99999")).toEqual([]);
  });
});

it("KB's own spelling of a province is found for the names people use", () => {
  expect(["부산광역시", "부산", "서울", "전라북도", "전남", "광주광역시", "세종시", "충북", "제주도"].map(provinceOfKb)).toEqual(["부산시", "부산시", "서울특별시", "전북특별자치도", "전남광주통합특별시", "전남광주통합특별시", "세종특별자치시", "충청북도", "제주특별자치도"]);
});

describe("datagokr_apt_trades and apt_rents", () => {
  const run = (args: Record<string, unknown>) => {
    const got: unknown[] = [];
    return datagokr.around!.apt_rents!(async (a) => { got.push(a.region); return { ok: true, data: [] }; }, args, {} as never).then((r) => ({ r: r as Record<string, any>, got }));
  };
  it("take a district's name or a ten-digit code", async () => {
    expect((await run({ region: "서울 마포구" })).got).toEqual(["11440"]);
    expect((await run({ region: "1144000000" })).got).toEqual(["11440"]);
  });
  it("refuse a code no longer in use, which would answer as if nothing had been sold, and a name of several", async () => {
    const old = await run({ region: "29155" });
    expect(old.got).toEqual([]);
    expect(old.r).toMatchObject({ ok: false, cause: "bad_request", next_steps: [expect.stringContaining("12270 전남광주통합특별시 남구")] });
    expect((await run({ region: "수원시" })).r.next_steps.join(" ")).toMatch(/41111.*41117.*datagokr_apt_volume/);
  });
});

describe("datagokr_apt_volume", () => {
  const ask = async (args: Record<string, unknown>, item: (code: string, month: string) => unknown) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 3), toFake: ["Date"] });
    const asked: string[] = [];
    const ctx = { get: async (_c: string, path: string, o: { params: Record<string, string> }) => {
      const { LAWD_CD: c, DEAL_YMD: m, pageNo } = o.params; asked.push(`${path.includes("Rent") ? "rent " : ""}${c} ${m} ${pageNo}`);
      const rows = item(c!, m!), all = Array.isArray(rows) ? rows : rows === "" ? [] : [rows];
      return { ok: true, source: "x", data: { response: { body: { items: rows === "" ? "" : { item: Array.isArray(rows) ? rows.slice((Number(pageNo) - 1) * 1000, Number(pageNo) * 1000) : rows }, totalCount: all.length } } } };
    } };
    return { r: await datagokr.tools!.apt_volume!.handler(args, ctx as never) as Record<string, any>, asked };
  };
  it("counts every contract by month and district, all pages, without the cancelled ones, and says which months still grow", async () => {
    const { r, asked } = await ask({ region: "성남시" }, (c, m) => c === "41131" ? "" : c === "41133" ? { dealAmount: "50,000", cdealType: " " }
      : [...Array.from({ length: m === "202612" ? 2 : 1500 }, () => ({ dealAmount: "100,000", cdealType: "" })), { dealAmount: "900,000", cdealType: "O" }]);
    expect(r.data.by_month).toEqual([
      { month: "202610", contracts: 1501, mean_price_man_won: 99967, cancelled: 1 },
      { month: "202611", contracts: 1501, mean_price_man_won: 99967, cancelled: 1, still_open_until: "2026-12-30" },
      { month: "202612", contracts: 3, mean_price_man_won: 83333, cancelled: 1, still_open_until: "2027-01-30" }]);
    expect(r.data.by_district).toEqual([
      { code: "41135", district: "성남시 분당구", m202610: 1500, m202611: 1500, m202612: 2 }, { code: "41133", district: "성남시 중원구", m202610: 1, m202611: 1, m202612: 1 }, { code: "41131", district: "성남시 수정구", m202610: 0, m202611: 0, m202612: 0 }]);
    expect(asked.filter((x) => x.startsWith("41135 202611"))).toEqual(["41135 202611 1", "41135 202611 2"]);
    expect(r.note).toMatch(/202611 and 202612 will still grow/);
    expect(JSON.stringify(r)).not.toContain("public_body");
  });
  it("tells the contracts a company or a public body made from those of people: a building bought whole is no busier market", async () => {
    const { r } = await ask({ region: "서울 마포구", from: "202612", to: "202612" }, () => [
      ...Array.from({ length: 6 }, () => ({ dealAmount: "28,000", buyerGbn: "공공기관" })), { dealAmount: "30,000", buyerGbn: "법인" }, { dealAmount: "150,000", buyerGbn: "개인" }, { dealAmount: "110,000", buyerGbn: "외국인" }]);
    expect(r.data.by_month[0]).toMatchObject({ contracts: 9, bought_by_company_or_public_body: 7, mean_price_man_won_without_them: 130000 });
    expect(r.note).toMatch(/202612: 7 of 9 .*company or a public body.*without them/);
    const few = await ask({ region: "서울 마포구", from: "202612", to: "202612" }, () => [{ dealAmount: "30,000", buyerGbn: "법인" }, ...Array.from({ length: 19 }, () => ({ dealAmount: "100,000", buyerGbn: "개인" }))]);
    expect(few.r.data.by_month[0]).toMatchObject({ bought_by_company_or_public_body: 1 });
    expect(few.r.note).not.toContain("public body");
  });
  it("rents by 전세 and 월세; one month asked for", async () => {
    const { r, asked } = await ask({ region: "서울 마포구", from: "202609", to: "202609", kind: "rent" }, () => [{ monthlyRent: 0 }, { monthlyRent: "120" }, { monthlyRent: "0" }]);
    expect(asked).toEqual(["rent 11440 202609 1"]);
    expect(r.data.by_month).toEqual([{ month: "202609", contracts: 3, jeonse: 2, monthly_rent: 1 }]);
  });
  it("too many requests, an unknown place and a month that is none are refused with what to ask instead", async () => {
    expect((await ask({ region: "경기", from: "202501" }, () => "")).r).toMatchObject({ ok: false, next_steps: [expect.stringMatching(/at most 8 months.*rone_tables/)] });
    expect((await ask({ region: "화성 도시" }, () => "")).r).toMatchObject({ ok: false, cause: "bad_request" });
    expect((await ask({ region: "서울", from: "202613", to: "202613" }, () => "")).r).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
