// kbland_series: one KB부동산 time series sheet in full, as a table of dates by the columns asked for. The published xlsx
// (주간 아파트 시계열, 월간 주택 시계열, 월간 오피스텔 시계열) is the source: the newest file from the 통계 자료실 list, kept in
// memory until a newer one is listed. The 데이터허브 JSON (data-api.kbland.kr) answers only when the file cannot be
// read, for the weekly apartment sale/jeonse indices, and the answer says so.
//
// kbland_listings: a complex's 매물 list, sent from the user's signed-in kbland.kr tab (the connector's session block;
// design 2026-12-18-browser-session-requests), with the body the site itself sends (confirmed in a signed-in Chrome on
// 2026-12-18: without 중복타입 the server answers 30500, without the token it resets the connection).
import { areasNote, askedSize, bySpokenSize, exactAreas, saidSize, sizeNote, type SizeType } from "../../src/connectors/korean-sizes.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { RAW_BYTES, type Envelope } from "../../src/core/types.js";
import { convert } from "../../src/web/convert/index.js";
import { isRecord } from "../../src/core/util.js";
import { withAmounts } from "../../src/core/amounts.js";
import { newTown, newTownCode, newTownName, townSaid, fullName, formerlySaid, namesBefore, REGIONS, regionsNamed } from "../datagokr-regions.js";
import { todaysPlace } from "../datagokr-dong.js";
import { type Deal, dealsOf, districtCode, markRights } from "../ministry-deals.js";
import { mapOffers, mapSight, mapSpelling, mapSpot, stationSaid } from "../../src/connectors/map-spot.js";
import { byFewerWords, fewerSaid, isTheComplex, numberFirst, withoutVillage, veryNameFirst } from "../../src/connectors/korean-names.js";

const INPUT: Record<string, InputField> = {
  cycle: { type: "string", enum: ["weekly", "monthly"], words: { 주간: "weekly", 월간: "monthly" }, description: "weekly: 주간 아파트 시계열; monthly: 월간 주택 (or officetel) 시계열. Left out: weekly, or monthly for a sheet only that file has (PIR, 중위매매, 전세가율)" },
  kind: { type: "string", default: "housing", enum: ["housing", "officetel"], description: "monthly only: housing (월간 주택 시계열) or officetel (월간 오피스텔 시계열)" },
  sheet: { type: "string", default: "매매지수", description: "Part of the sheet name, e.g. weekly 매매지수, 전세지수, 매수우위, 매매증감; monthly 매매APT, 전세APT, 매매종합, PIR, 매수우위, 평균매매, 중위매매, 전월세전환율, 아파트매매전세비 (전세가율: jeonse in percent of the price); officetel 매매가격지수, 임대수익률. A wrong name lists the sheets." },
  columns: { type: "string", default: "전국", description: "Comma-separated parts of column labels, e.g. 전국,서울,강남구 or 서울 / 매수우위지수. Each picks every column whose label contains it (labels join the header rows with /)." },
  rank: { type: "string", description: "Instead of columns: how far each 시군구 of a 시·도 (경기, 서울, 부산) moved from `from` (left out: a year ago) to `to`, most risen first; \"전국\" ranks every 시군구, \"시도\" the 시·도. \"올해 경기도에서 제일 많이 오른 곳\" is one call: rank: \"경기\", from: \"2026-01-01\". Goes with a sheet of an index or a price" },
  from: { type: "string", description: "First date, YYYY-MM-DD (weekly) or YYYY-MM (monthly)" },
  to: { type: "string", description: "Last date" },
  source: { type: "string", default: "auto", enum: ["auto", "excel", "json"], description: "auto: the xlsx, and the 데이터허브 JSON only when the xlsx fails (weekly 매매지수/전세지수); excel or json: that one only" },
};

