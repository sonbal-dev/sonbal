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
  region: { type: "string", required: true, description: "Province or metropolitan city: 서울, 부산, 경기, 제주, ..." },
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

async function stations(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(INPUT, args);
  if (!v.ok) return refused(v.errors.join("; "));
  const a = v.value as { region: string; district?: string; fuel: string; self?: boolean; open24?: boolean; limit: number };
  if (a.limit < 1) return refused(`limit is 1 or more (got ${a.limit}); nothing was sent.`);
  const region = regionOf(a.region);
  if (region === undefined) return refused(`no region "${a.region}": give one of ${REGIONS.map(bare).join(", ")}; nothing was sent.`);
  const names = await districts(ctx, region);
  if (!Array.isArray(names)) return names;
  const wanted = a.district?.replace(/\s+/g, "");
  if (wanted !== undefined && !names.includes(wanted)) return refused(`${region} has no "${a.district}": give one of ${names.join(", ")}.`);
  // A city answers with its 구 as well (고양시 holds 고양시덕양구).
  const asked = wanted !== undefined ? [wanted] : names.filter((n) => !names.some((o) => o !== n && n.startsWith(o)));
  const found = new Map<string, Station>();
  let last: Envelope | undefined;
  for (const d of asked) {
    const env = await post(ctx, "/searRgSelect.do", { BTN_DIV: "os_btn", POLL_ALL: "all", SIDO_NM: region, SIGUNGU_NM: d, SIDO_NM0: region, SIGUNGU_NM0: d, SEARCH_MOD: "addr" });
    if (!env.ok) return env;
    last = env;
    for (const s of stationsOf(String(env.data ?? ""))) found.set(s.UNI_ID!, s);
  }
  const code = FUEL[a.fuel]!, price = (s: Station): number => Number(s[`${code}_P`] || NaN);
  // 99999 and an empty price: the station does not sell it.
  const selling = [...found.values()].filter((s) => price(s) > 0 && price(s) < 99_999);
  const fit = selling.filter((s) => (a.self !== true || s.SELF_DIV_CD === "Y") && (a.open24 !== true || s.SEL24_YN === "Y")).sort((x, y) => price(x) - price(y));
  const { data: _html, ...rest } = last!;
  return {
    ...rest, unit: "KRW per litre",
    note: [
      `prices as stations report them to 오피넷; price_time is when each was last changed`,
      found.size === 0 ? "no station came back: the site may have changed, or it has none there" : "",
      fit.length > a.limit ? `the ${a.limit} cheapest of ${fit.length}; limit gives more` : "",
    ].filter(Boolean).join("; "),
    data: {
      region, district: a.district ?? null, fuel: a.fuel, stations_counted: selling.length,
      average: selling.length > 0 ? Math.round(selling.reduce((n, s) => n + price(s), 0) / selling.length) : null,
      stations: fit.slice(0, a.limit).map((s) => ({
        name: unescaped(s.OS_NM!), brand: s.POLL_DIV_NM ?? "", price: price(s), price_time: s[`${code}_DT`] ?? "", address: s.RD_ADDR ?? "", phone: s.PHN_NO ?? "",
        self: s.SELF_DIV_CD === "Y", open_24h: s.SEL24_YN === "Y", car_wash: s.CWSH_YN === "Y",
      })),
    },
  };
}

export const opinet: ConnectorModule = {
  tools: {
    stations: {
      description: "The cheapest petrol stations (주유소) of a Korean district, city or whole province now: name, brand, price per litre, address, phone, self-service, open 24 hours, and the average of all stations there. 휘발유, 경유, 고급휘발유 or 등유.",
      input: INPUT,
      effect: "read",
      handler: stations,
    },
  },
};
