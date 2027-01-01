// A parameter a provider does not know is mostly ignored by it, and the answer then looks like the one asked for: Upbit's candles
// with end gave today's, OKX's with interval gave minutes, FRED's with start gave 1962 on (2027-01-01). The names an address takes
// stand in the provider's list (apis.json) and in the connector's own tools; a name that is not there, but means the same as one
// that is, is told. It is not put in its place: a list may be older than the provider.
import type { CatalogEntry } from "./api.js";
import type { ConnectorDef } from "./schema.js";

const bare = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** What a parameter is for, by its name: where a period begins, where it ends, how many rows, how long a bar is, which security. */
const MEANS: ReadonlyArray<readonly [string, RegExp]> = [
  ["start", /^(?:start|begin|from|since|after(?:date)?$)|(?:start|begin|from)(?:date|time|dt|ts|ms)?$|^(?:date|time)from$|^(?:strt|bgn)/],
  ["end", /^(?:end|until|to$|todate|totime|before(?:date)?$)|(?:end|until)(?:date|time|dt|ts|ms)?$|^(?:date|time)to$/],
  ["rows", /^(?:limit|count|rows|size|pagesize|perpage|numofrows|maxresults|top|display|pagelimit|resultsperpage|outputsize)$/],
  ["bar", /^(?:interval|bar|timeframe|granularity|resolution|candle|period)$/],
  ["security", /^(?:symbol|symbols|ticker|tickers|code|market|markets|instid|pair|currencypair|instrumentname)$/],
  ["currency", /^(?:currency|currencies|vscurrency|vscurrencies|quotecurrency|convert)$/],
  ["days", /^(?:days|forecastdays)$/],
];
const meaning = (name: string): string | undefined => MEANS.find(([, re]) => re.test(bare(name)))?.[0];
const same = (a: string, b: string): boolean => bare(a) === bare(b) || (meaning(a) !== undefined && meaning(a) === meaning(b)) || (bare(a).length > 3 && bare(b) === `${bare(a)}name`) || bare(a) === `${bare(b)}s` || bare(b) === `${bare(a)}s`;

/** The names the connector's own tools send to this address, and what they are made of. */
function ofTools(def: ConnectorDef, path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of def.tools ?? []) {
    const r = t.request;
    if (typeof r?.path !== "string" || (r.method ?? "GET").toUpperCase() !== "GET") continue;
    const form = new RegExp(`^${r.path.split(/\{\{[^}]*\}\}/).map((x) => x.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join("[^/]+")}$`);
    if (form.test(path)) for (const [k, v] of Object.entries(r.params ?? {})) out[k] = String(v);
  }
  return out;
}

/** Sizes of a call's answer that are a provider's most or its default, and those that are only a default. */
const ROUND = new Set([50, 100, 200, 300, 400, 500, 1000, 1500, 2000, 5000, 10000, 50000, 100000]), SMALL = new Set([10, 20, 25, 30]);
/**
 * A list read with get that is most likely cut at the number of rows the address gives at once, where the provider says nothing of it:
 * three years of Binance's days came as 500 rows, "total 500", and the highest day was looked for among these (2027-01-01).
 */
export function likelyCut(def: ConnectorDef, entry: CatalogEntry | undefined, path: string, sent: Record<string, string>, rows: number): string | undefined {
  const known = [...Object.keys(entry?.fields ?? {}), ...Object.keys(ofTools(def, path)), ...(def.takes?.find((t) => t.path === path)?.names ?? [])];
  const names = Object.keys(sent), size = names.find((n) => meaning(n) === "rows"), period = names.some((n) => meaning(n) === "start" || (meaning(n) === "end" && bare(n) !== "before"));
  const takes = known.find((n) => meaning(n) === "rows");
  // A number of rows asked for is what was wanted, unless a period was asked for with it.
  if (size !== undefined ? !(period && Number(sent[size]) === rows && ROUND.has(rows)) : !(ROUND.has(rows) || (takes !== undefined && SMALL.has(rows)))) return undefined;
  const on = known.filter((n) => !names.includes(n) && /^(?:start|end)$/.test(meaning(n) ?? "") || /^(?:page|offset|cursor|after|before|to)$/i.test(n));
  const whole = /kline|candle|ohlc/i.test(path) ? " For prices over a whole period crypto_ohlcv and equity_ohlcv read on by themselves." : "";
  return `${rows} is a number at which such an address cuts its list, so this is most likely NOT everything${period ? " of the period asked for: look at the date of the last row" : ""}. For the rest ${size === undefined && takes !== undefined ? `send ${takes} (its most is in the provider's docs), or ` : ""}call again from where these rows end${on.length > 0 ? ` (${[...new Set(on)].slice(0, 5).join(", ")})` : ""}.${whole}`;
}

/** What to say of the parameters sent that this address does not know and calls by another name; undefined when there is none. */
export function notItsNames(def: ConnectorDef, entry: CatalogEntry | undefined, path: string, sent: readonly string[], ok: boolean): string | undefined {
  const own = def.takes?.find((t) => (t.path.endsWith("*") ? path.startsWith(t.path.slice(0, -1)) : path === t.path));
  const tools = ofTools(def, path), listed = entry?.fields ?? {}, known = [...new Set([...Object.keys(listed), ...Object.keys(tools), ...(own?.names ?? [])])];
  if (known.length === 0 && own === undefined) return undefined;
  const free = known.filter((k) => !sent.includes(k));
  // KIS takes FID_INPUT_DATE_1 and fid_input_date_1 alike.
  const lower = new Set(known.map((k) => k.toLowerCase()));
  const said = sent.filter((n) => !known.includes(n) && !(n === n.toUpperCase() && lower.has(n.toLowerCase()))).flatMap((n) => {
    const like = free.filter((k) => same(n, k)), exact = like.filter((k) => bare(k) === bare(n));
    // A period given as one (World Bank's date: 2020:2022), where neither end has a name of its own.
    const whole = like.length === 0 && /^(?:start|end)$/.test(meaning(n) ?? "") ? free.filter((k) => /^(?:date|period|time)$/.test(k) && /\{\{.*(?:date|start)/.test(tools[k] ?? "")) : [];
    // start_date and start_hour: a start without more is the day.
    const day = like.filter((k) => /date$/.test(bare(k)));
    const to = exact.length === 1 ? exact[0] : like.length > 1 && day.length === 1 && bare(n) === meaning(n) ? day[0] : like.length === 1 ? like[0] : whole.length === 1 ? whole[0] : undefined;
    const label = to === undefined ? "" : (listed[to] ?? "").replace(/\*$/, "").trim();
    return to === undefined ? (own?.only === true ? [n] : []) : [`${n} (here it is ${to}${label === "" ? "" : `: ${label}`})`];
  });
  if (said.length === 0) return undefined;
  const only = own?.only === true ? (own.names.length === 0 ? " It takes no parameters: pick the rows with where." : ` It takes only ${own.names.join(", ")}; pick rows with where.`) : "";
  return `This address does not know ${said.join(", ")}.${only} ${ok ? `The provider most likely ignored ${said.length === 1 ? "it" : "them"}, so this answer is NOT limited by ${said.length === 1 ? "it" : "them"}: call again with the right name.` : "Call again with the right name."}`;
}
