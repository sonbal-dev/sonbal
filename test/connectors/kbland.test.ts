// kbland_series: the newest listed time-series xlsx, one sheet read in full (past the reader's 200-row cut), header rows
// joined into column labels, monthly dates with a carried year, and the 데이터허브 JSON only when the xlsx fails.
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { xlsxSheet } from "../../src/web/convert/xlsx.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const col = (k: number) => String.fromCharCode(65 + k);
/** A workbook of named sheets; numbers stay numbers, a date column uses a date style (numFmt 14). */
function workbook(sheets: Record<string, Array<Array<string | number | null>>>, dateCol = false): Uint8Array {
  const names = Object.keys(sheets);
  const files: Record<string, Uint8Array> = {
    "xl/workbook.xml": strToU8(`<workbook xmlns:r="r"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml" Type="ws"/>`).join("")}</Relationships>`),
    "xl/styles.xml": strToU8(`<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>`),
  };
  names.forEach((n, i) => {
    const rows = sheets[n]!.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => v === null ? "" : typeof v === "number"
      ? `<c r="${col(ci)}${ri + 1}"${dateCol && ci === 0 ? ' s="1"' : ""}><v>${v}</v></c>`
      : `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join("")}</row>`).join("");
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`);
  });
  return zipSync(files);
}

// Weekly: 300 weeks from 2008-04-07 (Excel serial 39545), past the Markdown reader's 200 rows.
const weekly = workbook({
  "3.매매지수": [
    ["아파트 매매가격지수 (2026.1.12=100.0)", null, null, null],
    [null, null, "(전국 시군구 통계는 KB부동산>데이터허브에서 확인가능합니다.)", null],
    ["구분", "전국", "서울특별시", "강북14개구"],
    ["Classification", "Total", "Seoul", "Northern seoul"],
    ...Array.from({ length: 300 }, (_, k) => [39545 + 7 * k, 60 + k / 10, 55 + k / 10, k === 0 ? "#N/A" : 58 + k / 10]),
    ["주) 지수 기준", null, null, null],
  ],
}, true);
// Monthly: a year marker then bare months; a region over its sub-columns.
const monthly = workbook({
  "안내": [["KB"]],
  "2.매매APT": [
    ["아파트 매매가격지수", null, null, null],
    ["구분", "전국", "서울특별시", "강북 14개구", null],
    [null, null, null, null, "강북구"],
    ["Classification", "Total", "Seoul", "Northern", "Gangbuk-gu"],
    ["'25.11", 101, 105, 107, 108],
    ["12", 102, 106, 108, 109],
    ["2025년 12월 표본 개편: 이전과 단절", null, null, null, null],
    ["'26.1", 103, 107, 109, 110],
    ["주) 자료: KB", null, null, null, null],
  ],
});

function listReply(r: Recorded, weeklyName = "w1.xlsx"): FakeReply | undefined {
  if (r.url.pathname.endsWith("/statistics/reference")) {
    const weeklyList = r.url.searchParams.get("주월간구분") === "0";
    return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: { 시계열: weeklyList
      ? [{ 파일경로: "//k/weekly", 파일명: weeklyName, 원본파일명: "20261207_주간시계열.xlsx", 등록일시: "2026-12-11T08:47:35", 기준년월일: "2026-12-07", 자료구분: "주간시계열" }]
      : [
        { 파일경로: "//k/monthly", 파일명: "m1.xlsx", 원본파일명: "202611_월간 주택 시계열.xlsx", 등록일시: "2026-12-04T16:46:55", 자료구분: "월간시계열" },
        { 파일경로: "//k/202611", 파일명: "o1.xlsx", 원본파일명: "202611_월간 오피스텔 시계열.xlsx", 등록일시: "2026-11-30T08:47:46", 자료구분: "오피스텔시계열" },
      ] } } } };
  }
  return undefined;
}

const core = (files: Record<string, Uint8Array | undefined>, weeklyName?: string) => testCore({
  builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
  respond: (r) => listReply(r, weeklyName) ?? (r.url.pathname.endsWith("/getfiledown")
    ? (files[r.url.searchParams.get("urlpath")!.split("/").pop()!] ? { status: 200, bytes: files[r.url.searchParams.get("urlpath")!.split("/").pop()!]! } : { status: 500, text: "error" })
    : r.url.pathname.startsWith("/bfmstat/")
      ? { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: { 업데이트일자: "20261207", 날짜리스트: ["20261130", "20261207"], 데이터리스트: [{ 지역명: "전국", dataList: [103.9, 104.0, 0.03] }] } } } }
      : undefined),
});
const series = (c: Awaited<ReturnType<typeof core>>, args: Record<string, unknown>) =>
  c.registry.get("kbland")!.module.tools!.series!.handler(args, c.pipeline.context("kbland", undefined, { tool: "kbland_series", session: TEST_SESSION, mode: "get" }));