const SORT: InputField = {
  type: "string", default: "date", enum: ["date", "priceA", "priceD", "rentA", "areaD", "areaA"],
  words: { 최신순: "date", newest: "date", 낮은월세순: "rentA", 월세낮은순: "rentA", 낮은가격순: "priceA", cheapest: "priceA", price: "priceA", PRICE_ASC: "priceA", PRICE_DESC: "priceD", DATE_DESC: "date", 높은가격순: "priceD", 넓은면적순: "areaD", 좁은면적순: "areaA" },
  description: "date newest first, priceA cheapest first, priceD dearest first (월세 go by the 보증금 in both), rentA lowest 월세 first (월세 only, up to 20 s), areaD largest first, areaA smallest first",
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
/** What the site gives at once of a region. */
const AREA_PAGE = 100;

/** 매물종별구분 as the site numbers them (its own JS, 2026-12-29). A word people say can stand for several. */
const KIND_CODES: Readonly<Record<string, readonly string[]>> = {
  아파트: ["01", "02", "41"], 분양권: ["05", "06"], 오피스텔: ["04"], 빌라: ["08"], 단독: ["09", "38"], 전원주택: ["10"], 한옥: ["33"], 상가주택: ["11"],
  원룸: ["34", "35"], 상가: ["16", "17", "18"], 사무실: ["19"], 지식산업센터: ["21"], 건물: ["23", "24", "26", "40"], 공장: ["20", "22"], 숙박: ["25"], 재개발: ["27"], 토지: ["28", "29", "30", "31", "32"],
};
/** Kinds sold by their land: asked for by 전용면적, 178 of 1,072 houses and no plot of land came (2026-12-29). */
const BY_LAND = new Set(["단독", "전원주택", "한옥", "상가주택", "재개발", "토지"]);
/** And by the 연면적 of the building: each of 30 rows of either kind had it within the limits, the land not. */
const BY_FLOOR = new Set(["건물", "공장"]);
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
  area_min: { type: "number", description: "전용면적 at least, ㎡; for 단독, 전원주택, 상가주택 and 토지 the 대지면적 (100평 = 330), for 건물 and 공장 the 연면적" }, area_max: { type: "number", description: "The same, at most (an apartment of 30평대 = 70 to 100)" },
  rooms: { type: "integer", description: "방 수, exactly" },
  households_min: { type: "integer", description: "세대수 of the complex, at least (대단지: 1000)" },
  gap_max: { type: "integer", description: "매매 less 전세 (갭) by KB시세, at most, in 만원 (10000 = 1억)" },
  jeonse_ratio_min: { type: "number", description: "전세가율 by KB시세, at least, in % (70)" },
  built_within: { type: "integer", description: "Built within this many years (신축: 5)" },
  sort: SORT,
  page: { type: "integer", default: 1, description: "from 1" },
  size: { type: "integer", default: 30, max: 1000, description: "매물 in one page, 1 to 100, or in hundreds up to 1000 (100 at a time, 2 s each): with save, all 전세 of a 구 go into one file" },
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

/** A date cell: weekly dates come as YYYY-MM-DD; monthly as '86.1, '00.1, 2011.1, or a bare month after its year; quarterly as '08 1Q, then 2Q: its last month. */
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
  m = /^(\d{2}|\d{4})?\.?([1-4])Q$/i.exec(s);
  if (m && monthly) {
    const y = m[1] === undefined ? year : Number(m[1]) + (m[1].length === 4 ? 0 : Number(m[1]) <= 50 ? 2000 : 1900);
    if (y !== undefined) return { date: `${y}-${pad(Number(m[2]) * 3)}`, year: y };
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
/** A footnote standing among the headings ("주) 전용면적 기준"): it names no column, and what stands left of it does not reach over it. */
const footnote = (s: string): boolean => /^주\s*\)/.test(clean(s)), NOTE = "\u0001";
function labels(head: string[][], width: number): string[] {
  const rows = head.map((r) => r.map((c) => (footnote(c) ? NOTE : naming(c) ? c : "")))
    .filter((r) => r.slice(1).some((c) => c.trim() !== "" && c !== NOTE) && !r.slice(1).filter((c) => c.trim()).every(latin));
  const out: string[] = [];
  for (let col = 1; col < width; col++) {
    const parts: string[] = [];
    rows.forEach((r, idx) => {
      let v = r[col] ?? "";
      if (v.trim() === "" && idx < rows.length - 1) for (let k = col - 1; k >= 1; k--) if ((r[k] ?? "").trim() !== "") { v = r[k]!; break; }
      const t = clean(v);
      if (t && v !== NOTE && !parts.includes(t)) parts.push(t);
    });
    out.push(parts.join(" / "));
  }
  return out;
}

/** Where each column of a sheet belongs: the 시·도 before it, and in a 도 the 시 of a 구. The weekly sheets say 중구 five times and never whose. */
function placesOf(labs: string[]): Array<{ province?: string; name: string; itself: boolean }> {
  let province: string | undefined, city: string | undefined;
  return labs.map((l) => {
    const parts = l.split(" / ").map((x) => x.replace(/\s/g, "")), head = parts[0] ?? "", own = parts.at(-1) ?? "";
    if (/^(?:전국|수도권|기타지방|\d+개광역시.*)$/.test(head)) { province = undefined; city = undefined; return { name: own, itself: false }; }
    if (/(?:특별시|광역시|특별자치시|도)$/.test(head) && !/^\d/.test(head) && parts.length === 1) { province = head; city = undefined; return { province, name: head, itself: true }; }
    if (/시$/.test(own)) city = own;
    else if (!/구$/.test(own)) city = undefined;
    return { ...(province !== undefined ? { province } : {}), name: city !== undefined && own !== city && /도$/.test(province ?? "") ? `${city} ${own}` : own, itself: false };
  });
}
/** 경기, 경기도; 충남, 충청남도. */
const provinceIs = (full: string | undefined, said: string): boolean => {
  const w = said.replace(/\s/g, "").replace(/(?:특별시|광역시|특별자치시|특별자치도|통합특별시|시|도)$/, ""), f = (full ?? "").replace(/^\(구\)/, "");
  return w.length >= 2 && (f.startsWith(w) || (/^[충전경][남북]$/.test(w) && new RegExp(`^${w[0]!}[가-힣]${w[1]!}도$`).test(f)) || (/^(?:광주|전남)$/.test(w) && /^전남광주/.test(f)));
};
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
  let first = -1, quarterly = false;
  const data: Array<{ date: string; row: string; cells: string[] }> = [];
  let lastDate: string | undefined;
  const inTable: Array<{ after: string | undefined; text: string }> = [];
  for (let i = 0; i < grid.length; i++) {
    const r = grid[i]!;
    const d = dateOf(r[0] ?? "", year, monthly && (first >= 0 || /Q\s*$/i.test(r[0] ?? "")));
    if (d && /Q\s*$/i.test(r[0]!)) quarterly = true;
    const values = r.slice(1);
    if (d && values.some(numeric)) {
      if (first < 0) first = i;
      year = d.year; lastDate = d.date;
      const rowLabel = values.filter((c) => c.trim() && !numeric(c) && !excelError(c) && !/^[-–—]+$/.test(c.trim())).map(clean).join(" ");
      data.push({ date: d.date, row: rowLabel, cells: values });
    } else if (first >= 0 && (r[0] ?? "").trim() === "" && values.some(numeric) && lastDate) {
      // Several rows for one date (e.g. PIR by income quintile): kept, each with its own row label.
      data.push({ date: lastDate, row: values.filter((c) => c.trim() && !numeric(c) && !excelError(c) && !/^[-–—]+$/.test(c.trim())).map(clean).join(" "), cells: values });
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
  const places = placesOf(labs);
  if (typeof a.rank === "string" && a.rank.trim() !== "") {
    if (/증감|우위|수급|전망|심리|거래|율|비$/.test(sheet.name)) return { ok: false, cause: "bad_request", error: `rank compares the first and the last value of an index or a price, and ${sheet.name} is neither: sheet: "매매지수" or "전세지수" (weekly), "매매APT" or "평균매매" (monthly).` };
    const said = a.rank.trim(), all = /^(?:전국|전체)$/.test(said), tops = /^시[·,]?\s*도$/.test(said);
    const ks = labs.map((_, k) => k).filter((k) => { const p = places[k]!; return p.province !== undefined && !/^\d|\d개구$/.test(p.name) && (tops ? p.itself : !p.itself && (all || provinceIs(p.province, said))); });
    if (ks.length === 0) return { ok: false, cause: "bad_request", error: `${sheet.name} has no 시군구 under "${said}". rank is a 시·도 (${[...new Set(places.filter((p) => p.itself).map((p) => p.name))].join(", ")}), "전국" or "시도".` };
    const plain = data.filter((d) => d.row === ""), until = typeof a.to === "string" ? a.to : undefined, end = plain.filter((d) => until === undefined || d.date <= until.slice(0, d.date.length)).at(-1);
    if (end === undefined) return { ok: false, cause: "bad_request", error: `${sheet.name} has nothing up to ${String(until)}; it begins with ${plain[0]?.date ?? "?"}.` };
    const since = typeof a.from === "string" ? a.from : `${Number(end.date.slice(0, 4)) - 1}${end.date.slice(4)}`;
    // The rise of a year is counted from the last value of the year before.
    const start = plain.filter((d) => d.date <= since.slice(0, d.date.length)).at(-1) ?? plain[0]!, span = plain.filter((d) => d.date >= start.date && d.date <= end.date);
    const at = (d: { cells: string[] }, k: number): number | undefined => (numeric(d.cells[k] ?? "") ? Number(d.cells[k]) : undefined);
    const rows = ks.flatMap((k) => {
      const first = span.find((d) => at(d, k) !== undefined), last = at(end, k); if (first === undefined || last === undefined || first === end) return [];
      const from = at(first, k)!, p = places[k]!;
      return [{ name: all ? `${p.province!} ${p.name}` : p.name, change_percent: Math.round((last / from - 1) * 10_000) / 100, first: from, last, ...(first.date !== start.date ? { only_since: first.date } : {}) }];
    }).sort((x, y) => y.change_percent - x.change_percent);
    const late = rows.filter((r) => "only_since" in r).map((r) => r.name);
    return { ok: true, source: "KB부동산 (xlsx)", connector: "kbland", file: f.원본파일명, sheet: sheet.name, data: rows.map((r, i) => ({ rank: i + 1, ...r })),
      note: [`change of ${sheet.name} from ${start.date} to ${end.date} (the newest date is ${plain.at(-1)!.date}), ${tops ? "the 시·도" : all ? "every 시군구" : `every 시군구 of ${places[ks[0]!]!.province!}`}: ${rows.length}`, ...(rows.some((r) => /시 \S+구$/.test(r.name)) ? ["a 시 of several 구 stands beside its 구: count one or the other"] : []), ...(late.length > 0 ? [`shorter than the others (KB has them only since only_since): ${late.join(", ")}`] : []), `${f.원본파일명} (KB부동산 통계 자료실, 등록 ${String(f.등록일시 ?? "?").slice(0, 10)})`].join("; ") } as Envelope;
  }
  const asked = String(a.columns).split(",").map((s) => clean(s)).filter(Boolean);
  const cols: number[] = [], missed: string[] = [];
  const flatParts = labs.map((l) => l.split(" / ").map((p) => p.replace(/\s/g, "")));
  for (const q of asked) {
    const parts = q.split("/").map((p) => clean(p).replace(/\s/g, "")).filter(Boolean);
    // A label part equal to each asked part wins (전국 is the column 전국, not every column under a note naming 전국).
    const exact = flatParts.map((fp, k) => (parts.every((p) => fp.includes(p)) ? k : -1)).filter((k) => k >= 0);
    const loose = flatParts.map((fp, k) => (parts.every((p) => fp.join("/").includes(p)) ? k : -1)).filter((k) => k >= 0);
    // 부산 중구: the 시·도 is not in the label of a weekly column, nor the 시 of a 구.
    const words = q.split(/\s+/), own = words.at(-1)!, whose = words.slice(0, -1);
    const placed = exact.length + loose.length === 0 && whose.length > 0 ? places.map((p, k) => (p.name.replace(/.* /, "") === own && whose.every((w) => provinceIs(p.province, w) || p.name.startsWith(w)) ? k : -1)).filter((k) => k >= 0) : [];
    for (const k of exact.length ? exact : loose.length ? loose : placed) if (!cols.includes(k)) cols.push(k);
    if (exact.length + loose.length + placed.length === 0) missed.push(q);
  }
  // "㎡" fits four sheets and the first has no 구: 성북구 was left out without a word, and its average made up from an index.
  const fits = (sheet.names ?? []).filter((x) => x.replace(/\s/g, "").includes(want.replace(/\s/g, ""))), byPlace = /평균|중위|㎡/.test(sheet.name) && !/㎡당아파트평균/.test(sheet.name) ? (sheet.names ?? []).find((x) => x.includes(/전세/.test(sheet.name) ? "㎡당아파트평균전세" : "㎡당아파트평균매매")) : undefined;
  const placeSheet = byPlace === undefined ? undefined : `the average of each 구 and larger 시 (아파트, by ㎡) is in the sheet "${byPlace}": the same call with sheet: "${byPlace}"`;
  // 전국 is the default, and some sheets have no such column (월세지수, 선도50): all they have, instead of a refusal.
  const noCountry = cols.length === 0 && asked.length === 1 && asked[0] === "전국";
  if (noCountry) labs.forEach((l, k) => { if (l !== "" && data.some((d) => numeric(d.cells[k] ?? ""))) cols.push(k); });
  if (cols.length === 0) {
    const names = [...new Set(labs.filter(Boolean))];
    return { ok: false, cause: "bad_request", error: `${sheet.name}: no column matches ${asked.join(", ")}. Columns: ${names.slice(0, 120).join("; ")}${names.length > 120 ? `; ... (${names.length})` : ""}`,
      next_steps: [...(placeSheet !== undefined ? [placeSheet] : []), `The files have a column for the larger cities only. The averages of any 시군구 of today, and its 동: kbland_region_price({"region": "${asked[0] ?? "안동시"}"})`] };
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
  if (!noCountry && asked.length === 1 && asked[0] === "전국") {
    const others = [...new Set(labs.map((l) => l.split(" / ")[0]!.split(" ")[0]!))].filter((n) => /^[가-힣0-9]{2,}$/.test(n) && n !== "전국").slice(0, 20);
    if (others.length > 0) notes.push(`only 전국 is shown; columns takes others of this sheet, e.g. columns: "${others[0]}": ${others.join(", ")}`);
  }
  if (missed.length > 0 && !noCountry) notes.unshift(`NOT in this sheet: ${missed.join(", ")}${placeSheet !== undefined ? `; ${placeSheet}` : ""}`);
  if (fits.length > 1) notes.push(`"${want}" fits ${fits.length} sheets, and the first was read; the others: ${fits.filter((x) => x !== sheet.name).slice(0, 8).join(", ")}`);
  if (noCountry) notes.push("this sheet has no 전국: all its columns are given");
  if (quarterly) notes.push("quarterly: each date is the last month of its quarter");
  if (cols.length > MAX_COLUMNS) notes.push(`${cols.length} columns matched; the first ${MAX_COLUMNS} are shown: name them more narrowly`);
  return {
    ok: true, source: "KB부동산 (xlsx)", connector: "kbland", file: f.원본파일명, sheet: sheet.name, title,
    frequency: quarterly ? "quarterly" : cycle === "weekly" ? "weekly" : "monthly", unit: "as the sheet states (title)",
    data: { columns: ["date", ...(multi ? ["row"] : []), ...picked.map((k) => (labs.filter((l) => l === labs[k]).length > 1 && places[k]!.province !== undefined ? `${places[k]!.province!} ${labs[k]!}` : labs[k]!))], rows },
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
  // The sheets are "5.매수우위", "7.전세수급", "6.매매거래활발": the names of the indices in the news end in 지수.
  sheet = sheet.trim().replace(/^(?:KB\s*)?(매수우위|전세수급|매매거래활발|전세거래활발)\s*지수$/i, "$1");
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
const PRICES = ["매매가", "전세가", "월세보증금", "월세가"];
/** The same home posted by several 중개사 at different prices: KB puts it in order by the lowest and shows another one (302000 as 305000). */
const priceSpan = (r: Record<string, unknown>): Record<string, number> => Object.fromEntries(PRICES.flatMap((k) => { const lo = Number(r[`최소${k}`]), hi = Number(r[`최대${k}`]); return lo > 0 && lo < hi ? [[`최소${k}`, lo], [`최대${k}`, hi]] : []; }));
function shortRow(r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) if (v !== null && v !== "" && !SAYS_NOTHING.test(k)) out[k] = v;
  for (const k of ["공급면적", "전용면적", "계약면적"]) { const exact = Number(r[`순${k}`]); if (exact > 0) out[k] = exact; }   // 84.8, not 84
  for (const k of ["매매가", "전세가", "평당단가", "총층수", "지하층수", "전용면적"]) if (Number(out[k]) === 0) delete out[k];
  const loan = String(r.융자금 ?? "").trim();   // mostly "융자금정보 없음": the 중개사 said nothing
  // 평당단가 is of the price shown (24000, 80); the same plot posted at 15600 is 52, and a condition on 평당단가 alone missed it.
  const span = priceSpan(r), per = Number(r.평당단가), price = Number(r.매매가), least = per > 0 && price > 0 ? { 최저평당단가: Math.round((per * Math.min(price, span.최소매매가 ?? price)) / price) } : {};
  return { ...out, ...span, ...least, ...(loan !== "" && !loan.includes("정보") ? { 융자금: loan } : {}), ...(String(r.입주가능일협의여부) === "1" ? { 입주가능일협의: "가능" } : {}) };
}

/**
 * KB puts the posts of one 매물 together, but not all of them: of 53 houses of 양평군 8 were the same 번지, land and price again.
 * Only where the row names one place: a 번지 with its land, or with a numbered floor ("중간층" can be two homes).
 */
function postedAgain(rows: readonly unknown[]): Map<number, string> {
  const first = new Map<string, string>(), again = new Map<number, string>();
  rows.forEach((r, i) => {
    if (!isRecord(r) || String(r.상세번지내용 ?? "").trim() === "" || !PRICES.some((k) => Number(r[k]) > 0)) return;
    const numbered = /^(?:지하|B)?\s*\d+층?$/.test(String(r.해당층수 ?? "").trim()), land = Number(r.대지면적) > 0 && !(Number(r.전용면적) > 0);
    if (!numbered && !land) return;
    // One house of 병산리 stood there with 139, 139.49 and 139.5㎡: its land, its day of completion and its price tell it.
    const built = land && String(r.사용승인일 ?? "").trim() !== "", by = built ? ["사용승인일"] : ["단지명", "건물동명", "해당층수", "연면적", "전용면적", "순전용면적"];
    const key = JSON.stringify([built, String(r.법정동코드 ?? "").slice(0, 5), ...["읍면동명", "상세번지내용", "대지면적", "매물거래구분명", ...by, ...PRICES].map((k) => r[k] ?? null)]), had = first.get(key);
    if (had === undefined) first.set(key, String(r.매물일련번호 ?? "")); else again.set(i, had);
  });
  return again;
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
  const merged = brief && posted > total ? `total counts each 매물 once; kbland.kr shows ${posted}, counting it again for every 중개사 that posted it`
    : !brief && total > 0 ? "total is the number of postings, not of homes for sale: a home is in it again for every 중개사 that posted it (더샵센텀파크1차 had 994 of 206). How many homes there are is the total with brief: true" : undefined;
  const spans = brief && rows.some((r) => isRecord(r) && Object.keys(priceSpan(r)).length > 0) ? "a 매물 that several 중개사 posted at different prices has 최소... and 최대... beside its price: the lowest asking price is the 최소, and sort priceA goes by it" : undefined;
  const again = brief ? postedAgain(rows) : new Map<number, string>();
  const twice = again.size > 0 ? `${again.size} of these ${rows.length} rows have the same 번지, area and price as one before (same_as has its 매물일련번호): most likely one 매물 that KB did not put together, so there are fewer than total` : undefined;
  return { ...env, ...(merged !== undefined || spans !== undefined || twice !== undefined ? { note: [env.note, merged, spans, twice].filter(Boolean).join("; ") } : {}), data: { total: data["총조회수"] ?? null, page: data["페이지번호"] ?? page, pages: data["페이지개수"] ?? null, rows: brief ? rows.map((r, i) => (isRecord(r) ? { ...shortRow(r), ...(again.has(i) ? { same_as: again.get(i)! } : {}) } : r)) : rows } };
}
const noted = (env: Envelope, ...more: Array<string | undefined>): Envelope => { const note = [env.note, ...more].filter(Boolean).join("; "); return env.ok && note !== "" ? { ...env, note } : env; };

const rentOrder = (sort: string): string | undefined => (sort === "priceA" || sort === "priceD" ? "월세 stands here in the order of the 보증금, not of the 월세: for the lowest 월세 call with sort: \"rentA\"" : undefined);

/** KB has no order by the 월세: up to RENT_PAGES pages are read, the highest 보증금 (so the lowest 월세) first, and put in order here. */
const RENT_PAGES = 8;
async function byRent(ask: (page: number, size: number, sort: string) => Promise<Envelope>, page: number, size: number, each = LISTINGS_MAX, had?: Envelope): Promise<Envelope> {
  const first = had ?? await ask(1, each, "priceD");
  if (!first.ok || !isRecord(first.data)) return first;
  const rows = [...first.data.rows as unknown[]], pages = Number(first.data.pages) || 1; let read = 1, why: string | undefined;
  for (; read < Math.min(pages, RENT_PAGES); read++) {
    const next = await ask(read + 1, each, "priceD");
    if (!next.ok || !isRecord(next.data)) { why = `page ${read + 1} failed: ${String(next.error)}`; break; }
    rows.push(...next.data.rows as unknown[]);
  }
  const rent = (r: unknown): number => (isRecord(r) && Number(r.월세가) > 0 ? Number(r.최소월세가 ?? r.월세가) : Infinity);
  const inOrder = rows.map((r, i) => ({ r, i })).sort((x, y) => rent(x.r) - rent(y.r) || x.i - y.i).map((x) => x.r);
  return noted({ ...first, data: { ...first.data, page, pages: Math.ceil(rows.length / size), rows: inOrder.slice((page - 1) * size, page * size) } },
    read < pages ? `lowest 월세 first of the ${rows.length} with the highest 보증금, of ${String(first.data.total)}${why ? ` (${why})` : ""}: one with a low 보증금 and a low 월세 can be missing` : `lowest 월세 first of all ${rows.length}`);
}

/** 월세 in 만원 a region is asked up to, to find the lowest without reading all. */
const RENT_STEPS = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 100, 130, 170, 250, 400, 700, 1500];
/**
 * The lowest 월세 of a region of more 매물 than are read. By the 보증금 alone, a room with a low 보증금 and a low 월세 was
 * among those not read. KB takes a highest 월세: the lowest one with enough 매물 under it has them all.
 */
async function lowestRents(ask: (page: number, size: number, sort: string, rentMax?: number) => Promise<Envelope>, page: number, size: number, rent: { min?: number; max?: number }): Promise<Envelope> {
  const all = await ask(1, AREA_PAGE, "priceD"), total = isRecord(all.data) ? Number(all.data.total) : NaN;
  if (!all.ok || !(total > AREA_PAGE * RENT_PAGES)) return byRent(ask, page, size, AREA_PAGE, all);
  const steps = RENT_STEPS.filter((s) => s >= (rent.min ?? 0) && s < (rent.max ?? Infinity)); let low = 0, high = steps.length, under: { at: number; first: Envelope; total: number } | undefined;
  while (low < high) {
    const middle = Math.floor((low + high) / 2), first = await ask(1, AREA_PAGE, "priceD", steps[middle]!), n = isRecord(first.data) ? Number(first.data.total) : NaN;
    if (!first.ok) return first;
    if (n >= page * size) { under = { at: steps[middle]!, first, total: n }; high = middle; } else low = middle + 1;
  }
  if (under === undefined || under.total > AREA_PAGE * RENT_PAGES) return byRent(ask, page, size, AREA_PAGE, all);
  const { at, first } = under, out = await byRent((p, s, sort) => ask(p, s, sort, at), page, size, AREA_PAGE, first);
  return out.ok && isRecord(out.data) ? { ...out, data: { ...out.data, total, pages: Math.ceil(total / size) }, note: String(out.note ?? "").replace(/lowest 월세 first of all (\d+)/, `lowest 월세 first: every one of the $1 with a 월세 of at most ${at}만원 was read, of ${total} in all`) } : out;
}

/** A page of more than the site gives at once, in whole hundreds: a 구 of 655 매물 took seven calls and seven files. */
async function inHundreds(ask: (page: number, size: number, sort: string) => Promise<Envelope>, page: number, size: number, sort: string): Promise<Envelope> {
  const each = size / AREA_PAGE, from = (page - 1) * each + 1, first = await ask(from, AREA_PAGE, sort);
  if (!first.ok || !isRecord(first.data)) return first;
  const rows = [...first.data.rows as unknown[]], last = Number(first.data.pages) || 0; let why: string | undefined;
  for (let p = from + 1; p < from + each && p <= last; p++) {
    const next = await ask(p, AREA_PAGE, sort);
    if (!next.ok || !isRecord(next.data)) { why = `the 매물 after these ${rows.length} are missing, as the site failed there: ${String(next.error)}`; break; }
    rows.push(...next.data.rows as unknown[]);
  }
  // One posted meanwhile pushes the last of a page onto the next.
  const seen = new Set<unknown>(), once = rows.filter((r) => { const id = isRecord(r) ? r.매물일련번호 : undefined; if (id === undefined) return true; const had = seen.has(id); seen.add(id); return !had; });
  return noted({ ...first, data: { ...first.data, page, pages: first.data.total === null ? null : Math.ceil(Number(first.data.total) / size), rows: once } }, why);
}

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
  const said = types === undefined ? undefined : `${a.area} was taken as ${saidSize(a.area!, types)}, all ${types.length} of its types: ${types.map((t) => `${t.name} (${t.exclusive}㎡, area ${String(t.id)})`).join(", ")}`;
  if (a.sort === "rentA" && a.trade !== "3") return { ok: false, cause: "bad_request", error: "sort rentA is for 월세 (trade 3); nothing was sent." };
  const ask = async (page: number, size: number, sort: string): Promise<Envelope> => pageOf(await ctx.get("kbland", "/land-property/propList/main", {
    method: "POST", site: true,
    body: {
      단지기본일련번호: a.complex, 매물종별구분: "01", 매물거래구분: a.trade, 면적일련번호: types !== undefined ? types.map((t) => String(t.id)).join(",") : a.area !== undefined ? String(a.area) : "",
      페이지번호: page, 페이지목록수: size, 정렬타입: sort, 중복타입: a.brief ? "02" : "01",
    },
  }), page, a.brief);
  return noted(a.sort === "rentA" ? await byRent(ask, a.page, a.size) : await ask(a.page, a.size, a.sort), said, a.trade === "3" ? rentOrder(a.sort) : undefined);
}

interface Region { code: string; name: string; parts?: Region[] }
const lastName = (r: Record<string, unknown>): string => [r.DONG, r.GUGUN, r.SIDO].map((x) => String(x ?? "").trim()).find((x) => x !== "") ?? "";
/** People call a new town by a 동 with nothing in it: 하남 미사 is 망월동 and 풍산동, whose complexes carry the name. Asked only when that 동 gave none. */
async function namesake(ctx: ConnectorContext, name: string): Promise<string | undefined> {
  const words = name.split(" "), stem = /^([가-힣]{2,})(?:동|읍|면)$/.exec(words.at(-1)!)?.[1], city = words.at(-2);
  if (stem === undefined || city === undefined) return undefined;
  const env = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: `${city} ${stem}`, 출력갯수: "200", 페이지설정값: "1" } });
  const body = env.ok ? inner(env) : undefined, listed = isRecord(body) && isRecord(body.data) ? body.data.HSCM : undefined, at = new Map<string, number>();
  for (const r of isRecord(listed) && Array.isArray(listed.data) ? listed.data.filter(isRecord) : []) {
    const where = String(r.BUBADDR ?? "").trim();
    if (String(r.HSCM_NM ?? "").includes(stem) && where !== "" && !where.endsWith(` ${words.at(-1)!}`)) at.set(where, (at.get(where) ?? 0) + 1);
  }
  const most = [...at].filter(([, n]) => n >= 3).sort((x, y) => y[1] - x[1]).slice(0, 5);
  return most.length === 0 ? undefined : `${stem} may be meant as a wider place: complexes with it in their name stand in ${most.map(([w, n]) => `${w} (${n})`).join(", ")}; ask for these as region`;
}
/** The region a name stands for: KB's 매물 of a region are asked by its 법정동코드, of a 구, 군, 읍, 면 or 동. */
const TWO_GWANGJU = "광주시 is two places: the 광역시 (now five 구 of 전남광주통합특별시) and the 광주시 in 경기도. Say which.";
const GWANGJU_GU: Region[] = [["1221000000", "동구"], ["1224000000", "서구"], ["1227000000", "남구"], ["1230000000", "북구"], ["1233000000", "광산구"]].map(([code, gu]) => ({ code: code!, name: `전남광주통합특별시 ${gu!}` }));
/** The same answer for another tool: what to call next names the tool that was asked. */
const asTool = (r: Region | (Envelope & { ok: false }), tool: string): Region | (Envelope & { ok: false }) => ("ok" in r && Array.isArray(r.next_steps) ? { ...r, next_steps: r.next_steps.map((n) => n.replace("kbland_region_price(", `${tool}(`)) } : r);
async function regionOf(ctx: ConnectorContext, given: string, tool = "kbland_area_listings"): Promise<Region | Envelope & { ok: false }> {
  const said = await todaysPlace(ctx, given);
  // KB's search knows 경상남도 창원시 성산구 and 전북특별자치도 군산시, and nothing under 경남 or 전라북도; nor 대구시 수성구, as Naver and people write it.
  const asked = said.trim().replace(/\s*(?:근처|주변|인근|일대)$/, "").replace(/^(서울|부산|대구|인천|대전|울산)(?=[가-힣]{1,4}구$)(?!.*입구$)/, "$1 ").replace(/^(\S+)(?=\s)/, (w) => (/^광주/.test(w) ? w : w === "전남광주시" ? "전남광주통합특별시" : OTHER_NAMES[bareName(w)] ?? w.replace(/^(서울|부산|대구|인천|대전|울산)시$/, "$1")));
  const wrong = (error: string, next: string[] = []): Envelope & { ok: false } => ({ ok: false, cause: "bad_request", error, next_steps: next }) as Envelope & { ok: false };
  const whole = (name: string, parts: string[]) => wrong(`KB answers for a 구, 군, 읍, 면 or 동, or a 시 of several 구, not for all of ${name}: ${tool === "kbland_area_complexes" ? `for the complexes of all of it by 갭, 전세가율, price, age, 세대수 or rise, kbland_complex_screener({"region": "${name}"}) is one call; else ` : ""}call ${tool} once for each part you need${parts.length > 0 ? ` (${parts.slice(0, 40).join(", ")})` : ""}.`);
  const over = newTown(asked);
  if (over !== undefined) {
    if (over.length > 1 && tool !== "kbland_area_complexes" && tool !== "kbland_region_price") return wrong(townSaid(asked, over), over.map((d) => `${tool}({${tool === "kbland_dong_complexes" ? "\"code\"" : "\"region\""}: "${d}"})`));
    const parts: Region[] = []; for (const d of over) { parts.push({ code: newTownCode(d)!, name: d }); }
    return parts.length === 1 ? parts[0]! : { code: parts[0]!.code, name: newTownName(asked, over), parts };
  }
  if (asked === "광주시") return wrong(TWO_GWANGJU, ['region: "광주광역시"', 'region: "경기도 광주시"']);
  if (/^광주(?:광역시)?$/.test(asked)) return tool === "kbland_region_price" ? { code: "", name: "광주광역시", parts: GWANGJU_GU } : whole("광주광역시", GWANGJU_GU.map((g) => g.name));
  // KB asks by 읍 and 면; a 매물 says its 리 in 상세번지내용 ("구래리 164-8").
  const ri = /^(.*\S*[읍면])\s+([가-힣0-9]+리)$/.exec(asked);
  if (ri !== null) { const up = await regionOf(ctx, ri[1]!, tool); return "code" in up ? { ...up, name: `${up.name}, the whole of it, as KB has no list for a 리${tool === "kbland_area_listings" ? `: keep ${ri[2]!} with where: {"상세번지내용": "~${ri[2]!}"} and all: true` : ""}` } : up; }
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
  const parted = (name: string): Region[] => unique(all.filter((r) => new RegExp(`^${name.replace(/[^가-힣0-9]/g, "")}\\d+가$`).test(short(r))));
  // 성수 alone was taken for the two 성수면 of 전북 only.
  const ofDong = /동$/.test(last) ? [] : parted(`${last}동`), bareOnly = ofDong.length > 0 && !all.some((r) => short(r) === last || lastName(r) === last || short(r).slice(0, -1) === last);
  const split = bareOnly ? ofDong : parted(last);
  if (split.length > 0 && (tool === "kbland_area_complexes" || tool === "kbland_region_price")) return { code: split[0]!.code, name: split.map((r) => r.name).join(", "), parts: split };
  if (split.length > 0) return wrong(`KB has ${asked} as ${split.length} parts: ${split.map((r) => r.name).join(", ")}. Call kbland_area_listings once for each, with region: "${split[0]!.name}" and so on.`);
  // 서울: the name of what stands above the 구.
  const above = all.filter((r) => part(r) && (new RegExp(`^${last.replace(/[^가-힣]/g, "")}(?:특별시|광역시|시|도|특별자치도)?$`).test(String(r.SIDO))));
  const found = [
    all.filter((r) => short(r) === last || lastName(r) === last), all.filter((r) => part(r) && short(r).slice(0, -1) === last), all.filter((r) => !part(r) && (short(r).slice(0, -1) === last || ofDong.some((n) => n.code === String(r.BUBCODE)))),
  ].map(unique).find((l) => l.length > 0) ?? [];
  const real = found.filter((r) => !/^\d{2}0{8}$/.test(r.code));
  if (real.length === 1) return real[0]!;
  if (real.length > 1) return wrong(`${asked} is the name of ${real.length} places: ${real.slice(0, 12).map((r) => `${r.name} (${r.code})`).join(", ")}. Give region as one of these.`, real.slice(0, 3).map((r) => `${tool}({${tool === "kbland_dong_complexes" ? "\"code\"" : "\"region\""}: "${r.name}"})`));
  const full = found.length === 0 && above.length === 0 ? fullName(asked) : undefined;
  if (full !== undefined) return regionOf(ctx, full, tool);
  const old = found.length === 0 ? formerlySaid(asked) : undefined;
  if (old !== undefined) return wrong(old.error, old.now.map((n) => `${tool}({${tool === "kbland_dong_complexes" ? "\"code\"" : "\"region\""}: "${n}"})`));
  if (above.length > 0 || found.length > 0) {
    // Of a whole 시도 the search names a few: its list of 시군구 has them all.
    const list = await ctx.get("kbland", "/land-complex/map/siGunGuAreaNameList", { params: { 시도명: provinceOfKb(last) } }), parts = inner(list);
    return whole(asked, Array.isArray(parts) && parts.length > 0 ? parts.filter(isRecord).map((r) => `${last} ${String(r.시군구명)}`) : unique(above).map((r) => r.name));
  }
  // 위례 and 에코시티 are no 동, but the complexes there carry the name. One or two of it in a town are chance (센텀시티).
  const town = /^(..+?)(?:신도시|뉴타운|택지지구|지구)$/.exec(last)?.[1] ?? last; let named = rows("HSCM");
  // 위례신도시 is in the names of 학암동 alone, 위례 in those of all three 동.
  if ((named.length < 3 || town !== last) && town !== asked) {
    const again = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: town, 출력갯수: "200", 페이지설정값: "1" } });
    if (again.ok) { groups = groupsOf(again); named = rows("HSCM"); }
  }
  const at = new Map<string, number>();
  for (const r of named) { const where = String(r.BUBADDR ?? "").trim(); if (where !== "" && before.every((w) => where.includes(w))) at.set(where, (at.get(where) ?? 0) + 1); }
  const most = [...at].filter(([, n]) => n >= 3).sort((x, y) => y[1] - x[1]).slice(0, 6);
  if (most.length > 0) return wrong(`KB knows no 동, 읍, 면, 구 or 군 named "${asked}". Complexes with ${town} in their name stand in: ${most.map(([w, n]) => `${w} (${n})`).join(", ")}. Give the 동 that is meant as region; an area over several 동 takes a call for each.`, most.slice(0, 3).map(([w]) => `${tool}({${tool === "kbland_dong_complexes" ? "\"code\"" : "\"region\""}: "${w}"})`));
  if (/^[가-힣]+리$/.test(asked)) return wrong(`KB asks by 읍 and 면, not by 리: give the one ${asked} is in before it, such as "양촌읍 구래리" for 구래리.`);
  return wrong(`KB knows no 동, 읍, 면, 구 or 군 named "${asked}".`, [
    `For a complex: kbland_search({"query": "${asked}"}), then kbland_listings with its COMPLEX_NO.`, "For a place: give the 동 or 구 it is in, such as 역삼동 or 서울 강남구.",
  ]);
}

