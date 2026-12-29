// kbland_series: one KB부동산 time series sheet in full, as a table of dates by the columns asked for. The published xlsx
// (주간 아파트 시계열, 월간 주택 시계열, 월간 오피스텔 시계열) is the source: the newest file from the 통계 자료실 list, kept in
// memory until a newer one is listed. The 데이터허브 JSON (data-api.kbland.kr) answers only when the file cannot be
// read, for the weekly apartment sale/jeonse indices, and the answer says so.
//
// kbland_listings: a complex's 매물 list, sent from the user's signed-in kbland.kr tab (the connector's session block;
// design 2026-12-18-browser-session-requests), with the body the site itself sends (confirmed in a signed-in Chrome on
// 2026-12-18: without 중복타입 the server answers 30500, without the token it resets the connection).
import { areasNote, askedSize, bySpokenSize, exactAreas, sizeNote, type SizeType } from "../../src/connectors/korean-sizes.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { RAW_BYTES, type Envelope } from "../../src/core/types.js";
import { convert } from "../../src/web/convert/index.js";
import { isRecord } from "../../src/core/util.js";
import { withAmounts } from "../../src/core/amounts.js";

const INPUT: Record<string, InputField> = {
  cycle: { type: "string", enum: ["weekly", "monthly"], words: { 주간: "weekly", 월간: "monthly" }, description: "weekly: 주간 아파트 시계열; monthly: 월간 주택 (or officetel) 시계열. Left out: weekly, or monthly for a sheet only that file has (PIR, 중위매매, 전세가율)" },
  kind: { type: "string", default: "housing", enum: ["housing", "officetel"], description: "monthly only: housing (월간 주택 시계열) or officetel (월간 오피스텔 시계열)" },
  sheet: { type: "string", default: "매매지수", description: "Part of the sheet name, e.g. weekly 매매지수, 전세지수, 매수우위, 매매증감; monthly 매매APT, 전세APT, 매매종합, PIR, 매수우위, 평균매매, 중위매매, 전월세전환율, 아파트매매전세비 (전세가율: jeonse in percent of the price); officetel 매매가격지수, 임대수익률. A wrong name lists the sheets." },
  columns: { type: "string", default: "전국", description: "Comma-separated parts of column labels, e.g. 전국,서울,강남구 or 서울 / 매수우위지수. Each picks every column whose label contains it (labels join the header rows with /)." },
  from: { type: "string", description: "First date, YYYY-MM-DD (weekly) or YYYY-MM (monthly)" },
  to: { type: "string", description: "Last date" },
  source: { type: "string", default: "auto", enum: ["auto", "excel", "json"], description: "auto: the xlsx, and the 데이터허브 JSON only when the xlsx fails (weekly 매매지수/전세지수); excel or json: that one only" },
};

const SORT: InputField = {
  type: "string", default: "date", enum: ["date", "priceA", "priceD", "areaD", "areaA"],
  words: { 최신순: "date", newest: "date", 낮은가격순: "priceA", cheapest: "priceA", 높은가격순: "priceD", 넓은면적순: "areaD", 좁은면적순: "areaA" },
  description: "date newest first, priceA cheapest first, priceD dearest first, areaD largest first, areaA smallest first",
};
const BRIEF: InputField = { type: "boolean", default: false, description: "true: each 매물 once with the fields that say something (price, size, floor, address, 중개업소, 특징), so about 30 fit in one answer. false: every field, and each 중개사's own copy of the same 매물" };

const LISTINGS_INPUT: Record<string, InputField> = {
  complex: { type: "integer", required: true, description: "단지기본일련번호 (from kbland_search)" },
  trade: { type: "string", default: "1", enum: ["1", "2", "3"], words: { 매매: "1", 전세: "2", 월세: "3" }, description: "매매, 전세 or 월세 (1, 2, 3); one at a time" },
  area: { type: "integer", description: "A size people say, its exclusive area (84 = 전용 84㎡), or a 면적일련번호 (from kbland_types); omitted: every 주택형" },
  page: { type: "integer", default: 1, description: "페이지번호, from 1" },
  size: { type: "integer", default: 20, description: "페이지목록수, 1 to 50" },
  sort: SORT,
  brief: BRIEF,
};
const LISTINGS_MAX = 50;

/** 매물종별구분 as the site numbers them (its own JS, 2026-12-29). A word people say can stand for several. */
const KIND_CODES: Readonly<Record<string, readonly string[]>> = {
  아파트: ["01", "02", "41"], 분양권: ["05", "06"], 오피스텔: ["04"], 빌라: ["08"], 단독: ["09", "38"], 전원주택: ["10"], 한옥: ["33"], 상가주택: ["11"],
  원룸: ["34", "35"], 상가: ["16", "17", "18"], 사무실: ["19"], 지식산업센터: ["21"], 건물: ["23", "24", "26", "40"], 공장: ["20", "22"], 숙박: ["25"], 재개발: ["27"], 토지: ["28", "29", "30", "31", "32"],
};
const KIND_NAMES: Readonly<Record<string, string>> = {
  재건축: "아파트", 주상복합: "아파트", 연립: "빌라", 다세대: "빌라", 단독주택: "단독", 다가구: "단독", 투룸: "원룸", 점포: "상가", 빌딩: "건물", 창고: "공장", 땅: "토지", 임야: "토지", 숙박시설: "숙박",
  apartment: "아파트", officetel: "오피스텔", villa: "빌라", house: "단독", shop: "상가", office: "사무실", land: "토지",
};
const money = (what: string): string => `${what}, in 만원 as KB answers (50000 = 5억)`;
const AREA_INPUT: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A 동, 읍, 면, 구 or 군 by name (역삼동, 서울 강남구, 양평군), or its 10-digit 법정동코드. A station or school (강남역) stands for the 동 it is in. A 시 of several 구 (성남시) goes as a whole; 서울 or 경기도 does not" },
  kinds: { type: "array", items: { type: "string", enum: Object.keys(KIND_CODES) }, words: KIND_NAMES, default: ["아파트"], description: "아파트 (with 주상복합, 재건축), 오피스텔, 빌라 (연립, 다세대), 단독, 원룸, 상가, 사무실, 토지, ..." },
  trade: { type: "array", items: { type: "string", enum: ["1", "2", "3"] }, words: { 매매: "1", 전세: "2", 월세: "3" }, default: ["1"], description: "1 매매, 2 전세, 3 월세" },
  price_min: { type: "integer", description: money("매매가 at least") }, price_max: { type: "integer", description: money("매매가 at most") },
  deposit_min: { type: "integer", description: money("보증금 (전세, 월세) at least") }, deposit_max: { type: "integer", description: money("보증금 (전세, 월세) at most") },
  rent_min: { type: "integer", description: "월세 at least, in 만원 a month" }, rent_max: { type: "integer", description: "월세 at most, in 만원 a month (100 = 100만원)" },
  area_min: { type: "number", description: "전용면적 at least, ㎡" }, area_max: { type: "number", description: "전용면적 at most, ㎡ (30평대 = 70 to 100)" },
  rooms: { type: "integer", description: "방 수, exactly" },
  households_min: { type: "integer", description: "세대수 of the complex, at least (대단지: 1000)" },
  gap_max: { type: "integer", description: "매매 less 전세 (갭) by KB시세, at most, in 만원 (10000 = 1억)" },
  jeonse_ratio_min: { type: "number", description: "전세가율 by KB시세, at least, in % (70)" },
  built_within: { type: "integer", description: "Built within this many years (신축: 5)" },
  sort: SORT,
  page: { type: "integer", default: 1, description: "from 1" },
  size: { type: "integer", default: 30, max: 100, description: "매물 in one page, 1 to 100" },
  brief: { ...BRIEF, default: true },
};
/** More than anyone means in 만원: the caller wrote 원. */
const TOO_MUCH: ReadonlyArray<[string, number]> = [["price_min", 10_000_000], ["price_max", 10_000_000], ["deposit_min", 5_000_000], ["deposit_max", 5_000_000], ["rent_min", 100_000], ["rent_max", 100_000], ["gap_max", 1_000_000]];

const MAX_COLUMNS = 40;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const clean = (s: string): string => s.replace(/\s+/g, " ").trim();
const pad = (n: number): string => String(n).padStart(2, "0");

/** Downloaded workbooks by file name (a newer file has a new name), at most a few. */
const files = new Map<string, Uint8Array>();

interface FileEntry { 파일경로: string; 파일명: string; 원본파일명: string; 등록일시?: string; 기준년월일?: string; 자료구분?: string; 제목?: string }

/** The newest time-series file of the kind asked for, from the 통계 자료실 list. */
async function latestFile(ctx: ConnectorContext, cycle: string, kind: string): Promise<FileEntry | Envelope> {
  const today = new Date(ctx.now());
  const from = new Date(today.getTime() - 62 * 86_400_000);
  const day = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const env = await ctx.get("kbland", "/land-extra/statistics/reference", {
    params: { "주월간구분": cycle === "weekly" ? "0" : "1", "기준년월시작일": day(from), "기준년월종료일": day(today) },
  });
  if (!env.ok) return env;
  const body = isRecord(env.data) && isRecord(env.data.dataBody) && isRecord(env.data.dataBody.data) ? env.data.dataBody.data : {};
  const series = (Array.isArray(body["시계열"]) ? body["시계열"] : []) as FileEntry[];
  const want = cycle === "weekly" ? (e: FileEntry) => /주간/.test(`${e.자료구분 ?? ""}${e.제목 ?? ""}${e.원본파일명}`)
    : kind === "officetel" ? (e: FileEntry) => /오피스텔/.test(`${e.자료구분 ?? ""}${e.원본파일명}`)
      : (e: FileEntry) => /월간/.test(`${e.자료구분 ?? ""}${e.원본파일명}`) && !/오피스텔/.test(`${e.자료구분 ?? ""}${e.원본파일명}`);
  const picked = series.filter(want).sort((a, b) => String(b.등록일시 ?? "").localeCompare(String(a.등록일시 ?? "")))[0];
  if (!picked) return { ok: false, cause: "upstream_error", error: `KB부동산 lists no ${cycle} ${cycle === "monthly" ? kind : "apartment"} time-series file (시계열) now.`, next_steps: ["kbland_files shows what is listed."] };
  return picked;
}

