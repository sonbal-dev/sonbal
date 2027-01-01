// A 동 said without its 구 ("범어동", "서울 화곡동", "성남시 정자동"): which district it is in, for the lists of the ministry that go by districts.
import type { ConnectorContext } from "../src/connectors/api.js";
import type { Envelope } from "../src/core/types.js";
import { isRecord } from "../src/core/util.js";
import { districtShort, dongIn, formerly, formerlySaid, newTown, REGIONS, regionsNamed, townSaid } from "./datagokr-regions.js";
import { byKakao } from "./valuemap.js";

type Obj = Record<string, unknown>;
export const isEnv = (v: Obj | Envelope): v is Envelope => typeof (v as Envelope).ok === "boolean";

/** The 5-digit codes of the districts with a 동 of this name: Kakao's addresses, or where there is no key for them KB's list of 동 with apartments. */
async function districtsWith(ctx: ConnectorContext, said: string, last: string): Promise<string[]> {
  const named = (name: unknown): boolean => String(name ?? "").split(" ").includes(last), five = (l: string[]): string[] => [...new Set(l.filter((c) => /^\d{10}$/.test(c)).map((c) => c.slice(0, 5)))];
  const known = ctx.usable("kakao") ? five((await byKakao(ctx, said)).filter((x) => named(x.address_name) && !/0{5}$/.test(String(x.b_code))).map((x) => String(x.b_code))) : [];
  if (known.length > 0) return known;
  const env = await ctx.get("kbland", "/land-price/price/regionPrice", { params: { 법정동코드: "", 레벨: "14", 시세상태구분: "2", 시작위도지점: "33", 시작경도지점: "124", 종료위도지점: "39", 종료경도지점: "132", webCheck: "Y" } });
  const list = env.ok && isRecord(env.data) && isRecord(env.data.dataBody) ? env.data.dataBody.data : undefined;
  return five((Array.isArray(list) ? list.filter(isRecord) : []).filter((r) => named(r.지역명)).map((r) => String(r.법정동코드 ?? "")));
}

/** "인천 서구 청라동" under its 구 of today, 인천광역시 서해구 청라동: 서구 was divided on 2026-07-01, and addresses are still said the old way. Any other text as it is, without a request. */
export async function todaysPlace(ctx: ConnectorContext, said: string): Promise<string> {
  const short = districtShort(said); if (short !== undefined) return short;
  const words = said.trim().split(/[\s,]+/);
  for (let n = words.length - 1; n > 0; n--) {
    const now = formerly(words.slice(0, n).join(" ")); if (now.length === 0) continue;
    const rest = words.slice(n), dong = /[동읍면리가]$/.test(rest[0]!) ? rest[0]! : `${rest[0]!}동`, in_ = now.length === 1 ? now : [];
    if (in_.length === 0) { const codes = await districtsWith(ctx, `${words.slice(0, n).join(" ")} ${dong}`, dong); in_.push(...now.filter((r) => codes.includes(r.code))); }
    return in_.length === 1 ? [in_[0]!.province, in_[0]!.name, rest.length === 1 ? dong : rest.join(" ")].join(" ") : said;
  }
  return said;
}