const COMPLEXES_INPUT: Record<string, InputField> = {
  region: { type: "string", description: "A 동, 읍, 면, 구 or 군 by name (고덕동, 서울 강동구), or a 시 of several 구 (성남시), or all of 서울, 부산, 대구, 인천, 대전 or 울산 (up to a minute; \"서울에서 전세가율 70% 넘는 500세대 이상\" is one call). This or near" },
  near: { type: "string", description: "Instead of region: the complexes around a station (구리역), a school (대치초), a complex, any other place on Kakao Map or an address (needs the Kakao key), or \"latitude,longitude\"; each with 거리_m, in a straight line" },
  school_max: { type: "integer", max: 3000, description: "With region: an elementary school (초등학교) at most so many metres away, in a straight line; each complex then has its nearest one and how far it is" },
  within_m: { type: "integer", max: 5000, description: "With near: how far from it, in metres. Left out: 800" },
  kinds: { type: "array", items: { type: "string", enum: ["아파트", "오피스텔", "분양권"] }, words: { 재건축: "아파트", 주상복합: "아파트", apartment: "아파트", officetel: "오피스텔" }, default: ["아파트"], description: "아파트 (with 주상복합, 재건축), 오피스텔, 분양권. KB has no 시세 list of 빌라: kbland_area_listings has their 매물" },
  households_min: AREA_INPUT.households_min!, built_within: AREA_INPUT.built_within!,
  price_max: { type: "integer", description: money("average KB시세 of its main type at most") },
  gap_max: { type: "integer", description: money("매매 less 전세 (갭) by average KB시세 at most") }, jeonse_ratio_min: { type: "number", description: "전세가율 at least, in % (70)" },
  built_over: { type: "integer", description: "Built at least this many years ago (구축: 20; 30 is the age for 재건축)" },
  parking_min: { type: "number", description: "주차대수 for each 세대 at least (주차 넉넉한 단지: 1.2), read complex by complex, the largest first (or in the order of sort): about 15 in half a minute, and the same call again goes on with the next. With households_min and built_over fewer are left to read" },
  rebuilding: { type: "boolean", description: "true: only complexes KB marks as 재건축; how far each is: kbland_redevelopment. KB does not mark every old one" },
  sort: { type: "string", default: "households", enum: ["households", "newest", "price", "price_low", "price_per_pyeong", "jeonse_ratio", "gap", "month_change", "month_change_low", "distance"], words: { 가까운순: "distance", 거리순: "distance", 상승순: "month_change", 하락순: "month_change_low", 평당가순: "price_per_pyeong", 평당가: "price_per_pyeong", 갭순: "gap", 세대수순: "households", 신축순: "newest", 가격순: "price", 낮은가격순: "price_low", 전세가율순: "jeonse_ratio" }, description: "households: largest first; newest; price: dearest first; price_low: cheapest first; jeonse_ratio: highest 전세가율 first; gap: smallest 갭 first; month_change: risen most in the last month first; month_change_low: fallen most first" },
  size: { type: "integer", default: 30, max: 1500, description: "How many complexes: all of a 구 or 시 are read whatever it is" },
};
/** The widest box KB's map answers for, and the zoom it wants for a width (measured 2026-12-29: 14 to 10 km, 12 to 24 km; the same complexes at each). */
const MAP_KM = 24, MOST_BOXES = 12;
/** A city is dense: the map takes about 2 ms for each complex of a box (4,545 in 11 s), and gives up at 20 s. */
const CITY_KM = 14;
const zoomOf = (km: number): number => (km > 10 ? 12 : km > 2 ? 14 : 16);
/** The kinds as KB's search tells them apart: "아파트" leaves out every 주상복합 (11 of 345 in 노원구). */
const LISTED: Readonly<Record<string, readonly string[]>> = { 아파트: ["아파트", "주상복합"], 분양권: ["아파트", "주상복합"], 오피스텔: ["오피스텔"] };
/** KB's averages of every 시도, 시군구 or 동 of the country: a box round all of it. */
const averagesOf = (by: string): Record<string, string> => ({
  법정동코드: "", 레벨: by === "시도" ? "8" : by === "시군구" ? "12" : "14", 시세상태구분: "2", 시작위도지점: "33", 시작경도지점: "124", 종료위도지점: "39", 종료경도지점: "132", webCheck: "Y",
});
interface Spot { name: string; points: Array<{ x: number; y: number }> }
const apart = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot((a.y - b.y) * 111_000, (a.x - b.x) * 111_320 * Math.cos((a.y * Math.PI) / 180));
/** Where a station, school or complex is. A station of several lines has a point for each: the nearest one counts. */
async function spotOrMap(ctx: ConnectorContext, near: string): Promise<Spot | Envelope & { ok: false }> {
  const spot = await spotOf(ctx, near); if (!("ok" in spot) || !/^KB finds no station/.test(String(spot.error))) return spot;
  const map = await mapSpot(ctx, near.trim().replace(/\s*(?:근처|주변|인근|일대)$/, ""));
  if (map === undefined) { const has = await mapOffers(ctx, near); return has === "" ? spot : { ...spot, error: `${String(spot.error)}${has}` }; }
  return { name: map.name, points: [{ y: map.y, x: map.x }] };
}
async function spotOf(ctx: ConnectorContext, near: string): Promise<Spot | Envelope & { ok: false }> {
  const wrong = (error: string, next: string[]) => ({ ok: false, cause: "bad_request", error, next_steps: next }) as Envelope & { ok: false };
  const at = /^\s*(3[2-9]\.\d+)\s*,\s*(12[4-9]\.\d+|13[0-2]\.\d+)\s*$/.exec(near);
  if (at !== null) return { name: near.trim(), points: [{ y: Number(at[1]), x: Number(at[2]) }] };
  const asked = near.trim().replace(/\s*(?:근처|주변|인근|일대)$/, ""), env = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: asked, 출력갯수: "50", 페이지설정값: "1" } });
  if (!env.ok) return env as Envelope & { ok: false };
  const body = inner(env), groups = isRecord(body) && isRecord(body.data) ? body.data : {}, bare = (x: unknown): string => String(x ?? "").replace(/\s/g, "");
  const rows = (g: string): Array<Record<string, unknown>> => { const x = groups[g]; return (isRecord(x) && Array.isArray(x.data) ? x.data.filter(isRecord) : []).filter((r) => Number(r.WGS84_LAT) > 30 && Number(r.WGS84_LNG) > 120); };
  const word = bare(asked), stations = rows("SUBWAY").filter((r) => bare(r.SUB_SNAME2) === word || bare(r.SUB_RNAME) === word), school = rows("SCHOOL").filter((r) => bare(r.SCH_NAME).replace(/^서울/, "").replace(/등학교$|학교$/, "") === word.replace(/^서울/, "").replace(/등학교$|학교$/, ""));
  const complexes = rows("HSCM"), same = complexes.filter((r) => bare(r.HSCM_NM) === word), hit = stations.length > 0 ? stations : school.length > 0 ? school : same.length > 0 ? same : complexes.length === 1 && isTheComplex(word, String(complexes[0]!.HSCM_NM)) ? complexes : [];
  const spotAt = (r: Record<string, unknown>): { y: number; x: number } => ({ y: Number(r.WGS84_LAT), x: Number(r.WGS84_LNG) }), points = hit.map(spotAt);
  // 느티마을 is several complexes side by side (느티마을공무원(3단지), 느티마을경남,선경): the nearest of them counts.
  const last = asked.trim().split(/\s+/).at(-1)!, village = points.length === 0 && /마을$/.test(last) ? complexes.filter((r) => String(r.HSCM_NM).startsWith(last)) : [];
  const short = points.length === 0 ? withoutVillage(asked) : undefined;
  if (short !== undefined) {
    // KB writes most of 후곡마을 and all of 강선마을 without the 마을: 후곡(16단지동아,코오롱).
    const more = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: short, 출력갯수: "50", 페이지설정값: "1" } });
    if (!more.ok) return more as Envelope & { ok: false };
    const b = inner(more), g = isRecord(b) && isRecord(b.data) ? b.data.HSCM : undefined, own = last.replace(/마을$/, ""), seen = new Set(village.map((r) => String(r.HSCM_NM) + String(r.BUBADDR)));
    village.push(...(isRecord(g) && Array.isArray(g.data) ? g.data.filter(isRecord) : []).filter((r) => Number(r.WGS84_LAT) > 30 && Number(r.WGS84_LNG) > 120 && String(r.HSCM_NM).startsWith(own) && /^(?:마을|단지|\(|\d|$)/.test(String(r.HSCM_NM).slice(own.length)) && !seen.has(String(r.HSCM_NM) + String(r.BUBADDR))));
    const places = [...new Set(village.map((r) => String(r.BUBADDR)))];
    if (places.length > 1 && !village.every((r) => apart(spotAt(r), spotAt(village[0]!)) <= 3000)) return wrong(`${asked} is in ${places.length} places: ${places.map((p) => `${p} (${village.filter((r) => String(r.BUBADDR) === p).length} complexes)`).join(", ")}. Give the 동 or 시 with it.`, places.slice(0, 3).map((p) => `near: "${p.split(" ").at(-1)!} ${last}"`));
  }
  if (village.length > 0 && village.every((r) => apart(spotAt(r), spotAt(village[0]!)) <= 3000)) return { name: `${last} (${village.length} complexes of that name in ${[...new Set(village.map((r) => String(r.BUBADDR)))].join(", ")}; the nearest counts)`, points: village.map(spotAt) };
  if (points.length === 0) return wrong(`KB finds no station, school or complex called "${asked}"${complexes.length > 0 ? `, but ${complexes.length} with it in a longer name: ${complexes.slice(0, 6).map((r) => `${String(r.HSCM_NM)} (${String(r.BUBADDR)})`).join(", ")}` : ""}.`, [`For a 동 or 구: kbland_area_complexes({"region": "${asked}"}).`, `For any other place: kakao_places({"query": "${asked}"}) has its coordinates; then near: "latitude,longitude".`]);
  const isComplex = stations.length === 0 && school.length === 0, sight = isComplex ? await mapSight(ctx, asked) : undefined;
  if (sight !== undefined) return { name: sight.name, points: [{ y: sight.y, x: sight.x }] };
  // 시청역 is in Seoul and in Busan, 양평역 on line 5 and in 양평군: not one place.
  if (points.some((p) => apart(p, points[0]!) > 3000)) return wrong(`${asked} is the name of ${hit.length} places far apart: ${hit.slice(0, 6).map((r) => `${String(r.SUB_LNAME ?? r.BUBADDR ?? "")} (${String(r.WGS84_LAT)},${String(r.WGS84_LNG)})`).join("; ")}.`, hit.slice(0, 3).map((r) => `kbland_area_complexes({"near": "${String(r.WGS84_LAT)},${String(r.WGS84_LNG)}"})`));
  return { name: `${isComplex ? `${String(hit[0]!.HSCM_NM)} (${String(hit[0]!.BUBADDR ?? "")})` : asked}${stations.length > 0 ? await stationSaid(ctx, asked, points[0]!) : ""}${stations.length > 1 ? ` (${stations.length} lines; the nearest counts)` : ""}`, points };
}
/** kbland_area_complexes: the complexes of a region with their size, age and KB시세. */
const VILLA_INPUT: Record<string, InputField> = {
  complex: { type: "integer", required: true, description: "COMPLEX_NO of a 빌라, 연립 or 다세대: kbland_search({query: \"망원동 아펠리움\"}) gives it under VILLA" },
  home: { type: "string", description: "One home, for its price month by month: \"201\", or with the 동 where there are several, \"가동 201호\"" },
};
/** The KB시세 of every home of a 빌라, which KB estimates one by one; the tools of an 아파트 go by 주택형 and have none of it. */
async function villa(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(VILLA_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { complex: number; home?: string }, bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  const env = await ctx.get("kbland", "/land-complex/complex/mpriByDongAll", { params: { 단지기본일련번호: String(a.complex) } });
  if (!env.ok) return env;
  const body = inner(env), list = isRecord(body) && Array.isArray(body.dataList) ? body.dataList.filter(isRecord) : [];
  if (list.length === 0) return bad(`KB lists no homes under ${a.complex}: kbland_search gives the COMPLEX_NO of a 빌라 under VILLA.`);
  // 0 is how KB writes "no price": a basement, or a building it does not estimate.
  const won = (x: unknown): number | null => Number(x) || null, blocks = new Set(list.map((r) => String(r.동명)));
  const nameOf = (r: Record<string, unknown>): string => `${blocks.size > 1 ? `${String(r.동명)}동 ` : ""}${String(r.호명)}호`;
  const row = (r: Record<string, unknown>) => ({ home: nameOf(r), 전용면적: Number(r.전용면적), 공급면적: Number(r.공급면적), 매매일반가: won(r.매매일반거래가), 하한가: won(r.매매하한가), 상한가: won(r.매매상한가), 신뢰등급: r.신뢰등급코드 ?? null });
  const day = list.map((r) => r.기준년월).find((d) => typeof d === "string"), unit = `KB시세 of 매매 in 만원${typeof day === "string" ? ` as of ${day}` : ""}, estimated by KB for each home; 신뢰등급 is KB's own grade of the estimate; null: KB gives no price`;
  if (a.home === undefined) {
    const none = list.filter((r) => won(r.매매일반거래가) === null).length;
    return noted({ ...env, data: list.map(row) }, `${unit}. ${list.length} homes${none > 0 ? `, ${none} without a price` : ""}${none === list.length ? " (if this is an 아파트 or 오피스텔: kbland_types and kbland_price)" : ""}. The months of one home: home: "${nameOf(list[0]!)}". Trades: naverland_villa; the 공시가격 of each home, which HUG goes by for 전세보증: naverland_home (both with Naver's complexNumber, from naverland_search)`);
  }
  const plain = (s: string): string => s.replace(/[\s호동제]/g, ""), home = a.home.trim(), said = plain(home);
  const exact = list.filter((r) => plain(`${String(r.동명)}${String(r.호명)}`) === said), found = exact.length === 1 ? exact : list.filter((r) => plain(String(r.호명)) === (/\s/.test(home) ? "" : said));
  if (found.length !== 1) return bad(found.length > 1 ? `${a.home} is in ${found.length} buildings: give home as one of ${found.map((r) => `"${nameOf(r)}"`).join(", ")}.` : `no home "${a.home}" here; the homes are ${list.slice(0, 60).map(nameOf).join(", ")}${list.length > 60 ? ", ..." : ""}.`);
  const one = found[0]!, key = { 동일련번호: String(one.동일련번호), 호일련번호: String(one.호일련번호), 매물종별구분: "08" };
  const past = await ctx.get("kbland", "/land-complex/vlaHscmDtail/vlaDealPricePastYearInq", { params: key }), years = inner(past);
  if (!past.ok) return past;
  const months: Array<Record<string, unknown>> = [], missing: string[] = [];
  for (const y of (isRecord(years) && Array.isArray(years.vlaDealPricePastYear) ? years.vlaDealPricePastYear.filter(isRecord) : []).map((r) => String(r.기준년))) {
    const got = await ctx.get("kbland", "/land-complex/vlaHscmDtail/vlaPastDealPriceInqByYear", { params: { ...key, 기준년월일배열: y } }), b = inner(got);
    if (!got.ok) { missing.push(`${y}: ${String(got.error)}`); continue; }
    for (const g of isRecord(b) && Array.isArray(b.vlaPastDealPriceByYear) ? b.vlaPastDealPriceByYear.filter(isRecord) : []) for (const m of Array.isArray(g.items) ? g.items.filter(isRecord) : []) months.push({ month: `${String(g.groupCategory)}-${String(m.기준월).padStart(2, "0")}`, 매매일반가: won(m.시세일반가), 하한가: won(m.시세하한가), 상한가: won(m.시세상한가), 신뢰등급: m.신뢰등급코드 ?? null });
  }
  months.sort((x, y) => String(x.month).localeCompare(String(y.month)));
  return noted({ ...env, data: { ...row(one), months } }, `${unit}${months.length === 0 ? "; KB has no earlier months of it" : ""}; its 공시가격, which HUG goes by for 전세보증: naverland_home with Naver's complexNumber (naverland_search)${missing.length > 0 ? `; missing: ${missing.join("; ")}` : ""}`);
}

async function areaComplexes(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(COMPLEXES_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region?: string; near?: string; within_m?: number; school_max?: number; kinds: string[]; households_min?: number; built_within?: number; built_over?: number; parking_min?: number; price_max?: number; gap_max?: number; jeonse_ratio_min?: number; rebuilding?: boolean; sort: string; size: number }, began = ctx.now();   // an answer is waited for 50 s: the search and the map before the 주차 count too
  const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  const won = TOO_MUCH.find(([key, most]) => Number((a as Record<string, unknown>)[key] ?? 0) >= most)?.[0] as "price_max" | "gap_max" | undefined;   // gap_max: 200000000 kept nothing out
  if (won !== undefined) return bad(`${won} is in 만원: for ${a[won]}원 give ${Math.round(a[won]! / 10_000)}. Nothing was sent.`);
  if ((a.region === undefined) === (a.near === undefined)) return bad("give region (a 동, 구, 군 or 시) or near (a station, school, complex or \"latitude,longitude\"), one of the two.");
  if (a.sort === "distance" && a.near === undefined) return bad("sort distance goes with near: near: \"구리역\".");
  if (a.within_m !== undefined && a.near === undefined) return bad("within_m goes with near: near: \"구리역\", within_m: 800.");
  if (a.school_max !== undefined && a.region === undefined) return bad("school_max goes with region (a 동, 구, 군 or 시), whose schools are read; around a station give its 동 or 구.");
  const city = a.region === undefined ? undefined : cityNamed(a.region);
  if (city !== undefined && a.school_max !== undefined) return bad(`school_max goes with a 구 or 동 of ${city.name}: the schools of all of it are too many for one call.`);
  const reach = a.within_m ?? 800, spot = a.near === undefined ? undefined : await spotOrMap(ctx, a.near);
  if (spot !== undefined && "ok" in spot) return spot;
  const region = spot !== undefined ? { code: "", name: `within ${reach} m of ${spot.name}` } as Region : city !== undefined ? { code: "", name: city.name } as Region : await regionOf(ctx, a.region!, "kbland_area_complexes");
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
  const inside = new Set<string>(), lat: number[] = [], lng: number[] = [], districts = new Set<string>();
  let last: Envelope | undefined;
  for (const p of spot?.points ?? []) { lat.push(p.y - reach / 111_000, p.y + reach / 111_000); lng.push(p.x - reach / 88_000, p.x + reach / 88_000); }
  const metres = (r: Record<string, unknown>): number => Math.round(Math.min(...(spot?.points ?? []).map((p) => apart(p, { y: Number(r.wgs84위도), x: Number(r.wgs84경도) }))));
  // A whole city: KB's search for one gives no answer in 20 seconds, and a call for each 구 of 서울 took a trial over ten
  // minutes. The map gives all of it in a few boxes, without saying whose each complex is: that goes by the nearest 동.
  const dongs: Array<{ name: string; own: boolean; x: number; y: number }> = [];
  if (city !== undefined) {
    const list = await ctx.get("kbland", "/land-price/price/regionPrice", { params: averagesOf("동") });
    if (!list.ok) return list;
    const rows = inner(list);
    for (const r of Array.isArray(rows) ? rows.filter(isRecord) : []) {
      const y = Number(r["wgs84중심위도"]), x = Number(r["wgs84중심경도"]); if (!(y > 30 && x > 120)) continue;
      const own = city.codes.some((c) => String(r.법정동코드).startsWith(c)); dongs.push({ name: `${String(r.상위레벨지역명)} ${String(r.지역명)}`, own, x, y });
      if (own) { lat.push(y - 0.012, y + 0.012); lng.push(x - 0.014, x + 0.014); }
    }
    if (lat.length === 0) return { ...list, ok: false, cause: "upstream_error", error: `KB's list of 동 has none of ${city.name} with a place on the map; ask for its 구 one by one.` } as Envelope;
  }
  const whereIs = (r: Record<string, unknown>): { own: boolean; near: string; edge: boolean } => {
    const at = { y: Number(r.wgs84위도), x: Number(r.wgs84경도) }; let own = Infinity, other = Infinity, near = "";
    for (const d of dongs) { const m = apart(at, d); if (d.own ? m < own : m < other) { if (d.own) { own = m; near = d.name; } else other = m; } }
    return { own: own <= other, near, edge: other < own * 1.8 };
  };
  for (const part of spot !== undefined || city !== undefined ? [] : region.parts ?? [region]) {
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
          const gu = /^\S+(?: \S+[시군구](?= |$)){0,2}/.exec(String(r.BUBADDR ?? ""))?.[0]; if (gu) districts.add(gu.replace(/시(?=[가-힣]+구$)/, "시 "));   // 용인시수지구 here, 용인시 수지구 where the schools are
        }
        if (inside.size > before) break;   // 경기도 성남시 분당구 is written 성남시분당구 in some places: then by its own name
      }
    }
  }
  if (spot === undefined && city === undefined && inside.size === 0) return { ...last!, data: { total: 0, rows: [] }, note: [`KB lists no complexes of this kind in ${region.name}.`, await namesake(ctx, region.name)].filter(Boolean).join(" ") };
  // Every school of the 구 at once: a trial asked for those of each complex, 22 calls and the minute's limit. KB has them
  // under the names and codes of before (인천 서구, 화성시, 광주광역시), so which are here goes by where they stand.
  const schools: Array<{ name: string; x: number; y: number }> = [], edge = (a.school_max ?? 0) / 88_000 + 0.003;
  const south = Math.min(...lat) - edge, north = Math.max(...lat) + edge, west = Math.min(...lng) - edge, east = Math.max(...lng) + edge;
  for (const gu of a.school_max === undefined ? [] : districts) {
    const words = gu.split(" "), city = words.length > 2 ? words.at(-2)! : undefined;
    for (const together of [[gu], [words.at(-1)!], namesBefore(gu), city !== undefined ? [city] : []]) {
      const had = schools.length;
      for (const said of together) {
        const env = await ctx.get("kbland", "/land-complex/serch/intgraSerch", { params: { 검색설정명: "SRC_NTOTAL", 검색키워드: `${said} 초등학교`, 출력갯수: "1000", 페이지설정값: "1" } });
        if (!env.ok) return env;
        const body = inner(env), listed = isRecord(body) && isRecord(body.data) ? body.data.SCHOOL : undefined;
        for (const r of isRecord(listed) && Array.isArray(listed.data) ? listed.data.filter(isRecord) : []) {
          const y = Number(r.WGS84_LAT), x = Number(r.WGS84_LNG);
          if (r.SCH_CNAME === "초등학교" && y >= south && y <= north && x >= west && x <= east) schools.push({ name: String(r.SCH_NAME), x, y });
        }
      }
      if (schools.length > had) break;
    }
  }
  if (a.school_max !== undefined && schools.length === 0) return bad(`KB's search gave no 초등학교 around the complexes of ${region.name}: kbland_schools({"complex": <단지기본일련번호>}) gives those near one complex.`);
  const nearest = (r: Record<string, unknown>): { 초등학교: string; 초등학교_m: number } => {
    const at = { y: Number(r.wgs84위도), x: Number(r.wgs84경도) };
    return schools.map((s) => ({ 초등학교: s.name, 초등학교_m: Math.round(apart(at, s)) })).sort((x, y) => x.초등학교_m - y.초등학교_m)[0]!;
  };
  const box = { south: Math.min(...lat) - 0.001, north: Math.max(...lat) + 0.001, west: Math.min(...lng) - 0.001, east: Math.max(...lng) + 0.001 };
  // A wide one (세종시, 춘천시) in boxes the map answers for, those with a complex in them.
  const tall = (box.north - box.south) * 111, broad = (box.east - box.west) * 88, most = city !== undefined ? CITY_KM : MAP_KM, down = Math.ceil(tall / most), across = Math.ceil(broad / most);
  const step = { lat: (box.north - box.south) / down, lng: (box.east - box.west) / across };
  const boxes = Array.from({ length: down * across }, (_, i) => ({ south: box.south + Math.floor(i / across) * step.lat, west: box.west + (i % across) * step.lng }))
    .map((b) => ({ ...b, north: b.south + step.lat, east: b.west + step.lng })).filter((b) => lat.some((y, i) => y >= b.south && y <= b.north && lng[i]! >= b.west && lng[i]! <= b.east));
  if (boxes.length > MOST_BOXES) return bad(`${region.name} is ${Math.round(Math.max(tall, broad))} km across, too wide for one call: call kbland_area_complexes for its parts (구, 읍, 동).`);
  const km = Math.max(tall / down, broad / across);
  const ask = (b: (typeof boxes)[number]): Promise<Envelope> => ctx.get("kbland", "/land-complex/map/map250mBlwInfoList", { method: "POST", body: {
    selectCode: "1,2,3", zoomLevel: zoomOf(km), startLat: b.south, startLng: b.west, endLat: b.north, endLng: b.east, 물건종류: [...new Set(a.kinds.flatMap((k) => KIND_CODES[k]!))].join(","), 거래유형: "1,2,3",
    매매시작값: "", 매매종료값: "", 보증금시작값: "", 보증금종료값: "",
  } });
  const found: Array<Record<string, unknown>> = [];
  let env = last!;
  for (const got of city !== undefined ? await Promise.all(boxes.map(ask)) : boxes) {
    env = "ok" in got ? got as Envelope : await ask(got);
    if (!env.ok) return env;
    const body = inner(env), some = empty(env) ? [] : isRecord(body) && Array.isArray(body["단지리스트"]) ? body["단지리스트"].filter(isRecord) : undefined;
    if (some === undefined) return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without 단지리스트 (the site may have changed its answer)." };
    found.push(...some);
  }
  const year = new Date(ctx.now() + 9 * 3_600_000).getUTCFullYear(), number = (x: unknown): number | null => (Number(x) > 0 ? Number(x) : null);
  const all = [...new Map(found.filter((r) => (spot !== undefined ? metres(r) <= reach : city !== undefined ? whereIs(r).own : inside.has(String(r.단지기본일련번호)))).map((r) => [String(r.단지기본일련번호), r])).values()].map((r) => {
    const sale = number(r.매매평균가), lease = number(r.전세평균가);
    return { 단지명: r.단지명, 단지기본일련번호: r.단지기본일련번호, ...(spot !== undefined ? { 거리_m: metres(r) } : {}), ...(city !== undefined ? { 가까운_동: whereIs(r).near, ...(whereIs(r).edge ? { 시_경계: true } : {}) } : {}), ...(schools.length > 0 ? nearest(r) : {}), 세대수: number(r.세대수), 준공: r.준공년도 ? `${String(r.준공년도)}-${String(r.준공월 ?? "").padStart(2, "0")}` : null, 재건축: String(r.재건축여부) === "1", 평수: number(r.평수), "매매시세_억": sale, "평당가_만원": sale !== null && Number(r.평수) > 0 ? Math.round((sale * 10_000) / Number(r.평수)) : null, "전세시세_억": lease, "전세가율_%": sale !== null && lease !== null ? Math.round((lease / sale) * 1000) / 10 : null, "갭_억": sale !== null && lease !== null ? Math.round((sale - lease) * 10) / 10 : null, "월간매매변동률_%": sale === null || r.월간매매변동률 === null || r.월간매매변동률 === undefined || r.월간매매변동률 === "" ? null : Number(r.월간매매변동률) };
  });
  const kept = all.filter((r) => (a.school_max === undefined || Number((r as Record<string, unknown>).초등학교_m) <= a.school_max) && (a.households_min === undefined || (r.세대수 ?? 0) >= a.households_min) && (a.built_within === undefined || Number(String(r.준공 ?? "0").slice(0, 4)) >= year - a.built_within) && (a.built_over === undefined || (r.준공 !== null && Number(r.준공.slice(0, 4)) <= year - a.built_over)) && (a.price_max === undefined || (r["매매시세_억"] !== null && r["매매시세_억"] * 10_000 <= a.price_max))
    && (a.gap_max === undefined || (r["갭_억"] !== null && r["갭_억"] * 10_000 <= a.gap_max)) && (a.jeonse_ratio_min === undefined || (r["전세가율_%"] ?? 0) >= a.jeonse_ratio_min) && (a.rebuilding !== true || r.재건축));
  const by: Record<string, (r: (typeof all)[number]) => number> = {
    households: (r) => -(r.세대수 ?? 0), newest: (r) => -Number(String(r.준공 ?? "0").replace("-", "")), price: (r) => -(r["매매시세_억"] ?? 0), price_low: (r) => r["매매시세_억"] ?? Infinity, jeonse_ratio: (r) => -(r["전세가율_%"] ?? 0), gap: (r) => r["갭_억"] ?? Infinity, price_per_pyeong: (r) => -(r["평당가_만원"] ?? 0),
    distance: (r) => Number((r as Record<string, unknown>).거리_m ?? 0),
    month_change: (r) => -(r["월간매매변동률_%"] ?? -Infinity), month_change_low: (r) => r["월간매매변동률_%"] ?? Infinity,
  };
  kept.sort((x, y) => { const p = by[a.sort]!(x), q = by[a.sort]!(y); return p === q ? 0 : p - q; });
  const parked = a.parking_min === undefined ? undefined : await withParking(ctx, kept, a.parking_min, began), shown = parked?.rows ?? kept;
  return {
    ...env, data: { total: shown.length, rows: shown.slice(0, a.size) },
    note: `${(a.gap_max !== undefined || a.jeonse_ratio_min !== undefined || a.sort === "gap" || a.sort === "jeonse_ratio") && a.region !== undefined ? "other 시 or 구 as well: kbland_complex_screener answers for a whole 시·도 or the country in one call, do not go through them one by one; " : ""}${parked === undefined ? "" : `${parked.said}; `}region: ${region.name}; ${city !== undefined ? "가까운_동 is the 동 whose centre is nearest, so at an edge it can be the neighbour; 시_경계 marks a complex near the border of the city, which may stand just outside it (its address: kbland_complex); " : ""}${schools.length > 0 ? `초등학교_m is a straight line from KB's point of the complex, to the ${schools.length} schools in and beside ${region.name} (one across the border of its 구 or 시 may be missing; which one is assigned: kbland_schools); ` : ""}${all.length} complexes of this kind there, ${kept.length} meet the conditions${kept.length > a.size ? `, the first ${a.size} shown (size)` : ""}. 시세 is the average KB시세 in 억 of the complex's main type (평수), 평당가 that divided by 평수 (a whole number, so a few percent off), null where KB has none. 월간매매변동률 is of the last month; KB lists none of a year: for that kbland_price_history({complex, area, from, each: \"year\"}) of the complexes in question, several in one batch. This list does not say whether there is 매물 now: kbland_listings with the 단지기본일련번호, or kbland_area_listings. For a size, kbland_types with the 단지기본일련번호${a.rebuilding === true ? `${seoulProjects(region.code)}; the stage of ${seoulProjects(region.code) !== "" ? "one" : "each"} 재건축 (조합설립인가, 사업시행인가 ...) and its dates at KB: kbland_redevelopment({complex}), up to 20 in one batch (nothing there: KB has no stage for it yet). An old complex without the mark is not listed: built_within left out, sort newest shows the ages` : ""}`,
  };
}

/** KB gives the 주차대수 of one complex a call, 20 calls a minute: asked for 69 complexes of 중동 a model called for each and left out what it had no time for. What was read stays in the cache for an hour, so the same call goes on. */
const PARKING_MS = 42_000, PARKING_AT_ONCE = 3;
async function withParking<R extends { 단지기본일련번호: unknown }>(ctx: ConnectorContext, kept: readonly R[], least: number, began: number): Promise<{ rows: Array<R & { 세대당_주차: number }>; said: string }> {
  const rows: Array<R & { 세대당_주차: number }> = []; let read = 0, unsaid = 0, stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  const one = async (r: R): Promise<void> => {
    const env = await ctx.get("kbland", "/land-complex/complex/main", { params: { 단지기본일련번호: String(r.단지기본일련번호) } });
    if (stopped) return;
    if (!env.ok) { stopped = true; return; }
    const body = inner(env), of = isRecord(body) && isRecord(body.data) ? body.data : isRecord(body) ? body : {}, each = Number(of.세대당주차대수비율);
    read++; if (!(each > 0)) unsaid++; else if (each >= least) rows.push({ ...r, 세대당_주차: each });
  };
  const all = async (): Promise<void> => { for (let i = 0; i < kept.length && !stopped; i += PARKING_AT_ONCE) await Promise.all(kept.slice(i, i + PARKING_AT_ONCE).map(one)); };
  // A request waits up to 30 s for its turn. What is still in line when the time is up is not waited for; it lands in the cache for the next call.
  const up = new Promise<void>((done) => { timer = setTimeout(done, Math.max(5_000, PARKING_MS - (ctx.now() - began))); });
  await Promise.race([all(), up]); clearTimeout(timer); stopped = true;
  rows.sort((x, y) => y.세대당_주차 - x.세대당_주차);
  const left = kept.length - read;
  return { rows, said: `세대당_주차 was read for ${read} of the ${kept.length} complexes that meet the other conditions, ${rows.length} have ${least} or more, the most first${unsaid > 0 ? `; KB has none for ${unsaid}` : ""}${left > 0 ? `. ${left} are NOT read yet: the same call again in half a minute goes on with them (what was read is kept for an hour), or households_min and built_over leave fewer; say so if you stop here` : ""}` };
}

/** A city KB's map covers in a few boxes, by the front of its 법정동코드. 경기도 and the other 도 are too wide. */
const CITIES: ReadonlyArray<readonly [RegExp, string | readonly string[], string]> = [
  [/^광주(?:광역시)?$/, ["122", "123"], "광주광역시"],   // five 구 of 전남광주통합특별시 since 2026-07-01; 광주시 is the one in 경기도 too
  [/^서울(?:특별시|시)?$/, "11", "서울"], [/^부산(?:광역시|시)?$/, "26", "부산"], [/^대구(?:광역시|시)?$/, "27", "대구"], [/^인천(?:광역시|시)?$/, "28", "인천"], [/^대전(?:광역시|시)?$/, "30", "대전"], [/^울산(?:광역시|시)?$/, "31", "울산"],
];
const cityNamed = (said: string): { codes: readonly string[]; name: string } | undefined => {
  const hit = CITIES.find(([re]) => re.test(said.trim().replace(/\s*(?:전체|전역|시내)$/, ""))); return hit === undefined ? undefined : { codes: [hit[1]].flat(), name: hit[2] };
};
/** Seoul's own list has every project of a 구 with its stage in one page; KB has the stage only complex by complex, twenty a minute. */
const seoulProjects = (code: string): string => (/^11\d{3}/.test(code) && !code.startsWith("11000")
  ? `; every 재건축·재개발 project of this 구 with its stage in ONE call, from the city of Seoul: read_url({"url": "https://cleanup.seoul.go.kr/cleanup/bsnssttus/lscrMainIndx.do?scupBsnsSttus.signguCode=${code.slice(0, 5)}&pageSize=300", "table": "진행단계"})` : "");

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
  if (a.size > AREA_PAGE && a.size % AREA_PAGE !== 0) return bad(`a size over ${AREA_PAGE} goes in whole hundreds: give ${Math.ceil(a.size / AREA_PAGE) * AREA_PAGE}. Nothing was sent.`);
  const [sale, lease, rent] = ["1", "2", "3"].map((t) => a.trade.includes(t)) as [boolean, boolean, boolean];
  const given = (k: string) => a[`${k}_min`] !== undefined || a[`${k}_max`] !== undefined;
  if (given("price") && !sale) return bad("price_min and price_max are for 매매 (trade 1); 전세 and 월세 go by deposit_min and deposit_max, 월세 also by rent_min and rent_max. Nothing was sent.");
  if (given("deposit") && !lease && !rent) return bad("deposit_min and deposit_max are for 전세 (trade 2) and 월세 (trade 3); 매매 goes by price_min and price_max. Nothing was sent.");
  if (given("rent") && !rent) return bad("rent_min and rent_max are for 월세 (trade 3). Nothing was sent.");
  if (a.sort === "rentA" && (sale || lease)) return bad("sort rentA is for 월세 alone (trade 3); nothing was sent.");
  const byArea = given("area"), which = (k: string): string => (BY_LAND.has(k) ? "대지면적" : BY_FLOOR.has(k) ? "연면적" : "전용면적"), areas = [...new Set(a.kinds.map(which))];
  if (byArea && areas.length > 1) return bad(`an area goes by the ${a.kinds.map((k) => `${which(k)} for ${k}`).join(", by the ")}: ask for these in ${areas.length} calls. Nothing was sent.`);
  const region = await regionOf(ctx, a.region);
  if ("ok" in region) return region;
  const blank = Object.fromEntries(["관리비", "용적률", "건폐율", "월세수익률", "점포수"].flatMap((k) => [[`${k}시작값`, ""], [`${k}종료값`, ""]]));
  const ask = async (page: number, size: number, sort: string, rentMax?: number): Promise<Envelope> => pageOf(await ctx.get("kbland", "/land-property/propList/stutCdFilter", {
    method: "POST", site: true,
    body: {
      selectCode: "1,2,3", zoomLevel: 16, 법정동코드: region.code, 물건종류: [...new Set(a.kinds.flatMap((k) => KIND_CODES[k]!))].join(","), 거래유형: a.trade.join(","),
      ...span("매매", a.price_min, a.price_max), ...span("보증금", a.deposit_min, a.deposit_max), ...span("월세", a.rent_min, rentMax ?? a.rent_max), ...span("면적", a.area_min, a.area_max), ...blank,
      ...span("매매전세차", undefined, a.gap_max), ...span("전세가율", a.jeonse_ratio_min, a.jeonse_ratio_min !== undefined ? 100 : undefined), ...span("세대수", a.households_min), ...span("준공년도", undefined, a.built_within === undefined ? undefined : a.built_within + 1),   // the year of completion is the first,   // years since it was built, for all its name
      방수: a.rooms !== undefined ? String(a.rooms) : "", 욕실수: "", 구조: "", 주차: "", 엘리베이터: "", 보안옵션: "", 매물: "", 융자금: "", 옵션: "", 지상층: "", 지하층: "", 지목: "", 용도지역: "", 추진현황: "",
      분양단지구분코드: "C01", 일반분양여부: "1,0", 분양진행단계코드: "S01,S11,S12", webCheck: "Y", 전용면적선택여부: a.kinds.some((k) => which(k) === "전용면적"),
      페이지번호: page, 페이지목록수: size, 정렬타입: sort, 중복타입: a.brief ? "02" : "01",
    },
  }), page, a.brief);
  const out = a.sort === "rentA" ? await lowestRents(ask, a.page, a.size, { min: a.rent_min, max: a.rent_max }) : a.size > AREA_PAGE ? await inHundreds(ask, a.page, a.size, a.sort) : await ask(a.page, a.size, a.sort), pages = isRecord(out.data) ? Number(out.data.pages) : 0;
  const other = out.ok && isRecord(out.data) && out.data.total === 0 ? await namesake(ctx, region.name) : undefined;
  return noted(out, `region: ${region.name}`, other, "prices in 만원", sale && a.kinds.some((k) => /상가|오피스텔|건물|사무실|원룸|단독/.test(k)) ? `what its tenant pays (보증금, 월세) and the 수익률 are not in KB's list: naverland_area_listings({"near": "${a.region ?? a.near ?? region.name}", "kinds": ${JSON.stringify(a.kinds)}, "trade": ["매매"], "says": ["임대중", "세안고", "월세", "수익률"], "with_lease": true}) reads them` : undefined, byArea && areas[0] !== "전용면적" ? `area_min and area_max go by the ${areas[0]} of these kinds, as most have no 전용면적` : undefined, a.kinds.includes("토지") && sale ? "평당단가 is the price in 만원 per 평 of land, 최저평당단가 that of the lowest price a 중개사 posted it at" : undefined, a.gap_max !== undefined || a.jeonse_ratio_min !== undefined ? "갭 and 전세가율 go by KB시세 of the type: at the price asked for a 매물 the gap can be larger" : undefined, rent ? rentOrder(a.sort) : undefined, pages > a.page ? `page ${a.page} of ${pages}: page: ${a.page + 1} gives the next; total counts all of them` : undefined);
}