async function download(ctx: ConnectorContext, f: FileEntry): Promise<Uint8Array | Envelope> {
  const hit = files.get(f.파일명);
  if (hit) return hit;
  const env = await ctx.get("kbland", "/land-extra/statistics/getfiledown", {
    params: { urlpath: `${f.파일경로}/${f.파일명}`, filename: f.원본파일명 }, cacheTtl: 0,
  });
  if (!env.ok) return env;
  const bytes = isRecord(env.data) ? (env.data as Record<PropertyKey, unknown>)[RAW_BYTES] : undefined;
  if (!(bytes instanceof Uint8Array)) return { ok: false, cause: "upstream_error", error: `KB부동산 did not send ${f.원본파일명} as a file.` };
  if (files.size >= 3) files.delete(files.keys().next().value!);
  files.set(f.파일명, bytes);
  return bytes;
}

/** A date cell: weekly dates come as YYYY-MM-DD; monthly as '86.1, '00.1, 2011.1, or a bare month after its year. */
function dateOf(cell: string, year: number | undefined, monthly: boolean): { date: string; year: number } | undefined {
  const s = cell.replace(/[\s']/g, "");
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return { date: monthly ? `${m[1]}-${m[2]}` : `${m[1]}-${m[2]}-${m[3]}`, year: Number(m[1]) };
  m = /^(\d{2}|\d{4})\.(\d{1,2})$/.exec(s);
  if (m) {
    let y = Number(m[1]);
    if (m[1]!.length === 2) y += y <= 50 ? 2000 : 1900;
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) return { date: `${y}-${pad(mo)}`, year: y };
  }
  m = /^(\d{1,2})$/.exec(s);
  if (m && year !== undefined && monthly) {
    const mo = Number(m[1]);
    if (mo >= 1 && mo <= 12) return { date: `${year}-${pad(mo)}`, year };
  }
  return undefined;
}

const numeric = (s: string): boolean => s.trim() !== "" && Number.isFinite(Number(s));
const latin = (s: string): boolean => /[A-Za-z]/.test(s) && !/[가-힣]/.test(s);
/** A header cell that names something: not a note above the table such as "(전국 시군구 통계는 ... 확인가능합니다.)". */
const naming = (s: string): boolean => { const t = clean(s); return t !== "" && t.length <= 30 && !/^\(.*\)$/.test(t) && !/확인|참고|자료/.test(t); };
/** An Excel error value (#N/A, #DIV/0!, ...): no value, and no row label either. */
const excelError = (s: string): boolean => /^#[A-Z/0!?]+/.test(s.trim());

/**
 * Column labels from the header rows above the data, joined with " / ". English rows are skipped; in every row but the
 * last, a blank cell takes the text to its left (a merged parent such as a region over its sub-columns).
 */
function labels(head: string[][], width: number): string[] {
  const rows = head.map((r) => r.map((c) => (naming(c) ? c : "")))
    .filter((r) => r.slice(1).some((c) => c.trim() !== "") && !r.slice(1).filter((c) => c.trim()).every(latin));
  const out: string[] = [];
  for (let col = 1; col < width; col++) {
    const parts: string[] = [];
    rows.forEach((r, idx) => {
      let v = r[col] ?? "";
      if (v.trim() === "" && idx < rows.length - 1) for (let k = col - 1; k >= 1; k--) if ((r[k] ?? "").trim() !== "") { v = r[k]!; break; }
      const t = clean(v);
      if (t && !parts.includes(t)) parts.push(t);
    });
    out.push(parts.join(" / "));
  }
  return out;
}

async function fromExcel(ctx: ConnectorContext, a: Record<string, unknown>): Promise<Envelope> {
  const cycle = String(a.cycle), kind = String(a.kind);
  const f = await latestFile(ctx, cycle, kind);
  if ("ok" in f) return f as Envelope;
  const bytes = await download(ctx, f);
  if (!(bytes instanceof Uint8Array)) return bytes;
  const want = String(a.sheet);
  // In the convert worker (its time limit, and the parsers stay out of the daemon bundle).
  const sheet = (await convert("xlsx", bytes, { baseUrl: "", mode: "full", contentType: XLSX_TYPE, sheet: want })).sheet!;
  const monthly = cycle === "monthly";
  const grid = sheet.rows;
  const width = Math.max(0, ...grid.map((r) => r.length));
  let year: number | undefined;
  let first = -1;
  const data: Array<{ date: string; row: string; cells: string[] }> = [];
  let lastDate: string | undefined;
  const inTable: Array<{ after: string | undefined; text: string }> = [];
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i]!;
    const d = dateOf(r[0] ?? "", year, monthly && first >= 0);
    const values = r.slice(1);
    if (d && values.some(numeric)) {
      if (first < 0) first = i;
      year = d.year; lastDate = d.date;
      const rowLabel = values.filter((c) => c.trim() && !numeric(c) && !excelError(c)).map(clean).join(" ");
      data.push({ date: d.date, row: rowLabel, cells: values });
    } else if (first >= 0 && (r[0] ?? "").trim() === "" && values.some(numeric) && lastDate) {
      // Several rows for one date (e.g. PIR by income quintile): kept, each with its own row label.
      data.push({ date: lastDate, row: values.filter((c) => c.trim() && !numeric(c) && !excelError(c)).map(clean).join(" "), cells: values });
    } else if (first >= 0 && (r[0] ?? "").trim() !== "") {
      // A note inside or under the table (e.g. the 2022-11 sample change): skipped, and kept for the answer's note.
      const t = clean(r.filter((c) => c.trim()).join(" "));
      if (t && !/^\d+$/.test(t)) inTable.push({ after: lastDate, text: t });
    }
  }
  // Notes followed by more data are breaks inside the series; notes after the last row are the sheet's footnotes.
  const breaks = inTable.filter((n) => n.after !== undefined && n.after !== lastDate);
  if (first < 0) return { ok: false, cause: "upstream_error", error: `${sheet.name}: no dated rows were found (the sheet's layout is not a time series this tool reads).`, next_steps: ["read_url the file with save_original and read the sheet directly."] };
  const labs = labels(grid.slice(0, first), width);
  const asked = String(a.columns).split(",").map((s) => clean(s)).filter(Boolean);
  const cols: number[] = [];
  const flatParts = labs.map((l) => l.split(" / ").map((p) => p.replace(/\s/g, "")));
  for (const q of asked) {
    const parts = q.split("/").map((p) => clean(p).replace(/\s/g, "")).filter(Boolean);
    // A label part equal to each asked part wins (전국 is the column 전국, not every column under a note naming 전국).
    const exact = flatParts.map((fp, k) => (parts.every((p) => fp.includes(p)) ? k : -1)).filter((k) => k >= 0);
    const loose = flatParts.map((fp, k) => (parts.every((p) => fp.join("/").includes(p)) ? k : -1)).filter((k) => k >= 0);
    for (const k of exact.length ? exact : loose) if (!cols.includes(k)) cols.push(k);
  }
  if (cols.length === 0) {
    const names = [...new Set(labs.filter(Boolean))];
    return { ok: false, cause: "bad_request", error: `${sheet.name}: no column matches ${asked.join(", ")}. Columns: ${names.slice(0, 120).join("; ")}${names.length > 120 ? `; ... (${names.length})` : ""}` };
  }
  const picked = cols.slice(0, MAX_COLUMNS);
  const from = typeof a.from === "string" ? a.from : undefined, to = typeof a.to === "string" ? a.to : undefined;
  const kept = data.filter((d) => (!from || d.date >= from.slice(0, d.date.length)) && (!to || d.date <= to.slice(0, d.date.length)));
  const multi = kept.some((d) => d.row !== "");
  const rows = kept.map((d) => [d.date, ...(multi ? [d.row] : []), ...picked.map((k) => (numeric(d.cells[k] ?? "") ? Number(d.cells[k]) : null))]);
  const title = clean(grid[0]?.find((c) => c.trim()) ?? "");
  const notes = [`${f.원본파일명} (KB부동산 통계 자료실, 등록 ${String(f.등록일시 ?? "?").slice(0, 10)}), sheet ${sheet.name}: ${data.length} dated rows in the sheet`];
  for (const b of breaks.slice(0, 3)) notes.push(`note in the sheet after ${b.after}: ${b.text.slice(0, 200)}`);
  // Asked for nothing in particular it gives 전국, and a reader took that for all there is.
  if (asked.length === 1 && asked[0] === "전국") {
    const others = [...new Set(labs.map((l) => l.split(" / ")[0]!.split(" ")[0]!))].filter((n) => /^[가-힣0-9]{2,}$/.test(n) && n !== "전국").slice(0, 20);
    if (others.length > 0) notes.push(`only 전국 is shown; columns takes others of this sheet, e.g. columns: "${others[0]}": ${others.join(", ")}`);
  }
  if (cols.length > MAX_COLUMNS) notes.push(`${cols.length} columns matched; the first ${MAX_COLUMNS} are shown: name them more narrowly`);
  return {
    ok: true, source: "KB부동산 (xlsx)", connector: "kbland", file: f.원본파일명, sheet: sheet.name, title,
    frequency: cycle === "weekly" ? "weekly" : "monthly", unit: "as the sheet states (title)",
    data: { columns: ["date", ...(multi ? ["row"] : []), ...picked.map((k) => labs[k]!)], rows },
    note: notes.join("; "),
  } as Envelope;
}

