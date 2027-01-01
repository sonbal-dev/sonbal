// hogangnono: what 호갱노노 (hogangnono.com) counts and no other site here does: visitors of a complex, leases below the
// deposit of two years before, buyers from outside, clusters of 학원, pay by place of work. No
// public API; these are the addresses of its own pages. What its users wrote is left out.
import { dayOfMonth } from "../src/connectors/dated.js";
import { validateInput } from "../src/connectors/input.js";
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { standsIn, stem, veryNameFirst } from "../src/connectors/korean-names.js";
import { mapOffers, mapSpot } from "../src/connectors/map-spot.js";
import type { InputField } from "../src/connectors/schema.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";
import { REGIONS, formerlySaid, regionsNamed } from "./datagokr-regions.js";
import { dealsOf } from "./ministry-deals.js";
import { areaNamed, isArea, type Area } from "./valuemap.js";

type Row = Record<string, unknown>;
type Args = Record<string, unknown>;
const LAT_KM = 111, LNG_KM = 88;
const bad = (error: string, next?: string[]): Envelope => ({ ok: false, cause: "bad_request", error, ...(next ? { next_steps: next } : {}) }) as Envelope;
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
/** The site writes midnight in Korea as 15:00Z of the day before. */
const day = (x: unknown): string | null => { const t = Date.parse(String(x ?? "")); return Number.isNaN(t) ? null : new Date(t + 9 * 3_600_000).toISOString().slice(0, 10); };
const inner = (env: Envelope): unknown => (isRecord(env.data) ? env.data.data : undefined);
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRecord) : []);
async function read(ctx: ConnectorContext, path: string, params: Record<string, string> = {}): Promise<Envelope> { return ctx.get("hogangnono", path, { params }); }

/** One 시군구 by name: its ten digits and what it is called. */
function district(said: string): { code: string; name: string } | Envelope {
  const text = said.trim(), old = formerlySaid(text); if (old !== undefined) return bad(old.error, old.now.map((n) => `region: "${n}"`));
  const found = regionsNamed(text);
  if (found.length === 1) return { code: `${found[0]!.code}00000`, name: `${found[0]!.province} ${found[0]!.name}` };
  return bad(found.length === 0 ? `no 시, 군 or 구 is called "${text}". Give it as "성남시 분당구" or "서울 강남구"; a 동 is too small here.` : `"${text}" stands for ${found.length} districts, and this reads one.`, found.slice(0, 8).map((r) => `region: "${r.province} ${r.name}"`));
}
const isEnv = (x: { code: string; name: string } | Envelope): x is Envelope => "ok" in x;

const plain = (s: string): string => s.replace(/[\s()·-]/g, "").toLowerCase();
/** The site answers any words with complexes that share a syllable: one counts as found only when a word asked is in its name. */
export const isNamed = (name: string, asked: string): boolean => { const n = plain(name), words = asked.split(/\s+/).map(plain).filter((w) => w.length >= 2); return n.length >= 2 && ((n.length > 2 ? plain(asked).includes(n) : words.some((w) => w.startsWith(n) || w.endsWith(n))) || words.some((w) => n.includes(w))); };
/** A name people say and the site does not know (마래푸, 둔촌주공): Naver knows many, and gives today's name with its 동. Taken only when Naver offers one, or when the letters said run through its name. */
export async function properName(ctx: ConnectorContext, said: string): Promise<{ name: string; dong: string } | undefined> {
  const env = await ctx.use("naverland_search", { keyword: said }).catch(() => undefined); if (env === undefined || !env.ok || !isRecord(env.data)) return undefined;
  const list = rows(env.data.list).filter((r) => typeof r.complexName === "string" && typeof r.legalDivisionName === "string"), first = list[0]; if (first === undefined) return undefined;
  const name = plain(String(first.complexName)); let at = 0; const through = [...plain(said)].every((l) => { const i = name.indexOf(l, at); at = i + 1; return i >= 0; });
  return list.length === 1 || through ? { name: String(first.complexName).replace(/\(.*?\)/g, "").trim(), dong: String(first.legalDivisionName).trim().split(/\s+/).at(-1)! } : undefined;
}
/** One complex found with more before the words said ("올림픽선수촌": 평창올림픽선수촌 only) may be another than meant: what Naver has by those words elsewhere. */
export async function maybeMeant(ctx: ConnectorContext, said: string, found: Array<{ name: string; address: string }>): Promise<string | undefined> {
  const only = found[0]; if (found.length !== 1 || plain(only!.name).indexOf(plain(said)) <= 0) return undefined;
  const env = await ctx.use("naverland_search", { keyword: said }).catch(() => undefined); if (env === undefined || !env.ok || !isRecord(env.data)) return undefined;
  const other = rows(env.data.list).filter((r) => typeof r.complexName === "string" && typeof r.legalDivisionName === "string" && !only!.address.includes(String(r.legalDivisionName).trim().split(/\s+/).at(-1)!)).slice(0, 3);
  return other.length === 0 ? undefined : `"${said}" was read as ${only!.name} (${only!.address}), the only one by that name here; if another is meant, Naver also has ${other.map((r) => `${String(r.complexName)} (${String(r.legalDivisionName)})`).join(", ")}: ask with that name`;
}
export const readAs = (said: string, name: string): string => `"${said}" was read as ${name}, the name Naver has for it`;
/** 가락(1차)쌍용아파트 is 가락쌍용1차: the same letters in another order. */
const letters = (s: string): string => [...plain(s).replace(/아파트|단지|차/g, "")].sort().join("");
export const sameLetters = (a: string, b: string): boolean => letters(a).length >= 4 && letters(a) === letters(b);
/**
 * Words asked that neither the name nor the address found has: 풍년마을(현대) was answered with a 현대 in 보령, and 송림마을3단지(우미이노스빌2차) with one in 여수.
 * A number is left aside, as the sites leave out many.
 */
