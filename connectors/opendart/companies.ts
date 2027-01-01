// A company by its stock code or name. DART takes only its own 8-digit code and lists the codes in one ZIP of every
// company (3.6 MB, about 110,000); models sent "005930" and "삼성전자" and were refused.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { MARKET_NAMES } from "./market-names.js";
import { type CallerRequest, type Cause, RAW_BYTES, SonbalError } from "../../src/core/types.js";
import { strFromU8, unzipSync } from "../../src/web/deps-zip.js";

export interface Company { corp_code: string; corp_name: string; stock_code: string }
interface List { at: number; zip: Uint8Array; listed: Company[] }
const KEEP_MS = 24 * 60 * 60 * 1000;
let kept: List | undefined, coming: Promise<List> | undefined;
/** For tests: the next lookup fetches again. */
export const forget = (): void => { kept = undefined; coming = undefined; };

const plain = (s: string): string => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
export function companiesIn(zip: Uint8Array, want: (stock: string) => boolean = () => true): Company[] {
  const file = Object.values(unzipSync(zip))[0];
  if (!file) return [];
  const out: Company[] = [];
  for (const m of strFromU8(file).matchAll(/<corp_code>\s*(\d{8})\s*<\/corp_code>\s*<corp_name>([^<]*)<\/corp_name>[\s\S]*?<stock_code>([^<]*)<\/stock_code>/g)) {
    const stock_code = m[3]!.trim();
    if (want(stock_code)) out.push({ corp_code: m[1]!, corp_name: plain(m[2]!), stock_code });
  }
  return out;
}

async function load(ctx: ConnectorContext): Promise<List> {
  const env = await ctx.fetch({ method: "GET", path: "/api/corpCode.xml", query: [["crtfc_key", ctx.secret("api_key")]] });
  const zip = (env.data as { [RAW_BYTES]?: Uint8Array } | undefined)?.[RAW_BYTES];
  if (!env.ok || zip === undefined) {
    throw new SonbalError((typeof env.cause === "string" ? env.cause : "upstream_error") as Cause, `DART's list of company codes could not be read${env.error !== undefined ? `: ${String(env.error)}` : ""}`, { next_steps: ["Call again with the company's 8-digit DART code, or in a minute."] });
  }
  return { at: ctx.now(), zip, listed: companiesIn(zip, (stock) => stock !== "") };
}
async function list(ctx: ConnectorContext): Promise<List> {
  if (kept && ctx.now() - kept.at < KEEP_MS) return kept;
  coming ??= load(ctx).then((l) => (kept = l)).finally(() => { coming = undefined; });
  return coming;
}

const bare = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/주식회사|\(주\)|\(유\)|\s/g, "");
const told = (c: Company): string => `${c.corp_name} ${c.corp_code}${c.stock_code !== "" ? ` (stock ${c.stock_code})` : ""}`;

const onMarket = new Map(Object.entries(MARKET_NAMES).map(([name, stock]) => [bare(name), stock]));

/** Companies of one name this many at most are asked about, one call each. */
const NAMESAKES_ASKED = 4;
/** Those of them on a market today (corp_cls Y, K, N): a merged or delisted company keeps its name and stock code in the list (삼성물산 000830 beside 028260). */
async function stillListed(same: readonly Company[], ctx: ConnectorContext): Promise<Company[]> {
  const envs = await Promise.all(same.map((c) => ctx.get("opendart", "/api/company.json", { params: { corp_code: c.corp_code }, cacheTtl: KEEP_MS / 1000 })));
  if (envs.some((e) => !e.ok)) return [];
  return same.filter((_c, i) => /^[YKN]$/.test(String((envs[i]!.data as { corp_cls?: unknown } | undefined)?.corp_cls ?? "")));
}

export async function corpCode(given: string, ctx: ConnectorContext): Promise<string> {
  const v = given.trim();
  if (/^\d{8}$/.test(v) || v === "") return v;
  const l = await list(ctx), name = bare(v);
  const stock = /^[0-9a-z]{6}$/i.test(v) ? v.toUpperCase() : onMarket.get(name);
  const byStock = stock !== undefined ? l.listed.find((c) => c.stock_code === stock) : undefined;
  if (byStock) return byStock.corp_code;
  const refuse = (error: string): never => { throw new SonbalError("bad_request", `${error}; nothing was sent`, { next_steps: ["Call again with corp_code set to the 6-digit stock code, the registered name (현대자동차, not 현대차) or one of the 8-digit codes named here."] }); };
  if (/^\d+$/.test(v)) return refuse(`no listed company has the stock code ${v}, and a DART company code has 8 digits`);
  /** 삼성 is a small company of 안성, 신한 a builder off the market since long: where companies on the market begin with the name, that is said and not taken. */
  const sure = async (c: Company): Promise<string> => {
    const others = l.listed.filter((x) => x.corp_code !== c.corp_code && bare(x.corp_name).startsWith(name));
    if (others.length === 0) return c.corp_code;
    // A low stock code is an old and mostly large company (삼성전자 005930, 신한지주 055550); shell companies for a merger come last.
    const shell = (x: Company): number => (/기업인수목적|스팩/.test(x.corp_name) ? 1 : 0); others.sort((a, b) => shell(a) - shell(b) || a.stock_code.localeCompare(b.stock_code));
    if (c.stock_code !== "") {
      const env = await ctx.get("opendart", "/api/company.json", { params: { corp_code: c.corp_code }, cacheTtl: KEEP_MS / 1000 });
      if (!env.ok || /^[YKN]$/.test(String((env.data as { corp_cls?: unknown } | undefined)?.corp_cls ?? ""))) return c.corp_code;
    }
    return refuse(`the company named just ${v} (${told(c)}) is on no stock market today; most likely one of these is meant: ${others.slice(0, 20).map(told).join(", ")}. For ${v} itself give ${c.corp_code}`);
  };
  const exact = l.listed.filter((c) => bare(c.corp_name) === name);
  if (exact.length === 1) return sure(exact[0]!);
  const all = companiesIn(l.zip);
  const same = exact.length > 0 ? exact : all.filter((c) => bare(c.corp_name) === name);
  if (same.length === 1) return sure(same[0]!);
  const trading = same.length > 1 && same.length <= NAMESAKES_ASKED && same.every((c) => c.stock_code !== "") ? await stillListed(same, ctx) : [];
  if (trading.length === 1) return trading[0]!.corp_code;
  if (same.length > 1) return refuse(`${same.length} companies are named ${v}: ${same.slice(0, 10).map(told).join(", ")}`);
  const near = [...l.listed, ...all.filter((c) => c.stock_code === "")].filter((c) => bare(c.corp_name).includes(name)).slice(0, 8);
  return refuse(near.length > 0 ? `no company is named exactly ${v}; names with it: ${near.map(told).join(", ")}` : `DART has no company named ${v}`);
}

/** Any request's corp_code, one or several with commas between, as DART's own codes. */
export async function byCompany(req: CallerRequest, ctx: ConnectorContext): Promise<CallerRequest> {
  const given = req.params?.corp_code;
  if (typeof given !== "string" && typeof given !== "number") return req;
  const parts = String(given).split(",").filter((x) => x.trim() !== "");
  if (parts.every((x) => /^\d{8}$/.test(x.trim()))) return req;
  const codes: string[] = [];
  for (const x of parts) codes.push(await corpCode(x, ctx));
  return { ...req, params: { ...req.params, corp_code: codes.join(",") } };
}
