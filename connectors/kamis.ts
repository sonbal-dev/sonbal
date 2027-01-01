// kamis_prices: what food costs in shops, from the site's pages of one day's average prices. One page has every vegetable,
// fruit and grain, another every fish; meat and eggs have a page a cut. No survey on weekends: the page then names the last day.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { bad, tool } from "../src/connectors/helpers.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";

const INPUT: Record<string, InputField> = {
  item: { type: "string", description: "What to buy, in Korean, one or more names with commas: 배추, 사과, 삼겹살, 계란, 고등어. Left out: every vegetable, fruit, grain and fish (not meat)." },
  date: { type: "string", description: "Survey day, 2026-12-24. Left out: the last one." },
};
interface Price { item: string; kind: string; unit: string; grade: string; won: number | null; day_before: number | null; week_ago: number | null; two_weeks_ago: number | null; year_ago: number | null; usual_year: number | null }
const PRODUCE = "/customer/price/agricultureRetail/catalogue.do", FISH = "/customer/price/fisheriesRetail/catalogue.do", MEAT = "/customer/price/livestockRetail/period.do";
/** The site's codes of meat and eggs, by the words people use. */
const CUTS: { words: RegExp; item: string; kind: string }[] = [
  { words: /삼겹살|돼지|고기/, item: "4304", kind: "27" }, { words: /목살|목심|돼지|고기/, item: "4304", kind: "68" },
  { words: /등심|소고기|쇠고기|한우|고기/, item: "4301", kind: "22" }, { words: /안심|소고기|쇠고기|한우|고기/, item: "4301", kind: "21" },
  { words: /^닭|통닭|생닭|고기/, item: "9901", kind: "99" }, { words: /계란|달걀/, item: "9903", kind: "23" },
];
/** Names people use for what the site lists under another. */
const ALIAS: Record<string, string> = { 대파: "파", 쪽파: "파", 귤: "감귤", 김장배추: "배추", 청양고추: "풋고추", 방울토마토: "방울토마토", 물오징어: "오징어" };

