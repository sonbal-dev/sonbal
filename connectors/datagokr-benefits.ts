// datagokr_benefits: government benefits by who one is (design 2026-12-26-benefits). The provider can only search names and
// dates, so its two lists are read whole, joined by 서비스ID and kept for a day; the choice is made here.
import type { ConnectorContext } from "../src/connectors/api.js";
import { validateInput } from "../src/connectors/input.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined);
const PER_PAGE = 1000, MOST_PAGES = 40, AT_ONCE = 4, KEEP_MS = 24 * 36e5;

/** What people call themselves, and the condition column that says so. */
export const WHO: Record<string, string> = {
  남성: "JA0101", 여성: "JA0102", 예비부모: "JA0301", 난임: "JA0301", 임산부: "JA0302", 출산: "JA0303", 입양: "JA0303", 농업인: "JA0313", 어업인: "JA0314", 축산업인: "JA0315", 임업인: "JA0316",
  초등학생: "JA0317", 중학생: "JA0318", 고등학생: "JA0319", 대학생: "JA0320", 대학원생: "JA0320", 직장인: "JA0326", 근로자: "JA0326", 구직자: "JA0327", 실업자: "JA0327", 장애인: "JA0328", 국가보훈대상자: "JA0329", 환자: "JA0330",
  다문화가족: "JA0401", 북한이탈주민: "JA0402", 한부모: "JA0403", 조손가정: "JA0403", "1인가구": "JA0404", 다자녀: "JA0411", 무주택: "JA0412", 신규전입: "JA0413", 예비창업자: "JA1101", 소상공인: "JA1102", 자영업자: "JA1102", 폐업예정자: "JA1103",
};
const INCOME: Record<string, string> = { "0-50": "JA0201", "51-75": "JA0202", "76-100": "JA0203", "101-200": "JA0204", "200+": "JA0205" };
/** Columns that name a kind of person; one that names none is for everybody its other words allow. */
const PEOPLE = [...new Set(Object.values(WHO))].filter((c) => c !== "JA0101" && c !== "JA0102");

/** 해당사항없음: the office marked it as open to everybody, whatever else it ticked. */
const EVERYBODY = "JA0322", SELF_EMPLOYED = ["JA1101", "JA1102", "JA1103"];
const SHORT: Record<string, string> = { 충북: "충청북도", 충남: "충청남도", 경북: "경상북도", 경남: "경상남도" };
/** A district's own benefits for its people, and its province's; a province alone gives the province's own, not every district's. */
export function servesRegion(office: string, region: string): boolean {
  const asked = region.split(/\s+/).filter(Boolean).map((w) => SHORT[w] ?? w), [province = "", ...rest] = office.split(/\s+/), district = rest.join(" ");
  if (district === "") return asked.some((w) => province.includes(w));
  return asked.every((w) => office.includes(w)) && asked.some((w) => district.includes(w));
}

const INPUT: Record<string, InputField> = {
  age: { type: "integer", description: "Age in years (만 나이)" },
  who: { type: "array", items: { type: "string" }, default: [], description: `What the person is, any of: ${Object.keys(WHO).join(", ")}` },
  income: { type: "string", enum: Object.keys(INCOME), description: "Household income as % of the median (기준 중위소득). Left out: every level" },
  words: { type: "string", description: "Words the benefit must have in its name or text: 월세, 전세, 취업, 의료비" },
  region: { type: "string", description: "A province, city or district (서울 강서구, 수원시, 경기): its own benefits are listed beside the national ones. Left out: national ones only" },
  limit: { type: "integer", default: 20, description: "How many to list, 1 to 100" },
};
const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error: `${error}; nothing was looked up.` });
/** Whole: who gets a benefit, and its exception ("단, …"), often stand at the end; cut at 300 characters, one in ten had lost it. */
const text = (v: unknown): string => String(v ?? "").replace(/\s+/g, " ").trim();

interface Both { at: number; list: Obj[]; conditions: Map<string, Obj>; env: Envelope }
/** The two lists as last read; one daemon has one key for them. */
let whole: Both | undefined;
export const forgetBenefits = (): void => { whole = undefined; };

async function every(ctx: ConnectorContext, path: string): Promise<{ rows: Obj[]; env: Envelope } | Envelope> {
  const ask = (page: number): Promise<Envelope> => ctx.get("datagokr", `/api/gov24/v3/${path}`, { params: { page: String(page), perPage: String(PER_PAGE) } });
  const first = await ask(1);
  if (!first.ok) return first;
  const rowsOf = (e: Envelope): Obj[] => { const d = obj(e.data)?.data; return Array.isArray(d) ? d.filter((r): r is Obj => obj(r) !== undefined) : []; };
  const rows = rowsOf(first), total = Number(obj(first.data)?.totalCount ?? rows.length), size = rows.length;
  const pages = size === 0 ? 1 : Math.ceil(total / size);
  if (pages > MOST_PAGES) return { ok: false, cause: "upstream_error", error: `data.go.kr gives ${size} of ${total} benefits a page, too few to read the whole list.` };
  for (let p = 2; p <= pages; p += AT_ONCE) {
    const got = await Promise.all(Array.from({ length: Math.min(AT_ONCE, pages - p + 1) }, (_, i) => ask(p + i)));
    const failed = got.find((e) => !e.ok);
    if (failed !== undefined) return failed;
    rows.push(...got.flatMap(rowsOf));
  }
  return { rows, env: first };
}

