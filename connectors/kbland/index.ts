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

const INPUT: Record<string, InputField> = {
  cycle: { type: "string", default: "weekly", enum: ["weekly", "monthly"], description: "weekly: 주간 아파트 시계열; monthly: 월간 주택 (or officetel) 시계열" },
  kind: { type: "string", default: "housing", enum: ["housing", "officetel"], description: "monthly only: housing (월간 주택 시계열) or officetel (월간 오피스텔 시계열)" },
  sheet: { type: "string", default: "매매지수", description: "Part of the sheet name, e.g. weekly 매매지수, 전세지수, 매수우위, 매매증감; monthly 매매APT, 전세APT, 매매종합, PIR, 매수우위, 평균매매, 중위매매, 전월세전환율, 아파트매매전세비 (전세가율: jeonse in percent of the price); officetel 매매가격지수, 임대수익률. A wrong name lists the sheets." },
  columns: { type: "string", default: "전국", description: "Comma-separated parts of column labels, e.g. 전국,서울,강남구 or 서울 / 매수우위지수. Each picks every column whose label contains it (labels join the header rows with /)." },
  from: { type: "string", description: "First date, YYYY-MM-DD (weekly) or YYYY-MM (monthly)" },
  to: { type: "string", description: "Last date" },
  source: { type: "string", default: "auto", enum: ["auto", "excel", "json"], description: "auto: the xlsx, and the 데이터허브 JSON only when the xlsx fails (weekly 매매지수/전세지수); excel or json: that one only" },
};

const LISTINGS_INPUT: Record<string, InputField> = {
  complex: { type: "integer", required: true, description: "단지기본일련번호 (from kbland_search)" },
  kind: { type: "string", default: "1", enum: ["1", "2", "3"], description: "매물거래구분: 1 매매, 2 전세, 3 월세" },
  area: { type: "integer", description: "A size people say, its exclusive area (84 = 전용 84㎡), or a 면적일련번호 (from kbland_types); omitted: every 주택형" },
  page: { type: "integer", default: 1, description: "페이지번호, from 1" },
  size: { type: "integer", default: 20, description: "페이지목록수, 1 to 50" },
};
const LISTINGS_MAX = 50;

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
  if (cols.length > MAX_COLUMNS) notes.push(`${cols.length} columns matched; the first ${MAX_COLUMNS} are shown: name them more narrowly`);
  return {
    ok: true, source: "KB부동산 (xlsx)", connector: "kbland", file: f.원본파일명, sheet: sheet.name, title,
    frequency: cycle === "weekly" ? "weekly" : "monthly", unit: "as the sheet states (title)",
    data: { columns: ["date", ...(multi ? ["row"] : []), ...picked.map((k) => labs[k]!)], rows },
    note: notes.join("; "),
  } as Envelope;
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