/** What a sheet asked for in everyday words means: 오피스텔 has a monthly file of its own, whose country is 종합지역; 전세가율 is the sheet 아파트매매전세비. */
function seriesMeant(given: Record<string, unknown>): Record<string, unknown> {
  const a: Record<string, unknown> = { ...given, cycle: given.cycle ?? "weekly" };
  let sheet = String(a.sheet);
  // columns: '["서울특별시"]' was refused four times in a row: a list written as text is that list.
  const list = /^\s*\[(.*)\]\s*$/s.exec(String(a.columns));
  if (list !== null) a.columns = list[1]!.replace(/["']/g, "");
  // "서울 PIR": the place is a column, not a part of the sheet's name.
  const place = /^(전국|수도권|서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)(?:시|도)?\s+(?=\S)/.exec(sheet.trim());
  if (place !== null) { sheet = sheet.trim().slice(place[0].length); if (a.columns === "전국") a.columns = place[1]; }
  if (/오피스텔|officetel/i.test(sheet)) { a.kind = "officetel"; sheet = sheet.replace(/오피스텔|officetel/gi, "").trim() || "매매가격지수"; }
  if (a.kind === "officetel") {
    a.cycle = "monthly"; if (sheet === "매매지수" || sheet === "전세지수") sheet = sheet.replace("지수", "가격지수");
    a.columns = String(a.columns).split(",").map((c) => (c.trim() === "전국" ? "권역별/종합지역" : c)).join(",");
  } else {
    if (a.cycle === "weekly") sheet = sheet.replace(/^아파트\s*(?=매매|전세)/, "").replace(/^(매매|전세)가격/, "$1");
    if (/^(?:아파트\s*)?전세가율$/.test(sheet)) { sheet = "아파트매매전세비"; a.cycle = "monthly"; }
  }
  a.sheet = sheet;
  return a;
}

/** The 데이터허브 JSON: weekly apartment sale (01) or jeonse (02) index of the top regions. */
async function fromJson(ctx: ConnectorContext, a: Record<string, unknown>): Promise<Envelope> {
  const sheet = String(a.sheet);
  const code = /전세/.test(sheet) ? "02" : /매매/.test(sheet) ? "01" : undefined;
  if (String(a.cycle) !== "weekly" || code === undefined || !/지수/.test(sheet)) {
    return { ok: false, cause: "bad_request", error: "the 데이터허브 JSON covers only the weekly apartment 매매지수 and 전세지수." };
  }
  const env = await ctx.get("kbland", "/bfmstat/weekMnthlyHuseTrnd/priceIndex", {
    params: { "기간": "5", "매매전세코드": code, "매물종별구분": "01", "월간주간구분코드": "02", "지역코드": "", "조회시작일자": "", "조회종료일자": "", type: "false", "메뉴코드": "1" },
  });
  if (!env.ok) return env;
  const body = isRecord(env.data) && isRecord(env.data.dataBody) && isRecord(env.data.dataBody.data) ? env.data.dataBody.data : {};
  const dates = (Array.isArray(body["날짜리스트"]) ? body["날짜리스트"] : []).map((d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`);
  const regions = (Array.isArray(body["데이터리스트"]) ? body["데이터리스트"] : []) as Array<{ 지역명: string; dataList: number[] }>;
  const asked = String(a.columns).split(",").map(clean).filter(Boolean);
  const picked = regions.filter((r) => asked.some((q) => r.지역명.includes(q) || q.includes(r.지역명)));
  if (picked.length === 0) return { ok: false, cause: "bad_request", error: `no region matches ${asked.join(", ")}; regions: ${regions.map((r) => r.지역명).join(", ")}` };
  const from = typeof a.from === "string" ? a.from : undefined, to = typeof a.to === "string" ? a.to : undefined;
  // dataList has one more number than dates: the last week's change, which is left out.
  const rows = dates.map((d, i) => [d, ...picked.map((r) => r.dataList[i] ?? null)]).filter((r) => (!from || String(r[0]) >= from) && (!to || String(r[0]) <= to));
  return {
    ...env, source: "KB부동산 데이터허브 JSON (data-api.kbland.kr, unofficial)", frequency: "weekly",
    data: { columns: ["date", ...picked.map((r) => r.지역명)], rows },
    note: `데이터허브 JSON (about the last ${dates.length} weeks, 업데이트 ${String(body["업데이트일자"] ?? "?")}), not the full xlsx: top regions only`,
  };
}

const inner = (env: Envelope): unknown => (isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined);
/** KB's word for "nothing here" (the connector's no_data rule: no failure). */
const empty = (env: Envelope): boolean => env.ok && isRecord(env.data) && isRecord(env.data.dataBody) && env.data.dataBody.message === "No Data.";

/** Of a 매물's 100 fields: codes, pictures and what says nothing. */
const SAYS_NOTHING = /구분$|구분코드$|여부$|파일명$|URL$|식별자$|^사용[년월일]$|^최[소대]|Cnt$|^번호$|^카테고리|년차$|휴대폰번호$|^융자금|^허위매물|^매물유입|^확인매물|^매물상태|^주거유형|^kms|^매물종별그룹|^중개업소대표자명$|^중개업소주소$|^순(?:공급|전용|계약)면적$/;
function shortRow(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) if (v !== null && v !== "" && !SAYS_NOTHING.test(k)) out[k] = v;
  for (const k of ["공급면적", "전용면적", "계약면적"]) { const exact = Number(r[`순${k}`]); if (exact > 0) out[k] = exact; }   // 84.8, not 84
  for (const k of ["매매가", "전세가", "평당단가", "총층수", "지하층수", "전용면적"]) if (Number(out[k]) === 0) delete out[k];
  return out;
}

/** One page of 매물 as {total, page, pages, rows}. */
function pageOf(env: Envelope, page: number, brief: boolean): Envelope {
  if (!env.ok) return env;
  if (empty(env)) return { ...env, data: { total: page > 1 ? null : 0, page, pages: page > 1 ? null : 0, rows: [] }, note: page > 1 ? `KB has no page ${page}: the 매물 end before it.` : "KB부동산 has no 매물 like this now." };
  const data = inner(env);
  if (!isRecord(data) || !Array.isArray(data.propertyList)) {
    return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without dataBody.data.propertyList (the site may have changed its answer)." };
  }
  const rows = data.propertyList, total = Number(data["총조회수"]), posted = Number(data["총매물건수"]);
  const merged = brief && posted > total ? `total counts each 매물 once; kbland.kr shows ${posted}, counting it again for every 중개사 that posted it` : undefined;
  return { ...env, ...(merged !== undefined ? { note: [env.note, merged].filter(Boolean).join("; ") } : {}), data: { total: data["총조회수"] ?? null, page: data["페이지번호"] ?? page, pages: data["페이지개수"] ?? null, rows: brief ? rows.map((r) => (isRecord(r) ? shortRow(r) : r)) : rows } };
}
const noted = (env: Envelope, ...more: Array<string | undefined>): Envelope => { const note = [env.note, ...more].filter(Boolean).join("; "); return env.ok && note !== "" ? { ...env, note } : env; };

const rentOrder = (sort: string): string | undefined => (sort === "priceA" || sort === "priceD" ? "월세 stands here in the order of the 보증금, not of the 월세: for the lowest 월세 read every page, or set a lower limit on it" : undefined);

/** kbland_listings: one page of the complex's 매물. */
async function listings(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LISTINGS_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { complex: number; trade: string; area?: number; page: number; size: number; sort: string; brief: boolean };
  if (a.size < 1 || a.size > LISTINGS_MAX) return { ok: false, cause: "bad_request", error: `size is 1 to ${LISTINGS_MAX} (got ${a.size}); nothing was sent.` };
  if (a.page < 1) return { ok: false, cause: "bad_request", error: `page starts at 1 (got ${a.page}); nothing was sent.` };
  const types = a.area === undefined ? undefined : await sizeOf(ctx, a.complex, a.area);
  if (types !== undefined && !Array.isArray(types)) return types;
  // Every 주택형 of that size in one request: the cheapest 전세 of 84 was in the second largest type, not in the largest.
  const said = types === undefined ? undefined : `${a.area} was taken as 전용 ${a.area}㎡, all ${types.length} of its types: ${types.map((t) => `${t.name} (${t.exclusive}㎡, area ${String(t.id)})`).join(", ")}`;
  const env = await ctx.get("kbland", "/land-property/propList/main", {
    method: "POST", site: true,
    body: {
      단지기본일련번호: a.complex, 매물종별구분: "01", 매물거래구분: a.trade, 면적일련번호: types !== undefined ? types.map((t) => String(t.id)).join(",") : a.area !== undefined ? String(a.area) : "",
      페이지번호: a.page, 페이지목록수: a.size, 정렬타입: a.sort, 중복타입: a.brief ? "02" : "01",
    },
  });
  return noted(pageOf(env, a.page, a.brief), said, a.trade === "3" ? rentOrder(a.sort) : undefined);
}

interface Region { code: string; name: string; parts?: Region[] }
const lastName = (r: Record<string, unknown>): string => [r.DONG, r.GUGUN, r.SIDO].map((x) => String(x ?? "").trim()).find((x) => x !== "") ?? "";
/** The region a name stands for: KB's 매물 of a region are asked by its 법정동코드, of a 구, 군, 읍, 면 or 동. */
async function regionOf(ctx: ConnectorContext, said: string, tool = "kbland_area_listings"): Promise<Region | Envelope & { ok: false }> {
  const asked = said.trim().replace(/\s*(?:근처|주변|인근|일대)$/, "");
  const wrong = (error: string, next: string[] = []): Envelope & { ok: false } => ({ ok: false, cause: "bad_request", error, next_steps: next }) as Envelope & { ok: false };
  const whole = (name: string, parts: string[]) => wrong(`KB answers for a 구, 군, 읍, 면 or 동, or a 시 of several 구, not for all of ${name}: call ${tool} once for each part you need${parts.length > 0 ? ` (${parts.slice(0, 40).join(", ")})` : ""}.`);
  if (/^\d{10}$/.test(asked)) return /^\d{2}0{8}$/.test(asked) ? whole(asked, []) : { code: asked, name: asked };
  const search = (n: number) => ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: asked, 출력갯수: String(n), 페이지설정값: "1" } });
  const groupsOf = (env: Envelope): Record<string, unknown> => { const body = inner(env); return isRecord(body) && isRecord(body.data) ? body.data : {}; };
  let env = await search(50);
  if (!env.ok) return env as Envelope & { ok: false };
  let groups = groupsOf(env);
  // 북구 is in five cities, and the first 50 of its 201 rows are all of the first of them.
  const many = isRecord(groups.JUSO) ? Number(groups.JUSO.totcnt) : 0;
  if (many > 50) { env = await search(Math.min(many, 500)); if (!env.ok) return env as Envelope & { ok: false }; groups = groupsOf(env); }
  const rows = (g: string): Array<Record<string, unknown>> => { const x = groups[g]; return isRecord(x) && Array.isArray(x.data) ? x.data.filter(isRecord) : []; };
  const bare = asked.replace(/\s/g, "");
  if (/역$/.test(bare) || /학교$|[초중고]$/.test(bare)) {
    const point = rows("SUBWAY").find((r) => r.SUB_SNAME2 === bare || r.SUB_RNAME === bare) ?? rows("SCHOOL").find((r) => String(r.SCH_NAME ?? "").replace(/^서울/, "") === bare.replace(/^서울/, ""));
    if (point !== undefined && /^\d{10}$/.test(String(point.BUBCODE))) {
      const dong = rows("JUSO").find((r) => r.BUBCODE === point.BUBCODE);
      return { code: String(point.BUBCODE), name: `${dong !== undefined ? String(dong.JUSO_EXT) : `the 동 with 법정동코드 ${String(point.BUBCODE)}`} (the 동 that ${asked} is in; KB lists by 동, so 매물 across the street in the next 동 are not here)` };
    }
  }
  const words = asked.split(/\s+/), last = words.at(-1)!, before = words.slice(0, -1);
  const all = rows("JUSO").filter((r) => /^\d{10}$/.test(String(r.BUBCODE)) && before.every((w) => String(r.JUSO_EXT ?? "").includes(w)));
  const unique = (list: Array<Record<string, unknown>>): Region[] => [...new Map(list.map((r) => [String(r.BUBCODE), { code: String(r.BUBCODE), name: String(r.JUSO_EXT ?? "") }])).values()];
  const short = (r: Record<string, unknown>): string => lastName(r).split(" ").at(-1)!;
  const part = (r: Record<string, unknown>): boolean => String(r.DONG ?? "") === "" && String(r.GUGUN ?? "") !== "";
  // 성남시 is a 시 of several 구: the first four digits of their codes stand for all of it (57 매물 = 34 + 19 + 4). KB refuses the two of a 시도.
  const city = all.filter((r) => part(r) && (String(r.GUGUN).startsWith(`${last} `) || String(r.GUGUN).startsWith(`${last}시 `)));
  if (city.length > 0 && new Set(city.map((r) => String(r.BUBCODE).slice(0, 4))).size === 1) return { code: String(city[0]!.BUBCODE).slice(0, 4), name: `${String(city[0]!.SIDO)} ${String(city[0]!.GUGUN).split(" ")[0]!}, all of its 구` };
  // 성수동 is 성수동1가 and 성수동2가 in the codes.
  const split = unique(all.filter((r) => new RegExp(`^${last.replace(/[^가-힣0-9]/g, "")}\\d+가$`).test(short(r))));
  if (split.length > 0 && (tool === "kbland_area_complexes" || tool === "kbland_region_price")) return { code: split[0]!.code, name: split.map((r) => r.name).join(", "), parts: split };
  if (split.length > 0) return wrong(`KB has ${asked} as ${split.length} parts: ${split.map((r) => r.name).join(", ")}. Call kbland_area_listings once for each, with region: "${split[0]!.name}" and so on.`);
  // 서울: the name of what stands above the 구.
  const above = all.filter((r) => part(r) && (new RegExp(`^${last.replace(/[^가-힣]/g, "")}(?:특별시|광역시|시|도|특별자치도)?$`).test(String(r.SIDO))));
  const found = [
    all.filter((r) => short(r) === last || lastName(r) === last), all.filter((r) => part(r) && short(r).slice(0, -1) === last), all.filter((r) => !part(r) && short(r).slice(0, -1) === last),
  ].map(unique).find((l) => l.length > 0) ?? [];
  const real = found.filter((r) => !/^\d{2}0{8}$/.test(r.code));
  if (real.length === 1) return real[0]!;
  if (real.length > 1) return wrong(`${asked} is the name of ${real.length} places: ${real.slice(0, 12).map((r) => `${r.name} (${r.code})`).join(", ")}. Give region as one of these.`, real.slice(0, 3).map((r) => `${tool}({${tool === "kbland_dong_complexes" ? "\"code\"" : "\"region\""}: "${r.name}"})`));
  if (above.length > 0 || found.length > 0) {
    // Of a whole 시도 the search names a few: its list of 시군구 has them all.
    const list = await ctx.get("kbland", "/land-complex/map/siGunGuAreaNameList", { params: { 시도명: provinceOfKb(last) } }), parts = inner(list);
    return whole(asked, Array.isArray(parts) && parts.length > 0 ? parts.filter(isRecord).map((r) => `${last} ${String(r.시군구명)}`) : unique(above).map((r) => r.name));
  }
  return wrong(`KB knows no 동, 읍, 면, 구 or 군 named "${asked}".`, [
    `For a complex: kbland_search({"query": "${asked}"}), then kbland_listings with its COMPLEX_NO.`, "For a place: give the 동 or 구 it is in, such as 역삼동 or 서울 강남구.",
  ]);
}

const COMPLEXES_INPUT: Record<string, InputField> = {
  region: { type: "string", required: true, description: "A 동, 읍, 면, 구 or 군 by name (고덕동, 서울 강동구), or a 시 of several 구 (성남시)" },
  kinds: { type: "array", items: { type: "string", enum: ["아파트", "오피스텔", "분양권"] }, words: { 재건축: "아파트", 주상복합: "아파트", apartment: "아파트", officetel: "오피스텔" }, default: ["아파트"], description: "아파트 (with 주상복합, 재건축), 오피스텔, 분양권. KB has no 시세 list of 빌라: kbland_area_listings has their 매물" },
  households_min: AREA_INPUT.households_min!, built_within: AREA_INPUT.built_within!,
  price_max: { type: "integer", description: money("average KB시세 of its main type at most") },
  gap_max: { type: "integer", description: money("매매 less 전세 (갭) by average KB시세 at most") }, jeonse_ratio_min: { type: "number", description: "전세가율 at least, in % (70)" },
  sort: { type: "string", default: "households", enum: ["households", "newest", "price", "price_low", "price_per_pyeong", "jeonse_ratio", "gap"], words: { 평당가순: "price_per_pyeong", 평당가: "price_per_pyeong", 갭순: "gap", 세대수순: "households", 신축순: "newest", 가격순: "price", 낮은가격순: "price_low", 전세가율순: "jeonse_ratio" }, description: "households: largest first; newest; price: dearest first; price_low: cheapest first; jeonse_ratio: highest 전세가율 first; gap: smallest 갭 first" },
  size: { type: "integer", default: 30, max: 300, description: "How many complexes" },
};
/** The widest box KB's map answers for, and the zoom it wants for a width (measured 2026-12-29: 14 to 10 km, 12 to 24 km; the same complexes at each). */
const MAP_KM = 24;
const zoomOf = (km: number): number => (km > 10 ? 12 : km > 2 ? 14 : 16);
/** The kinds as KB's search tells them apart: "아파트" leaves out every 주상복합 (11 of 345 in 노원구). */
const LISTED: Readonly<Record<string, readonly string[]>> = { 아파트: ["아파트", "주상복합"], 분양권: ["아파트", "주상복합"], 오피스텔: ["오피스텔"] };
/** KB's averages of every 시도, 시군구 or 동 of the country: a box round all of it. */
const averagesOf = (by: string): Record<string, string> => ({
  법정동코드: "", 레벨: by === "시도" ? "8" : by === "시군구" ? "12" : "14", 시세상태구분: "2", 시작위도지점: "33", 시작경도지점: "124", 종료위도지점: "39", 종료경도지점: "132", webCheck: "Y",
});
/** kbland_area_complexes: the complexes of a region with their size, age and KB시세. */
async function areaComplexes(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(COMPLEXES_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; kinds: string[]; households_min?: number; built_within?: number; price_max?: number; gap_max?: number; jeonse_ratio_min?: number; sort: string; size: number };
  const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  if ((a.price_max ?? 0) >= 10_000_000) return bad(`price_max is in 만원: for ${a.price_max}원 give ${Math.round(a.price_max! / 10_000)}. Nothing was sent.`);
  const region = await regionOf(ctx, a.region, "kbland_area_complexes");
  if ("ok" in region) return region;
  // A 법정동코드 is what the refusal of a name of two places shows: its name is in KB's list of averages.
  if (/^\d+$/.test(region.name)) {
    const list = await ctx.get("kbland", "/land-price/price/regionPrice", { params: averagesOf(/0{5}$/.test(region.code) ? "시군구" : "동") }), rows = inner(list);
    const row = Array.isArray(rows) ? rows.filter(isRecord).find((r) => String(r.법정동코드) === region.code) : undefined;
    if (row === undefined) return bad(`KB has no 동 or 구 with the code ${region.code}: give the region by name, such as "서울 강동구" or "고덕동".`);
    region.name = `${String(row.상위레벨지역명)} ${String(row.지역명)}`;
  }
  // Which complexes are in the region: one search lists them all with their 법정동코드 (the same ones as KB's list of each 동,
  // which took a call for each and the minute's limit for one 구). Then the map for what they are.
  const inside = new Set<string>(), lat: number[] = [], lng: number[] = [];
  let last: Envelope | undefined;
  for (const part of region.parts ?? [region]) {
    const within = part.code.replace(/0+$/, "").padEnd(part.code.length < 10 ? 4 : /0{5}$/.test(part.code) ? 5 : /00$/.test(part.code) ? 8 : 10, "0");
    for (const word of new Set(a.kinds.flatMap((k) => LISTED[k]!))) {
      const names = [part.name.replace(/, all of its 구$/, ""), part.name.replace(/, all of its 구$/, "").split(" ").at(-1)!];
      for (const name of names) {
        const env = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: `${name} ${word}`, 출력갯수: "5000", 페이지설정값: "1" } });
        if (!env.ok) return env;
        last = env;
        const body = inner(env), listed = isRecord(body) && isRecord(body.data) ? body.data.HSCM : undefined, before = inside.size;
        for (const r of isRecord(listed) && Array.isArray(listed.data) ? listed.data.filter(isRecord) : []) {
          const y = Number(r.WGS84_LAT), x = Number(r.WGS84_LNG);
          if (!String(r.BUBCODE).startsWith(within) || !(y > 30 && y < 40 && x > 120 && x < 135)) continue;
          inside.add(String(r.COMPLEX_NO)); lat.push(y); lng.push(x);
        }
        if (inside.size > before) break;   // 경기도 성남시 분당구 is written 성남시분당구 in some places: then by its own name
      }
    }
  }
  if (inside.size === 0) return { ...last!, data: { total: 0, rows: [] }, note: `KB lists no complexes of this kind in ${region.name}.` };
  const box = { south: Math.min(...lat) - 0.001, north: Math.max(...lat) + 0.001, west: Math.min(...lng) - 0.001, east: Math.max(...lng) + 0.001 };
  const km = Math.max((box.north - box.south) * 111, (box.east - box.west) * 88);
  if (km > MAP_KM) return bad(`${region.name} is ${Math.round(km)} km across, more than the ${MAP_KM} km KB's map answers for: call kbland_area_complexes for its parts (구, 읍, 동).`);
  const env = await ctx.get("kbland", "/land-complex/map/map250mBlwInfoList", { method: "POST", body: {
    selectCode: "1,2,3", zoomLevel: zoomOf(km), startLat: box.south, startLng: box.west, endLat: box.north, endLng: box.east, 물건종류: [...new Set(a.kinds.flatMap((k) => KIND_CODES[k]!))].join(","), 거래유형: "1,2,3",
    매매시작값: "", 매매종료값: "", 보증금시작값: "", 보증금종료값: "",
  } });
  if (!env.ok) return env;
  const body = inner(env), found = empty(env) ? [] : isRecord(body) && Array.isArray(body["단지리스트"]) ? body["단지리스트"].filter(isRecord) : undefined;
  if (found === undefined) return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without 단지리스트 (the site may have changed its answer)." };
  const year = new Date(ctx.now() + 9 * 3_600_000).getUTCFullYear(), number = (x: unknown): number | null => (Number(x) > 0 ? Number(x) : null);
  const all = [...new Map(found.filter((r) => inside.has(String(r.단지기본일련번호))).map((r) => [String(r.단지기본일련번호), r])).values()].map((r) => {
    const sale = number(r.매매평균가), lease = number(r.전세평균가);
    return { 단지명: r.단지명, 단지기본일련번호: r.단지기본일련번호, 세대수: number(r.세대수), 준공: r.준공년도 ? `${String(r.준공년도)}-${String(r.준공월 ?? "").padStart(2, "0")}` : null, 평수: number(r.평수), "매매시세_억": sale, "평당가_만원": sale !== null && Number(r.평수) > 0 ? Math.round((sale * 10_000) / Number(r.평수)) : null, "전세시세_억": lease, "전세가율_%": sale !== null && lease !== null ? Math.round((lease / sale) * 1000) / 10 : null, "갭_억": sale !== null && lease !== null ? Math.round((sale - lease) * 10) / 10 : null };
  });
  const kept = all.filter((r) => (a.households_min === undefined || (r.세대수 ?? 0) >= a.households_min) && (a.built_within === undefined || Number(String(r.준공 ?? "0").slice(0, 4)) >= year - a.built_within) && (a.price_max === undefined || (r["매매시세_억"] !== null && r["매매시세_억"] * 10_000 <= a.price_max))
    && (a.gap_max === undefined || (r["갭_억"] !== null && r["갭_억"] * 10_000 <= a.gap_max)) && (a.jeonse_ratio_min === undefined || (r["전세가율_%"] ?? 0) >= a.jeonse_ratio_min));
  const by: Record<string, (r: (typeof all)[number]) => number> = {
    households: (r) => -(r.세대수 ?? 0), newest: (r) => -Number(String(r.준공 ?? "0").replace("-", "")), price: (r) => -(r["매매시세_억"] ?? 0), price_low: (r) => r["매매시세_억"] ?? Infinity, jeonse_ratio: (r) => -(r["전세가율_%"] ?? 0), gap: (r) => r["갭_억"] ?? Infinity, price_per_pyeong: (r) => -(r["평당가_만원"] ?? 0),
  };
  kept.sort((x, y) => { const p = by[a.sort]!(x), q = by[a.sort]!(y); return p === q ? 0 : p - q; });
  return {
    ...env, data: { total: kept.length, rows: kept.slice(0, a.size) },
    note: `region: ${region.name}; ${all.length} complexes of this kind there, ${kept.length} meet the conditions${kept.length > a.size ? `, the first ${a.size} shown (size)` : ""}. 시세 is the average KB시세 in 억 of the complex's main type (평수), 평당가 that divided by 평수 (a whole number, so a few percent off), null where KB has none. This list does not say whether there is 매물 now: kbland_listings with the 단지기본일련번호, or kbland_area_listings. For a size, kbland_types with the 단지기본일련번호`,
  };
}

/** A condition as KB takes it: it ignores an end without a start, and says nothing (전세 up to 10억 brought 55억). */
const span = (key: string, from?: number, to?: number): Record<string, string> => ({
  [`${key}시작값`]: from !== undefined ? String(from) : to !== undefined ? "0" : "", [`${key}종료값`]: to !== undefined ? String(to) : "",
});
/** kbland_area_listings: 매물 of a region under conditions. */
async function areaListings(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(AREA_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; kinds: string[]; trade: string[]; sort: string; page: number; size: number; brief: boolean } & Record<string, number | undefined>;
  const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  const won = TOO_MUCH.find(([k, most]) => Number(a[k] ?? 0) >= most);
  if (won) return bad(`${won[0]} is in 만원, and ${String(a[won[0]])} 만원 is ${Math.round(Number(a[won[0]]) / 10_000)}억: for ${String(a[won[0]])}원 give ${Math.round(Number(a[won[0]]) / 10_000)}. Nothing was sent.`);
  const turned = ["price", "deposit", "rent", "area"].find((k) => a[`${k}_min`] !== undefined && a[`${k}_max`] !== undefined && a[`${k}_min`]! > a[`${k}_max`]!);
  if (turned) return bad(`${turned}_min (${String(a[`${turned}_min`])}) is more than ${turned}_max (${String(a[`${turned}_max`])}); nothing was sent.`);
  if (a.page < 1 || a.size < 1) return bad("page and size start at 1; nothing was sent.");
  const [sale, lease, rent] = ["1", "2", "3"].map((t) => a.trade.includes(t)) as [boolean, boolean, boolean];
  const given = (k: string) => a[`${k}_min`] !== undefined || a[`${k}_max`] !== undefined;
  if (given("price") && !sale) return bad("price_min and price_max are for 매매 (trade 1); 전세 and 월세 go by deposit_min and deposit_max, 월세 also by rent_min and rent_max. Nothing was sent.");
  if (given("deposit") && !lease && !rent) return bad("deposit_min and deposit_max are for 전세 (trade 2) and 월세 (trade 3); 매매 goes by price_min and price_max. Nothing was sent.");
  if (given("rent") && !rent) return bad("rent_min and rent_max are for 월세 (trade 3). Nothing was sent.");
  const region = await regionOf(ctx, a.region);
  if ("ok" in region) return region;
  const blank = Object.fromEntries(["관리비", "용적률", "건폐율", "월세수익률", "점포수"].flatMap((k) => [[`${k}시작값`, ""], [`${k}종료값`, ""]]));
  const env = await ctx.get("kbland", "/land-property/propList/stutCdFilter", {
    method: "POST", site: true,
    body: {
      selectCode: "1,2,3", zoomLevel: 16, 법정동코드: region.code, 물건종류: [...new Set(a.kinds.flatMap((k) => KIND_CODES[k]!))].join(","), 거래유형: a.trade.join(","),
      ...span("매매", a.price_min, a.price_max), ...span("보증금", a.deposit_min, a.deposit_max), ...span("월세", a.rent_min, a.rent_max), ...span("면적", a.area_min, a.area_max), ...blank,
      ...span("매매전세차", undefined, a.gap_max), ...span("전세가율", a.jeonse_ratio_min, a.jeonse_ratio_min !== undefined ? 100 : undefined), ...span("세대수", a.households_min), ...span("준공년도", undefined, a.built_within === undefined ? undefined : a.built_within + 1),   // the year of completion is the first,   // years since it was built, for all its name
      방수: a.rooms !== undefined ? String(a.rooms) : "", 욕실수: "", 구조: "", 주차: "", 엘리베이터: "", 보안옵션: "", 매물: "", 융자금: "", 옵션: "", 지상층: "", 지하층: "", 지목: "", 용도지역: "", 추진현황: "",
      분양단지구분코드: "C01", 일반분양여부: "1,0", 분양진행단계코드: "S01,S11,S12", webCheck: "Y", 전용면적선택여부: true,
      페이지번호: a.page, 페이지목록수: a.size, 정렬타입: a.sort, 중복타입: a.brief ? "02" : "01",
    },
  });
  const out = pageOf(env, a.page, a.brief), pages = isRecord(out.data) ? Number(out.data.pages) : 0;
  return noted(out, `region: ${region.name}`, "prices in 만원", a.gap_max !== undefined || a.jeonse_ratio_min !== undefined ? "갭 and 전세가율 go by KB시세 of the type: at the price asked for a 매물 the gap can be larger" : undefined, rent ? rentOrder(a.sort) : undefined, pages > a.page ? `page ${a.page} of ${pages}: page: ${a.page + 1} gives the next; total counts all of them` : undefined);
}

const typesOf = (rows: Array<Record<string, unknown>>): SizeType[] => rows.map((r) => ({ id: r.면적일련번호, name: `${Math.floor(Number(r.공급면적))}${String(r.주택형타입내용 ?? "")}`, exclusive: Number(r.전용면적), households: Number(r.세대수) || 0 }));

/**
 * The types an `area` stands for, the most households first; undefined when it is one of the complex's (or they cannot be
 * read). KB numbers the types of all complexes together and answers for whatever number it gets: 84 brought the trades of
 * another complex under this one's name.
 */
async function sizeOf(ctx: ConnectorContext, complex: unknown, area: unknown): Promise<SizeType[] | Envelope | undefined> {
  if (complex === undefined || !Number.isFinite(Number(area ?? NaN))) return undefined;   // the tool itself says what is missing
  const env = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(complex) } });
  const body = isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
  if (!env.ok || !Array.isArray(body) || body.length === 0) return undefined;
  const asked = askedSize(typesOf(body.filter(isRecord)), Number(area), "area");
  return asked.kind === "type" ? undefined : asked.kind === "size" ? asked.types : { ok: false, cause: "bad_request", error: asked.error };
}
type Around = NonNullable<ConnectorModule["around"]>[string];
/** One type's answer: of a size, the type with the most households. */
const oneType: Around = async (run, args, ctx) => {
  const types = await sizeOf(ctx, args.complex, args.area);
  if (types === undefined) return run(args);
  if (!Array.isArray(types)) return types;
  const env = await run({ ...args, area: Number(types[0]!.id) });
  return env.ok ? { ...env, note: [env.note, sizeNote(Number(args.area), "area", types.slice(0, 1), types)].filter(Boolean).join("; ") } : env;
};
async function allTypes(ctx: ConnectorContext, complex: unknown): Promise<SizeType[] | Envelope | undefined> {
  const env = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(complex) } }), body = inner(env);
  return !env.ok ? env : Array.isArray(body) && body.length > 0 ? typesOf(body.filter(isRecord)) : undefined;
}
/** 공시가격 comes with the supply area only: the exclusive area people mean by "84" is in the list of types. */
const publicPrice: Around = async (run, args, ctx) => {
  const env = await run(args);
  if (!env.ok || !Array.isArray(env.data) || env.data.length === 0) return env;
  const got = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(args.complex) } }), body = inner(got);
  const types = got.ok && Array.isArray(body) ? body.filter(isRecord) : [];
  const rows = env.data.filter(isRecord).map((r) => {
    const own = [...new Set(types.filter((t) => Number(t.공급면적) >= Number(r.최소공급면적) - 0.005 && Number(t.공급면적) <= Number(r.최대공급면적) + 0.005).map((t) => Number(t.전용면적)))].sort((x, y) => x - y);
    return { 동명: r.동명, 전용면적: own.length > 0 ? own.join(", ") : null, ...(withAmounts(r, { 최소공시가격: 1, 최대공시가격: 1 }) as Record<string, unknown>) };
  });
  if (args.area === undefined) return { ...env, data: rows };
  const kept = rows.filter((r) => String(r.전용면적 ?? "").split(", ").some((m) => Math.floor(Number(m)) === Math.floor(Number(args.area))));
  return kept.length > 0 ? noted({ ...env, data: kept }, `the ${kept.length} buildings with 전용 ${String(args.area)}㎡, of ${rows.length}; a building with several sizes has the lowest and highest of them all`)
    : { ...env, ok: false, cause: "bad_request", error: `no building with 전용 ${String(args.area)}㎡ here; the sizes are ${[...new Set(rows.flatMap((r) => String(r.전용면적 ?? "").split(", ")))].filter((x) => x !== "").join(", ") || "not known"} (전용면적, ㎡).` };
};
const KIND_PAGE = 200, KIND_PAGES = 6;
/** KB sends 전세 and 월세 together only (거래구분 2): asked for one of them, the rows of the other are left out here. */
async function ofKind(run: Parameters<Around>[0], args: Record<string, unknown>): Promise<Envelope> {
  if (args.trade !== "전세" && args.trade !== "월세") return run(args);
  const size = Number(args.size) || 50, until = size * (Number(args.page) || 1), kept: unknown[] = [];
  for (let page = 1; ; page++) {
    const env = await run({ ...args, trade: "2", page, size: KIND_PAGE });
    if (!env.ok || !Array.isArray(env.data)) return env;
    kept.push(...env.data.filter((r) => isRecord(r) && r.물건거래명 === args.trade));
    const end = env.data.length < KIND_PAGE;
    if (kept.length < until && !end && page < KIND_PAGES) continue;
    const out = { ...env, data: kept.slice(until - size, until) };
    return kept.length < until && !end ? noted(out, `only the newest ${KIND_PAGE * KIND_PAGES} 전월세 were looked through for ${String(args.trade)}`) : out;
  }
}
/** The newest trades of a size, by their date: of each exact area once. */
const everyArea = (dateOf: (r: Record<string, unknown>) => string): Around => async (run, args, ctx) => {
  const whole = args.area === undefined && args.complex !== undefined, types = whole ? await allTypes(ctx, args.complex) : await sizeOf(ctx, args.complex, args.area);
  if (types === undefined) return whole ? { ok: false, cause: "bad_request", error: `KB knows no types of the complex ${String(args.complex)}: kbland_search finds its COMPLEX_NO.` } : ofKind(run, args);
  if (!Array.isArray(types)) return types;
  if (Number(args.page ?? 1) > 1) return { ok: false, cause: "bad_request", error: `page goes with one type: give area as one of ${exactAreas(types).asked.map((t) => String(t.ask.id)).join(", ")}, or a larger size for more rows of all of them.` };
  const areas = exactAreas(types), rows: Array<Record<string, unknown>> = [];
  let last: Envelope | undefined;
  for (const t of areas.asked) {
    const env = await ofKind(run, { ...args, area: Number(t.ask.id) });
    if (!env.ok || !Array.isArray(env.data)) return env;
    last = env;
    rows.push(...env.data.filter(isRecord).map((r) => ({ 전용면적: t.area, ...r })));
  }
  rows.sort((x, y) => dateOf(y).localeCompare(dateOf(x)));
  const most = Number(args.size) || 50, more = rows.length > most ? `; the newest ${most} of the ${rows.length} read: a larger size gives more` : "";
  return { ...last!, data: rows.slice(0, most), note: `${whole
    ? `all sizes of the complex: ${areas.asked.map((x) => `${x.area}㎡`).join(", ")}${areas.left.length > 0 ? `; not read, the sizes with the fewest homes: ${areas.left.map((x) => `${x.area}㎡ (area ${String(x.ask.id)})`).join(", ")}` : ""}`
    : areasNote(Number(args.area), "area", areas)}${more}` };
};