export function unexplained(asked: string, found: { name: string; address: string }): string | undefined {
  if (sameAt(found.name, found.address, asked)) return undefined;
  const name = plain(found.name), rest = asked.replace(/[()]/g, " ").split(/\s+/).flatMap((w) => plain(w).split(name)).map((w) => w.replace(/아파트|\d+(?:단지|차)?/g, "")).filter((w) => w.length >= 2 && !name.includes(w) && !standsIn(found.address, stem(w)));
  return rest.length > 0 ? rest.join(", ") : undefined;
}
/** 분당 시범삼성한신 is 시범단지삼성한신 in 분당구: the place said is left aside. */
export const sameAt = (name: string, address: string, asked: string): boolean => sameLetters(name, asked) || sameLetters(name, asked.split(/\s+/).filter((w) => !standsIn(address, stem(w))).join(""));
interface Complex { id: string; name: string; address: string; households: number | null; built: string | null }
async function complexes(ctx: ConnectorContext, query: string): Promise<{ env: Envelope; list: Complex[] }> {
  const env = await read(ctx, "/api/v2/searches/new", { query }); if (!env.ok) return { env, list: [] };
  const d = inner(env), matched = isRecord(d) && isRecord(d.matched) ? d.matched : {}, apt = isRecord(matched.apt) ? matched.apt.list : undefined;
  const list = rows(apt).map((r) => ({ id: String(r.id), name: String(r.name ?? "").trim(), address: String(r.address ?? "").trim(), households: num(r.household), built: day(r.start_date)?.slice(0, 7) ?? null }));
  return { env, list: veryNameFirst(list, query, (r) => r.name) };
}

/** The complexes of a name, the likeliest first; by the name Naver knows when the site has none. */
async function named(ctx: ConnectorContext, text: string): Promise<{ env: Envelope; list: Complex[]; offered: Complex[]; as?: string; /** Most likely another complex. */ doubtful?: true }> {
  const { env, list } = await complexes(ctx, text); if (!env.ok) return { env, list: [], offered: [] };
  const like = list.filter((r) => isNamed(r.name, text) || sameAt(r.name, r.address, text)), own = like.filter((r) => unexplained(text, r) === undefined); if (own.length > 0) { const as = await maybeMeant(ctx, text, own); return { env, list: own, offered: list, ...(as !== undefined ? { as } : {}) }; }
  const doubt = like[0] === undefined ? undefined : { env, list: like, offered: list, doubtful: true as const, as: `"${text}" was read as ${like[0].name} (${like[0].address}), but "${unexplained(text, like[0])!}" is not in its name or address: it is most likely ANOTHER complex, so give the name with its 동 or as naverland_search has it` };
  const bare = text.replace(/\s*\([^)]*\)/g, "").trim();
  if (bare !== text && plain(bare).length >= 4) { const cut = await complexes(ctx, bare), inside = plain(/\(([^)]*)\)/.exec(text)?.[1] ?? "").replace(/\d+차?$/, "");
    const fits = cut.list.filter((r) => isNamed(r.name, bare) && unexplained(bare, r) === undefined), at = [...fits.filter((r) => inside !== "" && plain(r.name).includes(inside)), ...fits.filter((r) => inside === "" || !plain(r.name).includes(inside))]; if (at.length > 0) return { env: cut.env, list: at, offered: cut.list }; }
  const known = await properName(ctx, text); if (known === undefined) return doubt ?? { env, list: [], offered: list };
  const again = await complexes(ctx, known.name), there = again.list.filter((r) => isNamed(r.name, known.name) && r.address.includes(known.dong));
  return there.length === 0 ? doubt ?? { env, list: [], offered: again.list.length > 0 ? again.list : list } : { env: again.env, list: there, offered: again.list, as: readAs(text, there[0]!.name) };
}

const VISITORS: Record<string, InputField> = { complex: { type: "string", required: true, description: "The complex by name (\"송파 헬리오시티\"), or its id at 호갱노노 as another answer gave it" } };
async function visitors(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(VISITORS, given); if (!v.ok) return bad(v.errors.join("; "));
  const said = String(v.value.complex).trim(); let of: Complex | undefined, others: Complex[] = [], as: string | undefined;
  if (/^[0-9A-Za-z]{4,8}$/.test(said)) of = { id: said, name: said, address: "", households: null, built: null };
  else {
    const got = await named(ctx, said); if (!got.env.ok) return got.env;
    of = got.list[0]; others = got.list.slice(1, 6); as = got.as;
    if (of === undefined) return bad(`호갱노노 finds no complex "${said}"${got.offered.length > 0 ? `; what it offers instead: ${got.offered.slice(0, 5).map((r) => `${r.name} (${r.address})`).join(", ")}` : ""}. Try a part of the name; naverland_search knows other spellings.`);
  }
  const env = await read(ctx, `/api/v2/apts/${of.id}/visitor`); if (!env.ok) return env;
  const d = inner(env), days = rows(isRecord(d) ? d.list : undefined).map((r) => ({ date: day(r.date), visitors: num(r.total) }));
  const sum = (l: typeof days): number => l.reduce((n, r) => n + (r.visitors ?? 0), 0), last = days.slice(-7), before = days.slice(-14, -7);
  return { ...env, params: { complex: said }, data: { complex: of, last_7_days: sum(last), the_7_before: before.length === 7 ? sum(before) : null, days },
    note: [...(as !== undefined ? [as] : []), `how many people looked at ${of.name} at 호갱노노 each day: interest, not sales`, ...(others.length > 0 ? [`other complexes by that name: ${others.map((o) => `${o.name} (${o.address}, id ${o.id})`).join("; ")}`] : [])].join(". ") };
}