export async function benefits(raw: Obj, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, raw);
  if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { age?: number; who: string[]; income?: string; words?: string; region?: string; limit: number };
  const unknown = a.who.filter((w) => WHO[w.replace(/\s/g, "")] === undefined);
  if (unknown.length > 0) return bad(`who has "${unknown.join(", ")}"; it takes: ${Object.keys(WHO).join(", ")}`);
  if (whole === undefined || ctx.now() - whole.at > KEEP_MS || ctx.now() < whole.at) {
    const [list, conditions] = [await every(ctx, "serviceList"), await every(ctx, "supportConditions")];
    if (!("rows" in list)) return list as Envelope;
    if (!("rows" in conditions)) return conditions as Envelope;
    const c = conditions as { rows: Obj[] }, l = list as { rows: Obj[]; env: Envelope };
    whole = { at: ctx.now(), list: l.rows, conditions: new Map(c.rows.map((r) => [String(r.서비스ID), r])), env: l.env };
  }
  const { list, conditions, env } = whole;
  const mine = a.who.map((w) => WHO[w.replace(/\s/g, "")]!), yes = (c: Obj, k: string): boolean => c[k] === "Y";
  const words = (a.words ?? "").split(/\s+/).filter(Boolean), region = a.region?.trim() ?? "";
  let unmarked = 0;
  const fits = list.filter((s) => {
    const local = /지방|시군구|시도|교육청/.test(String(s.소관기관유형 ?? "")), office = String(s.소관기관명 ?? "");
    if (local && (region === "" || !servesRegion(office, region))) return false;
    const forWhom = String(s.사용자구분 ?? "");
    if (forWhom !== "" && !/개인|가구/.test(forWhom) && !(/소상공인/.test(forWhom) && mine.some((k) => SELF_EMPLOYED.includes(k)))) return false;
    if (words.length > 0) { const all = ["서비스명", "서비스목적요약", "지원대상", "지원내용", "서비스분야"].map((k) => String(s[k] ?? "")).join(" "); if (!words.every((w) => all.includes(w))) return false; }
    const c = conditions.get(String(s.서비스ID));
    if (c === undefined) { unmarked++; return words.length > 0; }
    const from = Number(c.JA0110 ?? 0), to = Number(c.JA0111 ?? 0);
    if (a.age !== undefined && ((from > 0 && a.age < from) || (to > 0 && a.age > to))) return false;
    for (const [me, other] of [["JA0101", "JA0102"], ["JA0102", "JA0101"]] as const) if (mine.includes(me) && yes(c, other) && !yes(c, me)) return false;
    if (a.income !== undefined && Object.values(INCOME).some((k) => yes(c, k)) && !yes(c, INCOME[a.income]!)) return false;
    const asked = PEOPLE.filter((k) => yes(c, k));
    return asked.length === 0 || yes(c, EVERYBODY) || asked.some((k) => mine.includes(k));
  });
  const special = (s: Obj): number => { const c = conditions.get(String(s.서비스ID)); return c !== undefined && !yes(c, EVERYBODY) && mine.some((k) => PEOPLE.includes(k) && yes(c, k)) ? 1 : 0; };
  fits.sort((x, y) => special(y) - special(x) || Number(y.조회수 ?? 0) - Number(x.조회수 ?? 0));
  const same = new Set(region === "" ? [] : fits.map((s) => String(s.소관기관명 ?? "").split(/\s+/)).filter((p) => p.length > 1).map((p) => p[0]));
  const { data: _d, ...rest } = env;
  return {
    ...rest, params: { ...(a.age !== undefined ? { age: a.age } : {}), who: a.who, ...(a.income ? { income: a.income } : {}), ...(a.words ? { words: a.words } : {}), ...(region ? { region } : {}) },
    data: { fit: fits.length, of: list.length, list: fits.slice(0, Math.min(100, Math.max(1, a.limit))).map((s) => ({
      name: text(s.서비스명), what: text(s.서비스목적요약), who: text(s.지원대상), gives: text(s.지원내용), apply_by: text(s.신청기한), office: text(s.소관기관명), url: text(s.상세조회URL), id: text(s.서비스ID) })) },
    note: [`Possible benefits, chosen by the conditions the offices marked: whether one is really paid depends on the text of who, so tell the user to check it on the url`,
      ...(region === "" ? ["national ones only; region adds a city's or district's own"] : []), ...(same.size > 1 ? [`"${region}" is in ${[...same].join(" and ")}: ask which, and give both words (서울 강서구)`] : []), ...(a.age === undefined ? ["give age to narrow it"] : []),
      ...(unmarked > 0 ? [`${unmarked} benefits have no marked conditions${words.length > 0 ? "" : " and are left out; words finds them"}`] : [])].join(". "),
  };
}
export const BENEFITS_INPUT = INPUT;