const typesOf = (rows: Array<Record<string, unknown>>): SizeType[] => rows.map((r) => ({ id: r.면적일련번호, name: `${Math.floor(Number(r.공급면적))}${String(r.주택형타입내용 ?? "")}`, exclusive: Number(r.전용면적), households: Number(r.세대수) || 0, pyeong: Number(r.공급면적평N) || Math.floor(Number(r.공급면적) / 3.3058) }));

/**
 * The types an `area` stands for, the most households first; undefined when it is one of the complex's (or they cannot be
 * read). KB numbers the types of all complexes together and answers for whatever number it gets: 84 brought the trades of
 * another complex under this one's name.
 */
async function sizeOf(ctx: ConnectorContext, complex: unknown, area: unknown): Promise<SizeType[] | Envelope | undefined> {
  if (complex === undefined || !Number.isFinite(Number(area ?? NaN))) return undefined;   // the tool itself says what is missing
  const env = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(complex) } });
  const body = isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
  if (!env.ok) return env;
  // Asked on with a number KB does not know, it answers for the type of that number: 84 of no complex was the 시세 of complex 86.
  if (!Array.isArray(body) || body.length === 0) return { ok: false, cause: "bad_request", error: `KB knows no complex ${String(complex)}: kbland_search finds its COMPLEX_NO (단지기본일련번호). Naver's complexNumber is another number.` };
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
/**
 * Without an area, the size with the most homes, said with the others. The area had to be given, and in three days models that knew
 * no size gave 84 some forty times to complexes without one.
 */