describe("kbland_series", () => {
  it("reads every row of a weekly sheet, dates as YYYY-MM-DD, the columns asked for", async () => {
    const c = await core({ "w1.xlsx": weekly });
    // The note above the header names 전국 too; the exact column wins, and a #N/A cell is no row label.
    const env = await series(c, { cycle: "weekly", sheet: "매매지수", columns: "전국,서울" });
    expect(env, String(env.error)).toMatchObject({ ok: true, file: "20261207_주간시계열.xlsx", sheet: "3.매매지수" });
    const d = env.data as { columns: string[]; rows: unknown[][] };
    expect(d.columns).toEqual(["date", "전국", "서울특별시"]);
    expect(d.rows).toHaveLength(300);
    expect(d.rows[0]).toEqual(["2008-04-07", 60, 55]);
    expect(d.rows[299]![0]).toBe("2013-12-30");
  });

  it("오피스텔 is the officetel file: the JSON's index of apartments was given for it", async () => {
    const c = await core({ "w1.xlsx": weekly });
    for (const args of [{ sheet: "오피스텔 매매가격지수" }, { kind: "officetel", sheet: "매매가격지수" }]) {
      const env = await series(c, args);
      expect(env.ok, JSON.stringify(args)).toBe(false);   // the officetel file is not there: no answer, not another index
      expect(c.requests.at(-1)!.url.searchParams.get("urlpath")).toContain("o1.xlsx");
    }
  });
  it("a sheet the weekly file has not is looked for in the monthly one; 매매가격지수 is 매매지수 there; a wrong name lists the sheets and never the JSON", async () => {
    const c = await core({ "w1.xlsx": weekly, "m1.xlsx": monthly });
    expect(await series(c, { sheet: "매매APT" })).toMatchObject({ ok: true, frequency: "monthly", note: expect.stringContaining("the weekly file has no such sheet") });
    expect(await series(c, { sheet: "매매가격지수" })).toMatchObject({ ok: true, sheet: "3.매매지수" });
    // The product fills in defaults before the handler: cycle has none, or the monthly file was never tried.
    expect(c.registry.get("kbland")!.module.tools!.series!.input!.cycle!.default).toBeUndefined();
    expect(await series(c, { sheet: "서울 매매지수" })).toMatchObject({ ok: true, sheet: "3.매매지수", data: { columns: ["date", "서울특별시"] } });
    expect(await series(c, { sheet: "매매지수", columns: '["전국", "서울특별시"]' })).toMatchObject({ ok: true, data: { columns: ["date", "전국", "서울특별시"] } });
    expect((await series(c, { sheet: "매매지수" })).note).toContain("columns takes others of this sheet");
    const none = await series(c, { sheet: "연립 매매지수" });
    expect(none).toMatchObject({ ok: false, cause: "bad_request" }); expect(none.error).toContain("3.매매지수");
    expect(c.requests.some((r) => r.url.pathname.startsWith("/bfmstat/"))).toBe(false);
  });

  it("filters by date and keeps the downloaded file for the next call", async () => {
    const c = await core({ "w1.xlsx": weekly });
    await series(c, { columns: "전국" });
    const before = c.requests.filter((r) => r.url.pathname.endsWith("/getfiledown")).length;
    const env = await series(c, { columns: "전국", from: "2008-04-14", to: "2008-04-21" });
    expect((env.data as { rows: unknown[][] }).rows.map((r) => r[0])).toEqual(["2008-04-14", "2008-04-21"]);
    expect(c.requests.filter((r) => r.url.pathname.endsWith("/getfiledown")).length).toBe(before);
  });

  it("monthly: a year marker carries to bare months; a parent header labels its sub-columns", async () => {
    const c = await core({ "m1.xlsx": monthly });
    const env = await series(c, { cycle: "monthly", sheet: "매매APT", columns: "강북구,전국" });
    expect(env, String(env.error)).toMatchObject({ ok: true, file: "202611_월간 주택 시계열.xlsx" });
    const d = env.data as { columns: string[]; rows: unknown[][] };
    expect(d.columns).toEqual(["date", "강북 14개구 / 강북구", "전국"]);
    expect(d.rows).toEqual([["2025-11", 108, 101], ["2025-12", 109, 102], ["2026-01", 110, 103]]);
    // A note inside the table does not end it, and is reported; the footnote after the last row is not.
    expect(String(env.note)).toMatch(/after 2025-12: 2025년 12월 표본 개편/);
    expect(String(env.note)).not.toMatch(/자료: KB/);
  });

  it("a wrong sheet or column lists the choices", async () => {
    const c = await core({ "m1.xlsx": monthly });
    expect(String((await series(c, { cycle: "monthly", sheet: "없는시트" })).error)).toMatch(/2\.매매APT/);
    expect(String((await series(c, { cycle: "monthly", sheet: "매매APT", columns: "부산" })).error)).toMatch(/강북구/);
  });

  it("falls back to the 데이터허브 JSON when the xlsx cannot be read, without its trailing change value", async () => {
    // A file name no earlier test downloaded (downloads are kept in memory), and the file server fails.
    const c = await core({}, "missing.xlsx");
    const env = await series(c, { cycle: "weekly", sheet: "매매지수", columns: "전국" });
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(env.data).toEqual({ columns: ["date", "전국"], rows: [["2026-11-30", 103.9], ["2026-12-07", 104.0]] });
    expect(String(env.note)).toMatch(/xlsx failed/);
    expect(await series(c, { source: "excel", columns: "전국" })).toMatchObject({ ok: false });
  });

  it("xlsxSheet reads a sheet in full and names the sheets when none matches", () => {
    expect(xlsxSheet(weekly, (n) => n.includes("매매")).rows).toHaveLength(305);
    expect(() => xlsxSheet(weekly, () => false)).toThrow(/3\.매매지수/);
  });
});
