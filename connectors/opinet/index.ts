// opinet_stations: every petrol station of a district with its price, from the page behind the site's own search. The
// page carries one block of `var NAME = "value";` lines per station; its first page elsewhere shows only the cheapest one.
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

const REGIONS = ["서울특별시", "부산광역시", "대구광역시", "인천광역시", "전남광주통합특별시", "대전광역시", "울산광역시", "세종특별자치시", "경기도", "강원특별자치도", "충청북도", "충청남도", "전북특별자치도", "경상북도", "경상남도", "제주특별자치도"];
const OTHER_NAMES: Readonly<Record<string, string>> = { 광주: "전남광주통합특별시", 전남: "전남광주통합특별시", 전라남: "전남광주통합특별시", 전라북: "전북특별자치도", 충북: "충청북도", 충남: "충청남도", 경북: "경상북도", 경남: "경상남도" };
const bare = (s: string): string => s.trim().replace(/(?:특별자치|광역|특별|통합특별)?(?:시|도)$/, "");
export const regionOf = (s: string): string | undefined => REGIONS.find((r) => r === s.trim() || bare(r) === bare(s)) ?? OTHER_NAMES[bare(s)];

const FUEL: Record<string, string> = { gasoline: "B027", diesel: "D047", premium: "B034", kerosene: "C004" };
const INPUT: Record<string, InputField> = {
  near: { type: "string", description: "Stations around a place: a station, a dong, a building or an address (강남역, 해운대구 우동). Give this, or region" },
  km: { type: "number", default: 3, description: "With near: how far around, in a straight line, up to 10" },
  region: { type: "string", description: "Province or metropolitan city: 서울, 부산, 경기, 제주, ..." },
  district: { type: "string", description: "시군구 as the site spells it: 마포구, 수원시, 고양시 (its 구 come with it); leave out for the whole region (서울 takes about 15 s, 경기 longer)" },
  fuel: { type: "string", default: "gasoline", enum: Object.keys(FUEL), words: { 휘발유: "gasoline", 경유: "diesel", 고급휘발유: "premium", 등유: "kerosene" }, description: "gasoline 휘발유, diesel 경유, premium 고급휘발유, kerosene 등유" },
  self: { type: "boolean", description: "true: self-service stations only" },
  open24: { type: "boolean", description: "true: stations open 24 hours only" },
  limit: { type: "integer", default: 10, description: "How many, the cheapest first" },
};

