// applyhome: what a new apartment was offered for, how many applied and which scores won, from the official 청약홈. The
// site opens one complex by a number that only the raw page of its list carries, so a reader of its pages cannot go on
// from the name. 아실 shows the same results by the same number, and had 0 applicants where 청약홈 has 4,139 (2024000371, 84A).
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";

const LIST = "/ai/aia/selectAPTLttotPblancListView.do", DETAIL = "/ai/aia/selectAPTLttotPblancDetail.do", RESULT = "/ai/aia/selectAPTCompetitionPopup.do";
const LEFT_DETAIL = "/ai/aia/selectAPTRemndrLttotPblancDetailView.do", OTHER_DETAIL = "/ai/aia/selectPRMOLttotPblancDetailView.do", OTHER_RESULT = "/ai/aia/selectPRMOCompetitionPopup.do";
const OTHER_LISTS = { 무순위: "/ai/aia/selectAPTRemndrLttotPblancListView.do", 오피스텔: "/ai/aia/selectOtherLttotPblancListView.do" } as const;
const PROVINCES = ["서울", "경기", "인천", "부산", "대구", "대전", "울산", "세종", "강원", "충북", "충남", "전북", "광주", "전남", "전남광주", "경북", "경남", "제주", "수도권", "충청", "호남", "영남"] as const;
/** Several provinces by one word: three calls were made for 수도권, with the list of the country read each time. */
const GROUPS: Readonly<Record<string, readonly string[]>> = { 전남광주: ["광주", "전남"], 수도권: ["서울", "경기", "인천"], 충청: ["대전", "세종", "충북", "충남"], 호남: ["광주", "전북", "전남"], 영남: ["부산", "대구", "울산", "경북", "경남"] };
const INPUT: Record<string, InputField> = {
  name: { type: "string", description: "A part of the name in the notice: \"래미안 레벤투스\", \"올림픽파크 포레온\". One complex gives its prices, competition and scores; several give their list with the number of each" },
  number: { type: "string", pattern: "^\\d{10}$", description: "The number (주택관리번호) from such a list or from applyhome_open, instead of the name" },
  region: { type: "string", enum: PROVINCES, words: { 서울시: "서울", 서울특별시: "서울", 경기도: "경기", 인천시: "인천", 부산시: "부산", 대구시: "대구", 대전시: "대전", 울산시: "울산", 세종시: "세종", 강원도: "강원", 충청북도: "충북", 충청남도: "충남", 전라북도: "전북", 광주시: "광주", 광주광역시: "광주", 전라남도: "전남", 전남광주통합특별시: "전남광주", 경상북도: "경북", 경상남도: "경남", 제주도: "제주", 충청도: "충청", 전라도: "호남", 경상도: "영남" }, description: "A 시·도, or 수도권 (서울, 경기, 인천), 충청, 호남, 영남, to list what was offered there. The list has no 구" },
  from: { type: "string", description: "First month of the notice, YYYY-MM. Left out: as far as the list goes (five years) with a name, else three months ago" },
  to: { type: "string", description: "Last month, YYYY-MM. Left out: this month" },
  size: { type: "integer", default: 30, max: 100, description: "How many of a list" },
};
const monthOf = (s: string | undefined): string | undefined | null => { if (s === undefined) return undefined; const m = /^(20\d{2})[-.]?(0[1-9]|1[0-2])(?:[-.]?\d\d)?$/.exec(s.trim()); return m ? `${m[1]}${m[2]}` : null; };
/** The site still keeps 광주 and 전남 apart, one province since 2026. */
const siteRegions = (r: string | undefined): Array<string | undefined> => (r !== undefined && GROUPS[r] !== undefined ? [...GROUPS[r]] : [r]);
const plain = (s: string): string => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&middot;/g, "·").replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&(?:Delta|#916);/g, "Δ").replace(/\s+/g, " ").trim();
const cells = (tr: string): string[] => [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((m) => plain(m[1]!));
const num = (s: string | null | undefined): number | null => { const n = Number(String(s ?? "").replace(/[,\s]/g, "")); return String(s ?? "").trim() === "" || !Number.isFinite(n) ? null : n; };
const dense = (s: string): string => s.toLowerCase().replace(/[\s()[\]·,.-]/g, "");
/** "058.7800A" as people write it: 58.78A. */
const typeName = (s: string): string => { const m = /^0*(\d+\.\d+)(.*)$/.exec(s.trim()); return m ? `${Number(m[1])}${m[2]}` : s.trim(); };

/** A notice does not change after it is out, and the results are final once the winners (and so the scores) are out: kept this long (s), as a list of what is open reads some twenty. */
const KEEP_NOTICE = 6 * 3600, KEEP_FINAL = 86_400;
async function page(ctx: ConnectorContext, path: string, params: Record<string, string>, keep?: number): Promise<{ env: Envelope; html: string }> {
  const env = await ctx.get("applyhome", path, { params, ...(keep !== undefined ? { cacheTtl: keep } : {}) }), html = typeof env.data === "string" ? env.data.replace(/<!--[\s\S]*?-->/g, "") : "";
  if (env.ok && !html.includes("<table")) return { env: { ...env, ok: false, cause: "upstream_error", data: undefined, error: "청약홈 answered without its table: it may be closed for maintenance or its pages have changed. The same results are on its page: https://www.applyhome.co.kr/ai/aia/selectAPTLttotPblancListView.do" } as Envelope, html: "" };
  return { env, html };
}

interface Offer { number: string; notice: string; name: string; region: string; kind: string; sale: string; builder: string; noticed: string; apply: string; winners: string }
/** The three lists have their columns in another order: the name is an attribute, the days are known by their form. */
const offers = (html: string): Offer[] => [...html.matchAll(/<tr data-pbno="(\d+)" data-hmno="(\d+)"([^>]*)>([\s\S]*?)<\/tr>/g)].map((m) => {
  const c = cells(m[4]!), days = c.filter((x) => /^\d{4}-\d\d-\d\d$/.test(x)), sale = c.find((x) => /^(?:분양|임대)주택$/.test(x)) ?? "", at = c.findIndex((x) => /^☎/.test(x) || /^\d{4}-\d\d-\d\d$/.test(x));
  return { number: m[2]!, notice: m[1]!, name: plain(/data-honm="([^"]*)"/.exec(m[3]!)?.[1] ?? ""), region: c[0] ?? "", kind: c[1] ?? "", sale, builder: at > 0 ? c[at - 1]! : "", noticed: days[0] ?? "", apply: c.find((x) => /^\d{4}-\d\d-\d\d ~/.test(x)) ?? "", winners: days[1] ?? "" };
});

/** Every page of the list, ten on each, up to `most`. */
async function listed(ctx: ConnectorContext, params: Record<string, string>, most: number, region?: string, path = LIST): Promise<{ env: Envelope; list: Offer[]; more: boolean }> {
  const parts = await Promise.all(siteRegions(region).map((r) => listedIn(ctx, { ...params, ...(r !== undefined ? { suplyAreaCode: r } : {}) }, most, path))), bad = parts.find((p) => !p.env.ok); if (bad !== undefined) return bad;
  return { env: parts[0]!.env, list: parts.flatMap((p) => p.list).sort((x, y) => (parts.length === 1 ? 0 : y.noticed.localeCompare(x.noticed))), more: parts.some((p) => p.more) };
}
async function listedIn(ctx: ConnectorContext, params: Record<string, string>, most: number, path: string): Promise<{ env: Envelope; list: Offer[]; more: boolean }> {
  const list: Offer[] = []; let env: Envelope;
  for (let p = 1; ; p++) {
    const got = await page(ctx, path, { ...params, ...(p > 1 ? { pageIndex: String(p) } : {}) }); env = got.env; if (!env.ok) return { env, list, more: false };
    const rows = offers(got.html).filter((r) => !list.some((l) => l.number === r.number && l.notice === r.notice)); list.push(...rows);
    if (rows.length < 10) return { env, list, more: false }; if (list.length >= most) return { env, list, more: true };
  }
}

interface Line { raw: string; type: string; homes: number | null; rank: string; where: string; applied: number | null; rate?: number | string; said: string; waiting: boolean; scoreOf: string; score?: { low: number | null; high: number | null; average: number | null } }
/** The table of the competition, a line for each type, round and region. */
const resultLines = (html: string): Line[] => [...html.matchAll(/<tr data-ty="[^"]*"[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => {
  const c = cells(m[1]!), rate = c[5] ?? "", s = c.length >= 11 ? c.slice(7, 11) : [];
  return { raw: c[0]!, type: typeName(c[0]!), homes: num(c[1]), rank: c[2] ?? "", where: c[3] ?? "", applied: num(c[4]), said: c[6] ?? "", waiting: /미도래/.test(c.join(" ")), scoreOf: s[0] ?? "",
    ...(/[1-9]/.test(rate) ? { rate: /[Δ△]/.test(rate) ? `미달 ${rate.replace(/[^\d]/g, "")}세대` : num(rate) ?? rate } : {}), ...(num(s[1]) !== null && num(s[1])! > 0 ? { score: { low: num(s[1]), high: num(s[2]), average: num(s[3]) } } : {}) };
});

/** The tables 공급대상 and 공급금액 of a notice, put on its types. */
function offered(trs: readonly string[][], at: (raw: string) => Record<string, unknown>): void {
  for (const c of trs) {
    const i = c.findIndex((x) => /^\d{2,3}\.\d{4}\S*$/.test(x)); if (i < 0) continue; const t = at(c[i]!), rest = c.slice(i + 1);
    // 공급대상 ends with the number of the model; 공급금액 has the price and a word on the 청약금; 특별공급 has ten counts.
    if (/^\d{10}\(\d+\)$/.test(rest.at(-1) ?? "")) { const m2 = num(rest[0]); Object.assign(t, { "supply_㎡": m2, pyeong: m2 === null ? null : Math.round(m2 / 3.305785), homes: num(rest[3]), general: num(rest[1]), special: num(rest[2]) }); }
    else if (rest.length <= 2) t["price_만원"] = num(rest[0]);
  }
}

/** 공공분양 that LH, SH or GH take themselves: 청약홈 says 접수중 for good and counts nobody. 0 there is not "no one applied". */
const uncounted = (lines: readonly Line[]): boolean => lines.length > 0 && lines.every((l) => /접수중/.test(l.said) && (l.applied ?? 0) === 0 && l.rate === undefined);
async function one(ctx: ConnectorContext, o: Pick<Offer, "number" | "notice"> & Partial<Offer>): Promise<Envelope> {
  const ask = { houseManageNo: o.number, pblancNo: o.notice }, [d, r] = await Promise.all([page(ctx, DETAIL, ask), page(ctx, RESULT, ask)]); if (!d.env.ok) return d.env;
  // Of a notice older than five years the site still has the notice, not the competition.
  const gone = !r.env.ok; if (gone && r.env.cause !== "upstream_error") return r.env;
  const all = plain(d.html), after = (label: string, to: string): string | null => new RegExp(`${label}\\s*:?\\s*(.+?)\\s*(?:${to})`).exec(all)?.[1]?.trim() ?? null;
  const types = new Map<string, Record<string, unknown>>(), trs = [...d.html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => cells(m[1]!));
  const at = (raw: string): Record<string, unknown> => { const k = typeName(raw); if (!types.has(k)) types.set(k, { type: k }); return types.get(k)!; };
  offered(trs, at);
  let waiting = false;
  for (const l of gone ? [] : resultLines(r.html)) {
    const t = at(l.raw), key = `${l.rank} ${l.where}`; if (l.waiting) { waiting = true; continue; }
    if ((l.applied ?? 0) > 0 || l.rate !== undefined) ((t.applied ??= {}) as Record<string, unknown>)[key] = l.applied;
    if (l.rate !== undefined) ((t.competition ??= {}) as Record<string, unknown>)[key] = l.rate;
    if (l.said !== "") t.result = l.said;
    if (l.score !== undefined) ((t.winning_score ??= {}) as Record<string, unknown>)[l.scoreOf] = l.score;
  }
  const lines = gone ? [] : resultLines(r.html);
  const days = (/청약접수 (.*?)당첨자 발표일/.exec(all)?.[1]?.match(/\d{4}-\d\d-\d\d/g) ?? []).sort(), rows = [...types.values()];
  const last = o.apply ? o.apply.split("~").at(-1)!.trim() : days.at(-1) ?? "9", elsewhere = last < new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10) && uncounted(lines);
  if (elsewhere) for (const t of rows) delete t.result;
  // 시흥거모 A-10 (2026-12): 청약홈 has 1순위 from 21 December to 4 January and 2순위 on the 5th, but LH takes 특별공급 on the 4th and 1순위 on the 5th; the days before are of 사전청약 winners.
  const own = /청약접수 .*?사업주체 ?문의/.test(all), site = own ? /당첨자 발표일 [^(]*\( ?(https?:\/\/[^\s)]+)/.exec(all)?.[1] ?? /https:\/\/apply\.lh\.or\.kr/.exec(d.html)?.[0] : undefined;
  const sum = num(trsOf(d.html).find((c) => c[0] === "계")?.filter((x) => /^[\d,]+$/.test(x)).at(-1)), scale = num(after("공급규모", "세대")), before = sum !== null && scale !== null && sum > 0 && sum < scale;
  const data = {
    number: o.number, page: `https://www.applyhome.co.kr${DETAIL}?houseManageNo=${o.number}&pblancNo=${o.notice}`, name: o.name ?? after("[\\s\\S]*주요정보", "공급위치"), address: after("공급위치", "공급규모"), homes_offered: before ? sum : scale, ...(before ? { homes_with_presubscribed: scale } : {}), ...(own ? { applications_taken_by: `its public builder${site !== undefined ? `, ${site}` : "'s own site"}, not 청약홈` } : {}), ...(o.kind ? { kind: `${o.kind} ${o.sale ?? ""}`.trim() } : {}), ...(o.builder ? { builder: o.builder } : {}),
    noticed: after("모집공고일", "[^\\d-]"), apply: o.apply || (days.length > 0 ? `${days[0]} ~ ${days.at(-1)}` : null), winners_announced: /당첨자 발표일 (\d{4}-\d\d-\d\d)/.exec(all)?.[1] ?? null, movein: /입주예정월 : (\d{4})\.(\d\d)/.exec(all)?.slice(1).join("-") ?? null, types: rows,
  };
  return { ...d.env, params: { number: o.number }, data, note: [
    "price_만원 is what the dearest home of the type (as a rule the top floors) was offered for, without options and 발코니 확장; type is 전용면적 in ㎡, pyeong of the 공급면적",
    ...(gone ? ["청약홈 no longer gives the competition and scores of a notice this old: https://asil.kr shows them, not always rightly"] : elsewhere ? ["applications are closed, and 청약홈 has no count of them: LH, SH, GH or another public builder took them on its own site. So neither the competition nor whether it was filled is known here; its site or the news tells"] : waiting ? ["applications have not opened yet or are not counted: no competition so far"] : ["competition is applicants for one home in that round and region; 2순위 counts only where 1순위 left homes. winning_score is the 가점 of those who won by score; none is given where all were drawn by lot"]),
    ...(own ? [`LH, SH, GH or another public builder takes the applications itself, and the days 청약홈 has for it can be WRONG for a rank: it puts the days of 사전청약 winners and of 특별공급 under 1순위. Do not tell a day for 특별공급 or 1순위 from here: takes_applications of naverpresale_schedule_list({"region": "<시·도>"}) has each, and its notice${site !== undefined ? ` at ${site}` : ""} decides`] : []),
    ...(before ? ["homes_offered are those anyone can apply for now; the others of homes_with_presubscribed went to winners of the 사전청약"] : []),
    "homes offered are not the whole complex (조합원 homes are not in it). What it trades for now: naverland_trades or kbland_trades",
  ].join(". ") };
}

const trsOf = (html: string): string[][] => [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => cells(m[1]!));
/** The builder's own notice (모집공고문), a PDF: the prices of 무순위 stand nowhere else. */
const noticeOf = (html: string): string | null => /https:\/\/static\.applyhome\.co\.kr\/ai\/aia\/getAtchmnfl\.do\?[^"'\s]+/.exec(html)?.[0].replace(/&amp;/g, "&") ?? null;
const headOf = (html: string): Record<string, unknown> => {
  const t = plain(html), rows = trsOf(html), of = (k: string): string | null => rows.find((c) => c[0] === k)?.[1] ?? null;
  return { address: of("공급위치"), homes_offered: num(of("공급규모")?.replace("세대", "")), noticed: /\d{4}-\d\d-\d\d/.exec(of("모집공고일") ?? "")?.[0] ?? null, apply: of("청약접수"), winners_announced: /\d{4}-\d\d-\d\d/.exec(of("당첨자 발표일") ?? "")?.[0] ?? null, movein: /입주예정월 : (\d{4})[.-](\d\d)/.exec(t)?.slice(1).join("-") ?? null, notice: noticeOf(html) };
};
const NOTICE_SAYS = (url: unknown): string => `the price of each type and floor, who may apply and the 동·호수 are in the builder's notice alone: read_url({"url": "${String(url)}", "max_chars": 60000}), under 공급금액 or 분양가격 (in 원)`;
/**
 * A notice of 무순위: types and homes; the site has no price. Homes of a 특별공급 given back (위례자이 더 시티, July 2024) stand
 * in this list with the tables of a first sale, prices and all: read as the others, 70,740만원 became the number of homes.
 */
async function leftOver(ctx: ConnectorContext, number: string): Promise<Envelope> {
  const d = await page(ctx, LEFT_DETAIL, { houseManageNo: number, pblancNo: number }); if (!d.env.ok) return d.env;
  const h = headOf(d.html), rows = trsOf(d.html);
  if (rows.some((c) => /^\d{10}\(\d+\)$/.test(c.at(-1) ?? ""))) {
    const types = new Map<string, Record<string, unknown>>(); offered(rows, (raw) => { const k = typeName(raw); if (!types.has(k)) types.set(k, { type: k }); return types.get(k)!; });
    const days = (/청약접수 (.*?)당첨자 발표일/.exec(plain(d.html))?.[1]?.match(/\d{4}-\d\d-\d\d/g) ?? []).sort(), month = rows.flatMap((c) => /^(\d{4})\.(\d\d)$/.exec(c.length <= 3 ? c.at(-1) ?? "" : "")?.slice(1).join("-") ?? [])[0];
    return { ...d.env, params: { number }, data: { number, kind: "무순위", name: rows[0]?.[0] ?? null, ...h, apply: days.length > 0 ? `${days[0]} ~ ${days.at(-1)}` : null, movein: h.movein ?? month ?? null, types: [...types.values()] },
      note: `무순위 (줍줍): homes left over or given back, not the first sale of the complex, whose prices can differ. price_만원 is what the dearest home of the type was offered for; type is 전용면적 in ㎡, pyeong of the 공급면적${h.notice === null ? "" : `. The price of each floor and who may apply are in the notice: read_url({"url": "${h.notice}", "max_chars": 60000})`}` };
  }
  return { ...d.env, params: { number }, data: { number, kind: "무순위", name: rows[0]?.[0] ?? null, ...h, types: rows.filter((c) => /^\d{2,3}\.\d{4}\S*$/.test(c[0] ?? "")).map((c) => ({ type: typeName(c[0]!), homes: num(c[1]) })) },
    note: `무순위 (줍줍): homes left over or given back. ${h.notice === null ? "The site has no notice file for it: the builder's own page has the price" : NOTICE_SAYS(h.notice)}` };
}
/** 오피스텔, 도시형생활주택 and 생활숙박시설 (02) and 민간임대 (03): a page of their own, by 군 and type. */
async function otherHome(ctx: ConnectorContext, number: string, houseSecd: "02" | "03"): Promise<Envelope> {
  const ask = { houseManageNo: number, pblancNo: number, houseSecd }, [d, r] = await Promise.all([page(ctx, OTHER_DETAIL, ask), page(ctx, OTHER_RESULT, { ...ask, houseNm: "" })]); if (!d.env.ok) return d.env;
  const rows = trsOf(d.html), types: Array<Record<string, unknown>> = [], h = headOf(d.html), lets = houseSecd === "03";
  for (const c of rows) {
    if (/^\d{10}\(\d+\)$/.test(c.at(-1) ?? "")) { let i = c.length - 2; while (i >= 0 && !/^\d{2,3}\.\d{4}$/.test(c[i]!)) i--; if (i > 0) types.push({ ...(i > 1 && /^\d+$/.test(c[i - 2]!) ? { group: `${c[i - 2]}군` } : {}), type: c[i - 1], "exclusive_㎡": num(c[i]), homes: num(c.at(-2)) }); }
    else if (c.length >= 3 && /^[\d,]+$/.test(c.at(-1)!) && /^[\d,]+$/.test(c.at(-2)!)) { const t = types.find((x) => x.type === c.at(-3) && x.price_만원 === undefined && x.deposit_만원 === undefined); if (t !== undefined) { t[lets ? "deposit_만원" : "price_만원"] = num(c.at(-2)); t["fee_만원"] = num(c.at(-1)); } }
  }
  const applied = r.env.ok ? trsOf(r.html).filter((c) => c.length >= 4 && /^[\d,]+$/.test(c[1]!) && /^[\d,]+$/.test(c.at(-2)!)).map((c) => ({ for: types.some((t) => t.group === `${c[0]}군`) ? `${c[0]}군` : c[0], homes: num(c[1]), ...(c.length > 4 ? { who: c.slice(2, -2).join(" ") } : {}), applied: num(c.at(-2)), ...(/[△Δ]/.test(c.at(-1)!) ? { competition: `미달 ${c.at(-1)!.replace(/[^\d]/g, "")}세대` } : num(c.at(-1)) !== null ? { competition: num(c.at(-1)) } : {}) })) : [];
  const last = String(h.apply ?? "").split("~").at(-1)!.trim(), over = last !== "" && last < new Date(ctx.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  return { ...d.env, params: { number }, data: { number, kind: lets ? "민간임대" : "오피스텔", name: rows.length > 0 ? /주요정보\s+(.+?)\s+공급위치/.exec(plain(d.html))?.[1]?.replace(/^입주자모집공고 주요정보\s*/, "") ?? null : null, ...h, types, ...(over && applied.length > 0 ? { competition: applied } : {}) },
    note: [lets ? "deposit_만원 is the 임대보증금 of the dearest home of the type; the monthly rent beside it stands in the notice alone" : "price_만원 is what the dearest home of the type is offered for, 부가세 included", "fee_만원 is what applying costs, paid back", ...(over ? ["competition is by 군 or by type, as the site has it"] : ["competition is told after the last day to apply"]), ...(h.notice !== null ? [`the price of each floor and who may apply are in the builder's notice: read_url({"url": "${String(h.notice)}", "max_chars": 60000})`] : [])].join(". ") };
}
/** One notice by its number, of whichever of the three lists: 2026910322 is 무순위, 2026950104 오피스텔, 2026850060 민간임대. */
async function byNumber(ctx: ConnectorContext, number: string): Promise<Envelope> {
  const kind = number.slice(4, 6), apt = (): Promise<Envelope> => one(ctx, { number, notice: number }), left = (): Promise<Envelope> => leftOver(ctx, number), other = (): Promise<Envelope> => otherHome(ctx, number, "02"), lets = (): Promise<Envelope> => otherHome(ctx, number, "03");
  const order = kind === "95" ? [other, lets] : kind === "85" ? [lets, other] : /^9/.test(kind) ? [left, other, apt] : [apt]; let env: Envelope | undefined;
  for (const f of order) { env = await f(); if (env.ok || env.cause !== "upstream_error") return env; }
  return { ...env!, error: `청약홈 has no notice under ${number}, or is closed for maintenance. A number stands in the lists: applyhome_open for what is open now, applyhome_results({"name": "<name>"}) for an 아파트 of before.` } as Envelope;
}

async function results(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { name?: string; number?: string; region?: string; from?: string; to?: string; size: number }, name = a.name?.trim() ?? "";
  if (a.number !== undefined) return byNumber(ctx, a.number);
  if (name === "" && a.region === undefined && a.from === undefined) return { ok: false, cause: "bad_request", error: "Give the name of a complex, or a region or months to list what was offered.", next_steps: ['{"name": "래미안 레벤투스"}', '{"region": "서울", "from": "2026-10"}'] };
  const f = monthOf(a.from), t = monthOf(a.to), now = new Date(ctx.now() + 9 * 3_600_000), back = (n: number): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)).toISOString().slice(0, 7).replace("-", "");
  if (f === null || t === null) return { ok: false, cause: "bad_request", error: "from and to are months: YYYY-MM." };
  const span = { beginPd: f ?? (name === "" ? back(3) : "202001"), endPd: t ?? back(0) };
  // The site looks for the letters as they are, spaces too: a name written together is looked for by its beginning, and all of it checked here.
  const want = dense(name), words = name.split(/\s+/).filter((w) => w.length >= 2).sort((x, y) => y.length - x.length), tries = name === "" ? [""] : [...new Set([name, words[0] ?? name, name.slice(0, 3), name.slice(0, 2)])];
  let got: { env: Envelope; list: Offer[]; more: boolean } | undefined, hits: Offer[] = [];
  const named = (o: Offer): boolean => dense(o.name).includes(want) || (words.length > 1 && words.every((w) => dense(o.name).includes(dense(w))));
  // 무순위 and 오피스텔 stand in lists of their own: one asked for by name is looked for there at the same time.
  const beside = name === "" ? Promise.resolve([]) : Promise.all((["무순위", "오피스텔"] as const).map(async (what) => {
    for (const q of tries.slice(0, 2)) { const l = await listed(ctx, { ...span, houseNm: q }, 30, a.region, OTHER_LISTS[what]); if (!l.env.ok) return []; const f = l.list.filter(named); if (f.length > 0) return f.map((o) => ({ what: o.number.startsWith("85", 4) ? "민간임대" : what, name: o.name, apply: o.apply, number: o.number })); }
    return [];
  })).then((x) => x.flat().sort((p, q) => q.apply.localeCompare(p.apply)));
  for (const q of tries) { got = await listed(ctx, { ...span, houseNm: q }, name === "" ? a.size : 100, a.region); if (!got.env.ok) return got.env; hits = got.list.filter(named); if (hits.length > 0) break; }
  const also = await beside, alsoSaid = also.length === 0 ? "" : `. Of that name there ${also.length === 1 ? "is" : "are"} also ${also.slice(0, 6).map((o) => `${o.what} ${o.name} (${o.apply}): applyhome_results({"number": "${o.number}"})`).join("; ")}${also.length > 6 ? `; and ${also.length - 6} older` : ""}`;
  if (hits.length === 0 && also.length === 1) return byNumber(ctx, also[0]!.number);
  if (hits.length === 0 && also.length > 1) return { ...got!.env, params: { name }, data: { total: also.length, rows: also.slice(0, a.size) }, note: `no 아파트 notice of that name, but ${also.length} of 무순위, 오피스텔 or 민간임대, the newest first. Prices of one: applyhome_results({"number": "<number>"})` };
  // The list goes back five years, the notices themselves further: 아실 knows the number of some 650 of 2018 and 2019.
  if (hits.length === 0 && name !== "" && a.from === undefined && a.region === undefined) {
    const env = await ctx.get("asil", "/app/data/data_bunyang_compare.jsp", { params: { area: "", order: "movein_yyyymm", orderby: "desc" } });
    if (env.ok && Array.isArray(env.data)) hits = (env.data as Array<Record<string, unknown>>).filter((x) => /^\d{10}$/.test(String(x.seq)) && dense(String(x.name)).includes(want)).map((x) => ({ number: String(x.seq), notice: String(x.seq), name: String(x.name), region: String(x.addr ?? ""), kind: "", sale: "", builder: "", noticed: "", apply: "", winners: "" }));
  }
  // Months guessed wrong hid what there is: 위례자이 "of 2021" had nothing, and its notice of 2024 was not told.
  if (hits.length === 0 && name !== "" && (a.from !== undefined || a.to !== undefined)) {
    const { from: _from, to: _to, ...rest } = args, wide = await results(rest, ctx), data = wide.data as { total?: number } | undefined;
    if (wide.ok && data?.total !== 0) return { ...wide, note: `NOT from ${span.beginPd} to ${span.endPd}, where 청약홈 has nothing called "${name}": this is of other months. ${wide.note ?? ""}` };
  }
  const same = hits.filter((o) => dense(o.name) === want), chosen = name === "" ? undefined : same.length === 1 ? same[0] : hits.length === 1 ? hits[0] : undefined;
  if (chosen !== undefined) { const env = await one(ctx, chosen), others = hits.filter((h) => h !== chosen); return env.ok ? { ...env, note: `${env.note}${others.length > 0 ? `. Also of that name: ${others.slice(0, 6).map((h) => `${h.name} (${h.number}, ${h.apply})`).join("; ")}` : ""}${alsoSaid}` } : env; }
  const rows = hits.slice(0, a.size).map(({ notice: _, ...o }) => o);
  return { ...got!.env, params: { ...(name !== "" ? { name } : {}), ...(a.region !== undefined ? { region: a.region } : {}), from: span.beginPd, to: span.endPd }, data: { ...(got!.more ? { more: true } : { total: hits.length }), rows }, note: hits.length === 0
    ? `청약홈 has no 아파트 notice ${name !== "" ? `called "${name}"` : "there"} from ${span.beginPd} to ${span.endPd}. Its list goes back five years and has the name of the notice, which can differ from the name of today (of 2018 and 2019 아실 was asked too; 2020 and most of 2021 are in neither)${name !== "" ? "; its lists of 무순위 and 오피스텔 have none of that name either" : "; 무순위 and 오피스텔 are not in it"}; homes sold without 청약 are in none of them`
    : `${rows.length} ${got!.more ? "(there are more: a larger size, or fewer months)" : `of ${hits.length}`} notices of 아파트, the newest first. For the prices, competition and scores of one: applyhome_results({"number": "<number>"})${alsoSaid}` };
}

const RANK: Record<string, InputField> = {
  region: { ...INPUT.region!, description: "A 시·도: 서울, 경기, or 수도권. Left out: the whole country, best for a month or two" },
  from: { type: "string", description: "First month of the notice, YYYY-MM. Left out: January of this year (in January to March: a year ago); for the whole country last month" },
  to: { type: "string", description: "Last month, YYYY-MM. Left out: this month" },
  by: { type: "string", default: "competition", enum: ["competition", "score", "score_low", "unfilled"], words: { 미달: "unfilled", 청약미달: "unfilled", 경쟁률: "competition", 가점: "score", 커트라인: "score_low" }, description: "competition: applicants of 1순위 for one home of the whole complex (평균 경쟁률); score: the highest 가점 that won; score_low: the lowest 가점 that won in any type (커트라인), the highest first; unfilled: only those with fewer 1순위 applicants than homes (미달), the emptiest first" },
  size: { type: "integer", default: 10, max: 60, description: "How many complexes" },
};
/** Notices read for one ranking: a request each, two a second. */
const MOST_READ = 60;
async function ranking(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(RANK, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { region?: string; from?: string; to?: string; by: string; size: number }, now = new Date(ctx.now() + 9 * 3_600_000), today = now.toISOString().slice(0, 10), y = now.getUTCFullYear();
  const from = monthOf(a.from), to = monthOf(a.to); if (from === null || to === null) return { ok: false, cause: "bad_request", error: "from and to are months: YYYY-MM." };
  const span = { beginPd: from ?? (a.region === undefined ? new Date(Date.UTC(y, now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7).replace("-", "") : now.getUTCMonth() < 3 ? `${y - 1}${today.slice(5, 7)}` : `${y}01`), endPd: to ?? today.slice(0, 7).replace("-", "") };
  const got = await listed(ctx, { ...span, houseNm: "" }, 100, a.region); if (!got.env.ok) return got.env;
  const sold = got.list.filter((o) => !/임대/.test(o.sale)), closed = sold.filter((o) => (o.apply.split("~")[1]?.trim() ?? "9") < today), read = closed.slice(0, MOST_READ), rows: Array<Record<string, any>> = [], elsewhere: string[] = []; let env = got.env, failed = 0;
  // A few at a time: a request that would stand in line for more than 30 s is refused.
  for (let i = 0; i < read.length; i += 5) await Promise.all(read.slice(i, i + 5).map(async (o) => {
    const r = await page(ctx, RESULT, { houseManageNo: o.number, pblancNo: o.notice }, /^\d{4}-\d\d-\d\d$/.test(o.winners) && o.winners < today ? KEEP_FINAL : undefined); if (!r.env.ok) { failed++; return; } env = r.env;
    const lines = resultLines(r.html).filter((l) => !l.waiting), homes = new Map(lines.map((l) => [l.type, l.homes ?? 0])), first = lines.filter((l) => l.rank === "1순위"), all = [...homes.values()].reduce((x, n) => x + n, 0), applied = first.reduce((x, l) => x + (l.applied ?? 0), 0), won = lines.filter((l) => l.score !== undefined);
    if (all === 0 || lines.length === 0) return; if (uncounted(lines)) { elsewhere.push(o.name); return; } const top = first.filter((l) => typeof l.rate === "number").sort((x, z) => Number(z.rate) - Number(x.rate))[0], high = [...won].sort((x, z) => (z.score!.high ?? 0) - (x.score!.high ?? 0))[0];
    rows.push({ name: o.name, number: o.number, ...(a.region === undefined || GROUPS[a.region] !== undefined ? { region: o.region } : {}), apply: o.apply, general_homes: all, applied_1st: applied, competition: Math.round((applied / all) * 100) / 100, ...(top ? { hardest_type: { type: top.type, competition: top.rate } } : {}), ...(high ? { score_high: high.score!.high, score_high_type: high.type, score_low: Math.min(...won.map((l) => l.score!.low ?? 99)) } : {}) });
  }));
  if (rows.length === 0 && failed > 0) return { ok: false, cause: "upstream_error", error: `청약홈 gave the results of none of ${read.length} notices: call again in a minute.` } as Envelope;
  const none = a.by === "unfilled", k = none || a.by === "competition" ? "competition" : a.by === "score" ? "score_high" : "score_low", where = a.region ?? "the whole country", counted = rows.length;
  if (none) rows.splice(0, rows.length, ...rows.filter((r) => r.competition < 1));
  rows.sort((x, z) => (Number(z[k] ?? -1) - Number(x[k] ?? -1)) * (none ? -1 : 1));
  return { ...env, params: { ...(a.region !== undefined ? { region: a.region } : {}), from: span.beginPd, to: span.endPd, by: a.by }, data: { total: rows.length, rows: rows.slice(0, a.size) }, note: [
    `${none ? `${rows.length} of ${counted}` : rows.length} 아파트 notices of ${where} from ${span.beginPd} to ${span.endPd} whose applications are closed, ${none ? "had fewer 1순위 applicants than homes of 일반공급, the emptiest first (2순위 is not in it, so some were filled after all)" : `by ${a.by}`}. competition is every 1순위 applicant over the homes of 일반공급 (특별공급 is not in it); a complex of a few homes comes high. Prices and every type of one: applyhome_results({"number": "<number>"})`,
    ...(k !== "competition" ? ["scores are of those who won by 가점; a complex drawn only by lot has none and comes last. 84 is the most there is"] : []),
    ...(closed.length > read.length || got.more ? [`only the newest ${read.length} were read: ask for fewer months to see the others`] : []), ...(failed > 0 ? [`${failed} could not be read and are missing`] : []),
    ...(elsewhere.length > 0 ? [`not in it, as LH, SH or GH took the applications themselves and 청약홈 has no count: ${elsewhere.slice(0, 8).join(", ")}${elsewhere.length > 8 ? ` and ${elsewhere.length - 8} more` : ""}`] : []),
  ].join(". ") };
}

const OPEN_LISTS = { 아파트: LIST, ...OTHER_LISTS } as const;
const OPEN: Record<string, InputField> = {
  kind: { type: "string", enum: ["아파트", "무순위", "오피스텔"], words: { 줍줍: "무순위", 잔여세대: "무순위", 임의공급: "무순위", 민간임대: "오피스텔", 도시형: "오피스텔", 생활숙박시설: "오피스텔" }, description: "아파트: the ordinary subscriptions; 무순위: homes left over or given back (줍줍, 잔여세대, 계약취소); 오피스텔: also 도시형생활주택 and 민간임대. Left out: all three" },
  region: { type: "string", enum: PROVINCES, words: INPUT.region!.words!, description: "A 시·도, or 수도권 (서울, 경기, 인천), 충청, 호남, 영남. Left out: the whole country" },
  size: { type: "integer", default: 40, max: 100, description: "How many" },
};
/** Leftover notices opened for their types and homes, a request each. */
const MOST_OPENED = 15;
/** 244760 as people say it: 24.48억. */
const eok = (man: number): string => (man >= 10_000 ? `${Number((man / 10_000).toFixed(2))}억` : `${man}만원`);
/** The types of a first sale put together by their size: "59㎡ 279세대" and "59㎡ 24.48억~24.58억", for a line of the list of what is open. */
function bySize(html: string): { homes: string; prices: string | null } {
  const types = new Map<string, Record<string, unknown>>(); offered(trsOf(html), (raw) => { const k = typeName(raw); if (!types.has(k)) types.set(k, { type: k }); return types.get(k)!; });
  const by = new Map<number, Array<Record<string, unknown>>>(); for (const t of types.values()) { const m2 = Math.floor(Number.parseFloat(String(t.type))); by.set(m2, [...(by.get(m2) ?? []), t]); }
  const sizes = [...by].sort(([a], [b]) => a - b);
  const prices = sizes.flatMap(([m2, l]) => { const p = l.map((t) => t["price_만원"]).filter((x): x is number => typeof x === "number" && x > 0), low = Math.min(...p), high = Math.max(...p); return p.length === 0 ? [] : [`${m2}㎡ ${eok(low)}${eok(low) === eok(high) ? "" : `~${eok(high)}`}`]; });
  return { homes: sizes.map(([m2, l]) => `${m2}㎡ ${l.reduce((n, t) => n + (typeof t.homes === "number" ? t.homes : 0), 0)}세대`).join(", "), prices: prices.length > 0 ? prices.join(", ") : null };
}
async function open(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(OPEN, args); if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
  const a = v.value as { kind?: keyof typeof OPEN_LISTS; region?: string; size: number }, now = new Date(ctx.now() + 9 * 3_600_000), today = now.toISOString().slice(0, 10), back = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7).replace("-", ""), month = today.slice(0, 7).replace("-", "");
  const kinds = a.kind !== undefined ? [a.kind] : (Object.keys(OPEN_LISTS) as Array<keyof typeof OPEN_LISTS>), got = await Promise.all(kinds.map((k) => listed(ctx, { beginPd: back, endPd: month }, 100, a.region, OPEN_LISTS[k]))), bad = got.find((g) => !g.env.ok); if (bad !== undefined) return bad.env;
  const all = got.flatMap((g, i) => g.list.map((o) => { const [from = "", to = from] = o.apply.split("~").map((x) => x.trim()); return { o, what: kinds[i]!, from, to }; })).filter((x) => x.to >= today).sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to)), shown = all.slice(0, a.size);
  const left = shown.filter((x) => x.what === "무순위").slice(0, MOST_OPENED), told = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < left.length; i += 5) await Promise.all(left.slice(i, i + 5).map(async ({ o }) => {
    const d = await page(ctx, LEFT_DETAIL, { houseManageNo: o.number, pblancNo: o.notice }, KEEP_NOTICE); if (!d.env.ok) return;
    const types = [...d.html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => cells(m[1]!)).filter((c) => /^\d{2,3}\.\d+\S*$/.test(c[0] ?? "")).map((c) => `${typeName(c[0]!)} ${c[1]}세대`), t = plain(d.html);
    told.set(o.number, { address: /공급위치 (.+?) 공급규모/.exec(t)?.[1] ?? null, homes: types.join(", "), movein: /입주예정월 : (\d{4})\.(\d\d)/.exec(t)?.slice(1).join("-") ?? null, notice: noticeOf(d.html) });
  }));
  // "이번 달 청약 일정, 분양가도" took a call for each notice after the list, 84 s in all; one page of each has it.
  const first = shown.filter((x) => x.what === "아파트").slice(0, Math.max(0, MOST_OPENED - left.length));
  for (let i = 0; i < first.length; i += 5) await Promise.all(first.slice(i, i + 5).map(async ({ o }) => {
    const d = await page(ctx, DETAIL, { houseManageNo: o.number, pblancNo: o.notice }, KEEP_NOTICE); if (!d.env.ok) return;
    const t = plain(d.html); told.set(o.number, { address: /공급위치 (.+?) 공급규모/.exec(t)?.[1] ?? null, ...bySize(d.html), movein: /입주예정월 : (\d{4})\.(\d\d)/.exec(t)?.slice(1).join("-") ?? null, ...(/청약접수 .*?사업주체 ?문의/.test(t) ? { applications: "at the public builder (LH, SH, GH), not 청약홈" } : {}) });
  }));
  const rows = shown.map(({ o, what, from, to }) => ({ what, name: o.name, region: o.region, kind: [o.kind, o.sale].filter(Boolean).join(" "), from, to, open_now: from <= today, winners: o.winners, number: o.number, ...(told.get(o.number) ?? {}) }));
  return { ...got[0]!.env, params: { ...(a.kind !== undefined ? { kind: a.kind } : {}), ...(a.region !== undefined ? { region: a.region } : {}) }, data: { today, total: all.length, rows }, note: [
    `${all.length === 0 ? "none: " : ""}청약 on 청약홈 (${kinds.join(", ")}; ${a.region ?? "전국"}) open on ${today} or still to come, the first to open first; from and to are the days to apply, for each round its own day within them`,
    ...(rows.some((r) => /국민/.test(r.kind)) ? ["those of kind 국민 are public homes, and LH, SH or GH takes the applications of many on its own site: the days here can then be of 사전청약 winners too, so before telling a day look at applyhome_results({\"number\": \"<number>\"}) (applications_taken_by)"] : []),
    ...(first.some((x) => told.has(x.o.number)) ? ["homes and prices of an 아파트 are by 전용면적; prices is what the dearest home of each type was offered for (from the cheapest type of that size to the dearest), without options and 발코니 확장, so no other call is needed for them"] : []),
    ...(kinds.some((k) => k !== "무순위") ? [`each type by itself, 특별공급, and the prices of ${kinds.includes("오피스텔") ? "an 오피스텔 or " : ""}an 아파트 whose line has none: applyhome_results({"number": "<number>"})`] : []),
    ...(kinds.includes("무순위") ? ["of 무순위 the price, the floor and who may apply (as a rule without a home, sometimes only people of the city) are in the notice alone: read_url({\"url\": \"<notice>\", \"max_chars\": 60000}), under 공급금액 or 분양가격; 무순위 a builder sells by itself (임의공급) need not be here"] : []),
    "notices of LH and SH that take applications on their own sites are not all here", ...(shown.length < all.length ? [a.size < 100 ? "more: size up to 100" : "100 is the most: for the others give a region or one kind"] : []),
  ].join(". ") };
}