const TOPICS = ["생활 인프라", "교통", "주변 자연환경", "학군", "커뮤니티 시설", "주차", "주변 개발 호재", "구조 및 조망", "단지 개발 호재", "소음", "세대 쾌적성", "보안"] as const;
const SAY: Record<string, InputField> = {
  complex: VISITORS.complex!,
  about: { type: "array", items: { type: "string", enum: [...TOPICS] }, description: `Topics: ${TOPICS.join(", ")} (층간소음 is 소음, 관리비 has none). Left out: a summary of each topic, and the newest posts` },
  page: { type: "integer", default: 1, description: "Older posts: 2, 3 ..." },
};
/** Who wrote it is left out: only what was said, and whether the site knows them for a resident. */
const said = (r: Row, answers: number): Row => ({ date: day(r.date), text: r.content, resident: r.isResident === true, likes: num(r.countUp), dislikes: num(r.countDown), ...(answers > 0 && Array.isArray(r.comments) && r.comments.length > 0 ? { answers: rows(r.comments).filter((c) => c.isBlinded !== 1 && c.isDeleted !== 1).slice(0, answers).map((c) => ({ text: c.content, resident: c.isResident === true })) } : {}) });
async function residentsSay(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(SAY, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { complex: string; about?: string[]; page: number }, text = a.complex.trim(); let of: { id: string; name: string; address?: string } | undefined, others: Complex[] = [], as: string | undefined;
  if (/^[0-9A-Za-z]{4,8}$/.test(text)) of = { id: text, name: text };
  else {
    const got = await named(ctx, text); if (!got.env.ok) return got.env;
    const first = got.list[0]; others = got.list.slice(1, 6); as = got.as; if (first !== undefined) of = { id: first.id, name: first.name, address: first.address };
    if (of === undefined) return bad(`호갱노노 finds no complex "${text}". Try a part of the name; naverland_search knows other spellings.`);
  }
  // Signed out, the site says 401 and Sonbal tells what to ask of the user; Naver's posts are open to all.
  const page = async (path: string, params: Record<string, string>): Promise<Envelope> => {
    const env = await ctx.get("hogangnono", path, { params, site: true });
    return env.ok || env.cause !== "needs_user" ? env : { ...env, next_steps: [...(Array.isArray(env.next_steps) ? env.next_steps.map(String) : []), `Without a sign-in: naverland_search({"keyword": "${of!.name}"}), then naverland_what_residents_say({"complex": <complexNumber>}) has the posts of Naver, fewer and open to all`] };
  };
  const live = (l: unknown): Row[] => rows(l).filter((r) => r.isBlinded !== 1 && r.isDeleted !== 1 && r.isBlocked !== 1);
  const newest = a.about === undefined ? await page(`/api/v2/apts/${of.id}/reviews`, { orderType: "2", page: String(a.page) }) : undefined; if (newest !== undefined && !newest.ok) return newest;
  const d: unknown = newest === undefined ? {} : inner(newest), info: Row = isRecord(d) && isRecord(d.summaryInfo) ? d.summaryInfo : {}, has: string[] = Array.isArray(info.categories) ? info.categories.map(String) : [];
  // One request a topic, one in two seconds: eight at once is what a call has time for.
  const ask = a.about ?? (a.page > 1 ? [] : has.slice(0, 8)), topics: Row[] = []; let env = newest;
  for (const t of ask) {
    const got = await page(`/api/v2/searches/apts/${of.id}/reviews/summaries`, { category: t, page: String(a.about === undefined ? 1 : a.page), sort: "score" });
    if (!got.ok) { if (topics.length === 0 && env === undefined) return got; topics.push({ topic: t, not_read: got.error }); continue; }
    env ??= got; const g = inner(got), x = isRecord(g) ? g : {};
    topics.push({ topic: t, posts: num(x.total), summary: x.categorySummary ?? null, ...(a.about !== undefined ? { rows: live(x.data).map((r) => said(r, 3)) } : {}) });
  }
  if (env === undefined) return bad("nothing was asked");
  const total = isRecord(d) ? num(d.total) : null, left = a.about === undefined && a.page === 1 ? has.slice(8) : [];
  return { ...env, params: { complex: text }, data: { complex: of, ...(total !== null ? { posts: total } : {}), ...(topics.length > 0 ? { topics } : {}), ...(newest !== undefined ? { newest: live(isRecord(d) ? d.data : undefined).map((r) => said(r, 1)) } : {}) }, note: [
    ...(as !== undefined ? [as] : []), "What unnamed people wrote at 호갱노노 and 호갱노노's own summary of it, not facts: owners praise, buyers run it down, and many posts are about prices only; go by what several say, and by resident: true",
    ...(topics.length > 0 && a.about === undefined ? ["the posts of a topic: about: [\"주차\"]"] : []), ...(left.length > 0 ? [`more topics: ${left.join(", ")}`] : []),
    ...(newest !== undefined && has.length === 0 && a.page === 1 ? ["a complex with few posts has no summary by topic"] : []),
    ...(others.length > 0 ? [`other complexes by that name: ${others.map((o) => `${o.name} (${o.address}, id ${o.id})`).join("; ")}`] : [])].join(". ") };
}

const WHEN = { now: "0", yesterday: "2", last_week: "4", last_month: "6" } as const;
const POPULAR: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "전국 (the whole country), a 구 (\"송파구\": its 동 are read one after another and put together, some 2 s each) or one 동 with its 구: \"강남구 대치동\"" },
  when: { type: "string", default: "last_week", enum: Object.keys(WHEN), words: { 지금: "now", 실시간: "now", 어제: "yesterday", 지난주: "last_week", 이번주: "last_week", 지난달: "last_month", 이번달: "last_month" }, description: "now, yesterday, last_week or last_month" },
};
async function popular(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(POPULAR, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; when: keyof typeof WHEN }; let parts = [{ code: "0000000000", name: "" }], name = "전국";
  if (a.region.trim() !== "전국") {
    const area = await areaNamed(ctx, a.region); if (!isArea(area)) return area; ({ parts, name } = area);
    // The site ranks the country or one 동 and has nothing for a 구; each 동 comes with its numbers of visitors, so they can be put together.
    if (parts.length > MOST_DONGS) return bad(`호갱노노 ranks 전국 or one 동, and ${name} has ${parts.length} of them, too many for one call (${MOST_DONGS}).`, [`the complexes of it among the first 100 of the country: {"region": "전국", "where": {"region": "~${name.split(" ").at(-1)!}"}}`, ...parts.slice(0, 5).map((p) => `one 동: {"region": "${name} ${p.name}"}`)]);
  }
  let env: Envelope | undefined, period: Row = {}; const all: Row[] = [];
  for (const p of parts) {   // one by one: the site takes one in 2 s, and what would wait long is refused
    env = await read(ctx, "/api/v2/ranks/popular", { rankDateType: WHEN[a.when], regionCode: p.code }); if (!env.ok) return env;
    const d = inner(env), body = isRecord(d) ? d : {}; if (isRecord(body.period)) period = body.period;
    all.push(...rows(body.overall).map((r) => ({ rank: num(r.rank), name: r.name, region: r.regionName, visitors: num(r.visitor), rank_before: num(r.prevRank), id: r.hash })));
  }
  const merged = parts.length > 1, list = merged ? [...new Map(all.map((r) => [String(r.id), r])).values()].sort((x, y) => Number(y.visitors ?? 0) - Number(x.visitors ?? 0)).slice(0, 100).map(({ rank_before: _, ...r }, i) => ({ ...r, rank: i + 1 })) : all;
  return { ...env!, params: { region: a.region, when: a.when }, data: { rows: list }, note: `${list.length === 0 ? "none given: " : ""}the complexes most people looked at at 호갱노노, ${name}, ${day(period.startDate) ?? ""} to ${day(period.endDate) ?? ""}: interest, not trades (asil_ranking has those)${merged ? `. The site ranks each 동 alone; here its ${parts.length} 동 are put together by visitors` : ""}` };
}
/** 동 read for one ranking: the site takes 20 requests a minute. */
const MOST_DONGS = 20;