/** A month as KB takes it: 2015, 2015-03, 201503 or 2015-03-01. */
const monthOf = (v: unknown, end: boolean): string | undefined => { const d = String(v).replace(/\D/g, ""); return d.length === 4 ? `${d}${end ? "12" : "01"}` : d.length === 6 || d.length === 8 ? d.slice(0, 6) : undefined; };
const HISTORY = ["매매일반거래가", "전세일반거래가", "전세가율", "매매실거래평균가", "매매실거래거래량", "전세실거래평균가", "전세실거래거래량", "월세실거래거래량"];
/** Many years of one type in one request, from the site's own chart: a year at a time was one call for each. */
const history: Around = async (run, args, ctx) => {
  if (args.year !== undefined) {
    if (args.from !== undefined || args.to !== undefined) return { ok: false, cause: "bad_request", error: "give year (one year, with 상한가 and 하한가) or from and to (many years), not both." };
    return oneType(run, args, ctx);
  }
  if (args.complex === undefined || args.area === undefined) return run(args);   // it says what is missing
  const now = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", "");
  const from = args.from === undefined ? "200001" : monthOf(args.from, false), to = args.to === undefined ? now : monthOf(args.to, true);
  if (from === undefined || to === undefined || from > to) return { ok: false, cause: "bad_request", error: "from and to are months or years, the earlier first: from: \"2016\", to: \"2026-12\"." };
  const types = await sizeOf(ctx, args.complex, args.area);
  if (types !== undefined && !Array.isArray(types)) return types;
  const area = types === undefined ? Number(args.area) : Number(types[0]!.id);
  const env = await ctx.get("kbland", "/land-price/price/complex/preSaleChart", {
    params: { 단지기본일련번호: String(args.complex), 거래구분: "0", 조회구분: "2", 면적그룹여부: "0", 면적일련번호: String(area), 조회시작일: `${from}01`, 조회종료일: `${to}31` },
  });
  if (!env.ok) return env;
  const body = inner(env), all = isRecord(body) && Array.isArray(body["시세"]) ? body["시세"].filter(isRecord) : [];
  const months = all.filter((r) => String(r.기준년월) >= from && String(r.기준년월) <= to && (Number(r.매매일반거래가) > 0 || Number(r.전세일반거래가) > 0));
  const each = args.each ?? (months.length > 36 ? "year" : "month");
  const kept = each === "month" ? months : months.filter((r, i) => String(months[i + 1]?.기준년월 ?? "").slice(0, 4) !== String(r.기준년월).slice(0, 4));
  const value = (r: Record<string, unknown>, k: string) => (r[k] === 0 && !k.endsWith("거래량") ? null : r[k] ?? null);
  return {
    ...env, data: { columns: ["기준년월", ...HISTORY], rows: kept.map((r) => [r.기준년월, ...HISTORY.map((k) => value(r, k))]) },
    note: [
      kept.length === 0 ? "KB has no 시세 of this type in these months" : `만원; 일반거래가 is KB시세, 실거래 columns are that month's trades. ${each === "year" ? `One row for each year, its last month (기준년월), ${kept.length} of ${months.length} months: each: "month" gives every one` : `every month, ${kept.length}`}`,
      types === undefined ? undefined : sizeNote(Number(args.area), "area", types.slice(0, 1), types),
    ].filter(Boolean).join("; "),
  };
};
const GROUP_WORDS: Record<string, string> = { HSCM: "단지", VILLA: "빌라", JUSO: "지역", SUBWAY: "역", SCHOOL: "학교" };
/** 10 of the 322 complexes named 래미안 came, and only a count deep in the answer told it. */
function moreFound(env: Envelope, groups: Record<string, unknown> | undefined, args: Record<string, unknown>): Envelope {
  const page = Math.max(1, Number(args.page ?? 1)), size = Math.max(1, Number(args.size ?? 10));
  const cut = Object.entries(groups ?? {}).flatMap(([k, g]) => {
    const here = isRecord(g) && Array.isArray(g.data) ? g.data.length : 0, total = isRecord(g) ? Number(g.totcnt) : 0;
    return here > 0 && total > (page - 1) * size + here ? [`${here} of ${total} ${GROUP_WORDS[k] ?? k}`] : [];
  });
  return cut.length === 0 ? env : noted(env, `NOT all: ${cut.join(", ")}. page: ${page + 1} gives the next, a larger size more at once`);
}