export const applyhome: ConnectorModule = {
  tools: {
    open: { description: "Which 청약 one can apply for now or in the days to come, by 시·도, from the official 청약홈: 아파트, 무순위 (줍줍, 잔여세대, 계약취소) and 오피스텔·민간임대, with the days, the homes, the 분양가 by size (아파트) and the winners' day (\"이번 주 청약\", \"줍줍 뭐 있어\", \"무순위 청약 일정\").", input: OPEN, effect: "read", handler: open },
    ranking: { description: "Which new apartments of a 시·도 or the whole country were the hardest to get, or stayed unfilled (청약 미달), in one call: by 청약 경쟁률, by the highest 당첨 가점 or by 커트라인, of this year or the months asked (\"올해 서울 청약 경쟁률 제일 높은 곳\", \"가점 제일 높았던 아파트\").", input: RANK, effect: "read", handler: ranking },
    results: { description: "What a new apartment was offered for and who got it, from the official 청약홈, also years later: 분양가 of each type, 청약 경쟁률, 당첨 가점 (lowest, average), 공급세대수, 입주예정월. \"래미안 레벤투스 분양가 얼마였어\", \"청약 당첨 커트라인\", or the list of a 시·도 by month. By name or number also 오피스텔, 민간임대 and 무순위.", input: INPUT, effect: "read", handler: results },
  },
};