const mainSize = (then: Around): Around => async (run, args, ctx) => {
  if (args.area !== undefined || args.complex === undefined) return then(run, args, ctx);
  const types = await allTypes(ctx, args.complex);
  if (types === undefined) return { ok: false, cause: "bad_request", error: `KB knows no types of the complex ${String(args.complex)}: kbland_search finds its COMPLEX_NO.` };
  if (!Array.isArray(types)) return types;
  const homes = new Map<number, number>();
  for (const t of types) homes.set(Math.floor(t.exclusive), (homes.get(Math.floor(t.exclusive)) ?? 0) + t.households);
  const [main, ...others] = [...homes].sort((a, b) => b[1] - a[1]), env = await then(run, { ...args, area: main![0] }, ctx);
  return !env.ok ? env : noted(env, `no size was given: this is 전용 ${main![0]}㎡, the size with the most homes here (${main![1]} of ${[...homes.values()].reduce((n, x) => n + x, 0)}); say so to the user${others.length === 0 ? "" : `. The others, by area: ${others.map(([m, n]) => `${m}㎡ (${n} homes)`).join(", ")}`}`);
};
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
  // The prices of a year come out at the end of April; of some buildings KB still has those of a year before.
  const newest = String(env.data.filter(isRecord).map((r) => String(r.공시년월일 ?? "")).sort().at(-1) ?? "").slice(0, 4), now = new Date(Date.now() + 9 * 36e5), due = now.getUTCMonth() >= 4 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const old = /^\d{4}$/.test(newest) && Number(newest) < due ? `these are the 공시가격 of ${newest}, NOT of ${due}: naverland_home({"complex": <Naver's complexNumber>, "home": "<동> <호>"}) or https://www.realtyprice.kr has this year's` : undefined;
  if (args.area === undefined) return old === undefined ? { ...env, data: rows } : noted({ ...env, data: rows }, old);
  const kept = rows.filter((r) => String(r.전용면적 ?? "").split(", ").some((m) => Math.floor(Number(m)) === Math.floor(Number(args.area))));
  return kept.length > 0 ? noted({ ...env, data: kept }, `the ${kept.length} buildings with 전용 ${String(args.area)}㎡, of ${rows.length}; a building with several sizes has the lowest and highest of them all${old === undefined ? "" : `; ${old}`}`)
    : { ...env, ok: false, cause: "bad_request", error: `no building with 전용 ${String(args.area)}㎡ here; the sizes are ${[...new Set(rows.flatMap((r) => String(r.전용면적 ?? "").split(", ")))].filter((x) => x !== "").join(", ") || "not known"} (전용면적, ㎡).` };
};
const KIND_PAGE = 200, KIND_PAGES = 6, RANGE_PAGES = 15;
type DateOf = (r: Record<string, unknown>) => string;
interface Days { from: string; to: string }
/** 2026, 2026-03 or 2026-03-15 as the first or the last day meant, YYYYMMDD. */
const dayOf = (v: unknown, end: boolean): string | undefined => {
  const d = String(v).replace(/\D/g, "");
  return d.length === 4 ? `${d}${end ? "1231" : "0101"}` : d.length === 6 ? `${d}${end ? "31" : "01"}` : d.length === 8 ? d : undefined;
};
/**
 * One type's trades. KB sends 전세 and 월세 together only (거래구분 2) and knows no days: the rows of the other kind and
 * of other days are left out here.
 */
async function ofKind(run: Parameters<Around>[0], args: Record<string, unknown>, dateOf: DateOf, days?: Days): Promise<Envelope> {
  const one = args.trade === "전세" || args.trade === "월세";
  if (!one && days === undefined) return run(args);
  const size = Number(args.size) || 50, until = days ? Infinity : size * (Number(args.page) || 1), kept: Array<Record<string, unknown>> = [], pages = days ? RANGE_PAGES : KIND_PAGES;
  for (let page = 1; ; page++) {
    const env = await run({ ...args, trade: one ? "2" : args.trade, page, size: KIND_PAGE });
    if (!env.ok || !Array.isArray(env.data)) return env;
    const rows = env.data.filter(isRecord), last = rows.at(-1), oldest = last === undefined ? "" : dateOf(last);
    kept.push(...rows.filter((r) => (!one || r.물건거래명 === args.trade) && (days === undefined || (dateOf(r) >= days.from && dateOf(r) <= days.to))));
    const end = env.data.length < KIND_PAGE || (days !== undefined && oldest < days.from);
    if (kept.length < until && !end && page < pages) continue;
    const out = { ...env, data: days ? kept : kept.slice(until - size, until) };
    return kept.length < until && !end ? noted(out, `only the newest ${KIND_PAGE * pages} trades of a size were looked through, back to ${oldest}`) : out;
  }
}
const GROUP_PAGE = 1000, GROUP_PAGES = 12;
interface Grouped { rows: Array<Record<string, unknown>>; last: Envelope; short: string[] }
/**
 * The trades of several sizes of a complex, each once. Asked with 면적그룹여부 1, KB answers for every type of one supply
 * area in whole 평 (26평: 59.86, 59.95 and 59.64㎡) and gives each trade its number (measured 2026-12-29: 파크리오,
 * 상계주공9, 헬리오시티, as many 매매, 전세 and 월세 as KB's monthly counts). One request for each exact area took 23 for
 * 헬리오시티, so only 8 were read: 133 of 163 매매, 486 of 919 월세.
 */
async function groupedTrades(ctx: ConnectorContext, args: Record<string, unknown>, types: SizeType[], days: Days | undefined, most: number): Promise<Grouped | Envelope> {
  const groups = new Map<number, SizeType>(), exact = new Map(types.map((t) => [String(t.id), t.exclusive])), kind = args.trade === "전세" || args.trade === "월세" ? args.trade : undefined;
  for (const t of types) { const had = groups.get(t.pyeong ?? 0); if (had === undefined || t.households > had.households) groups.set(t.pyeong ?? 0, t); }
  const found = new Map<string, Record<string, unknown>>(), short: string[] = [], size = days ? GROUP_PAGE : Math.min(Math.max(most, KIND_PAGE), GROUP_PAGE), dayOfRow = (r: Record<string, unknown>): string => String(r.계약년월일 ?? "").replace(/\D/g, "");
  let last: Envelope | undefined;
  for (const [pyeong, t] of [...groups].sort((x, y) => y[1].households - x[1].households)) {
    for (let page = 1; ; page++) {
      const env = await ctx.get("kbland", "/land-price/price/complex/preSalePrices", { params: {
        단지기본일련번호: String(args.complex), 면적일련번호: String(t.id), 거래구분: kind !== undefined ? "2" : String(args.trade ?? "0"), 면적그룹여부: "1", 첫페이지갯수: String(size), 페이지갯수: String(size), 현재페이지: String(page),
      } });
      if (!env.ok) return env;
      last = env;
      const body = inner(env), rows = isRecord(body) && Array.isArray(body.dataList) ? body.dataList.filter(isRecord) : undefined;
      if (rows === undefined && !empty(env)) return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without dataList (the site may have changed its answer)." };
      for (const [n, r] of (rows ?? []).entries()) {
        const id = String(r.면적일련번호 ?? "").split(",").map((x) => x.trim()).find((x) => exact.has(x)), day = dayOfRow(r);
        if (id === undefined || (kind !== undefined && r.물건거래명 !== kind) || (days !== undefined && (day < days.from || day > days.to))) continue;
        found.set(String(r.수집일련번호 ?? `${pyeong} ${page} ${n}`), { ...r, 전용면적: exact.get(id) });
      }
      const oldest = rows === undefined || rows.length === 0 ? "" : dayOfRow(rows.at(-1)!);
      // With as many as asked for in hand, one older than the oldest of them is not among the newest.
      if ((rows?.length ?? 0) < size || (days ? oldest < days.from : [...found.values()].filter((r) => dayOfRow(r) >= oldest).length >= most)) break;
      if (page === GROUP_PAGES) { short.push(`of ${pyeong}평 only the newest ${size * GROUP_PAGES} were looked through, back to ${oldest}`); break; }
    }
  }
  return { rows: [...found.values()].sort((x, y) => dayOfRow(y).localeCompare(dayOfRow(x))), last: last!, short };
}
/** The fields kbland_trades has of a trade. */
const plainTrade = (r: Record<string, unknown>): Record<string, unknown> => {
  const d = String(r.계약년월일 ?? "").replace(/\D/g, "");
  return { 전용면적: r.전용면적, 계약일: d.slice(6), 매매실거래금액: r.매매실거래금액, 조회기간: `${d}~${d.slice(6)}`, 해당층수: r.해당층수, 계약년: d.slice(0, 4), 물건거래구분: r.물건거래구분, 계약년월: d.slice(0, 6), 보증금액: r.보증금액, 취소년월일: r.취소년월일, 월세금액: r.월세금액,
    실거래동정보: r.실거래동정보, 등기일자: r.등기일자, 전세실거래금액: r.전세실거래금액, 계약월: d.slice(4, 6), 물건거래명: r.물건거래명 };
};
/** KB lists a trade that was cancelled afterwards with only its 취소년월일 filled: 은마 had 49 of a quarter, 45 of them sales. */
const cancelledSaid = (trades: Around): Around => async (run, args, ctx) => {
  const env = await trades(run, args, ctx), body = env.ok ? (Array.isArray(env.data) ? env.data : inner(env)) : undefined, list = Array.isArray(body) ? body : isRecord(body) ? Object.values(body).find(Array.isArray) : undefined;
  const rows = Array.isArray(list) ? list.filter(isRecord) : [], gone = rows.filter((r) => String(r.취소년월일 ?? "").trim() !== "").length;
  return gone === 0 ? env : { ...env, note: `${gone} of these ${rows.length} were cancelled afterwards (취소년월일 has the day) and are no sales: leave them out of counts, averages and records${env.note ? `; ${env.note}` : ""}` };
};
/** The newest trades of a size or of the whole complex, by their date. */
const everyArea = (dateOf: DateOf, shape: (r: Record<string, unknown>) => Record<string, unknown>): Around => cancelledSaid(async (run, args, ctx) => {
  let days: Days | undefined;
  if (args.from !== undefined || args.to !== undefined) {
    const from = args.from === undefined ? "00000000" : dayOf(args.from, false), to = args.to === undefined ? "99999999" : dayOf(args.to, true);
    if (from === undefined || to === undefined || from > to) return { ok: false, cause: "bad_request", error: "from and to are days, months or years, the earlier first: from: \"2026-01-01\", to: \"2026-06\"." };
    if (Number(args.page ?? 1) > 1) return { ok: false, cause: "bad_request", error: "from and to give every trade of those days at once: leave page out." };
    days = { from, to };
  }
  const whole = args.area === undefined && args.complex !== undefined, types = whole ? await allTypes(ctx, args.complex) : await sizeOf(ctx, args.complex, args.area);
  if (types === undefined) return whole ? { ok: false, cause: "bad_request", error: `KB knows no types of the complex ${String(args.complex)}: kbland_search finds its COMPLEX_NO.` } : ofKind(run, args, dateOf, days);
  if (!Array.isArray(types)) return types;
  const areas = exactAreas(types, Infinity), most = days ? Infinity : Number(args.size) || 50;
  if (Number(args.page ?? 1) > 1) return { ok: false, cause: "bad_request", error: `page goes with one type: give area as one of ${areas.asked.map((t) => String(t.ask.id)).join(", ")}, or a larger size for more rows of all of them.` };
  const got = await groupedTrades(ctx, args, types, days, most);
  if (!("rows" in got)) return got;
  const { rows, last, short } = got as Grouped;
  const more = days ? `; every trade from ${String(args.from ?? "the first")} to ${String(args.to ?? "now")}: ${rows.length}${rows.length === 0 && days.from > new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "") ? ", as those days have not come yet" : ""}` : rows.length > most ? `; the newest ${most} of the ${rows.length} read: a larger size gives more` : "";
  return { ...last, data: (days ? rows : rows.slice(0, most)).map(shape), note: `${whole ? `all sizes of the complex: ${areas.asked.map((x) => `${x.area}㎡`).join(", ")}` : areasNote(Number(args.area), "area", areas)}${more}${rows.length === 0 ? "; none at KB is not none at all for a 빌라, whose trades KB seldom has: datagokr_home_deals reads the ministry's, by 동" : ""}${short.length > 0 ? `; ${short.join("; ")}` : ""}${rows.some((r) => Number(r.전세실거래금액) > 0 || Number(r.보증금액) > 0) ? "; KB does not tell a new lease (신규) from a renewed one (갱신, often at 5% more than two years before and so cheaper): naverland_trades has isRenew and what was paid before, datagokr_apt_rents contractType" : ""}` };
});