/** A search with nothing in it said ok and showed empty groups. */
const searched: Around = async (run, args) => {
  const given = await run(args), body = inner(given), groups = isRecord(body) && isRecord(body.data) ? body.data : undefined;
  const place = String(args.query ?? "").trim().replace(/\s*(?:아파트|단지|매물|시세)$/, "");
  // A 동 or 구 is not a complex: a small model took the complexes of 성수동 one by one, 24 calls.
  const env = given.ok && groups !== undefined && /[동구읍면군]$/.test(place) && isRecord(groups.JUSO) && Array.isArray(groups.JUSO.data) && groups.JUSO.data.length > 0
    ? noted(given, `for all complexes of ${place} with 시세, 전세가율 and 세대수: kbland_area_complexes({"region": "${place}"}); for 매물 there under a price: kbland_area_listings({"region": "${place}", "trade": ["전세"], "deposit_max": 50000})`) : given;
  if (!env.ok || (groups !== undefined && Object.values(groups).some((g) => isRecord(g) && Array.isArray(g.data) && g.data.length > 0))) return moreFound(env, groups, args);
  const words = String(args.query ?? "").trim().split(/\s+/);
  return noted(env, `KB found nothing under "${String(args.query)}". A name must be written as KB writes it: try fewer words${words.length > 1 ? ` ("${words.at(-1)!}")` : ""}, a part of the name, or the 동 (then kbland_dong_complexes with its BUBCODE lists every complex there)`);
};
/** KB answers "Parameter validation error" for a box too large for the zoom it is asked at. */
const zoomed: Around = async (run, args) => {
  const km = Math.max((Number(args.north) - Number(args.south)) * 111, (Number(args.east) - Number(args.west)) * 88);
  if (km > MAP_KM) return { ok: false, cause: "bad_request", error: `the box is ${Math.round(km)} km across: at most ${MAP_KM} km, so ask for parts of it, or kbland_region_price for averages of regions. Nothing was sent.` };
  const said = (Array.isArray(args.types) ? args.types : [args.types ?? "아파트,분양권"]).flatMap((t) => String(t ?? "").split(",")).map((t) => t.trim()).filter((t) => t !== "");
  const known = new Set(Object.values(KIND_CODES).flat()), codes = said.map((t) => (known.has(t) ? [t] : KIND_CODES[KIND_NAMES[t] ?? t]));
  const odd = said.filter((_t, i) => codes[i] === undefined);
  if (odd.length > 0) return { ok: false, cause: "bad_request", error: `types: ${odd.join(", ")} is no kind KB has: ${Object.keys(KIND_CODES).join(", ")}. Nothing was sent.` };
  return run({ ...args, types: [...new Set(codes.flat())].join(","), zoom: zoomOf(km) });
};

