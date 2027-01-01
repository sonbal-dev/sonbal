// imf_data: observations of an IMF dataflow as rows. The API's XML repeats a page of description around a few numbers
// (its CSV repeats that on every line); here what is the same for every series is said once, and what the IMF says of
// each series (name, unit, the last year that is not a forecast) stands beside the rows.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { num } from "../../src/core/annotate.js";
import { decodeEntities } from "../../src/core/plain-text.js";
import type { Envelope } from "../../src/core/types.js";

const INPUT: Record<string, InputField> = {
  dataflow: { type: "string", required: true, description: "Dataflow reference agency,id[,version], e.g. IMF.STA,CPI or IMF.RES,WEO (get /external/sdmx/2.1/dataflow lists them)" },
  key: { type: "string", default: "all", description: "Dimension values joined with '.', '+' for several in one dimension, an empty place for every value, or all; e.g. KOR+USA.NGDP_RPCH.A in IMF.RES,WEO, JPN+USA+CHN.CPI._T.YOY_PCH_PA_PT.M in IMF.STA,CPI (inflation by month, % from a year earlier; IX in place of YOY_PCH_PA_PT: the index), KOR.IRFCLDT1_IRFCL65_USD..M (foreign exchange reserves) in IMF.STA,IRFCL, .IRFCLDT1_IRFCL56V_FTO.S1XS1311.M (gold held by every country, in troy ounces: divide by 32,150.7 for tonnes; the rows of AGO and BRA are in another unit, G163 is the euro area) in IMF.STA,IRFCL, .LUR.A (unemployment rate of every country by year) in IMF.RES,WEO" },
  start: { type: ["string", "number"], description: "startPeriod, e.g. 2020 or 2026-01" },
  end: { type: ["string", "number"], description: "endPeriod, same forms" },
};

type Attrs = Record<string, string>;
interface Series { attrs: Attrs; obs: Attrs[] }

/** An element's plain attributes (those with a namespace prefix describe the XML, not the data). */
function attrsOf(tag: string): Attrs {
  const out: Attrs = {};
  for (const m of tag.matchAll(/\s([\w:.-]+)="([^"]*)"/g)) if (!m[1]!.includes(":")) out[m[1]!] = decodeEntities(m[2]!);
  return out;
}