/** A month as KB takes it: 2015, 2015-03, 201503 or 2015-03-01. */
const monthOf = (v: unknown, end: boolean): string | undefined => { const d = String(v).replace(/\D/g, ""); return d.length === 4 ? `${d}${end ? "12" : "01"}` : d.length === 6 || d.length === 8 ? d.slice(0, 6) : undefined; };
const NO_PRICE_IS_0 = ["매매일반거래가", "매매상한가", "매매하한가", "전세일반거래가", "월세보증금액", "월임대최저금액", "월임대최고금액"];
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
  // 조회구분 2, a period, has every count of trades at 0 (잠실엘스, 2021-07 to 2022-06: 0, where all of it, 0, has 26 매매 and 341 전세): all is asked for and the months kept here.
  const env = await ctx.get("kbland", "/land-price/price/complex/preSaleChart", {
    params: { 단지기본일련번호: String(args.complex), 거래구분: "0", 조회구분: "0", 면적그룹여부: types === undefined ? "0" : "1", 면적일련번호: String(area), 조회시작일: `${from}01`, 조회종료일: `${to}31` },
  });
  if (!env.ok) return env;
  const body = inner(env), all = isRecord(body) && Array.isArray(body["시세"]) ? body["시세"].filter(isRecord) : [];
  const months = all.filter((r) => String(r.기준년월) >= from && String(r.기준년월) <= to && (Number(r.매매일반거래가) > 0 || Number(r.전세일반거래가) > 0));
  const each = args.each ?? (months.length > 36 ? "year" : "month");
  const kept = each === "month" ? months : months.filter((r, i) => String(months[i + 1]?.기준년월 ?? "").slice(0, 4) !== String(r.기준년월).slice(0, 4));
  // In a month without a trade KB repeats the average of the last one that had any (226400 with 거래량 0).
  const value = (r: Record<string, unknown>, k: string) => (r[k] === 0 && !k.endsWith("거래량")) || (k.endsWith("실거래평균가") && Number(r[k.replace("평균가", "거래량")]) === 0) ? null : r[k] ?? null;
  return {
    ...env, data: { columns: ["기준년월", ...HISTORY], rows: kept.map((r) => [r.기준년월, ...HISTORY.map((k) => value(r, k))]) },
    note: [
      kept.length === 0 ? "KB has no 시세 of this type in these months" : `만원; 일반거래가 is KB시세, 실거래 columns are that month's trades of ${types === undefined ? "this one type" : "the types of the same 공급 평 (kbland_trades lists them)"}, the average null in a month without any (거래량 0). ${each === "year" ? `One row for each year, its last month (기준년월), ${kept.length} of ${months.length} months: each: "month" gives every one` : `every month, ${kept.length}`}`,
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
  const villas = isRecord(groups?.VILLA) && Array.isArray(groups.VILLA.data) ? groups.VILLA.data.filter(isRecord) : [], names = villas.map((r) => String(r.HSCM_NM).replace(/\(.*$/, ""));
  const said = [...(cut.length > 0 ? [`NOT all: ${cut.join(", ")}. page: ${page + 1} gives the next, a larger size more at once`] : []),
    ...(villas.length > 0 ? [`VILLA is 빌라, 연립 and 다세대: kbland_villa({"complex": ${String(villas[0]!.COMPLEX_NO)}}) gives the price of each home${new Set(names).size < names.length ? "; several here have the same name, so tell them apart by 지번 (JUSO_ARNO) and 세대수 (THS_NUM), and say which one you took" : ""}`] : [])];
  return said.length === 0 ? env : noted(env, said.join(". "));
}

/** The complex of the very name first among those KB found. */
const byName: Around = (run, args, ctx) => numbered(async (a) => {
  const env = await run(a), body = inner(env), groups = isRecord(body) && isRecord(body.data) ? body.data : undefined, h = groups?.HSCM;
  if (isRecord(h) && Array.isArray(h.data)) h.data = veryNameFirst(h.data as unknown[], String(a.query ?? ""), (r) => (isRecord(r) ? String(r.HSCM_NM ?? "") : ""));
  return env;
}, args, ctx);
/** So many hits without the word left out may still have the one meant among them. */
const FEW = 20;
/** A search with nothing in it said ok and showed empty groups. */
const searched: Around = async (run, args, ctx) => {
  const given = await run(args), body = inner(given), groups = isRecord(body) && isRecord(body.data) ? body.data : undefined;
  const place = String(args.query ?? "").trim().replace(/\s*(?:아파트|단지|매물|시세)$/, "");
  // A 동 or 구 is not a complex: a small model took the complexes of 성수동 one by one, 24 calls.
  const env = given.ok && groups !== undefined && /[동구읍면군]$/.test(place) && isRecord(groups.JUSO) && Array.isArray(groups.JUSO.data) && groups.JUSO.data.length > 0
    ? noted(given, `for all complexes of ${place} with 시세, 전세가율 and 세대수: kbland_area_complexes({"region": "${place}"}); for 매물 there under a price: kbland_area_listings({"region": "${place}", "trade": ["전세"], "deposit_max": 50000})`) : given;
  if (!env.ok || (groups !== undefined && Object.values(groups).some((g) => isRecord(g) && Array.isArray(g.data) && g.data.length > 0))) {
    const short = withoutVillage(String(args.query ?? "")), all = moreFound(env, groups, args);
    return short === undefined ? all : noted(all, `KB writes many complexes of a 마을 without that word: kbland_search({"query": "${short}"}) has the others`);
  }
  const words = String(args.query ?? "").trim().split(/\s+/), groupsIn = (e: Envelope): Record<string, unknown> => { const b = inner(e); return isRecord(b) && isRecord(b.data) ? b.data : {}; };
  if (Number(args.page ?? 1) <= 1) {
    // 계명연립 written as one word finds nothing; KB has the building as 계명, and 연립 as its kind.
    const kind = /^(.*\S{2})\s*(?:연립주택|다세대주택|연립|다세대|빌라)$/.exec(String(args.query ?? "").trim())?.[1], query = `${kind} 연립`;
    if (kind !== undefined && query !== String(args.query).trim()) {
      const villas = await run({ ...args, query }), g = groupsIn(villas);
      if (villas.ok && isRecord(g.VILLA) && Array.isArray(g.VILLA.data) && g.VILLA.data.length > 0) return noted(moreFound(villas, g, { ...args, query }), `searched "${query}": KB has nothing under "${String(args.query)}"`);
    }
    const again = await byFewerWords(String(args.query ?? ""), async (query) => {
      const e = await run({ ...args, query }), g = groupsIn(e), h = isRecord(g.HSCM) && Number(g.HSCM.totcnt) > 0 ? g.HSCM : g.VILLA, list = isRecord(h) && Array.isArray(h.data) ? h.data.filter(isRecord) : [];
      return { env: e, total: isRecord(h) ? Number(h.totcnt) || list.length : 0, places: list.map((r) => `${String(r.HSCM_NM ?? "")} ${String(r.BUBADDR ?? "")}`) };
    });
    // Without the place it may be a brand: 99 complexes called SK뷰 are no answer to one of them.
    if (again !== undefined && again.env.ok && (again.there || again.total <= FEW)) {
      const h = groupsIn(again.env).HSCM; if (isRecord(h) && Array.isArray(h.data)) h.data = numberFirst(h.data as unknown[], again, (r) => (isRecord(r) ? String(r.HSCM_NM ?? "") : ""));
      return noted(moreFound(again.env, groupsIn(again.env), { ...args, query: again.searched }), fewerSaid(String(args.query), again));
    }
  }
  const right = Number(args.page ?? 1) <= 1 ? await mapSpelling(ctx, String(args.query ?? "")) : undefined;
  if (right !== undefined) {
    const meant = await run({ ...args, query: right }), g = groupsIn(meant);
    if (meant.ok && Object.values(g).some((x) => isRecord(x) && Array.isArray(x.data) && x.data.length > 0)) return noted(moreFound(meant, g, { ...args, query: right }), `KB has nothing under "${String(args.query)}"; searched "${right}", as Kakao Map spells the complex nearest to it: say which one you took`);
  }
  return noted(env, `KB found nothing under "${String(args.query)}". A name must be written as KB writes it: try fewer words${words.length > 1 ? ` ("${words.at(-1)!}")` : ""}, a part of the name, or the 동 (then kbland_dong_complexes with its BUBCODE lists every complex there). A complex renamed since stands under its name of today: kakao_places({query: "<the old name>"}) knows the old one and gives today's`);
};
/**
 * 후곡마을 4단지 of 일산 is 후곡(4단지금호,한양) at KB: under its own name only one of 파주 came, and 강선마을 8단지 had none.
 * So a numbered complex of a 마을 is looked for without that word too, by its number and by the place said with it.
 */
const numbered: Around = async (run, args, ctx) => {
  const m = Number(args.page ?? 1) > 1 ? null : /^(.*?\S)\s*마을\s*(\d+)\s*단지$/.exec(String(args.query ?? "").trim());
  if (m === null) return searched(run, args, ctx);
  const words = m[1]!.split(/\s+/), village = words.at(-1)!, places = words.slice(0, -1), number = m[2]!;
  const rowsOf = (e: Envelope): Array<Record<string, unknown>> => { const b = inner(e), g = isRecord(b) && isRecord(b.data) ? b.data.HSCM : undefined; return e.ok && isRecord(g) && Array.isArray(g.data) ? g.data.filter(isRecord) : []; };
  const bare = await run({ ...args, query: `${village} ${number}단지` });
  const named = (r: Record<string, unknown>): boolean => String(r.HSCM_NM ?? "").includes(village) && new RegExp(`(?:^|\\D)${number}단지`).test(String(r.HSCM_NM));
  const others = rowsOf(bare).filter((r) => named(r) && places.every((w) => String(r.BUBADDR ?? "").includes(w.replace(/(?:시|구|동)$/, ""))));
  const own = await searched(run, { ...args, query: `${m[1]!}마을 ${number}단지` }, ctx);
  if (others.length === 0) return own;
  // With a place said, what KB has elsewhere under the full name is not the one meant.
  const all = [...others, ...rowsOf(own).filter((r) => places.length === 0 && named(r) && !others.some((o) => o.COMPLEX_NO === r.COMPLEX_NO))], data = bare.data as { dataBody: { data: { data: Record<string, unknown> } } };
  const note = [`KB writes some complexes of a 마을 without that word, so "${village} ${number}단지" was searched too`, new Set(all.map((r) => String(r.BUBADDR))).size > 1 ? "these are in different places: look at BUBADDR for the one meant" : undefined].filter(Boolean).join("; ");
  return noted({ ...bare, data: { ...data, dataBody: { ...data.dataBody, data: { ...data.dataBody.data, data: { ...data.dataBody.data.data, HSCM: { totcnt: String(all.length), outcnt: String(all.length), pagenum: "1", data: all } } } } } }, note);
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
  size: { type: "integer", default: 30, max: 1500, description: "How many" },
};
/**
 * kbland_region_price: average KB시세 of regions by name. The site asks by a map box; one box around the whole country has
 * them all (16 시도, 249 시군구, 2,258 동 on 2026-12-29), so nothing at an edge is missed: 압구정동 was, with a box guessed
 * for 강남구. The averages are those of the monthly statistics for 아파트 (서울 16.4억 in both).
 */
async function regionPrice(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(REGION_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; by?: string; sort: string; size: number }, gwangju = /^광주(?:광역시|시)?$/.test(a.region.trim()), wide = gwangju ? undefined : wideCode(a.region);   // the province of that name has 전남 in it
  const region = wide !== undefined ? { code: wide, name: wide === "" ? "전국" : provinceOfKb(a.region.trim()), parts: undefined } : await regionOf(ctx, a.region, "kbland_region_price");
  if ("ok" in region) return region;
  // 세종 has no 구: by 시군구 it is one row, where a 시 shows its 동.
  const by = a.by ?? (wide === "" ? "시도" : (wide !== undefined && !wide.startsWith("36")) || gwangju ? "시군구" : "동");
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
  // 김해시 신문동 "rose" 22.34% in December 2026: its 3,764 homes of 2025 had their first KB시세, and every other complex stood still.
  const jumped = rows.filter((r) => Math.abs(r["월간매매변동률_%"] ?? 0) >= JUMP || Math.abs(r["월간전세변동률_%"] ?? 0) >= JUMP);
  const jump = jumped.length === 0 ? "" : `. ${jumped.slice(0, 6).map((r) => `${String(r.지역명)} (매매 ${r["월간매매변동률_%"] ?? "none"}%, 전세 ${r["월간전세변동률_%"] ?? "none"}%)`).join(", ")}: so much in one month is as a rule NOT homes that became dearer or cheaper but a complex that entered or left the average (a new one with its first KB시세); do not call it a rise or fall before kbland_area_complexes({"region": "${String(jumped[0]!.상위지역).split(" ").at(-1)} ${String(jumped[0]!.지역명)}", "sort": "month_change"}) shows it complex by complex`;
  return { ...env, data: { total: rows.length, rows: rows.slice(0, Math.max(1, a.size)) }, note: rows.length === 0
    ? `KB has no average for ${by} in ${region.name}: ask with by: ${by === "동" ? "\"시군구\"" : "\"동\""}, or kbland_area_complexes for its complexes`
    : `region: ${region.name}, by ${by}, ${rows.length} of them${rows.length > a.size ? `, the first ${a.size} shown (size)` : ""}; averages of KB시세 of 아파트, null where KB has none. A 동 with few complexes has an average of those few. 실거래매매건수 and 실거래전세건수 are of about the last three months (compared with the government's counts, 2026-12-29)${jump}. Past values: kbland_series` };
}
/** A change of the average of a 동 in one month, in %, that prices alone do not make. */
const JUMP = 5;
/** The lists of the 데이터허브's 실거래가랭킹 (data.kbland.kr/ranking/actual-price), found on 2026-12-31. */
const RECORD_LISTS: Readonly<Record<string, readonly [string, string, string]>> = {
  year_high: ["01", "yearNewHighPriceList", "above every trade of the year before"], all_time_high: ["02", "allNewHighPriceList", "above every trade ever"],
  year_low: ["03", "yearNewLowPriceList", "below every trade of the year before"], all_time_low: ["04", "allNewLowPriceList", "below every trade ever"], change: ["05", "upDownPriceList", "against the trade just before"],
};
const RECORD_SORT: Readonly<Record<string, string>> = { rise: "MD", fall: "MA", rise_percent: "RD", fall_percent: "RA", price: "PD", price_low: "PA" };
const RECORDS_INPUT: Record<string, InputField> = {
  kind: { type: "string", required: true, enum: Object.keys(RECORD_LISTS), words: { 신고가: "all_time_high", 역대신고가: "all_time_high", 역대최고가: "all_time_high", "1년신고가": "year_high", 신저가: "year_low", "1년신저가": "year_low", 역대신저가: "all_time_low", 상승: "change", 하락: "change", 상승하락: "change" }, description: "all_time_high 역대 신고가, year_high 1년 신고가, year_low 1년 신저가, all_time_low 역대 신저가; change: every trade against the one before it of the same size (상승 거래, 하락 거래)" },
  region: { type: "string", default: "전국", description: "전국, a province (서울), a 시, 구 or 군 (송파구, 성남시) or a 동 (잠실동)" },
  days: { type: "integer", default: 30, max: 365, description: "Trades that reached KB in the last so many days (not the day of the contract)" },
  home: { type: "string", default: "아파트", enum: ["아파트", "오피스텔", "빌라"], words: { 연립다세대: "빌라", 다세대: "빌라" }, description: "아파트, 오피스텔 or 빌라" },
  deal: { type: "string", default: "매매", enum: ["매매", "전세"], words: { sale: "매매", jeonse: "전세" }, description: "매매 or 전세" },
  sort: { type: "string", enum: Object.keys(RECORD_SORT), words: { 상승금액순: "rise", 하락금액순: "fall", 상승률순: "rise_percent", 하락률순: "fall_percent", 가격순: "price" }, description: "rise, fall: by 만원; rise_percent, fall_percent; price: the dearest first; price_low. Left out: the largest rise for highs and change, the largest fall for lows" },
  area_min: { type: "integer", description: "Exclusive ㎡, at least" },
  area_max: { type: "integer", description: "Exclusive ㎡, at most" },
  price_min: { type: "integer", description: "만원, at least" },
  price_max: { type: "integer", description: "만원, at most" },
  size: { type: "integer", default: 30, max: 500, description: "How many" },
};
/** Months of the ministry's contracts, and the most 구 of them, in which the dearest trade of a size is looked up. */
const SIZE_MONTHS = 13, SIZE_PLACES = 5;
/** Each trade as the ministry has it, with its 구: the first that fit in a dozen of its lists. */
async function asReported(ctx: ConnectorContext, trades: ReadonlyArray<{ region: string; date: string | null; won: number; floor: number }>): Promise<Array<(Deal & { code: string }) | undefined>> {
  const lists = new Map<string, Promise<Deal[] | undefined>>(), out: Array<Promise<(Deal & { code: string }) | undefined>> = [];
  for (const t of trades) {
    const words = t.region.split(" "), code = REGIONS.find((r) => r.name === words.slice(1, -1).join(" ") && t.region.startsWith(r.province))?.code ?? regionsNamed(words.slice(0, -1).join(" "))[0]?.code, key = `${code} ${t.date?.slice(0, 7)}`;
    if (code === undefined || t.date === null || (!lists.has(key) && lists.size >= 12)) { out.push(Promise.resolve(undefined)); continue; }
    if (!lists.has(key)) lists.set(key, dealsOf(ctx, "sale", code, [t.date.slice(0, 7).replace("-", "")]));
    out.push(lists.get(key)!.then((l) => { const hit = l?.find((d) => d.date === t.date && d.won === t.won && d.floor === t.floor); return hit === undefined ? undefined : { ...hit, code }; }));
  }
  return Promise.all(out);
}
/**
 * The dearest trade before each of these of the same whole ㎡ in the same complex, whatever its type, in the last 13 months. KB keeps a record for each type:
 * 동탄역푸르지오 84.64㎡ at 13억 was "2억8000 above" in 2026-12, while its 84.93㎡ had gone for 12억8500 the month before.
 */
async function dearestOfSize(ctx: ConnectorContext, deals: ReadonlyArray<(Deal & { code: string }) | undefined>): Promise<Array<Deal | undefined> | undefined> {
  const codes = [...new Set(deals.flatMap((d) => (d === undefined ? [] : [d.code])))]; if (codes.length === 0 || codes.length > SIZE_PLACES) return undefined;
  const now = new Date(ctx.now() + 9 * 3_600_000), months = Array.from({ length: SIZE_MONTHS }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7).replace("-", "")), known = new Map<string, Deal[]>();
  for (const c of codes) { const l = await dealsOf(ctx, "sale", c, months); if (l === undefined) return undefined; known.set(c, l); }
  return deals.map((d) => (d === undefined ? undefined : known.get(d.code)!.filter((x) => x.name === d.name && x.dong === d.dong && Math.floor(x.m2) === Math.floor(d.m2) && x.date < d.date && x.direct !== true).sort((x, y) => y.won - x.won)[0]));
}
async function priceRecords(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RECORDS_INPUT, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { kind: string; region: string; days: number; home: string; deal: string; sort?: string; area_min?: number; area_max?: number; price_min?: number; price_max?: number; size: number }, [kind, path, what] = RECORD_LISTS[a.kind]!;
  const gwangju = /^광주(?:광역시|시)?$/.test(a.region.trim()), wide = gwangju ? undefined : wideCode(a.region);
  const region = wide !== undefined ? { code: wide, name: wide === "" ? "전국" : provinceOfKb(a.region.trim()), parts: undefined } : asTool(await regionOf(ctx, a.region, "kbland_region_price"), "kbland_price_records"); if ("ok" in region) return region;
  const day = (back: number): string => new Date(ctx.now() + 9 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10).replace(/-/g, ""), low = a.kind.endsWith("low"), sort = a.sort ?? (low ? "fall" : a.kind === "year_high" ? "price" : "rise"), PAGE = 100;
  // In the lists of lows the site means the largest fall by what is the largest rise in the others.
  // This list knows no 성남시 of three 구 (4113), only each 구.
  const parts = region.parts ?? (region.code.length === 4 ? REGIONS.filter((r) => r.code.startsWith(region.code)).map((r) => ({ code: `${r.code}00000`, name: r.name })) : [region]);
  const all: Array<Record<string, unknown>> = []; let env: Envelope = { ok: false, cause: "bad_request", error: "nothing was asked" }, total = 0;
  for (const part of parts) for (let page = 1, got = 0; got < a.size; page++) {
    env = await ctx.get("kbland", `/land-extra/hub/v1/api/rank/${path}`, { params: {
      신고가구분: kind, 검색단지명: "", 검색지역명: "", 검색시작년월일: day(a.days), 검색종료년월일: day(0), 법정동코드: part.code.padEnd(10, "0"), 법정동레벨: "02", 건물유형구분: { 아파트: "01", 오피스텔: "02", 빌라: "03" }[a.home]!, 거래구분: a.deal === "전세" ? "02" : "01", 최소금액: String(a.price_min ?? -1), 최대금액: String(a.price_max ?? -1),
      최소전용면적: String(a.area_min ?? -1), 최대전용면적: String(a.area_max ?? -1), 페이지목록수: String(PAGE), 페이지번호: String(page), 단지기본일련번호: "", 면적일련번호: "", 정렬구분: low && /^(?:rise|fall)/.test(sort) ? RECORD_SORT[sort.startsWith("rise") ? sort.replace("rise", "fall") : sort.replace("fall", "rise")]! : RECORD_SORT[sort]!, 직전거래구분: "00",
    } }); if (!env.ok) return env;
    const b = inner(env), list = isRecord(b) && Array.isArray(b.list) ? b.list.filter(isRecord) : []; if (page === 1) total += Number(isRecord(b) ? b.size : 0) || 0;
    all.push(...list); got += list.length; if (list.length < PAGE) break;
  }
  const n = (x: unknown): number => Number(x) || 0, key: Record<string, (r: Record<string, unknown>) => number> = { rise: (r) => -n(r.변동가격), fall: (r) => n(r.변동가격), rise_percent: (r) => -n(r.변동률), fall_percent: (r) => n(r.변동률), price: (r) => -n(r.거래금액), price_low: (r) => n(r.거래금액) };
  all.sort((x, y) => key[sort]!(x) - key[sort]!(y));
  const date = (x: unknown): string | null => { const s = String(x ?? "").replace(/\D/g, ""); return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : null; };
  // KB sets highs and lows of a year against the dearest trade ever, and a record against the one it broke (its own words, and seen in the figures).
  const than = a.kind === "change" ? "직전" : a.kind === "all_time_high" ? "이전최고" : a.kind === "all_time_low" ? "이전최저" : "역대최고", shown = all.slice(0, a.size);
  const reported = a.home === "아파트" && a.deal === "매매" ? await asReported(ctx, shown.map((r) => ({ region: String(r.지역명 ?? ""), date: date(r.거래년월일), won: n(r.거래금액), floor: n(r.거래층) }))) : [], direct = reported.map((d) => (d === undefined ? undefined : d.direct === true));
  const dearest = a.kind === "all_time_high" && reported.length > 0 ? await dearestOfSize(ctx, reported) : undefined, other = shown.map((r, i) => (dearest?.[i] !== undefined && dearest[i]!.won > n(r.직전거래금액) ? dearest[i] : undefined));
  const rows = shown.map((r, i) => ({ 단지명: r.단지명, 지역명: r.지역명, "전용_㎡": Number(r.전용면적) || null, 공급평형: r.공급평형, "거래_만원": r.거래금액, 계약일: date(r.거래년월일), 층: r.거래층, ...(direct.length > 0 ? { 직거래: direct[i] ?? null } : {}), [`${than}_만원`]: r.직전거래금액, [`${than}_계약일`]: date(r.직전거래년월일), "차이_만원": r.변동가격, "차이_%": Math.round(n(r.변동률) * 10) / 10, ...(other[i] !== undefined ? { "같은면적_최고_만원": other[i]!.won, "같은면적_최고_계약일": other[i]!.date, "같은면적_차이_만원": n(r.거래금액) - other[i]!.won } : {}), 단지기본일련번호: r.단지기본일련번호 }));
  const sizes = rows.map((r) => `${String(r.단지기본일련번호)} ${String(r["전용_㎡"])}`), twice = sizes.some((s, i) => sizes.indexOf(s) !== i);
  const between = direct.filter((x) => x === true).length, marks = a.home === "아파트" && a.deal === "매매" ? await markRights(ctx, rows as Array<Record<string, unknown>>, "단지명", "지역명", parts.map((p) => (/^36/.test(p.code) || (p.code.length >= 5 && !/^\d{2}0+$/.test(p.code)) ? districtCode(p.code) : ""))) : [];
  return { ...env, params: { kind: a.kind, region: a.region, days: a.days }, data: { total, rows }, note: [
    total === 0 ? `KB has none in ${region.name}` : `${a.home} ${a.deal} in ${region.name} ${what}, by ${sort}: ${rows.length} of ${total}, prices in 만원`,
    `days are those on which KB took the trade in (${a.days} days up to today): look at 계약일, which may be months earlier`,
    { change: "직전 is the trade before of the same size, however long ago and on any floor: a rise since 2019 is no rise of this month (직전_계약일)", all_time_high: "이전최고 is the record it broke", all_time_low: "이전최저 is the record it broke; a new complex has few trades to be the lowest of", year_low: "차이 is against 역대최고, the dearest trade ever of that size, not against the trade before", year_high: "차이 is against 역대최고, the dearest trade ever of that size: 0 where the trade is that one, below 0 where it is a record of this year only" }[a.kind]!,
    ...(between > 0 ? [`직거래 true (${between} here) is a deal between the parties, as a rule within a family and far from the market price: do not take it for a fall or a rise`] : []),
    ...(other.some((x) => x !== undefined) ? [`같은면적_최고: another type of the same ㎡ in that complex had already gone for so much in the last ${SIZE_MONTHS} months (the ministry's contracts), so the rise to tell of that row is 같은면적_차이, not 차이; at 0 or below it is NO new high of that size: leave it out`] : []),
    // 한뜰마을6단지 of 세종: 11억1000 against 이전최고 8억4000, the record of its 84.74㎡; its 84.91㎡ had gone for 10억5000 in 2025.
    ...(a.kind !== "change" && total > 0 ? [`every record is of that one 주택형 (84.74㎡), not of all 84㎡ of the complex: another type of the same ㎡ may have sold for ${a.kind === "all_time_low" || a.kind === "year_low" ? "less" : "more"} before, so say it so, or look: kbland_trades({"complex": <단지기본일련번호>, "area": <전용_㎡>, "trade": "1", "from": "2006"})`] : []),
    // 삼주 of 해운대구 came with 74,500 and, a month later, 71,000 as records of 84: they are 84.44 and 84.71㎡.
    ...(twice ? ["전용_㎡ is without its decimals: two rows of one complex and size can be two types (84.44 and 84.71), each with a record of its own"] : []),
    ...(direct.includes(undefined) ? ["직거래 null: not looked up or not found at the ministry"] : []), ...marks,
    ...(rows.length < total ? [a.size < 500 ? "more: size up to 500" : "500 is the most: for the others ask for one 구 or 시 of it, or the other sort"] : []),
  ].join(". ") };
}
/** The 투자테이블 of the 데이터허브: every type of a region with its KB시세 now and how it moved, a whole province in one answer. */
const VALUE_MONTHS: Readonly<Record<string, string>> = { "1m": "1", "3m": "3", "6m": "6", "1y": "12" };
const VALUE_SORT = { rise: ["change", -1], fall: ["change", 1], jeonse_rise: ["jeonse_change", -1], jeonse_fall: ["jeonse_change", 1], jeonse_ratio: ["jeonse_ratio", -1], gap: ["gap", 1], price: ["price", -1], price_low: ["price", 1], price_per_pyeong: ["per_pyeong", -1], households: ["households", -1] } as const;
const VALUE_INPUT: Record<string, InputField> = {
  region: { type: "string", required: true, description: "전국, a province (서울), a 시, 구 or 군 (송파구, 성남시) or a 동, 읍 or 면 (잠실동, 탕정면)" },
  period: { type: "string", default: "6m", enum: Object.keys(VALUE_MONTHS), words: { "1개월": "1m", 한달: "1m", "3개월": "3m", 분기: "3m", "6개월": "6m", 반년: "6m", "12개월": "1y", "1년": "1y" }, description: "How far back the change goes" },
  sort: { type: "string", default: "rise", enum: Object.keys(VALUE_SORT), words: { 상승순: "rise", 하락순: "fall", 전세상승순: "jeonse_rise", 전세하락순: "jeonse_fall", 전세가율순: "jeonse_ratio", 갭순: "gap", 가격순: "price", 낮은가격순: "price_low", 평당가순: "price_per_pyeong", 세대수순: "households" }, description: "rise, fall: 매매 KB시세 by %; jeonse_rise, jeonse_fall: 전세; jeonse_ratio: highest 전세가율; gap: smallest 갭; price: dearest; price_low; price_per_pyeong; households" },
  price_min: { type: "integer", description: "매매 만원, at least" }, price_max: { type: "integer", description: "매매 만원, at most" },
  gap_max: { type: "integer", description: "갭 (매매 less 전세) 만원, at most" }, jeonse_ratio_min: { type: "number", description: "전세가율 %, at least" },
  area_min: { type: "number", description: "Exclusive ㎡, at least" }, area_max: { type: "number", description: "Exclusive ㎡, at most" },
  households_min: { type: "integer", description: "세대수 of the types that fit, together, at least: 300 leaves out small complexes, whose 시세 seldom moves" },
  built_within: { type: "integer", description: "Built within so many years" }, built_over: { type: "integer", description: "At least so many years old" },
  every_type: { type: "boolean", default: false, description: "true: a row for each type (평형); else the type with the most homes of each complex" },
  size: { type: "integer", default: 20, max: 1500, description: "How many" },
};
interface Valued { complex: number; name: string; region: string; area: number; pyeong: number; households: number; age: number; price: number; change: number; jeonse: number; jeonse_change: number; jeonse_ratio: number; gap: number; per_pyeong: number; fits: number }
async function valueChange(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(VALUE_INPUT, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; period: string; sort: keyof typeof VALUE_SORT; price_min?: number; price_max?: number; gap_max?: number; jeonse_ratio_min?: number; area_min?: number; area_max?: number; households_min?: number; built_within?: number; built_over?: number; every_type: boolean; size: number };
  const wide = /^광주(?:광역시|시)?$/.test(a.region.trim()) ? undefined : wideCode(a.region), region = wide !== undefined ? { code: wide, name: wide === "" ? "전국" : provinceOfKb(a.region.trim()), parts: undefined } : asTool(await regionOf(ctx, a.region, "kbland_region_price"), "kbland_complex_screener"); if ("ok" in region) return region;
  // The table takes one region at a time and knows no 성남시 of three 구, only each 구.
  const parts = region.parts ?? (region.code.length === 4 ? REGIONS.filter((r) => r.code.startsWith(region.code)).map((r) => ({ code: `${r.code}00000`, name: r.name })) : [region]);
  const n = (x: unknown): number => Number(String(x ?? "").replace(/,/g, "")) || 0, at = (o: Record<string, unknown>, k: string, f: string): number => (isRecord(o[k]) ? n((o[k] as Record<string, unknown>)[f]) : 0), won = (eok: number): number => Math.round(eok * 10_000);
  const all: Valued[] = []; let told = 0, came = 0, env: Envelope = { ok: false, cause: "bad_request", error: "nothing was asked" }, days: Record<string, unknown> = {};
  for (const part of parts) {
    // The table answers for a 읍 or 면 with none (탕정면 has 14 complexes of 300 homes) and lists them by 리 in that of the 시 or 군.
    const rural = /^\d{5}[2-9]\d{4}$/.test(part.code) ? part.code.slice(0, 8) : undefined;
    env = await ctx.get("kbland", "/land-extra/price/v1/api/invstTblAptSearch", { params: { 기간코드: VALUE_MONTHS[a.period]!, 지역리스트: rural === undefined ? part.code.padEnd(10, "0") : `${part.code.slice(0, 5)}00000` } }); if (!env.ok) return env;
    const b = inner(env); if (!isRecord(b)) continue; if (isRecord(b.날짜정보)) days = b.날짜정보;
    const got = (Array.isArray(b.데이터목록) ? b.데이터목록 : []).filter(isRecord); told += n(b.total_count); came += got.length;
    for (const r of got) {
      if (rural !== undefined && !String(r.법정동코드 ?? "").startsWith(rural)) continue;
      const i = isRecord(r.데이터정보) ? r.데이터정보 : {}, price = at(i, "I2060", "지수"); if (price === 0) continue;
      all.push({ complex: n(r.단지기본일련번호), name: String(isRecord(i.I2010) ? i.I2010.단지명 : ""), region: String(r.지역명 ?? ""), area: at(i, "I2020", "전용면적"), pyeong: at(i, "I2020", "공급면적평"), households: at(i, "I2030", "지수"), age: at(i, "I2040", "지수"), price: won(price), change: at(i, "I2060", "증감"), jeonse: won(at(i, "I2070", "지수")), jeonse_change: at(i, "I2070", "증감"), jeonse_ratio: at(i, "I2080", "지수"), gap: won(at(i, "I2090", "지수")), per_pyeong: Math.round(at(i, "I2050", "지수")), fits: 0 });
    }
  }
  const [by, way] = VALUE_SORT[a.sort], needsJeonse = a.gap_max !== undefined || a.jeonse_ratio_min !== undefined || a.sort.startsWith("jeonse") || a.sort === "gap";
  const fit = all.filter((x) => x.price >= (a.price_min ?? 0) && x.price <= (a.price_max ?? Infinity) && (!needsJeonse || x.jeonse > 0) && x.gap <= (a.gap_max ?? Infinity) && x.jeonse_ratio >= (a.jeonse_ratio_min ?? 0) && x.area >= (a.area_min ?? 0) && x.area < (a.area_max === undefined ? Infinity : Number.isInteger(a.area_max) ? a.area_max + 1 : a.area_max + 0.001) && x.age <= (a.built_within ?? Infinity) && x.age >= (a.built_over ?? 0));
  const homes = new Map<number, number>(), main = new Map<number, Valued>();
  for (const x of fit) { homes.set(x.complex, (homes.get(x.complex) ?? 0) + x.households); const m = main.get(x.complex); if (m === undefined || x.households > m.households) main.set(x.complex, x); }
  const list = (a.every_type ? fit : [...main.values()]).filter((x) => homes.get(x.complex)! >= (a.households_min ?? 0)).sort((x, y) => way * (x[by] - y[by]) || y.households - x.households), shown = list.slice(0, a.size);
  const moved = by === "change" || by === "jeonse_change" ? list.filter((x) => x[by] !== 0).length : undefined, day = (x: unknown): string => String(x ?? "").replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
  return { ...env, params: { region: a.region, period: a.period, sort: a.sort }, data: { total: list.length, from: day(days.시작년월일), to: day(days.종료년월일), rows: shown.map((x) => ({ complex: x.complex, name: x.name, region: x.region, area_m2: x.area, pyeong: x.pyeong, households: x.households, age_years: x.age, price_만원: x.price, change_percent: x.change, jeonse_만원: x.jeonse || null, jeonse_change_percent: x.jeonse > 0 ? x.jeonse_change : null, jeonse_ratio_percent: x.jeonse_ratio || null, gap_만원: x.jeonse > 0 ? x.gap : null, "per_pyeong_만원": x.per_pyeong })) }, note: [
    `아파트 of ${region.name} by ${a.sort}, KB시세 (an estimate of KB, not a trade) of ${day(days.종료년월일)} against ${day(days.시작년월일)}: ${shown.length} of ${list.length} ${a.every_type ? "types" : "complexes, each by its type with the most homes among those that fit; every_type: true has them all"}`,
    ...(came < told ? [`KB counts ${told} types there and ${came} came: ask for a smaller region to miss none`] : []),
    ...(moved !== undefined ? [`${moved} of them moved`] : []),
    "households are those of the type; complex is the number the other kbland_ tools take; real trades: kbland_trades, single trades that rose or fell: kbland_price_records",
    ...(shown.length < list.length ? ["more: size up to 1500, or narrower conditions"] : []),
  ].join(". ") };
}

const HUG_KINDS = ["아파트", "오피스텔", "연립주택", "다세대주택"] as const;
const HUG_INPUT: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "전국, 서울, 인천, 경기 or 부산, or one with a 구 or 시 of it (\"서울 강서구\")" },
  kind: { type: "string", enum: HUG_KINDS, words: { 빌라: "다세대주택", 다세대: "다세대주택", 연립: "연립주택" }, description: "Left out: every kind" },
  deposit_max: { type: "integer", description: "The deposit (보증금), at most, 만원" },
  area_min: { type: "integer", description: "Exclusive ㎡, at least" },
  area_max: { type: "integer", description: "Exclusive ㎡, at most" },
  sort: { type: "string", default: "deposit", enum: ["deposit", "deposit_high", "area"], words: { 보증금낮은순: "deposit", 보증금높은순: "deposit_high", 면적순: "area" }, description: "deposit: the lowest first; deposit_high; area: the largest first" },
  size: { type: "integer", default: 30, max: 1000, description: "How many" },
};
async function hugLeases(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(HUG_INPUT, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region: string; kind?: string; deposit_max?: number; area_min?: number; area_max?: number; sort: string; size: number }, HUG_AT = ["서울", "인천", "경기", "부산"]; let words = a.region.trim().split(/\s+/);
  // 관악구 alone, or 부천시: the one place of that name among the four; 강서구 is one of 서울 and one of 부산.
  if (!/^(?:전국|전체|)$/.test(words[0]!) && !HUG_AT.includes(words[0]!.replace(/(?:특별|광역)?[시도]$/, ""))) {
    const short = (r: { province: string }): string => r.province.replace(/(?:특별|광역)?[시도]$/, ""), at = [...new Set(regionsNamed(a.region).filter((r) => HUG_AT.includes(short(r))).map((r) => `${short(r)} ${r.name.split(" ")[0]!}`))];
    if (at.length > 1) return { ok: false, cause: "bad_request", error: `"${a.region}" is the name of ${at.length} places with 든든전세 homes: ${at.join(", ")}.`, next_steps: at.map((r) => `region: "${r}"`) };
    if (at.length === 1) words = at[0]!.split(" ");
  }
  const said = words[0]!.replace(/(?:특별|광역)?[시도]$/, ""), province = /^(?:전국|전체|)$/.test(said) ? undefined : said, gu = words.slice(1).join(" ");
  if (province !== undefined && !HUG_AT.includes(province)) return { ok: false, cause: "bad_request", error: `든든전세 homes are listed for 서울, 인천, 경기 and 부산; "${a.region}" is none of them. A 구 or 시 goes after its 시·도.`, next_steps: ['region: "서울 강서구"', 'region: "경기 부천시"'] };
  const PAGE = 500, all: Array<Record<string, unknown>> = []; let env: Envelope = { ok: false, cause: "bad_request", error: "nothing was asked" }, total = 0, from: unknown, to: unknown;
  for (let page = 1; page <= 8; page++) {
    env = await ctx.get("kbland", "/land-property-suggestion/hugRelRntHouse/getInventoryList", { method: "POST", body: { 시도명: province ?? "전체", 시군구명: gu === "" ? "전체" : gu, 물건종류: a.kind ?? HUG_KINDS.join(", "), 분양시작값: a.deposit_max !== undefined ? 0 : "", 분양종료값: a.deposit_max ?? "", 면적시작값: a.area_min ?? (a.area_max !== undefined ? 0 : ""), 면적종료값: a.area_max ?? "", 정렬기준: "1", 페이지목록수: PAGE, 페이지번호: page } }); if (!env.ok) return env;
    const b = inner(env), list = isRecord(b) && Array.isArray(b.매물목록) ? b.매물목록.filter(isRecord) : []; if (isRecord(b)) { total = Number(b.totalCount) || 0; from = b.청약접수시작일시; to = b.청약접수종료일시; }
    all.push(...list); if (list.length < PAGE || all.length >= total) break;
  }
  const n = (x: unknown): number => Number(x) || 0;
  all.sort((x, y) => (a.sort === "area" ? n(y.전용면적) - n(x.전용면적) : (a.sort === "deposit" ? 1 : -1) * (n(x.임대보증금액) - n(y.임대보증금액))));
  const rows = all.slice(0, a.size).map((r) => ({ 주소: r.주소, 건물명: r.건물명 ?? null, 유형: r.주택유형명, "전용_㎡": n(r.전용면적) || null, 층: r.층수, "보증금_만원": Math.round(n(r.임대보증금액) / 10_000), 번호: r.든든전세주택번호 }));
  return { ...env, params: { region: a.region }, data: { total, applications: { from, to }, rows }, note: [
    total === 0 ? `no 든든전세 home of this kind in ${a.region} now` : `HUG 든든전세주택 (homes the 주택도시보증공사 bought and lets for a deposit without monthly rent) in ${a.region}: ${rows.length} of ${total}, applications ${String(from)} to ${String(to)}`,
    "every one of the household must own no home; 2 years, renewable to 8, at 90% of the market's deposits or less. Notice and application at HUG with the 번호: https://www.khug.or.kr/jeonse/web/s07/s070102.jsp, who may apply: .../s070101.jsp", ...(rows.length < total ? [a.size < 1000 ? "more: size up to 1000" : "1000 is the most: for the others ask for a smaller region"] : []),
  ].join(". ") };
}
/** Months for an address that takes days; the last 12 months unasked. */
function monthsOf(args: Record<string, unknown>, ctx: ConnectorContext): { from: string; to: string } | Envelope {
  const now = new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 7).replace("-", ""), to = args.to === undefined ? now : monthOf(args.to, true);
  const from = args.from === undefined ? (to === undefined ? undefined : to.endsWith("12") ? `${to.slice(0, 4)}01` : `${Number(to.slice(0, 4)) - 1}${String(Number(to.slice(4)) + 1).padStart(2, "0")}`) : monthOf(args.from, false);
  return from === undefined || to === undefined || from > to ? { ok: false, cause: "bad_request", error: "from and to are months or years, the earlier first: from: \"2025\", to: \"2026-12\"." } : { from, to };
}
/** KB answers every month since 2006, whatever days it is asked for. */
/** 0 매물 or 0 trades of a number KB has no complex under reads as a fact about a complex. */
async function orNoComplex(ctx: ConnectorContext, complex: unknown, env: Envelope, none: boolean): Promise<Envelope> {
  if (!env.ok || !none || await allTypes(ctx, complex) !== undefined) return env;
  return { ok: false, cause: "bad_request", error: `KB knows no complex ${String(complex)}: kbland_search finds its COMPLEX_NO (단지기본일련번호). Naver's complexNumber is another number.` };
}
const volume: Around = async (run, args, ctx) => {
  const m = monthsOf(args, ctx);
  if ("ok" in m) return m;
  const env = await run({ ...args, from: `${m.from}01`, to: `${m.to}31` });
  if (!env.ok || !Array.isArray(env.data)) return env;
  if (env.data.length === 0) return orNoComplex(ctx, args.complex, env, true);
  const COUNTS = ["전체거래량", "매매거래량", "전세거래량", "월세거래량"], months = env.data.filter(isRecord).filter((r) => String(r.기준년월) >= m.from && String(r.기준년월) <= m.to);
  const sum = (rows: Array<Record<string, unknown>>) => Object.fromEntries(COUNTS.map((k) => [k, rows.reduce((n, r) => n + Number(r[k] ?? 0), 0)]));
  const rows = args.each === "year" ? [...new Set(months.map((r) => String(r.기준년월).slice(0, 4)))].map((y) => ({ 기준년: y, ...sum(months.filter((r) => String(r.기준년월).startsWith(y))) })) : months;
  const all = sum(months);
  return noted({ ...env, data: rows }, `${m.from} to ${m.to}: 매매 ${all.매매거래량}, 전세 ${all.전세거래량}, 월세 ${all.월세거래량} in all; trades are reported within 30 days, so the newest month grows`);
};
const chart: Around = async (run, args, ctx) => {
  const m = monthsOf(args, ctx);
  const day = (v: unknown, month: string): string => { const d = String(v ?? "").replace(/\D/g, ""); return d.length === 8 ? d : month; };
  if ("ok" in m) return m;
  const env = await oneType((given) => run({ ...given, from: day(args.from, `${m.from}01`), to: day(args.to, `${m.to}31`) }), args, ctx), body = inner(env);
  if (!env.ok || !isRecord(body) || !Array.isArray(body["시세"])) return env;
  const kept = body["시세"].filter((r) => isRecord(r) && String(r.기준년월) >= m.from && String(r.기준년월) <= m.to), data = env.data as { dataBody: Record<string, unknown> };
  return { ...env, data: { ...data, dataBody: { ...data.dataBody, data: { ...body, 시세: kept } } } };
};
/** The last year unasked: "what has KB published" has no dates in it. */
const published: Around = (run, args, ctx) => {
  const day = (back: number): string => new Date(ctx.now() + 9 * 3_600_000 - back * 86_400_000).toISOString().slice(0, 10);
  return run({ ...args, from: args.from ?? day(365), to: args.to ?? day(0) });
};
/** Every elementary school in the list has 배정여부 1, one with no building of the complex too (seen at 8 complexes, 2026-12-30: 중대초 of 헬리오시티, 잠신초 of 잠실엘스). The buildings (배정동) tell. */
const assigned: Around = async (run, args) => {
  const env = await run(args);
  if (!env.ok || !Array.isArray(env.data)) return env;
  const level = String(args.level ?? "03");
  if (level === "04" || level === "05") return env.data.length === 0 ? env : noted(env, `these only stand near (거리 is a straight line in m): KB marks no assignment for ${level === "04" ? "중학교, which the 교육지원청 assigns within a 학교군 or 중학구" : "고등학교"}`);
  if (level !== "03") return env;
  const rows = env.data.filter(isRecord).map((r) => ({ name: String(r.학교명), dongs: String(r.배정동 ?? "").split(",").map((d) => d.trim()).filter(Boolean) })), named = rows.filter((r) => r.dongs.length > 0), none = rows.filter((r) => r.dongs.length === 0);
  if (rows.length === 0) return env;
  if (named.length === 0) return noted(env, "KB names no 동 of the complex for any of these, and 배정여부 1 stands on every row, so none is shown to be the assigned one: https://schoolzone.emac.kr tells by address");
  const shared = [...new Set(named.flatMap((r) => r.dongs))].filter((d) => named.filter((r) => r.dongs.includes(d)).length > 1);
  return noted(env, `the assigned school goes by 배정동, not by 배정여부 (1 on every row): ${named.map((r) => `${r.name} ${r.dongs.length} 동`).join(", ")}${none.length > 0 ? `; ${none.map((r) => r.name).join(", ")}: KB names no 동, so do not call it assigned` : ""}${shared.length > 0 ? `; ${shared.length} 동 stand under more than one school (${shared.slice(0, 5).join(", ")}${shared.length > 5 ? ", ..." : ""}), and KB does not say which it is: naverland_around, with Naver's complexNumber (naverland_search), names one school and its buildings` : ""}. The 교육지원청 decides: https://schoolzone.emac.kr by address`);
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
    price: mainSize(oneType), price_history: mainSize(history), asking_chart: mainSize(chart), volume, dong_complexes: dongByName, files: published, schools: assigned, search: byName, map: zoomed,
    trades: everyArea((r) => `${String(r.계약년월 ?? "")}${String(r.계약일 ?? "").padStart(2, "0")}`, plainTrade),
    trades_detail: everyArea((r) => String(r.계약년월일 ?? ""), (r) => r),
  },
  tools: {
    types: {
      description: "The complex's 주택형: sizes (each size people say, such as 전용 84㎡, with its 면적일련번호 as area) and types with the current KB시세 of each (면적일련번호, 공급/전용면적, 매매/전세 일반·상한·하한가 in 만원, 매물 건수). The way to compare the 시세 of 84 in several complexes: one call for each, in a batch (KB takes 20 requests a minute).",
      input: { complex: { type: "integer", required: true, description: "단지기본일련번호 (from kbland_search)" } },
      async handler(args, ctx) {
        const v = validateInput({ complex: { type: "integer", required: true } }, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const env = await ctx.get("kbland", "/land-complex/complex/mpriByType", { params: { 단지기본일련번호: String(v.value.complex) } });
        const body = isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
        if (!env.ok || !Array.isArray(body)) return env;
        // KB writes 0 where it has no 시세 (all 13 types of 위례자이더시티, sold at 15억): no price is null here.
        const rows = body.filter(isRecord).map((r) => ({ ...r, ...Object.fromEntries(NO_PRICE_IS_0.filter((k) => Number(r[k]) === 0).map((k) => [k, null])) }) as Record<string, unknown>), without = rows.filter((r) => r.매매일반거래가 === null).length;
        const spoken = bySpokenSize(typesOf(rows), "area"), none = without === 0 ? "" : `${without === rows.length ? "KB has no 매매 시세 for any type here" : `null: KB has no 매매 시세 for ${without} of the ${rows.length} types`}, as for new, small or public homes: what it goes for is in kbland_trades and naverland_trades (sales) and in the 매물`;
        return { ...env, data: { ...(spoken ? { sizes: spoken.sizes } : {}), types: rows }, ...(spoken || none ? { note: [none, spoken?.note].filter(Boolean).join(". ") } : {}) };
      },
    },
    listings: {
      description: "매물 (listings) of a complex as kbland.kr shows them to a signed-in user, one page as {page, pages, rows}. "
        + "Sent from the user's own kbland.kr tab in Chrome (their KB sign-in). Signed out, Sonbal signs in with the user's Naver sign-in in Chrome and sends again; when that needs the user it answers needs_user, they sign in there and you call again. "
        + "Cheapest first with sort: \"priceA\". Row fields: 매물일련번호, 매물거래구분명 (매매/전세/월세), 매매가 / 전세가 / 월세보증금·월세가 (만원), 해당층구분·해당층수, 건물동명, 전용면적·공급면적 (㎡), "
        + "방수·욕실수, 등록년월일·확인년월일, 특징광고내용, 중개업소명·중개업소주소·대표자명·전화, 매물유입구분명. For 매물 of a whole 동 or 구 under a price, kbland_area_listings.",
      input: LISTINGS_INPUT, names: { kind: "trade", pyeong: "area" },
      effect: "read",
      handler: async (args, ctx) => {
        const env = await listings(args, ctx), d = isRecord(env.data) ? env.data : {};
        return orNoComplex(ctx, args.complex, env, Array.isArray(d.rows) && d.rows.length === 0 && Number(args.page ?? 1) === 1);
      },
    },
    area_listings: {
      description: "매물 of a 동, 읍, 면, 구 or 군 under conditions, of any kind (아파트, 오피스텔, 빌라, 단독, 상가, 토지, ...), as {total, page, pages, rows}: \"역삼동 오피스텔 월세 보증금 1천에 100 이하\" is one call, {region: \"역삼동\", kinds: [\"오피스텔\"], trade: [\"월세\"], deposit_max: 1000, rent_max: 100, sort: \"priceA\"}. "
        + "What KB has no condition for is chosen from the rows with where and size 1000, page by page, not from a saved file: \"평당 100만원 이하 도로 붙은 토지\" is {region, kinds: [\"토지\"], size: 1000, where: {\"최저평당단가\": \"<=100\", \"특징광고내용\": \"~도로\"}}; pets are where: {\"특징광고내용\": [\"~반려\", \"~애견\", \"~애완\"]}. "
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
      description: "(A whole 시·도, or several 시 or 구: kbland_complex_screener, one call.) The complexes (단지) of one 동, 구 or 시 with 세대수, 준공, KB시세, 평당가, 전세가율 and 갭, by size, age, price, 평당가 or 갭 (\"범어동 단지별 평당가 순위\": sort: \"price_per_pyeong\"): \"강동구 신축 대단지\" is one call, {region: \"강동구\", built_within: 10, households_min: 500}; \"목동 재건축 단지\" is {region: \"양천구\", rebuilding: true}; \"구리역 근처 갭 2억 이하\" is {near: \"구리역\", gap_max: 20000}; \"수지구 초등학교 옆 천 세대\" is {region: \"수지구\", school_max: 200, households_min: 1000}. \"부천 중동 구축 중 주차 넉넉한 단지\" is {region: \"부천시 중동\", built_over: 20, parking_min: 1.2}. For 매물, kbland_area_listings.",
      input: COMPLEXES_INPUT,
      effect: "read",
      handler: areaComplexes,
    },
    villa: {
      description: "KB시세 of a 빌라, 연립 or 다세대, home by home (201호, 202호, ...) with 전용면적 and KB's 신뢰등급; with home: \"201\" its price month by month. For \"우리 빌라 시세\", \"이 빌라 전세 안전한지\" (전세 against the price).",
      input: VILLA_INPUT,
      effect: "read",
      handler: villa,
    },
    hug_leases: { description: "HUG 든든전세주택: the homes now offered in 서울, 인천, 경기 and 부산 with address, size, floor and deposit, by 구, kind and deposit (전세사기 걱정 없는 공공 전세).", input: HUG_INPUT, effect: "read", handler: hugLeases },
    complex_screener: {
      description: "아파트 complexes by how much their KB시세 rose or fell in 1, 3, 6 or 12 months, 매매 or 전세, over the whole country, a province, 구 or 동 in one call, with conditions on price, 갭, 전세가율, size, age and 세대수 (\"서울에서 6개월 동안 제일 많이 오른 대단지\": {region: \"서울\", period: \"6m\", households_min: 1000}; \"경기도 갭 1억 이하 전세가율 80%\": {region: \"경기\", gap_max: 10000, jeonse_ratio_min: 80, sort: \"jeonse_ratio\"}).",
      input: VALUE_INPUT,
      effect: "read",
      handler: valueChange,
    },
    price_records: {
      description: "신고가, 신저가, 상승 거래, 하락 거래 of the whole country, a province, 구 or 동: the trades that broke the record (ever or of one year), or rose or fell most against the trade before, for 아파트, 오피스텔 and 빌라: \"이번 달 서울 신고가\", \"송파구 하락 거래\", \"전국에서 가장 많이 오른 거래\".",
      input: RECORDS_INPUT, effect: "read", handler: priceRecords,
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
        if (excel.ok || a.source === "excel" || excel.cause === "bad_request" || v.value.rank !== undefined) return excel;
        const json = await fromJson(ctx, a);
        if (!json.ok) return excel;
        return { ...json, note: `${String(json.note)}; the xlsx failed (${String(excel.error)}), so this came from the JSON` };
      },
    },
  },
};
