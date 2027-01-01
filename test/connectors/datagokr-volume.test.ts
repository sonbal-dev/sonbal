import { describe, expect, it, vi, afterEach } from "vitest";
import { datagokr } from "../../connectors/datagokr.js";
import { provinceOfKb } from "../../connectors/kbland/index.js";
import { formerly, REGIONS, regionsNamed, replaced } from "../../connectors/datagokr-regions.js";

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
  it("are told for the name of one that was divided, joined or moved", () => {
    const now = (t: string): string[] => formerly(t).map((r) => r.name);
    expect(now("인천 서구")).toEqual(["서해구", "검단구"]);
    expect(now("인천광역시 서구")).toEqual(["서해구", "검단구"]);
    expect(now("인천서구")).toEqual(["서해구", "검단구"]);
    expect(now("인천 중구")).toEqual(["제물포구", "영종구"]);
    expect(now("인천 남구")).toEqual(["미추홀구"]);
    expect(now("경북 군위군")).toEqual(["군위군"]);
    expect(now("대구 서구")).toEqual([]);
    expect(now("서구")).toEqual([]);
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
  it("refuse a month that has not come, which would answer as if nothing had been let", async () => {
    const { r, got } = await run({ region: "11440", month: "209901" }); expect(got).toEqual([]); expect(r.error).toContain("has not come yet");
  });
  it("name the districts of today for one that was divided", async () => {
    const { r, got } = await run({ region: "인천 서구" });
    expect(got).toEqual([]);
    expect(r.error).toContain("인천 서구 is no district of today: 인천광역시 서해구 and 인천광역시 검단구 took its place");
    expect(JSON.stringify(r.next_steps)).toContain("earlier months too");
  });
  it("refuse a code no longer in use, which would answer as if nothing had been sold, and a name of several", async () => {
    const moved = await run({ region: "29155" });   // one district took its place: that one is read
    expect(moved.got).toEqual(["12270"]); expect(moved.r).toMatchObject({ ok: true, note: expect.stringContaining("12270 전남광주통합특별시 남구") });
    const old = await run({ region: "28260" });
    expect(old.got).toEqual([]); expect(old.r).toMatchObject({ ok: false, cause: "bad_request", next_steps: [expect.stringContaining("28290")] });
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
  it("names the complexes let and sold most over all the months, and how many are listed twice", async () => {
    const lease = (aptNm: string, floor: number, monthlyRent: string, contractType = "신규") => ({ aptNm, aptSeq: `s-${aptNm}`, umdNm: "가락동", jibun: "1", floor, excluUseAr: 84, deposit: "50,000", monthlyRent, contractType, dealYear: 2026, dealDay: 3 });
    // 리센츠 is never first in a month, and first over the two.
    const { r } = await ask({ region: "송파구", kind: "rent", from: "202609", to: "202610" }, (_c, m) => [
      ...Array.from({ length: 4 }, (_, i) => ({ ...lease(m === "202609" ? "헬리오시티" : "파크리오", i, "0", "갱신"), dealMonth: Number(m.slice(4)) })),
      ...Array.from({ length: 3 }, (_, i) => ({ ...lease("리센츠", i, "0"), dealMonth: Number(m.slice(4)) })), { ...lease("리센츠", 0, "0", ""), dealMonth: Number(m.slice(4)) }, { ...lease("리센츠", 9, "150"), dealMonth: Number(m.slice(4)) }]);
    expect(r.data.busiest).toEqual({ jeonse: [{ complex: "리센츠", where: "가락동", contracts: 8, repeated: 2, renewed: 0 }, { complex: "헬리오시티", where: "가락동", contracts: 4, repeated: 0, renewed: 4 }, { complex: "파크리오", where: "가락동", contracts: 4, repeated: 0, renewed: 4 }], monthly_rent: [{ complex: "리센츠", where: "가락동", contracts: 2, repeated: 0, renewed: 0 }] });
    expect(r.note).toContain("from 202609 to 202610, in the order");
    const sold = await ask({ region: "성남시", from: "202610", to: "202610" }, (c) => [{ aptNm: "가", umdNm: "정자동", dealAmount: "1", cdealType: "" }, ...(c === "41135" ? [{ aptNm: "나", umdNm: "정자동", dealAmount: "1", cdealType: "O" }] : [])]);
    expect(sold.r.data.busiest.sale).toHaveLength(3); expect(sold.r.data.busiest.sale[0]).toMatchObject({ where: expect.stringMatching(/^성남시 .+구 정자동$/), contracts: 1 });
  });
  it("takes the numbered parts of one complex together, not two on one lot, and says who bought a building whole", async () => {
    const sale = (aptNm: string, jibun: string, n: number, more = {}) => Array.from({ length: n }, () => ({ aptNm, aptSeq: `s-${aptNm}`, umdNm: "아현동", jibun, dealAmount: "1", cdealType: "", buyerGbn: "개인", ...more }));
    const { r } = await ask({ region: "마포구", from: "202610", to: "202610" }, () => [...sale("마포래미안푸르지오1단지", "777", 2), ...sale("마포래미안푸르지오4단지", "777", 3), ...sale("더클래시", "1", 4), ...sale("오피스", "2", 6, { buyerGbn: "공공기관" }), ...sale("정든마을(5단지)(신화)", "192", 1), ...sale("정든마을(8단지)(한진)", "192", 1), ...sale("주공1단지", "5", 1), ...sale("주공2단지", "6", 1)]);
    expect(r.data.busiest.sale.map((x: any) => [x.complex, x.contracts, x.bought_by_company_or_public_body])).toEqual([["오피스", 6, 6], ["마포래미안푸르지오 (1단지, 4단지)", 5, undefined], ["더클래시", 4, undefined], ["정든마을(5단지)(신화)", 1, undefined], ["정든마을(8단지)(한진)", 1, undefined], ["주공1단지", 1, undefined], ["주공2단지", 1, undefined]]);
    expect(r.note).toContain("bought whole");
  });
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
    expect(r.data.by_month).toEqual([{ month: "202609", contracts: 3, jeonse: 2, monthly_rent: 1, repeated: 1 }]);
  });
  it("too many requests, an unknown place and a month that is none are refused with what to ask instead", async () => {
    expect((await ask({ region: "경기", from: "202501" }, () => "")).r).toMatchObject({ ok: false, next_steps: [expect.stringMatching(/at most 8 months.*rone_tables/)] });
    expect((await ask({ region: "화성 도시" }, () => "")).r).toMatchObject({ ok: false, cause: "bad_request" });
    expect((await ask({ region: "서울", from: "202613", to: "202613" }, () => "")).r).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