/** The arguments with region a district and dong the 동 of it; as they were where no 동 is said, an error to choose by where several districts have one. */
export async function dongOf(ctx: ConnectorContext, args: Obj): Promise<Obj | Envelope> {
  const given = typeof args.region === "string" ? args.region.trim().replace(/\s+/g, " ") : "", apart = typeof args.dong === "string" && args.dong.trim() !== "" && formerly(given).length > 0;
  const text = apart ? given : await todaysPlace(ctx, given);
  if (apart || text !== given) { const today = apart ? await todaysPlace(ctx, `${given} ${(args.dong as string).trim()}`) : text, at = dongIn(today); if (at !== undefined && regionsNamed(at.region).length === 1) return { ...args, region: at.region, dong: apart ? args.dong : at.dong }; }
  // 강서구 is in 서울 and in 부산, 화곡동 only in the one of 서울.
  if (typeof args.dong === "string" && args.dong.trim() !== "" && regionsNamed(text).length > 1) { const got = await dongOf(ctx, { ...args, region: `${text} ${args.dong.trim()}`, dong: undefined }); return isEnv(got) || got.dong === undefined || regionsNamed(String(got.region)).length !== 1 ? (isEnv(got) ? got : args) : got; }
  const town = args.dong === undefined || args.dong === "" ? newTown(text) : undefined;
  if (town !== undefined) {
    // 판교 is four 동 of one 구: one list, kept to the four. 위례 is in three cities.
    const by = new Map<string, string[]>(); for (const d of town) { const at = dongIn(d)!; by.set(at.region, [...(by.get(at.region) ?? []), at.dong]); }
    if (by.size === 1) { const [region, dongs] = [...by][0]!; return { ...args, region, dong: dongs.join(", ") }; }
    return { ok: false, cause: "bad_request", error: townSaid(text, town), next_steps: [...by].map(([region, dongs]) => `region: "${region}", dong: "${dongs.join(", ")}"`) };
  }
  // 판교, 잠실, 인천 송도: a 동 said without its ending. Only where some district has that 동 (은마동 is none).
  if (/^[가-힣0-9 ]*[가-힣]$/.test(text) && (args.dong === undefined || args.dong === "") && !/[동읍면리가시군구]$/.test(text) && regionsNamed(text).length === 0 && formerlySaid(text) === undefined) {
    const full = `${text}동`, codes = await districtsWith(ctx, full, full.split(" ").at(-1)!), front = dongIn(full); if (codes.length === 0 || (front === undefined && full.includes(" ")) || (front !== undefined && !regionsNamed(front.region).some((r) => codes.includes(r.code)))) return args;
    return dongOf(ctx, { ...args, region: full });
  }
  if (text === "" || (args.dong !== undefined && args.dong !== "") || !/[동읍면리가]$/.test(text) || regionsNamed(text).length > 0 || formerlySaid(text) !== undefined) return args;
  const at = dongIn(text), within = at === undefined ? undefined : regionsNamed(at.region);
  if (at !== undefined && within!.length === 1) return { ...args, ...at };
  if (at === undefined && text.includes(" ")) return args;
  const dong = at?.dong ?? text, codes = await districtsWith(ctx, text, dong.split(" ").at(-1)!), places = REGIONS.filter((r) => codes.includes(r.code) && (within === undefined || within.some((w) => w.code === r.code))), name = (r: (typeof places)[number]): string => (r.province.startsWith(r.name) ? r.name : `${r.province} ${r.name}`);
  if (places.length === 0) return at === undefined ? args : { ...args, ...at };
  if (places.length > 1) return { ok: false, cause: "bad_request", error: `${text} is in ${places.length} places: ${places.map((r) => `${name(r)} ${dong}`).join(", ")}. Say which.`, next_steps: places.slice(0, 6).map((r) => `region: "${name(r)} ${dong}"`) };
  return { ...args, region: name(places[0]!), dong };
}
/** For a tool that takes a dong. */
export const withDong = (run: (args: Obj, ctx: ConnectorContext) => Promise<Envelope>) => async (args: Obj, ctx: ConnectorContext): Promise<Envelope> => { const got = await dongOf(ctx, args); return isEnv(got) ? got : run(got, ctx); };
/** For one that reads a whole district: what to call instead. */
export async function onlyDistricts(args: Obj, ctx: ConnectorContext, instead: (at: { region: string; dong: string }) => Envelope): Promise<Envelope | undefined> {
  const got = await dongOf(ctx, args); return isEnv(got) ? got : got !== args && typeof got.dong === "string" ? instead({ region: String(got.region), dong: got.dong }) : undefined;
}