/** The parts of a structure-specific SDMX 2.1 answer, or undefined when the text is not one. */
export function parseSdmx(xml: string): { dataset: Attrs; series: Series[] } | undefined {
  const head = /<(?:\w+:)?DataSet\b[^>]*>/.exec(xml);
  if (head === null) return undefined;
  const groups: Array<{ dims: string[]; attrs: Attrs }> = [];
  const series: Series[] = [];
  for (const m of xml.slice(head.index).matchAll(/<(Group|Series|Obs)\b((?:[^>"]|"[^"]*")*)>/g)) {
    const attrs = attrsOf(m[2]!);
    if (m[1] === "Series") series.push({ attrs, obs: [] });
    else if (m[1] === "Obs") series.at(-1)?.obs.push(attrs);
    else groups.push({ dims: (/xsi:type="(?:\w+:)?GROUP_([^"]+)"/.exec(m[2]!)?.[1] ?? "").split("__").filter((d) => d in attrs), attrs });
  }
  // A group says something of every series that has its dimension values.
  for (const s of series) for (const g of groups) if (g.dims.length > 0 && g.dims.every((d) => s.attrs[d] === g.attrs[d])) s.attrs = { ...s.attrs, ...g.attrs };
  return { dataset: attrsOf(head[0]), series };
}

const DATASET_KEYS = ["PUBLICATION_DATE", "UPDATE_DATE", "SHORT_SOURCE_CITATION", "SUGGESTED_CITATION", "LICENSE"];
const SERIES_MAX = 100, SERIES_CHARS = 4000;
const SERIES_KEYS = ["SERIES_NAME", "UNIT", "SCALE", "LATEST_ACTUAL_ANNUAL_DATA"];
const pick = (a: Attrs, keys: string[]): Attrs => Object.fromEntries(keys.filter((k) => k in a).map((k) => [k, a[k]!]));

export function shape(p: { dataset: Attrs; series: Series[] }): Record<string, unknown> {
  const all = p.series.map((s) => s.attrs);
  const keys = [...new Set(all.flatMap((a) => Object.keys(a)))];
  const shared = keys.filter((k) => all.every((a) => a[k] === all[0]![k]));
  // The dimensions come first in a series; the shortest run of them that tells the series apart names a row.
  const order = Object.keys(all[0] ?? {});
  let upTo = 0;
  while (upTo < order.length && new Set(all.map((a) => JSON.stringify(pick(a, order.slice(0, upTo))))).size < all.length) upTo++;
  const names = order.slice(0, upTo).filter((k) => !shared.includes(k));
  const obs = p.series.flatMap((s) => s.obs);
  const obsKeys = [...new Set(obs.flatMap((o) => Object.keys(o)))].filter((k) => k !== "TIME_PERIOD" && k !== "OBS_VALUE");
  const obsShared = obsKeys.filter((k) => obs.every((o) => o[k] === obs[0]![k]));
  const obsOwn = obsKeys.filter((k) => !obsShared.includes(k));
  const data = p.series.flatMap((s) => s.obs.map((o) => ({ ...pick(s.attrs, names), TIME_PERIOD: o.TIME_PERIOD ?? null, OBS_VALUE: num(o.OBS_VALUE), ...pick(o, obsOwn) })));
  // What the IMF says of each series; of many, only what the reader of a figure needs, else the remarks crowd the figures out.
  const own = keys.filter((k) => !shared.includes(k));
  let list = all.slice(0, SERIES_MAX).map((a) => pick(a, own));
  const long = JSON.stringify(list).length > SERIES_CHARS;
  if (long) list = list.map((a) => pick(a, [...names, ...SERIES_KEYS]));
  if (list.every((a) => Object.keys(a).every((k) => names.includes(k)))) list = [];
  return {
    data,
    ...(all.length > 0 ? { same_for_all: { ...pick(all[0]!, shared), ...(obs.length > 0 ? pick(obs[0]!, obsShared) : {}) } } : {}),
    ...(all.length > 1 && list.length > 0 ? { series: list, ...(all.length > SERIES_MAX ? { series_left_out: all.length - SERIES_MAX } : {}) } : {}),
    ...(long ? { series_note: "the IMF's longer remarks on each series (source, method) are left out: ask for fewer series to have them" } : {}),
    dataset: pick(p.dataset, DATASET_KEYS),
    ...(forecastsAfter(all) !== undefined ? { note: `values after ${forecastsAfter(all)}${/-/.test(forecastsAfter(all)!) ? " (LATEST_ACTUAL_ANNUAL_DATA of each series says which)" : ""} are the IMF's estimates and forecasts, not figures of what was: say so` } : {}),
  };
}

/** The last year of actual data the outlook names for its series, the first and last of them where they differ. */
const forecastsAfter = (all: ReadonlyArray<Record<string, unknown>>): string | undefined => { const y = [...new Set(all.map((a) => String(a.LATEST_ACTUAL_ANNUAL_DATA ?? "")))].filter((x) => /^\d{4}$/.test(x)).sort(); return y.length === 0 ? undefined : y.length === 1 ? y[0] : `${y[0]}-${y.at(-1)}`; };

const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });

export const imf: ConnectorModule = {
  tools: {
    data: {
      description: "Monthly inflation of any country, yearly growth, unemployment and forecasts, foreign exchange reserves, gold reserves: observations of an IMF dataflow (World Economic Outlook, CPI, foreign exchange reserves, exchange rates, ...) as rows {<dimensions that differ>, TIME_PERIOD, OBS_VALUE}; same_for_all holds what every series shares, series what the IMF says of each (SERIES_NAME, UNIT, SCALE; LATEST_ACTUAL_ANNUAL_DATA: later years are the IMF's forecasts). get with the same path returns the XML itself.",
      input: INPUT,
      names: { startPeriod: "start", endPeriod: "end" },
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return bad(v.errors.join("; "));
        const { dataflow, key } = v.value as { dataflow: string; key: string };
        for (const [name, x] of [["dataflow", dataflow], ["key", key]] as const) if (!/^[\w.,+@*-]+$/.test(x)) return bad(`${name} may hold letters, digits and . , + _ - @ * only (got "${x}")`);
        const env = await ctx.get("imf", `/external/sdmx/2.1/data/${dataflow}/${key}`, {
          params: { startPeriod: v.value.start === undefined ? undefined : String(v.value.start), endPeriod: v.value.end === undefined ? undefined : String(v.value.end) },
        });
        if (!env.ok || typeof env.data !== "string") return env;
        const parsed = parseSdmx(env.data);
        if (parsed === undefined) return env;
        const out = shape(parsed);
        return { ...env, ...out, ...((out.data as unknown[]).length === 0 ? { note: "The IMF has no observation for this key and period: check the key's values and their order (get /external/sdmx/2.1/datastructure/<agency>/DSD_<id> lists the dimensions in order)." } : {}) };
      },
    },
  },
};