/** The provinces as KB spells them: it answers "부산광역시" with "No Data". Gwangju and Jeonnam are one since 2026-07-01. */
const PROVINCES = ["서울특별시", "부산시", "대구시", "인천시", "대전시", "울산시", "세종특별자치시", "경기도", "강원특별자치도", "충청북도", "충청남도", "전북특별자치도", "전남광주통합특별시", "경상북도", "경상남도", "제주특별자치도"];
const OTHER_NAMES: Readonly<Record<string, string>> = { 광주: "전남광주통합특별시", 전남: "전남광주통합특별시", 전라남: "전남광주통합특별시", 전라북: "전북특별자치도", 충북: "충청북도", 충남: "충청남도", 경북: "경상북도", 경남: "경상남도" };
const bareName = (s: string): string => s.trim().replace(/(?:특별자치|광역|특별|통합특별)?(?:시|도)$/, "");
export const provinceOfKb = (s: string): string => PROVINCES.find((p) => p === s.trim() || bareName(p) === bareName(s)) ?? OTHER_NAMES[bareName(s)] ?? s;

/** 전국 or a province as the first digits of its 법정동코드 ("" for all); undefined for a smaller place. 광주시 with 경기 is not one. */
const PROVINCE_CODES = ["11", "26", "27", "28", "30", "31", "36", "41", "51", "43", "44", "52", "12", "47", "48", "50"];
const wideCode = (s: string): string | undefined => { const said = s.trim(); if (/^(?:전국|한국|대한민국)$/.test(said)) return ""; const i = PROVINCES.indexOf(provinceOfKb(said)); return i < 0 ? undefined : PROVINCE_CODES[i]; };
const REGION_INPUT: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "By name: 전국, a province (서울, 경기도), a 시, 구, 군 (강남구, 성남시) or a 동 (대치동)" },
  by: { type: "string", enum: ["시도", "시군구", "동"], words: { 구: "시군구", 시: "시군구", 군: "시군구", 읍면동: "동" }, description: "A row for each of these inside the region. Left out: the next smaller (전국: 시도, a province: 시군구, a 구: 동)" },
  sort: { type: "string", default: "price_per_pyeong", enum: ["price_per_pyeong", "price", "jeonse", "jeonse_ratio", "jeonse_ratio_low", "month_change", "month_change_low", "trades"], words: { 평당가순: "price_per_pyeong", 매매가순: "price", 전세가순: "jeonse", 전세가율순: "jeonse_ratio", 상승순: "month_change", 하락순: "month_change_low", 거래량순: "trades" }, description: "Highest first; ..._low: lowest first" },
  size: { type: "integer", default: 30, max: 300, description: "How many" },
};
/**
 * kbland_region_price: average KB시세 of regions by name. The site asks by a map box; one box around the whole country has
 * them all (16 시도, 249 시군구, 2,258 동 on 2026-12-29), so nothing at an edge is missed: 압구정동 was, with a box guessed
 * for 강남구. The averages are those of the monthly statistics for 아파트 (서울 16.4억 in both).
 */