const REVERSED: Record<string, InputField> = {
  region: { type: "string", required: true, description: "One 시, 군 or 구: \"성남시 분당구\", \"서울 송파구\"" },
  months: { type: "integer", default: 3, description: "Leases of the last 3 to 6 months" },
  name: { type: "string", description: "Only complexes with this in the name" },
  size: { type: "integer", default: 40, max: 200, description: "How many leases, the largest fall first" },
};
/** The 전세 the ministry has of a 구 in some months, by day, deposit and floor; undefined where it could not be read. One with a monthly rent stands under "월세|" and its key. */
async function leasesOf(ctx: ConnectorContext, code: string, months: string[], kind: "rent" | "villaRent" = "rent"): Promise<Map<string, Row[]> | undefined> {
  const deals = await dealsOf(ctx, kind, code, months); if (deals === undefined) return undefined;
  const by = new Map<string, Row[]>();
  for (const d of deals) { const k = [...(d.rent > 0 ? ["월세"] : []), d.date, d.won, d.floor].join("|"); by.set(k, [...(by.get(k) ?? []), { kind: d.kind, from: d.from, name: d.name, rent: d.rent }]); }
  return by;
}
async function reversed(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(REVERSED, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; months: number; name?: string; size: number };
  if (a.months < 3 || a.months > 6) return bad(`months is 3 to 6 here; ${a.months} is not.`);
  const at = district(a.region); if (isEnv(at)) return at;
  const all: Row[] = []; let env: Envelope = bad("nothing was asked"), more = false, twice = 0;
  for (let page = 1; page <= 12; page++) {
    env = await read(ctx, "/api/v2/negative-rents", { regionCode: at.code, period: String(a.months), page: String(page) }); if (!env.ok) return env;
    const d = inner(env), list = rows(isRecord(d) ? d.list : undefined), key = (r: Row): string => JSON.stringify([r.aptHash, r.deposit, r.floor, r.date, r.mergedNo]), had = new Set(all.map(key)), next = list.filter((r) => !had.has(key(r))), fresh = [...new Map(next.map((r) => [key(r), r])).values()];
    // The ministry lists some leases twice (59 of the 1,020 of 분당구 in September 2026, 44 of 1,429 of 노원구 in October), and 호갱노노 with it.
    twice += next.length - fresh.length;
    all.push(...fresh); more = list.length >= 20 && fresh.length > 0; if (!more) break;
  }
  // 호갱노노 sets each lease against the mean of its size two years before. On 2026-12-30 most of 노원구 were renewals, many for more than that home paid before.
  const dates = all.map((r) => day(r.date)).filter((d): d is string => d !== null), months = [...new Set(dates.map((d) => d.slice(0, 7).replace("-", "")))], known = all.length === 0 ? undefined : await leasesOf(ctx, at.code.slice(0, 5), months);
  // Some of its 단지 are 연립, whose leases the ministry keeps apart (벽산빌리지 in 연수구): looked up only where one is missing.
  const keyOf = (r: Row): string => [day(r.date), num(r.deposit), num(r.floor)].join("|");
  if (known !== undefined && all.some((r) => !known.has(keyOf(r)))) for (const [k, l] of await leasesOf(ctx, at.code.slice(0, 5), months, "villaRent") ?? []) if (!known.has(k)) known.set(k, l);
  const lease = (r: Row): Row => {
    // Two complexes can have a lease of one day, floor and deposit (판교원마을7단지 and 이매촌한신, 2026-07-04): then the one of its name.
    const front = (x: unknown): string => String(x ?? "").replace(/[^0-9A-Za-z가-힣]/g, "").slice(0, 3), here = known?.get(keyOf(r)) ?? [], own = here.filter((x) => front(x.name) === front(r.aptName)), both = own.length > 0 ? own : here, told = both.filter((x) => x.kind !== ""), same = told.length > 0 ? told : both, one = new Set(same.map((x) => `${String(x.kind)}|${String(x.from)}`)).size === 1 ? same[0]! : undefined;
    return one === undefined ? { contract: null, renewed_from: null } : { contract: one.kind === "" ? null : one.kind, renewed_from: one.kind === "갱신" && !(Number(one.from) * 20 < (num(r.deposit) ?? 0)) ? one.from : null };   // 75 before 7,000 in the ministry's list (삼호4, 2026-11-02): typed wrong
  };
  // The first of 분당구 on 2026-12-31, 시범우성 "from 10.75억 to 5.5억", stands at the ministry a second time, with 150만 a month: a 반전세.
  const rentOf = (r: Row): number | undefined => {
    const front = (x: unknown): string => String(x ?? "").replace(/[^0-9A-Za-z가-힣]/g, "").slice(0, 3), here = known?.get(keyOf(r)) ?? [], own = here.filter((x) => front(x.name) === front(r.aptName)), names = new Set((own.length > 0 ? own : here).map((x) => x.name));
    return names.size !== 1 ? undefined : (known?.get(`월세|${keyOf(r)}`) ?? []).find((x) => names.has(x.name))?.rent as number | undefined;
  };
  const kept = all.filter((r) => a.name === undefined || plain(String(r.aptName ?? "")).includes(plain(a.name))).sort((x, y) => (num(y.depositDiff) ?? 0) - (num(x.depositDiff) ?? 0));
  const list = kept.slice(0, a.size).map((r) => { const now = num(r.deposit), fall = num(r.depositDiff); return { date: day(r.date), name: r.aptName, pyeong: num(r.py), floor: num(r.floor), "deposit_만원": now, "fall_만원": fall, "before_만원": now === null || fall === null ? null : now + fall, ...(known !== undefined ? { contract: lease(r).contract, "renewed_from_만원": lease(r).renewed_from } : {}), ...(rentOf(r) !== undefined ? { "with_monthly_rent_만원": rentOf(r) } : {}), id: r.aptHash }; });
  const every = known === undefined ? [] : kept.map((r) => ({ now: num(r.deposit) ?? 0, ...lease(r) }) as { now: number; contract: unknown; renewed_from: unknown }), renewed = every.filter((r) => r.contract === "갱신"), from = renewed.filter((r) => typeof r.renewed_from === "number");
  const contracts = known === undefined || kept.length === 0 ? undefined : { new: every.filter((r) => r.contract === "신규").length, renewed: renewed.length, renewed_for_more: from.filter((r) => r.now > Number(r.renewed_from)).length, renewed_for_the_same: from.filter((r) => r.now === r.renewed_from).length, renewed_for_less: from.filter((r) => r.now < Number(r.renewed_from)).length, not_known: every.filter((r) => r.contract === null).length };
  return { ...env, params: { region: a.region, months: a.months }, data: { total: kept.length, ...(contracts !== undefined ? { contracts } : {}), rows: list }, note: [kept.length === 0 ? `호갱노노 lists no such lease in ${at.name}` : `전세 signed in ${at.name} in the last ${a.months} months below what the same size of the complex cost two years before on the average (before_만원; 호갱노노 calls them 역전세), the largest fall first; pyeong is the 공급 평`,
    ...(kept.length === 0 ? [] : contracts !== undefined ? [`NOT each is a deposit that fell: contract (신규, 갱신) and renewed_from_만원, what the same home paid before, are the ministry's. A 갱신 for as much or more is no 역전세; one for less is, and a 신규 is a new lease under the old average. contracts counts them, null: the ministry has the lease and leaves that empty, or has two that differ; the deposit is right all the same`, ...(list.some((r) => "with_monthly_rent_만원" in r) ? ["with_monthly_rent_만원: the ministry has the same lease (day, floor and deposit) also with this rent a month, so it is most likely a 반전세 and its deposit did not fall by so much: do not name it as a 역전세"] : [])] : ["NOT each is a deposit that fell: a renewal of a cheap old lease is among them, and the ministry's contracts, which tell, could not be read: datagokr_apt_rents has contractType and preDeposit"]), ...(twice > 0 ? [`${twice} listed twice there (same home size, day, floor and deposit) are counted once`] : []), ...(more ? ["there are more than were read: name narrows them"] : []), ...(kept.length > list.length ? [`${kept.length - list.length} more: size`] : [])].join(". ") };
}