/** kbland_listings: one page of the complex's 매물 as {page, pages, rows}. */
async function listings(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(LISTINGS_INPUT, args);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { complex: number; kind: string; area?: number; page: number; size: number };
  if (a.size < 1 || a.size > LISTINGS_MAX) return { ok: false, cause: "bad_request", error: `size is 1 to ${LISTINGS_MAX} (got ${a.size}); nothing was sent.` };
  if (a.page < 1) return { ok: false, cause: "bad_request", error: `page starts at 1 (got ${a.page}); nothing was sent.` };
  const types = a.area === undefined ? undefined : await sizeOf(ctx, a.complex, a.area);
  if (types !== undefined && !Array.isArray(types)) return types;
  const said = types === undefined ? {} : { note: sizeNote(a.area!, "area", types.slice(0, 1), types) };
  if (types !== undefined) a.area = Number(types[0]!.id);
  const env = await ctx.get("kbland", "/land-property/propList/main", {
    method: "POST", site: true,
    body: {
      단지기본일련번호: a.complex, 매물종별구분: "01", 매물거래구분: a.kind, 면적일련번호: a.area !== undefined ? String(a.area) : "",
      페이지번호: a.page, 페이지목록수: a.size, 정렬타입: "date", 중복타입: "01",
    },
  });
  if (!env.ok) return env;
  const data = isRecord(env.data) && isRecord(env.data.dataBody) && isRecord(env.data.dataBody.data) ? env.data.dataBody.data : undefined;
  if (data === undefined || !Array.isArray(data.propertyList)) {
    return { ...env, ok: false, cause: "upstream_error", error: "KB부동산 answered without dataBody.data.propertyList (the site may have changed its answer)." };
  }
  return { ...env, ...said, data: { page: data["페이지번호"] ?? a.page, pages: data["페이지개수"] ?? null, rows: data.propertyList } };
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
/** The newest trades of a size, by their date: of each exact area once. */
const everyArea = (dateOf: (r: Record<string, unknown>) => string): Around => async (run, args, ctx) => {
  const types = await sizeOf(ctx, args.complex, args.area);
  if (types === undefined) return run(args);
  if (!Array.isArray(types)) return types;
  if (Number(args.page ?? 1) > 1) return { ok: false, cause: "bad_request", error: `page goes with one type: give area as one of ${exactAreas(types).asked.map((t) => String(t.ask.id)).join(", ")}, or a larger size for more rows of all of them.` };
  const areas = exactAreas(types), rows: Array<Record<string, unknown>> = [];
  let last: Envelope | undefined;
  for (const t of areas.asked) {
    const env = await run({ ...args, area: Number(t.ask.id) });
    if (!env.ok || !Array.isArray(env.data)) return env;
    last = env;
    rows.push(...env.data.filter(isRecord).map((r) => ({ 전용면적: t.area, ...r })));
  }
  rows.sort((x, y) => dateOf(y).localeCompare(dateOf(x)));
  const most = Number(args.size) || 50, more = rows.length > most ? `; the newest ${most} of the ${rows.length} read: a larger size gives more` : "";
  return { ...last!, data: rows.slice(0, most), note: `${areasNote(Number(args.area), "area", areas)}${more}` };
};

/** The provinces as KB spells them: it answers "부산광역시" with "No Data". Gwangju and Jeonnam are one since 2026-07-01. */
const PROVINCES = ["서울특별시", "부산시", "대구시", "인천시", "대전시", "울산시", "세종특별자치시", "경기도", "강원특별자치도", "충청북도", "충청남도", "전북특별자치도", "전남광주통합특별시", "경상북도", "경상남도", "제주특별자치도"];
const OTHER_NAMES: Readonly<Record<string, string>> = { 광주: "전남광주통합특별시", 전남: "전남광주통합특별시", 전라남: "전남광주통합특별시", 전라북: "전북특별자치도", 충북: "충청북도", 충남: "충청남도", 경북: "경상북도", 경남: "경상남도" };
const bareName = (s: string): string => s.trim().replace(/(?:특별자치|광역|특별|통합특별)?(?:시|도)$/, "");
export const provinceOfKb = (s: string): string => PROVINCES.find((p) => p === s.trim() || bareName(p) === bareName(s)) ?? OTHER_NAMES[bareName(s)] ?? s;

export const kbland: ConnectorModule = {
  around: {
    regions: (run, args) => run(typeof args.sido === "string" ? { ...args, sido: provinceOfKb(args.sido) } : args),
    price: oneType, price_history: oneType, asking_chart: oneType,
    trades: everyArea((r) => `${String(r.계약년월 ?? "")}${String(r.계약일 ?? "").padStart(2, "0")}`),
    asking: everyArea((r) => String(r.계약년월일 ?? "")),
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
        + "Row fields: 매물일련번호, 매물거래구분명 (매매/전세/월세), 매매가 / 전세가 / 월세보증금·월세가 (만원), 해당층구분·해당층수, 건물동명, 전용면적·공급면적 (㎡), "
        + "방수·욕실수, 등록년월일·확인년월일, 특징광고내용, 중개업소명·중개업소주소·대표자명·전화, 매물유입구분명. Newest first (정렬타입 date), duplicates merged (중복타입 01).",
      input: LISTINGS_INPUT,
      effect: "read",
      handler: listings,
    },
    series: {
      description: "A KB부동산 time series in full from the newest published xlsx (주간 아파트, 월간 주택, 월간 오피스텔 시계열): one sheet, the columns asked for, as {columns: [date, ...], rows}. Weekly back to 2008, monthly back to 1986 (sheet by sheet). The file is downloaded once and kept until a newer one is listed. A wrong sheet or column name lists the choices.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = v.value;
        if (a.source === "json") return fromJson(ctx, a);
        let excel: Envelope;
        try { excel = await fromExcel(ctx, a); } catch (e) { excel = { ok: false, cause: "upstream_error", error: `the xlsx could not be read: ${(e as Error).message}` }; }
        if (excel.ok || a.source === "excel" || excel.cause === "bad_request") return excel;
        const json = await fromJson(ctx, a);
        if (!json.ok) return excel;
        return { ...json, note: `${String(json.note)}; the xlsx failed (${String(excel.error)}), so this came from the JSON` };
      },
    },
  },
};