async function regionPrice(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(REGION_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; by?: string; sort: string; size: number }, wide = wideCode(a.region);
  const region = wide !== undefined ? { code: wide, name: wide === "" ? "전국" : provinceOfKb(a.region.trim()), parts: undefined } : await regionOf(ctx, a.region, "kbland_region_price");
  if ("ok" in region) return region;
  const by = a.by ?? (wide === "" ? "시도" : wide !== undefined ? "시군구" : "동");
  const env = await ctx.get("kbland", "/land-price/price/regionPrice", { params: averagesOf(by) });
  if (!env.ok) return env;
  const body = inner(env);
  if (!Array.isArray(body)) return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without its regions (the site may have changed its answer)." };
  // 1168000000 is 강남구 and all its 동; a province asked for by itself is its own row.
  const codes = (region.parts ?? [region]).map((r) => (r.code.length < 10 ? r.code : /0{5}$/.test(r.code) ? r.code.slice(0, 5) : /00$/.test(r.code) ? r.code.slice(0, 8) : r.code));
  const number = (x: unknown): number | null => (x === null || x === undefined || x === "" || !Number.isFinite(Number(x)) ? null : Number(x));
  const some = (x: unknown): number | null => (Number(x) > 0 ? Number(x) : null);
  const rows = body.filter(isRecord).filter((r) => codes.some((c) => String(r.법정동코드).startsWith(c))).map((r) => ({
    지역명: r.지역명, 상위지역: r.상위레벨지역명, 법정동코드: r.법정동코드, "매매평균_억": some(r.매매평균가), "매매평당가_만원": some(r.매매평당가), "전세평균_억": some(r.전세평균가), "전세평당가_만원": some(r.전세평당가), "전세가율_%": some(r.전세가율),
    "월간매매변동률_%": number(r.월간매매변동률), "월간전세변동률_%": number(r.월간전세변동률), 실거래매매건수: number(r.실거래매매건수), 실거래전세건수: number(r.실거래전세건수), 기준일: r.시세기준년월일,
  }));
  type Row = (typeof rows)[number];
  const down = (k: keyof Row) => (x: Row, y: Row) => Number(y[k] ?? -Infinity) - Number(x[k] ?? -Infinity) || 0, up = (k: keyof Row) => (x: Row, y: Row) => Number(x[k] ?? Infinity) - Number(y[k] ?? Infinity) || 0;
  const order: Record<string, (x: Row, y: Row) => number> = {
    price_per_pyeong: down("매매평당가_만원"), price: down("매매평균_억"), jeonse: down("전세평균_억"), jeonse_ratio: down("전세가율_%"), jeonse_ratio_low: up("전세가율_%"), month_change: down("월간매매변동률_%"), month_change_low: up("월간매매변동률_%"), trades: down("실거래매매건수"),
  };
  rows.sort(order[a.sort]!);
  return { ...env, data: { total: rows.length, rows: rows.slice(0, Math.max(1, a.size)) }, note: rows.length === 0
    ? `KB has no average for ${by} in ${region.name}: ask with by: ${by === "동" ? "\"시군구\"" : "\"동\""}, or kbland_area_complexes for its complexes`
    : `region: ${region.name}, by ${by}, ${rows.length} of them${rows.length > a.size ? `, the first ${a.size} shown (size)` : ""}; averages of KB시세 of 아파트, null where KB has none. A 동 with few complexes has an average of those few. 실거래매매건수 and 실거래전세건수 are of about the last three months (compared with the government's counts, 2026-12-29). Past values: kbland_series` };
}
/** Months for an address that takes days; the last 12 months unasked. */
function monthsOf(args: Record<string, unknown>, ctx: ConnectorContext): { from: string; to: string } | Envelope {
  const now = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", ""), to = args.to === undefined ? now : monthOf(args.to, true);
  const from = args.from === undefined ? (to === undefined ? undefined : to.endsWith("12") ? `${to.slice(0, 4)}01` : `${Number(to.slice(0, 4)) - 1}${String(Number(to.slice(4)) + 1).padStart(2, "0")}`) : monthOf(args.from, false);
  return from === undefined || to === undefined || from > to ? { ok: false, cause: "bad_request", error: "from and to are months or years, the earlier first: from: \"2025\", to: \"2026-12\"." } : { from, to };
}
/** KB answers every month since 2006, whatever days it is asked for. */
const volume: Around = async (run, args, ctx) => {
  const m = monthsOf(args, ctx);
  if ("ok" in m) return m;
  const env = await run({ ...args, from: `${m.from}01`, to: `${m.to}31` });
  if (!env.ok || !Array.isArray(env.data)) return env;
  const COUNTS = ["전체거래량", "매매거래량", "전세거래량", "월세거래량"], months = env.data.filter(isRecord).filter((r) => String(r.기준년월) >= m.from && String(r.기준년월) <= m.to);
  const sum = (rows: Array<Record<string, unknown>>) => Object.fromEntries(COUNTS.map((k) => [k, rows.reduce((n, r) => n + Number(r[k] ?? 0), 0)]));
  const rows = args.each === "year" ? [...new Set(months.map((r) => String(r.기준년월).slice(0, 4)))].map((y) => ({ 기준년: y, ...sum(months.filter((r) => String(r.기준년월).startsWith(y))) })) : months;
  const all = sum(months);
  return noted({ ...env, data: rows }, `${m.from} to ${m.to}: 매매 ${all.매매거래량}, 전세 ${all.전세거래량}, 월세 ${all.월세거래량} in all; trades are reported within 30 days, so the newest month grows`);
};
const chart: Around = async (run, args, ctx) => {
  const m = monthsOf(args, ctx);
  const day = (v: unknown, month: string): string => { const d = String(v ?? "").replace(/\D/g, ""); return d.length === 8 ? d : month; };
  return "ok" in m ? m : oneType((given) => run({ ...given, from: day(args.from, `${m.from}01`), to: day(args.to, `${m.to}31`) }), args, ctx);
};
/** The last year unasked: "what has KB published" has no dates in it. */
const published: Around = (run, args, ctx) => {
  const day = (back: number): string => new Date(ctx.now() + 9 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
  return run({ ...args, from: args.from ?? day(365), to: args.to ?? day(0) });
};
const dongByName: Around = async (run, args, ctx) => {
  const said = String(args.code ?? "").trim();
  if (said === "" || /^\d{10}$/.test(said)) return run(args);
  const region = await regionOf(ctx, said, "kbland_dong_complexes");
  if ("ok" in region) return region;
  if (/0{5}$/.test(region.code) || region.code.length < 10) return { ok: false, cause: "bad_request", error: `${region.name} is more than one 동: kbland_area_complexes({"region": "${said}"}) lists the complexes of all of it.` };
  return noted(await run({ ...args, code: region.code }), region.name);
};

export const kbland: ConnectorModule = {
  around: {
    public_price: publicPrice,
    regions: (run, args) => run(typeof args.sido === "string" ? { ...args, sido: provinceOfKb(args.sido) } : args),
    price: oneType, price_history: history, asking_chart: chart, volume, dong_complexes: dongByName, files: published, search: searched, map: zoomed,
    trades: everyArea((r) => `${String(r.계약년월 ?? "")}${String(r.계약일 ?? "").padStart(2, "0")}`),
    trades_detail: everyArea((r) => String(r.계약년월일 ?? "")),
  },
  tools: {
    types: {
      description: "The complex's 주택형: sizes (each size people say, such as 전용 84㎡, with its 면적일련번호 as area) and types with the current KB시세 of each (면적일련번호, 공급/전용면적, 매매/전세 일반·상한·하한가 in 만원, 매물 건수).",
      input: { complex: { type: "integer", required: true, description: "단지기본일련번호 (from kbland_search)" } },
      async handler(args, ctx) {
        const v = validateInput({ complex: { type: "integer", required: true } }, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const env = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(v.value.complex) } });
        const body = isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
        if (!env.ok || !Array.isArray(body)) return env;
        const rows = body.filter(isRecord);
        const spoken = bySpokenSize(typesOf(rows), "area");
        return { ...env, data: { ...(spoken ? { sizes: spoken.sizes } : {}), types: rows }, ...(spoken ? { note: spoken.note } : {}) };
      },
    },
    listings: {
      description: "매물 (listings) of a complex as kbland.kr shows them to a signed-in user, one page as {page, pages, rows}. "
        + "Sent from the user's own kbland.kr tab in Chrome (their KB sign-in). Signed out, Sonbal signs in with the user's Naver sign-in in Chrome and sends again; when that needs the user it answers needs_user, they sign in there and you call again. "
        + "Cheapest first with sort: \"priceA\". Row fields: 매물일련번호, 매물거래구분명 (매매/전세/월세), 매매가 / 전세가 / 월세보증금·월세가 (만원), 해당층구분·해당층수, 건물동명, 전용면적·공급면적 (㎡), "
        + "방수·욕실수, 등록년월일·확인년월일, 특징광고내용, 중개업소명·중개업소주소·대표자명·전화, 매물유입구분명. For 매물 of a whole 동 or 구 under a price, kbland_area_listings.",
      input: LISTINGS_INPUT, names: { kind: "trade", pyeong: "area" },
      effect: "read",
      handler: listings,
    },
    area_listings: {
      description: "매물 of a 동, 읍, 면, 구 or 군 under conditions, of any kind (아파트, 오피스텔, 빌라, 단독, 상가, 토지, ...), as {total, page, pages, rows}: \"역삼동 오피스텔 월세 보증금 1천에 100 이하\" is one call, {region: \"역삼동\", kinds: [\"오피스텔\"], trade: [\"월세\"], deposit_max: 1000, rent_max: 100, sort: \"priceA\"}. "
        + "Money is in 만원 here, in the arguments and in the rows (naverland_area_listings takes 원, and finds by distance from a station). Sent from the user's own kbland.kr tab in Chrome, as kbland_listings is.",
      input: AREA_INPUT,
      effect: "read",
      handler: areaListings,
    },
    region_price: {
      description: "Average KB시세 of 아파트 by region: \"강남구에서 평당가 제일 비싼 동\" is one call, {region: \"강남구\"}; \"경기도에서 전세가율 높은 시군구\" {region: \"경기도\", sort: \"jeonse_ratio\"}; the dearest 동 of the country {by: \"동\"}. {total, rows}: 매매평균 and 전세평균 (억), 평당가 (만원), 전세가율, change in a month, trades.",
      input: REGION_INPUT,
      effect: "read",
      handler: regionPrice,
    },
    area_complexes: {
      description: "The complexes (단지) of a 동 or 구 with 세대수, 준공, KB시세, 평당가, 전세가율 and 갭, by size, age, price, 평당가 or 갭 (\"범어동 단지별 평당가 순위\": sort: \"price_per_pyeong\"): \"강동구 신축 대단지\" is one call, {region: \"강동구\", built_within: 10, households_min: 500}. For 매물, kbland_area_listings.",
      input: COMPLEXES_INPUT,
      effect: "read",
      handler: areaComplexes,
    },
    series: {
      description: "A KB부동산 time series in full from the newest published xlsx (주간 아파트, 월간 주택, 월간 오피스텔 시계열): one sheet, the columns asked for, as {columns: [date, ...], rows}. Weekly back to 2008, monthly back to 1986 (sheet by sheet). The file is downloaded once and kept until a newer one is listed. A wrong sheet or column name lists the choices.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = seriesMeant(v.value);
        if (a.source === "json") return fromJson(ctx, a);
        const read = async (x: Record<string, unknown>): Promise<Envelope> => {
          try { return await fromExcel(ctx, x); } catch (e) {
            // A name the file does not have is no failure of the file: the JSON answered 오피스텔 매매가격지수 with the index of apartments.
            const said = (e as Error).message, wrong = /no sheet matches/.test(said);
            return { ok: false, cause: wrong ? "bad_request" : "upstream_error", error: wrong ? `${String(x.cycle)}${x.kind === "officetel" ? " officetel" : ""} file: ${said}` : `the xlsx could not be read: ${said}` };
          }
        };
        let excel = await read(a);
        // PIR, 중위매매, 전세가율: only the monthly file has them.
        if (excel.cause === "bad_request" && /no sheet matches/.test(String(excel.error)) && v.value.cycle === undefined && a.cycle === "weekly") {
          const monthly = await read({ ...a, cycle: "monthly" });
          excel = monthly.ok ? noted(monthly, "monthly: the weekly file has no such sheet") : { ...excel, error: `${String(excel.error)}. ${String(monthly.error)}` };
        }
        if (excel.ok || a.source === "excel" || excel.cause === "bad_request") return excel;
        const json = await fromJson(ctx, a);
        if (!json.ok) return excel;
        return { ...json, note: `${String(json.note)}; the xlsx failed (${String(excel.error)}), so this came from the JSON` };
      },
    },
  },
};