const OUTSIDE: Record<string, InputField> = {
  by: { type: "string", default: "highest", enum: ["highest", "risen"], words: { 높은: "highest", 증가: "risen", 급증: "risen" }, description: "highest: the largest share of outside buyers; risen: where the share grew most against the month before" },
  month: { type: "string", description: "YYYY-MM. Left out: the newest there is (one to three months back)" },
};
/** Sales a district must have had in the month to stand in the official order. */
const FEW_SALES = 30;
/** 충청북도 청주시 상당구 as the statistics office writes it: 충북>청주시>상당구. */
const officialName = (region: string): string => region.trim().split(/\s+/).map((w, i) => (i > 0 ? w : /^(?:충청|전라|경상)[남북]/.test(w) ? w[0]! + w[2]! : w.slice(0, 2))).join(">");
/**
 * Who bought the 아파트 of every district in one month (매매 alone, 한국부동산원 A_2024_00609): the share of buyers from outside its 시·도. The figures of 호갱노노
 * agree with none of the official tables: 송파구 of 2026-10 has 464 and 29.7 % there, 200 sales and 24.5 % here, and 강화군, third there with 40 %, 13 sales and none from outside.
 */
async function officialBuyers(ctx: ConnectorContext, month: string): Promise<Map<string, { percent: number; from_seoul: number; from_elsewhere: number; sales: number }> | undefined> {
  if (!ctx.usable("rone")) return undefined;
  const parts = new Map<string, Record<string, number>>();
  for (let page = 1, got = 0; page <= 4; page++) {
    const env = await ctx.get("rone", "/r-one/openapi/SttsApiTblData.do", { params: { STATBL_ID: "A_2024_00609", DTACYCLE_CD: "MM", WRTTIME_IDTFR_ID: month.replace("-", ""), ITM_ID: "100001", pIndex: String(page), pSize: "1000", Type: "json" } });
    const both = env.ok && isRecord(env.data) ? rows(env.data.SttsApiTblData) : [], list = rows(both.find((x) => Array.isArray(x.row))?.row), head = both.find((x) => Array.isArray(x.head));
    for (const r of list) { const at = String(r.GRP_FULLNM ?? ""), of = parts.get(at) ?? {}; of[String(r.CLS_ID)] = num(r.DTA_VAL) ?? 0; parts.set(at, of); }
    got += list.length; if (list.length === 0 || got >= (num(rows(head?.head)[0]?.list_total_count) ?? 0)) break;
  }
  if (parts.size === 0) return undefined;
  const names = [...parts.keys()], out = new Map<string, { percent: number; from_seoul: number; from_elsewhere: number; sales: number }>();
  for (const [at, of] of parts) {
    if ((!at.includes(">") && at !== "세종") || names.some((n) => n.startsWith(`${at}>`))) continue;   // a 시·도, or a 시 whose 구 are there
    const sales = of["500001"] ?? 0, seoul = of["500004"] ?? 0, other = of["500005"] ?? 0; if (sales > 0) out.set(at, { percent: Math.round(((seoul + other) / sales) * 1000) / 10, from_seoul: seoul, from_elsewhere: other, sales });
  }
  return out;
}
async function outside(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(OUTSIDE, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { by: string; month?: string };
  if (a.month !== undefined && !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(a.month)) return bad(`month is YYYY-MM; "${a.month}" is none.`);
  const env = await read(ctx, "/api/v2/trades/ratios/region-ranks", { type: a.by === "highest" ? "1" : "2", ...(a.month !== undefined ? { date: a.month.replace("-", "") } : {}) }); if (!env.ok) return env;
  const list = rows(inner(env)).map((r) => ({ region: r.region, percent: num(r.percent), change_points: num(r.diffPercent), from_seoul: num(r.seoul), from_elsewhere: num(r.etc), trades: num(r.total), month: day(r.date)?.slice(0, 7) ?? null }));
  // The official count of the same month beside each, and its own order of the newest month, which is out before 호갱노노 has it.
  const its = list[0]?.month ?? undefined, same = its === undefined ? undefined : await officialBuyers(ctx, its), last = new Date(ctx.now() + 9 * 3_600_000), before = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const newer = a.month === undefined && its !== undefined && before > its ? await officialBuyers(ctx, before) : undefined, official = newer ?? same, of = newer !== undefined ? before : its;
  const told = same === undefined ? list : list.map((r) => { const o = same.get(officialName(String(r.region))); return { ...r, official_percent: o?.percent ?? null, official_sales: o?.sales ?? null }; });
  const order = official === undefined || a.by !== "highest" ? undefined : [...official].filter(([, o]) => o.sales >= FEW_SALES).sort((x, y) => y[1].percent - x[1].percent).slice(0, 20).map(([region, o]) => ({ region: region.replace(/>/g, " "), ...o }));
  return { ...env, params: { by: a.by, ...(a.month !== undefined ? { month: a.month } : {}) }, data: { ...(order !== undefined ? { official: { source: "한국부동산원 R-ONE, 매입자거주지별 아파트매매거래현황 (A_2024_00609): https://www.reb.or.kr/r-one/openapi/SttsApiTblData.do", month: of, rows: order } } : {}), rows: told }, note: list.length === 0 ? `no such figures for ${a.month ?? "now"}; the newest are one to three months back.` : `외지인 매수: apartments that passed to people living outside the district's own 시·도. ${order !== undefined ? `Answer from official: the sales (매매) of ${of} by the 한국부동산원, districts with ${FEW_SALES} sales or more, the largest share first. ` : ""}rows: the first ${list.length} districts as 호갱노노 counts them for ${list[0]!.month ?? "that month"}, more than the sales alone (it does not say what; 증여 and 분양권 must be among them)${same !== undefined ? ", official_percent and official_sales beside them: where the two are far apart, tell the official one" : ""}. Any other, and the official count month by month: rone_data({"table": "A_2024_00609", "cycle": "MM", "region": "청주시 흥덕구", "item": "100001", "start": "<YYYYMM>", "end": "<YYYYMM>"}). change_points: percentage points against the month before. A district with few trades swings far, and one company that buys a whole building counts as so many buyers` };
}

const AROUND: Record<string, InputField> = {
  near: { type: "string", required: true, description: "A 구, 시 or 군 whole (\"대구 수성구\"), a 동 with its 구 (\"강남구 대치동\"), a station, a complex, an address or any place on Kakao Map, or \"latitude,longitude\"" },
  within_m: { type: "integer", default: 1500, max: 5000, description: "How far from it, in metres, at most 5000; not for a 구, 시 or 군, which is given whole" },
};
/** A map in parts of 20 km at most: of 양평군 whole the site says to zoom in. */
const TILE_KM = 20;
function tiles(b: { west: number; east: number; south: number; north: number }): Array<Record<string, string>> {
  const nx = Math.ceil(((b.east - b.west) * LNG_KM) / TILE_KM), ny = Math.ceil(((b.north - b.south) * LAT_KM) / TILE_KM), w = (b.east - b.west) / nx, h = (b.north - b.south) / ny;
  return Array.from({ length: nx * ny }, (_, i) => { const x = b.west + (i % nx) * w, y = b.south + Math.floor(i / nx) * h; return { startX: x.toFixed(6), endX: (x + w).toFixed(6), startY: y.toFixed(6), endY: (y + h).toFixed(6), map: "google", level: "15", screenWidth: "1600", screenHeight: "1200" }; });
}
/** What stands on the map in every part of it, each once. */
async function onMap(ctx: ConnectorContext, path: string, s: Spot, more: Record<string, string>, of: (inner: unknown) => Row[]): Promise<{ env: Envelope; list: Row[] }> {
  let env: Envelope = bad("nothing was asked"); const by = new Map<string, Row>();
  for (const b of s.boxes) { env = await read(ctx, path, { ...b, ...more }); if (!env.ok) return { env, list: [] }; for (const r of of(inner(env))) by.set(String(r.id ?? JSON.stringify(r)), r); }
  return { env, list: [...by.values()] };
}
async function around(given: Args, ctx: ConnectorContext): Promise<Spot | Envelope> {
  const v = validateInput(AROUND, given); if (!v.ok) return bad(v.errors.join("; "));
  const near = String(v.value.near).trim(), km = Number(v.value.within_m) / 1000, said = /^(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/.exec(near);
  // "대전 유성구" was taken for a 단지 of like name in 동구, and "대구 수성구" for a spot in 수성동, far from the 367 학원 of 범어동.
  if (!said && !/역$/.test(near) && regionsNamed(near).length > 0) {
    const area = await areaNamed(ctx, near); if (!isArea(area)) return area;
    const y = area.parts.map((d) => d.y), x = area.parts.map((d) => d.x), py = 2 / LAT_KM, px = 2 / LNG_KM;
    return { y: (Math.min(...y) + Math.max(...y)) / 2, x: (Math.min(...x) + Math.max(...x)) / 2, name: area.name, km, area, boxes: tiles({ west: Math.min(...x) - px, east: Math.max(...x) + px, south: Math.min(...y) - py, north: Math.max(...y) + py }) };
  }
  let spot = said ? { name: near, y: Number(said[1]), x: Number(said[2]) } : /\s\S+[동읍면리가]$/.test(near) ? await areaNamed(ctx, near).then((p) => (isArea(p) ? { name: p.name, y: p.parts.reduce((n, d) => n + d.y, 0) / p.parts.length, x: p.parts.reduce((n, d) => n + d.x, 0) / p.parts.length } : undefined)) : undefined;
  spot ??= await mapSpot(ctx, near);
  if (spot === undefined) { const got = await named(ctx, near), own = got.doubtful ? undefined : got.list[0]; if (own !== undefined) spot = await mapSpot(ctx, own.address); }
  if (spot === undefined || !(spot.y > 32 && spot.y < 40 && spot.x > 124 && spot.x < 132)) return bad(`no one place "${near}" is known here. Give a 동 with its 구, an address, or "latitude,longitude"${ctx.usable("kakao") ? "" : "; other names need the Kakao key (secret_request(\"kakao\"))"}.${await mapOffers(ctx, near)}`);
  const dy = km / LAT_KM, dx = km / LNG_KM;
  return { ...spot, km, boxes: tiles({ west: spot.x - dx, east: spot.x + dx, south: spot.y - dy, north: spot.y + dy }) };
}
type Spot = { y: number; x: number; name: string; km: number; boxes: Array<Record<string, string>>; /** A whole district instead of a circle. */ area?: Area };
const isSpot = (x: Spot | Envelope): x is Spot => typeof (x as Spot).km === "number";
const metres = (s: Spot, y: unknown, x: unknown): number => Math.round(Math.hypot((Number(y) - s.y) * LAT_KM, (Number(x) - s.x) * LNG_KM) * 1000);

async function academies(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const s = await around(given, ctx); if (!isSpot(s)) return s;
  const { env, list: found } = await onMap(ctx, "/api/map/academy/bounding", s, {}, rows); if (!env.ok) return env;
  const list = found.map((r) => { const c = isRecord(r.center) ? r.center : {}; return { dong: r.regionName, academies: num(r.academies_count), metres: metres(s, c.y, c.x), rank_in_sido: num(r.sidoRank), rank_in_sigungu: num(r.sigunguRank), at: `${Number(c.y).toFixed(5)},${Number(c.x).toFixed(5)}`, y: Number(c.y), x: Number(c.x) }; })
    .filter((r) => (s.area === undefined ? r.metres <= s.km * 1000 : s.area.parts.some((d) => (plain(d.name).startsWith(plain(String(r.dong))) || d.name.split(" ").includes(String(r.dong))) && Math.hypot((r.y - d.y) * LAT_KM, (r.x - d.x) * LNG_KM) < 6))).map(({ y: _y, x: _x, metres: m, ...r }) => (s.area === undefined ? { ...r, metres: m } : r)).sort((x, y) => (y.academies ?? 0) - (x.academies ?? 0));
  return { ...env, params: { near: given.near, ...(s.area === undefined ? { within_m: s.km * 1000 } : {}) }, data: { rows: list }, note: `학원가: places where 학원 stand close together ${s.area === undefined ? `within ${s.km * 1000} m of ${s.name}` : `in ${s.name}, the whole of it`}, the largest first; academies is how many there, ${s.area === undefined ? "metres the distance to the middle of the cluster, " : ""}the ranks by number of 학원 in its 시·도 and 시군구` };
}
async function incomes(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const s = await around(given, ctx); if (!isSpot(s)) return s;
  const { env, list: found } = await onMap(ctx, "/api/v2/incomes/bounding", s, { aptType: "-1", gapPriceFrom: "0", gapPriceTo: "151000" }, (d) => rows(isRecord(d) ? d.incomeClusters : undefined)); if (!env.ok) return env;
  const list = found.map((r) => ({ dong: isRecord(r.content) ? r.content.shortName : null, average_yearly_pay: num(r.averageYearlyIncome), workers: num(r.workers), code: String(r.regionCode ?? ""), metres: metres(s, r.lat, r.lng) }))
    .filter((r) => (s.area === undefined ? r.metres <= s.km * 1000 : s.area.codes.some((c) => r.code.startsWith(c.slice(0, 5))))).map(({ code: _code, metres: m, ...r }) => (s.area === undefined ? { ...r, metres: m } : r)).sort((x, y) => (y.average_yearly_pay ?? 0) - (x.average_yearly_pay ?? 0));
  return { ...env, params: { near: given.near, ...(s.area === undefined ? { within_m: s.km * 1000 } : {}) }, data: { rows: list }, note: `직장인 연봉: the average yearly pay in 원 of the people who work in each 동 (not of those who live there), and how many they are, ${s.area === undefined ? `within ${s.km * 1000} m of ${s.name} (by the middle of the 동)` : `in ${s.name}, every 동 the site has`}; 호갱노노's own estimate` };
}

const MOVES: Record<string, InputField> = {
  region: { type: "string", default: "전국", description: "전국, a 시·도 (서울), a 시, 구 or 군 (성남시, 송파구) or a 동 (송파구 잠실동)" },
  deal: { type: "string", default: "매매", enum: ["매매", "전세"], words: { sale: "매매", jeonse: "전세" }, description: "매매 or 전세 (월세 is not in it)" },
  from: { type: "string", description: "First day the trades came out, YYYY-MM-DD, since 2025-01. Left out with to: the newest day there is" },
  to: { type: "string", description: "Last day. Left out: today" },
  by: { type: "string", enum: ["day", "week", "month"], words: { 일별: "day", 주별: "week", 월별: "month" }, description: "Counts of each day, week or month between from and to besides, at most 14 of them: how the share of rises moves" },
};
/** The code of a place as the site takes it: the first digits of the 법정동코드, two for a 시·도, four for a 시 of several 구. "" is the country. */
async function placeCodes(ctx: ConnectorContext, said: string): Promise<{ codes: string[]; name: string } | Envelope> {
  const text = said.trim(); if (/^(?:전국|한국|대한민국)$/.test(text)) return { codes: [""], name: "전국" };
  const found = formerlySaid(text) === undefined ? regionsNamed(text) : [], first = found[0];
  if (first !== undefined && found.every((r) => r.province === first.province) && found.length > 1) {
    if (found.length === REGIONS.filter((r) => r.province === first.province).length) return { codes: [first.code.slice(0, 2)], name: first.province };
    const four = first.code.slice(0, 4); if (found.every((r) => r.code.startsWith(four))) return { codes: [four], name: text };
    if (found.length <= 8) return { codes: found.map((r) => r.code), name: `${text} (${found.map((r) => r.name).join(", ")})` };
  }
  if (found.length === 1) return { codes: [first!.code], name: `${first!.province} ${first!.name}` };
  const at = await areaNamed(ctx, text); if (!isArea(at)) return at;
  // An 읍 or 면 comes as its 리: the eight digits they share are the 읍.
  const codes = [...new Set(at.parts.map((x) => (at.parts.length > 1 && at.parts.every((y) => y.code.startsWith(x.code.slice(0, 8))) ? x.code.slice(0, 8) : x.code)))];
  return codes.length <= 8 ? { codes, name: at.name } : bad(`${at.name} is ${codes.length} places here; ask for its 구, 시 or 군.`);
}
async function newTrades(given: Args, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(MOVES, given); if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value as { region: string; deal: string; from?: string; to?: string; by?: "day" | "week" | "month" }, real = (x: string | undefined): boolean => x === undefined || day(`${x}T00:00:00+09:00`) === x, iso = (t: number): string => new Date(t).toISOString().slice(0, 10), at = (x: string): number => Date.parse(`${x}T00:00:00Z`), DAY = 86_400_000;
  a.from = dayOfMonth(a.from, false); a.to = dayOfMonth(a.to, true);
  if (!real(a.from) || !real(a.to)) return bad("from and to are days, YYYY-MM-DD.");
  const today = iso(ctx.now() + 9 * 3_600_000), to = a.to ?? today, from = a.from ?? (a.to !== undefined ? a.to : today); if (from > to) return bad(`from (${from}) is after to (${to}).`);
  if (a.by !== undefined && a.from === undefined) return bad("by needs from: the first day of what is counted.");
  const place = await placeCodes(ctx, a.region); if ("ok" in place) return place;
  let env: Envelope = bad("nothing was asked");
  interface Got { up: number; down: number; same: number; all: number; asc: Row[]; desc: Row[]; top: Row[] }
  const ask = async (first: string, last: string): Promise<Got | undefined> => {
    const sum: Got = { up: 0, down: 0, same: 0, all: 0, asc: [], desc: [], top: [] };
    for (const code of place.codes) {
      const got = await read(ctx, "/api/v2/housing-fluctuations/summary", { tradeType: a.deal === "전세" ? "1" : "0", from: first, to: last, ...(code !== "" ? { regionCode: code } : {}) }); env = got; if (!got.ok) return undefined;
      const d = inner(got), o = isRecord(d) ? d : {}, list = (k: string): Row[] => rows(isRecord(o[k]) ? (o[k] as Row).records : undefined);
      sum.up += num(o.ascCount) ?? 0; sum.down += num(o.descCount) ?? 0; sum.same += num(o.unchangedCount) ?? 0; sum.all += num(o.totalCount) ?? 0; sum.asc.push(...list("asc")); sum.desc.push(...list("desc")); sum.top.push(...list("top"));
    }
    return sum;
  };
  const share = (g: { up: number; down: number }): number | null => (g.up + g.down === 0 ? null : Math.round((g.up / (g.up + g.down)) * 1000) / 10), counts = (g: Got): Row => ({ trades: g.all, up: g.up, down: g.down, same: g.same, up_percent: share(g) });
  let first = from, last = to, whole = await ask(first, last); if (whole === undefined) return env;
  // The day's trades come out in the early morning; before that, and after a holiday, the newest day is an earlier one.
  for (let n = 0; whole.all === 0 && a.from === undefined && a.to === undefined && n < 4; n++) { first = last = iso(at(last) - DAY); whole = await ask(first, last); if (whole === undefined) return env; }
  const periods: Row[] = [];
  if (a.by !== undefined) {
    const spans: Array<[string, string]> = []; for (let t = first; t <= last;) { const d = new Date(at(t)), end = a.by === "day" ? t : a.by === "week" ? iso(at(t) + 6 * DAY) : iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)), e = end > last ? last : end; spans.push([t, e]); t = iso(at(e) + DAY); }
    if (spans.length > 14) return bad(`${spans.length} ${a.by}s lie between ${first} and ${last}; at most 14 are counted in one call.`, [`by: "${a.by === "day" ? "week" : "month"}"`, "a later from"]);
    for (const [f, l] of spans) { const g = await ask(f, l); if (g === undefined) return env; periods.push({ from: f, to: l, ...counts(g) }); }
  }
  // A 구 or 동 of a day has few: then all of them, from the site's list of ten to a page.
  let every: Row[] | undefined;
  if (whole.all > 0 && whole.all <= 60 && place.codes.length === 1) {
    every = [];
    for (let page = 1; page <= 6 && every.length < whole.all; page++) {
      const got = await read(ctx, "/api/v2/housing-fluctuations", { tradeType: a.deal === "전세" ? "1" : "0", from: first, to: last, order: "date", page: String(page), ...(place.codes[0] !== "" ? { regionCode: place.codes[0]! } : {}) }); if (!got.ok) { every = undefined; break; }
      const d = inner(got), l = rows(isRecord(d) ? d.records : undefined); every.push(...l); if (l.length === 0 || (isRecord(d) && d.isEnd === true)) break;
    }
  }
  const won = (k: string) => (x: Row, y: Row): number => (num(y[k]) ?? 0) - (num(x[k]) ?? 0), shown = (l: Row[], k: string, most = 10): Row[] => [...l].sort(won(k)).slice(0, most).map((r) => { const now = num(r.currentPrice), old = num(r.prevPrice); return { name: r.aptName, dong: r.dongName, area_m2: num(r.privateArea), "price_만원": now, traded: day(r.dateTrade), "before_만원": old, before_on: day(r.prevDateTrade), change_percent: now === null || old === null || old === 0 ? null : Math.round((now / old - 1) * 1000) / 10 }; });
  return { ...env, params: { region: a.region, deal: a.deal, from: first, to: last }, data: { from: first, to: last, ...counts(whole), ...(periods.length > 0 ? { periods } : {}), ...(every !== undefined ? { rows: shown(every, "currentPrice", 60) } : { rises: shown(whole.asc, "priceDiff"), falls: shown(whole.desc, "priceDiff"), dearest: shown(whole.top, "currentPrice") }) }, note: [
    whole.all === 0 ? `호갱노노 has no ${a.deal} that came out in ${place.name} from ${first} to ${last}${first < "2025-01-31" ? "; its record begins in January 2025" : ""}` : `아파트 ${a.deal} of ${place.name} that came out (신고, 공개) from ${first} to ${last}, each against the trade before of the same size in its complex, by 호갱노노: up, down, same (within about 1%); up_percent is up of up and down together, trades holds a few with no trade before`,
    ...(whole.all === 0 ? [] : ["traded is the day of the contract, up to 30 days earlier", "the trade before can be years old (before_on) and on another floor, and a deal within a family is not marked: look at the single ones with kbland_price_records, which marks 직거래", every !== undefined ? `rows has ${every.length === whole.all ? "all of them" : `${every.length} of the ${whole.all}`}, the dearest first; before_만원 null: no trade before` : "rises, falls and dearest are the ten largest by 만원; all of them come for a place and time of 60 trades or fewer (one 구, one day)"]),
  ].join(". ") };
}