const plain = (s: string): string => s.replace(/<button[\s\S]*?<\/button>|<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
const tight = (s: string): string => s.replace(/[\s()·]/g, "");
const won = (s: string | undefined): number | null => { const m = /\d[\d,]*/.exec(s ?? ""); return m === null ? null : Number(m[0].replace(/,/g, "")); };

/** The rows of a price table, a cell that spans rows repeated in each. */
export function tableRows(table: string): string[][] {
  const open = new Map<number, { text: string; left: number }>();
  return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((tr) => {
    const out: string[] = [];
    const fill = (): void => { for (let s = open.get(out.length); s !== undefined && s.left > 0; s = open.get(out.length)) { s.left--; out.push(s.text); } };
    for (const c of tr[1]!.matchAll(/<t[hd]([^>]*)>([\s\S]*?)<\/t[hd]>/g)) {
      fill();
      const text = plain(c[2]!), rows = Number(/rowspan="(\d+)"/.exec(c[1]!)?.[1] ?? 1), cols = Number(/colspan="(\d+)"/.exec(c[1]!)?.[1] ?? 1);
      for (let i = 0; i < cols; i++) { if (rows > 1) open.set(out.length, { text, left: rows - 1 }); out.push(text); }
    }
    fill();
    return out;
  });
}
const TABLE = /<table[^>]*id="itemTable_\d+"[\s\S]*?<\/table>/g;

export interface Cut { item: string; kind: string; grade: string; unit: string; days: string[]; average: (number | null)[] }
/** The tables of a meat page, one a grade, each under its own name: "축산물 / 소 / 등심, 등급 : 1+등급 , 단위 : 100g". */
export function cutsOf(html: string): Cut[] {
  let from = 0;
  return [...html.matchAll(TABLE)].flatMap((t) => {
    const before = html.slice(from, t.index).replace(/&nbsp;/g, " ");
    from = t.index + t[0].length;
    const name = [...before.matchAll(/축산물\s*\/\s*([^/<]+?)\s*\/\s*([^,<]+?)\s*,\s*등급\s*:\s*([^,<]+?)\s*,\s*단위\s*:\s*([^\s<]+)/g)].at(-1), rows = tableRows(t[0]), avg = rows.find((r) => r[0] === "평균");
    return name === undefined || avg === undefined ? [] : [{ item: name[1]!, kind: name[2]!, grade: name[3]!, unit: name[4]!, days: (rows[0] ?? []).slice(1), average: avg.slice(1).map(won) }];
  });
}

const dash = (d: string): string => d.replace(/^(\d{4})\D?(\d{2})\D?(\d{2}).*$/, "$1-$2-$3");
const lastSurvey = (html: string): string | undefined => { const m = /최근 조사일은\s*(?:<[^>]*>\s*)*(\d{4}[.-]\d{2}[.-]\d{2})/.exec(html); return m === null ? undefined : dash(m[1]!); };

/**
 * The page leaves out the column of a day without a survey, and counted by place the prices of two weeks ago stood as "a day before" and those of
 * last year as "a week ago" on 2027-01-01 (apples 38% cheaper in a week). So each price is taken by its column's title.
 */
const COLUMNS = [/^당일/, /^1일\s*전/, /^1주일\s*전/, /^2주일\s*전/, /^1년\s*전/, /평년/];
function byTitle(table: string): { rows: string[][]; head?: string[] } {
  const rows = tableRows(table), head = rows.find((r) => r.some((c) => /평년/.test(c)) && r.some((c) => /일\s*전/.test(c)));
  if (head === undefined) return { rows: [] };
  const lead = head.findIndex((c) => COLUMNS.some((x) => x.test(c))), at = COLUMNS.map((x) => head.findIndex((c) => x.test(c)));
  return { head, rows: rows.filter((r) => r !== head && r.length >= head.length).map((r) => [...r.slice(0, lead), ...at.map((i) => (i < 0 ? "" : r[i]!))]) };
}
/** The day before of a page that has no column of its own day: the last survey ("1일전 (12/31)" on 2027-01-01 is 2026-12-31). */
function dayBefore(head: string[] | undefined, day: string): string | undefined {
  if (head === undefined || head.some((c) => COLUMNS[0]!.test(c))) return undefined;
  const m = head.map((c) => /^1일\s*전\s*\((\d\d)\/(\d\d)\)/.exec(c)).find((x) => x !== null); if (m == null) return undefined;
  const year = Number(day.slice(0, 4)), at = `${m[1]}-${m[2]}`;
  return `${at > day.slice(5) ? year - 1 : year}-${at}`;
}

/** One page of a day's prices; asked again for the last survey day when that day has none. */
async function dayPage(ctx: ConnectorContext, path: string, day: string, exact: boolean): Promise<{ env: Envelope; rows: string[][]; day: string; last?: string }> {
  const ask = (regday: string): Promise<Envelope> => ctx.get("kamis", path, { params: { action: "daily", regday, ...(path === FISH ? { itemcategorycode: "600" } : {}) } });
  const read = (html: string): { rows: string[][]; head?: string[] } => { const all = (html.match(TABLE) ?? []).map(byTitle), head = all.find((x) => x.head !== undefined)?.head; return { rows: all.flatMap((x) => x.rows), ...(head !== undefined ? { head } : {}) }; };
  let env = await ask(day), html = String(env.data ?? ""), got = read(html);
  const last = lastSurvey(html) ?? dayBefore(got.head, day);
  if (env.ok && last !== undefined && last !== day) {
    if (exact) got = { rows: [] };
    else { env = await ask(last); html = String(env.data ?? ""); day = last; got = read(html); }
  }
  return { env, rows: got.rows, day, ...(last !== undefined ? { last } : {}) };
}

async function prices(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const today = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10), day = a.date === undefined ? today : dash(String(a.date).trim());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today) return { ...bad(`${JSON.stringify(a.date)} is no past day; nothing was sent`), next_steps: ["Write it like 2026-12-24, or leave date out for the last survey day."] };
  const asked = String(a.item ?? "").split(/[,/、]+/).map((s) => s.trim()).filter((s) => s !== "");
  const cuts = CUTS.filter((c) => asked.some((w) => c.words.test(w)));
  const shelf = asked.length === 0 || asked.some((w) => !CUTS.some((c) => c.words.test(w)));
  const pages = shelf ? await Promise.all([PRODUCE, FISH].map((p) => dayPage(ctx, p, day, a.date !== undefined))) : [];
  const failed = pages.find((p) => !p.env.ok);
  if (failed !== undefined) return failed.env;
  const all: Price[] = pages.flatMap((p, i) => p.rows.map((r): Price => (i === 0
    ? { item: r[0]!, kind: r[1]!, unit: r[2]!, grade: r[3]!, won: won(r[4]), day_before: won(r[5]), week_ago: won(r[6]), two_weeks_ago: won(r[7]), year_ago: won(r[8]), usual_year: won(r[9]) }
    : { item: r[0]!, kind: r[1]!.replace(/\(([^()]*)\)$/, ""), unit: /\(([^()]*)\)$/.exec(r[1]!)?.[1] ?? "", grade: r[2]!, won: won(r[3]), day_before: won(r[4]), week_ago: won(r[5]), two_weeks_ago: won(r[6]), year_ago: won(r[7]), usual_year: won(r[8]) })));
  const wanted = asked.filter((w) => !CUTS.some((c) => c.words.test(w)));
  const fits = (p: Price, w: string): boolean => { const n = tight(w); return tight(p.item) === (ALIAS[n] ?? n) || (n.length > 1 && tight(p.item + p.kind).includes(n)); };
  const rows = asked.length === 0 ? all : all.filter((p) => wanted.some((w) => fits(p, w)));
  const missing = all.length === 0 ? [] : wanted.filter((w) => !all.some((p) => fits(p, w)));
  const back = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
  const cutPage = (c: { item: string; kind: string }, end: string, days: number): Promise<Envelope> =>
    ctx.get("kamis", MEAT, { params: { action: "daily", itemcategorycode: "500", period: "-10", startday: back(end, days), endday: end, itemcode: c.item, kindcode: c.kind, productrankcode: "0" } });
  let meatDay = "";
  const meat = await Promise.all(cuts.map(async (c): Promise<{ env: Envelope; rows: Price[] }> => {
    const [env, before] = await Promise.all([cutPage(c, day, 15), cutPage(c, back(day, 365), 7)]);
    const old = before.ok ? cutsOf(String(before.data ?? "")) : [];
    return { env, rows: (env.ok ? cutsOf(String(env.data ?? "")) : []).flatMap((x): Price[] => {
      const last = x.average.findLastIndex((v) => v !== null), at = (n: number): number | null => (last - n >= 0 ? x.average[last - n]! : null);
      if (last < 0) return [];
      meatDay = x.days[last] ?? "";
      return [{ item: x.item, kind: x.kind, unit: x.unit, grade: x.grade, won: at(0), day_before: at(1), week_ago: at(7), two_weeks_ago: at(14), year_ago: old.find((o) => o.grade === x.grade)?.average.findLast((v) => v !== null) ?? null, usual_year: null }];
    }) };
  }));
  rows.push(...meat.flatMap((m) => m.rows));
  const base = pages[0]?.env ?? meat.find((m) => m.env.ok)?.env ?? meat[0]!.env;
  if (!base.ok) return base;
  const survey = pages[0]?.day ?? day, unread = meat.filter((m) => m.rows.length === 0).length;
  const { data: _html, hints: _h, ...rest } = base;
  return {
    ...rest, data: rows, unit: "KRW", survey_day: survey,
    note: [
      `average retail price in Korean won for the unit in each row${shelf && all.length > 0 ? `, surveyed on ${survey}${survey !== day ? ` (the last survey; ${day} has none)` : ""}` : ""}${meatDay !== "" ? `; meat and eggs as of ${meatDay}` : ""}`,
      "a season's kinds have their own rows: a row without won is not sold now; usual_year is the average of ordinary years",
      "from the pages of kamis.or.kr, not its open API",
    ].join("; ") + ".",
    ...(missing.length > 0 || unread > 0 || rows.length === 0 ? { hints: [
      ...(missing.length > 0 ? [`Not in the survey under that name: ${missing.join(", ")}. It has: ${[...new Set(all.map((p) => p.item))].join(", ")}; and 삼겹살, 목살, 소고기, 닭, 계란.`] : []),
      ...(unread > 0 ? [`${unread} pages of meat or eggs gave no price: read_url({url: "https://www.kamis.or.kr${MEAT}"}) shows what the site has.`] : []),
      ...(rows.length === 0 && pages[0]?.last !== undefined ? [`${day} has no survey: the last one is ${pages[0].last}; leave date out for it.`] : []),
    ] } : {}),
  };
}

export const kamis: ConnectorModule = {
  tools: {
    prices: tool(INPUT, "What food costs in Korean shops (장바구니 물가, 소매가격): average price of vegetables, fruit, rice, fish, meat and eggs on the last survey day, with a day, one and two weeks and a year before. For 배추 한 포기 얼마, 사과값, 삼겹살 가격, 계란 한 판.", prices),
  },
};