export type Station = Record<string, string>;
/** The stations of one answer: each block of `var NAME = "value";` lines from its B027_P to its UNI_ID. */
export function stationsOf(html: string): Station[] {
  return html.split(/var\s+B027_P\s*=/).slice(1).flatMap((part) => {
    const s: Station = {};
    for (const m of `var B027_P =${part}`.matchAll(/var\s+([A-Z][A-Z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) s[m[1]!] ??= m[2]!.trim();
    return s.UNI_ID && s.OS_NM ? [s] : [];
  });
}
const unescaped = (s: string): string => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#0?39;/g, "'").replace(/&quot;/g, "\"");
const refused = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
const post = (ctx: ConnectorContext, path: string, form: Record<string, string>): Promise<Envelope> =>
  ctx.get("opinet", path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });

async function districts(ctx: ConnectorContext, region: string): Promise<string[] | Envelope> {
  const env = await post(ctx, "/common/sigunguGisSelect.do", { SIDO_NM: region });
  if (!env.ok) return env;
  let body: unknown = env.data;
  if (typeof body === "string") try { body = JSON.parse(body); } catch { body = undefined; }
  const names = isRecord(body) && Array.isArray(body.result) ? body.result.filter(isRecord).map((r) => String(r.SIGUNGU_NM ?? "")).filter(Boolean) : [];
  return names.length > 0 ? names : { ...env, ok: false, cause: "upstream_error", error: "opinet.co.kr gave no list of districts (the site may have changed)." };
}

type Around = { name: string; x: number; y: number; km: number; places: [region: string, district: string][] };
const docsOf = (env: Envelope): Record<string, unknown>[] => (env.ok && isRecord(env.data) && Array.isArray(env.data.documents) ? env.data.documents.filter(isRecord) : []);
/** The place asked for in the metres the site's stations have (KTM), and the districts a circle around it touches: the cheapest one near 강남역 may lie in either 구. */
async function around(ctx: ConnectorContext, near: string, km: number): Promise<{ at: Around } | { failed: Envelope }> {
  const no = (error: string): { failed: Envelope } => ({ failed: refused(error) });
  const found = await ctx.get("kakao", "/v2/local/search/keyword.json", { params: { query: near, size: "1" } });
  if (!found.ok) return { failed: { ...found, next_steps: ["The place is looked up with the kakao connector, which did not answer. Give region and district instead, e.g. { region: \"서울\", district: \"강남구\" }."] } };
  const d = docsOf(found)[0], lon = Number(d?.x), lat = Number(d?.y);
  if (d === undefined || !lon || !lat) return no(`no place is called "${near}"; give a station, a dong with its district or an address, or region and district.`);
  const at = (dx: number, dy: number): { x: string; y: string } => ({ x: String(lon + (dx * km) / (111.32 * Math.cos((lat * Math.PI) / 180))), y: String(lat + (dy * km) / 110.95) });
  const ring = [[0, 0], ...Array.from({ length: 8 }, (_, i) => [Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)])] as [number, number][];
  const [turned, ...looked] = await Promise.all([
    ctx.get("kakao", "/v2/local/geo/transcoord.json", { params: { ...at(0, 0), input_coord: "WGS84", output_coord: "KTM" } }),
    ...ring.map(([dx, dy]) => ctx.get("kakao", "/v2/local/geo/coord2regioncode.json", { params: at(dx, dy) })),
  ]);
  const m = docsOf(turned!)[0], places = new Map<string, [string, string]>();
  if (!turned!.ok || m === undefined) return turned!.ok ? no(`the position of "${near}" could not be turned into the site's`) : { failed: turned! };
  for (const env of looked) {
    const r = docsOf(env)[0], region = regionOf(String(r?.region_1depth_name ?? "")), district = String(r?.region_2depth_name ?? "").replace(/\s+/g, "");
    if (region !== undefined) places.set(`${region} ${district}`, [region, district]);
  }
  return places.size === 0 ? no(`the district of "${near}" could not be found; give region and district`) : { at: { name: [d.place_name, d.address_name].filter(Boolean).join(", "), x: Number(m.x), y: Number(m.y), km, places: [...places.values()] } };
}

async function stations(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return refused(v.errors.join("; "));
  const a = v.value as { near?: string; km: number; region?: string; district?: string; fuel: string; self?: boolean; open24?: boolean; limit: number };
  if (a.limit < 1) return refused(`limit is 1 or more (got ${a.limit}); nothing was sent.`);
  if (a.near !== undefined && a.near.trim() !== "") {
    if (!(a.km > 0 && a.km <= 10)) return refused(`km is more than 0 and at most 10 (got ${a.km}); nothing was sent.`);
    const looked = await around(ctx, a.near.trim(), a.km);
    if ("failed" in looked) return looked.failed;
    const point = looked.at;
    const all = await Promise.all(point.places.map(async ([region, district]) => {
      const names = await districts(ctx, region);
      return Array.isArray(names) ? pagesOf(ctx, region, names.includes(district) ? [district] : names) : { failed: names };
    }));
    const got: Pages[] = [];
    for (const x of all) if ("failed" in x) return x.failed; else got.push(x);
    return answer(a, new Map(got.flatMap((x) => [...x.found])), got[0]!.last, point);
  }
  if (a.region === undefined) return refused("give near (a place, e.g. 강남역) or region (서울, 경기, ...); nothing was sent.");
  const region = regionOf(a.region);
  if (region === undefined) return refused(`no region "${a.region}": give one of ${REGIONS.map(bare).join(", ")}; nothing was sent.`);
  const names = await districts(ctx, region);
  if (!Array.isArray(names)) return names;
  const wanted = a.district?.replace(/\s+/g, "");
  if (wanted !== undefined && !names.includes(wanted)) return refused(`${region} has no "${a.district}": give one of ${names.join(", ")}.`);
  // A city answers with its 구 as well (고양시 holds 고양시덕양구).
  const asked = wanted !== undefined ? [wanted] : names.filter((n) => !names.some((o) => o !== n && n.startsWith(o)));
  const pages = await pagesOf(ctx, region, asked);
  return "failed" in pages ? pages.failed : answer(a, pages.found, pages.last, undefined, region);
}

type Pages = { found: Map<string, Station>; last: Envelope };
/** Every station of these districts, by the site's id. */
async function pagesOf(ctx: ConnectorContext, region: string, asked: readonly string[]): Promise<Pages | { failed: Envelope }> {
  const found = new Map<string, Station>();
  let last: Envelope | undefined;
  for (const d of asked) {
    const env = await post(ctx, "/searRgSelect.do", { BTN_DIV: "os_btn", POLL_ALL: "all", SIDO_NM: region, SIGUNGU_NM: d, SIDO_NM0: region, SIGUNGU_NM0: d, SEARCH_MOD: "addr" });
    if (!env.ok) return { failed: env };
    last = env;
    for (const s of stationsOf(String(env.data ?? ""))) found.set(s.UNI_ID!, s);
  }
  return { found, last: last! };
}

function answer(a: { district?: string; fuel: string; self?: boolean; open24?: boolean; limit: number }, found: Map<string, Station>, last: Envelope, point?: Around, region?: string): Envelope {
  const away = (s: Station): number => (point === undefined ? 0 : Math.hypot(Number(s.GIS_X_COOR || NaN) - point.x, Number(s.GIS_Y_COOR || NaN) - point.y) / 1000);
  const code = FUEL[a.fuel]!, price = (s: Station): number => Number(s[`${code}_P`] || NaN);
  // 99999 and an empty price: the station does not sell it.
  const selling = [...found.values()].filter((s) => price(s) > 0 && price(s) < 99_999 && (point === undefined || away(s) <= point.km));
  const fit = selling.filter((s) => (a.self !== true || s.SELF_DIV_CD === "Y") && (a.open24 !== true || s.SEL24_YN === "Y")).sort((x, y) => price(x) - price(y) || away(x) - away(y));
  const { data: _html, ...rest } = last;
  return {
    ...rest, unit: "KRW per litre",
    note: [
      `prices as stations report them to 오피넷; price_time is when each was last changed`,
      found.size === 0 ? "no station came back: the site may have changed, or it has none there" : "",
      point !== undefined ? `within ${point.km} km of the place in a straight line, over ${point.places.map((p) => p.join(" ")).join(", ")}; km is how far each is` : "",
      fit.length > a.limit ? `the ${a.limit} cheapest of ${fit.length}; limit gives more` : "",
    ].filter(Boolean).join("; "),
    data: {
      ...(point === undefined ? { region, district: a.district ?? null } : { near: point.name, km: point.km }), fuel: a.fuel, stations_counted: selling.length,
      average: selling.length > 0 ? Math.round(selling.reduce((n, s) => n + price(s), 0) / selling.length) : null,
      stations: fit.slice(0, a.limit).map((s) => ({
        name: unescaped(s.OS_NM!), ...(point === undefined ? {} : { km: Math.round(away(s) * 10) / 10 }), brand: s.POLL_DIV_NM ?? "", price: price(s), price_time: s[`${code}_DT`] ?? "", address: s.RD_ADDR ?? "", phone: s.PHN_NO ?? "",
        self: s.SELF_DIV_CD === "Y", open_24h: s.SEL24_YN === "Y", car_wash: s.CWSH_YN === "Y",
      })),
    },
  };
}

export const opinet: ConnectorModule = {
  tools: {
    stations: {
      description: "The cheapest petrol stations (주유소) around a place (near: \"강남역\"), or of a Korean district, city or whole province now: name, brand, price per litre, address, phone, self-service, open 24 hours, and the average of all stations there. 휘발유, 경유, 고급휘발유 or 등유.",
      input: INPUT,
      effect: "read",
      handler: stations,
    },
  },
};