export const hogangnono: ConnectorModule = {
  tools: {
    new_trades: { description: "How many of the apartment trades that came out on a day, or in weeks or months, were dearer than the trade before and how many cheaper (상승 거래·하락 거래 비율, 오늘 신고된 실거래), 매매 or 전세, for the country, a 시·도, 구 or 동, with the largest rises, falls and the dearest. \"서울 상승거래 비중 추이\": {region: \"서울\", from: \"2026-07-01\", by: \"month\"}.", input: MOVES, effect: "read", handler: newTrades },
    residents_say: { description: "What residents say of a complex (주민 후기): \"올림픽파크포레온 살기 어때?\", \"층간소음 있어?\", 주차, 학군, 커뮤니티: 호갱노노's summary of thousands of posts by topic, and the posts themselves. Needs the user signed in to 호갱노노 in Chrome; signed out, it says so, and naverland_what_residents_say needs no sign-in.", input: SAY, effect: "read", handler: residentsSay },
    visitors: { description: "How many people looked at a complex each day of the last month at 호갱노노 (방문자 수, 관심도 추이).", input: VISITORS, effect: "read", handler: visitors },
    popular: { description: "The apartments most people look at now, last week or last month (인기 아파트, 많이 보는 단지, 실시간 인기), of the country, a 구 or a 동 (\"송파구 인기 아파트\").", input: POPULAR, effect: "read", handler: popular },
    reversed_leases: { description: "역전세: 전세 contracts of a 구 signed for less than the same size cost two years before, with 신규 or 갱신 and what the home paid before, by complex (역전세 난 단지, 전세금 떨어진 곳).", input: REVERSED, effect: "read", handler: reversed },
    outside_buyers: { description: "외지인 매수 비율: the districts where people from outside, or from 서울, bought the largest share of the apartments, or where that share grew most.", input: OUTSIDE, effect: "read", handler: outside },
    academies: { description: "학원가: where 학원 stand together near a place, how many, and how the cluster ranks in its city.", input: AROUND, effect: "read", handler: academies },
    incomes: { description: "직장인 연봉: the average pay and number of the people who work in the 동 around a place.", input: AROUND, effect: "read", handler: incomes },
  },
};
