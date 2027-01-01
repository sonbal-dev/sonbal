// macro_series: one date/value shape over FRED, ECOS, BLS and DBnomics. The source follows the shape of the series
// id (or the `provider` argument); the id formats differ per source, so a failure is never retried on another one.
import { askKey } from "../../src/core/ask-key.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { msStamp, num, parseDay } from "../../src/core/annotate.js";
import { SonbalError } from "../../src/core/types.js";
import type { Envelope } from "../../src/core/types.js";
import { asObject } from "../../src/connectors/helpers.js";

type Provider = "fred" | "ecos" | "bls" | "dbnomics";
type Obs = { date: string; value: number | null } & Record<string, unknown>;

const BLS_PREFIXES = ["CU", "CE", "LN", "WP", "PR", "JT", "EI", "SU"];
const META_TTL_S = 3600;
const BLS_DEFAULT_YEARS = 9;
const ECOS_MAX_ROWS = 100000;

const INPUT: Record<string, InputField> = {
  series_id: {
    type: "string", required: true,
    description: "fred: DGS10. ecos: STAT_CODE/CYCLE/ITEM1[/ITEM2...], e.g. 722Y001/D/0101000. bls: CUUR0000SA0. dbnomics: provider/dataset/series, e.g. ECB/EXR/M.USD.EUR.SP00.A (its copies of IMF and BIS series mostly stopped in 2025: inflation of any country is in imf_data).",
  },
  provider: {
    type: "string", enum: ["auto", "fred", "ecos", "bls", "dbnomics"], default: "auto",
    description: "auto picks the source from the id: STAT/CYCLE/ITEM starting with a digit is ecos, other A/B/C is dbnomics, ids starting CU CE LN WP PR JT EI SU (10+ characters) are bls, the rest fred. Some ids exist at both fred and bls (e.g. CUUR0000SA0 is read from bls): give provider to choose.",
  },
  start: { type: ["string", "number"], description: "YYYY-MM-DD (also YYYYMMDD, YYYY-MM, YYYY). ecos: also 2026Q1; without it the last year of days, 5 years of months, 20 years of quarters or years. bls: only the year counts." },
  end: { type: ["string", "number"], description: "Same as start; today when left out." },
  params: { type: "object", description: "Extra query parameters for the source (fred, bls, dbnomics; ecos takes none)." },
};

const first = (v: unknown): Record<string, unknown> => asObject(Array.isArray(v) ? v[0] : undefined);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const bad = (error: string, provider?: Provider): Envelope => ({ ok: false, cause: "bad_request", error, ...(provider ? { provider_chosen: provider } : {}) });

/** The source for an id: ecos and dbnomics ids have two or more "/", bls ids a known prefix, everything else is fred. */
export function chooseProvider(seriesId: string): Provider {
  const id = seriesId.trim();
  if (id.split("/").filter((p) => p !== "").length >= 3) return /^\d/.test(id.replace(/^\/+/, "")) ? "ecos" : "dbnomics";
  const up = id.toUpperCase();
  if (/^[A-Z]{2}[A-Z0-9]{8,}$/.test(up) && BLS_PREFIXES.includes(up.slice(0, 2))) return "bls";
  return "fred";
}

const day = (v: unknown): string | undefined => (v === undefined ? undefined : parseDay(String(v)));
const segments = (id: string): string => id.split("/").map(encodeURIComponent).join("/");

/** The answer of the data call with the normalised parts; the failure of that call comes back as it is. */
function shaped(env: Envelope, provider: Provider, data: Obs[], series: Record<string, unknown>): Envelope {
  return { ...env, provider_chosen: provider, data, series, as_of: { latest_observation: data.length ? data[data.length - 1]!.date : null } };
}

const DAY_MS = 86_400_000;
/** Months after which a series of this rhythm is late, by the shape of its newest period. */
const LATE_MONTHS = (d: string): number => (/^\d{4}$/.test(d) || /-M13$/.test(d) ? 30 : /Q[1-4]$|-S[12]$/.test(d) ? 12 : 6);

/** A copy that is no longer updated answers like a live one, and its last value was given as today's. */
export function stoppedNote(latest: unknown, now: number): string | undefined {
  const d = String(latest ?? "");
  const m = /^(\d{4})(?:-?Q([1-4])|-?(0[1-9]|1[0-2]))?/.exec(d);
  if (m === null) return undefined;
  const end = Date.UTC(Number(m[1]), m[2] !== undefined ? Number(m[2]) * 3 : m[3] !== undefined ? Number(m[3]) : 12, 1);
  const months = Math.floor((now - end) / (30.44 * DAY_MS));
  if (months < LATE_MONTHS(d)) return undefined;
  return `the newest value is from ${d}, about ${months} months before today: this series may no longer be updated here. Do not give it as the current value; look for another source (find, or read_url on the publisher's own page) and tell the user the date`;
}

/** A failed data call, marked with its source. The pipeline's alternatives stay; the handler adds the next steps. */
function failed(env: Envelope, provider: Provider): Envelope {
  return { ...env, provider_chosen: provider };
}

async function fred(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const id = String(a.series_id).trim();
  const start = day(a.start), end = day(a.end);
  const metaEnv = await ctx.get("fred", "/fred/series", { params: { series_id: id }, cacheTtl: META_TTL_S });
  const env = await ctx.get("fred", "/fred/series/observations", {
    params: { series_id: id, observation_start: start, observation_end: end, ...asObject(a.params) },
  });
  if (!env.ok) return failed(env, "fred");
  const m = metaEnv.ok ? first(asObject(metaEnv.data).seriess) : {};
  const d = asObject(env.data);
  const rows = Array.isArray(d.observations) ? d.observations : [];
  const data: Obs[] = rows.map((o) => ({ date: String(asObject(o).date), value: num(asObject(o).value) }));
  const series: Record<string, unknown> = {
    id, title: text(m.title), units: text(m.units), frequency: text(m.frequency),
    seasonal_adjustment: text(m.seasonal_adjustment), last_updated: text(m.last_updated),
    realtime_period: [d.realtime_start ?? null, d.realtime_end ?? null],
  };
  if (!metaEnv.ok) series.metadata_error = typeof metaEnv.error === "string" ? metaEnv.error : "metadata call failed";
  return shaped(env, "fred", data, series);
}

/** A day, month or year said in any usual form, in the form of the Bank of Korea's cycle: its first period for a start, its last for an end. */
export function inCycle(said: unknown, cycle: string, end: boolean): string {
  const t = String(said).trim().toUpperCase(), m = /^(\d{4})(?:[-./]?(\d{2})(?:[-./]?(\d{2}))?)?$/.exec(t);
  if (m === null) return t.replace(/^(\d{4})-([QS]\d)$/, "$1$2");
  const y = m[1]!, mm = m[2] ?? (end ? "12" : "01"), month = Number(mm);
  if (month < 1 || month > 12) return t;
  const dd = m[3] ?? (end ? String(new Date(Date.UTC(Number(y), month, 0)).getUTCDate()) : "01");
  switch (cycle) {
    case "A": return y;
    case "S": return `${y}S${month <= 6 ? 1 : 2}`;
    case "Q": return `${y}Q${Math.ceil(month / 3)}`;
    case "M": return y + mm;
    case "SM": return `${y}${mm}S${Number(dd) <= 15 ? 1 : 2}`;
    case "D": return y + mm + dd;
    default: return t;
  }
}
/** Years read when no start is given: about as many values as a reader can use. */
const ECOS_YEARS: Record<string, number> = { D: 1, SM: 3, M: 5 };

async function ecos(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const id = String(a.series_id).trim();
  const parts = id.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 3) return bad("ecos series_id must be STAT_CODE/CYCLE/ITEM1[/ITEM2...], e.g. 722Y001/D/0101000", "ecos");
  const [stat, said, ...items] = parts as [string, string, ...string[]], cycle = said.toUpperCase();
  const today = msStamp(ctx.now(), "Asia/Seoul")!.local.slice(0, 10);
  const end = inCycle(a.end || today, cycle, true);
  const start = inCycle(a.start || `${Number(/^\d{4}/.exec(end)?.[0] ?? today.slice(0, 4)) - (ECOS_YEARS[cycle] ?? 20)}${/^\d{4}(.+)$/.exec(inCycle(today, "D", false))![1]}`, cycle, false);
  const path = `/api/StatisticSearch/{key}/json/kr/1/${ECOS_MAX_ROWS}/${segments([stat, cycle, start, end, ...items].join("/"))}`;
  const env = await ctx.get("ecos", path);
  if (!env.ok) return failed(env, "ecos");
  const rows = asObject(asObject(env.data).StatisticSearch).row;
  const list = Array.isArray(rows) ? rows.map(asObject) : [];
  const data: Obs[] = list.map((r) => ({ date: String(r.TIME), value: num(r.DATA_VALUE) }));
  const r0 = list[0] ?? {};
  const item = [1, 2, 3, 4].map((i) => text(r0[`ITEM_NAME${i}`])).filter((s) => s !== null).join(" / ");
  return shaped(a.start ? env : { ...env, note: [`no start was given: read from ${start}`, env.note].filter(Boolean).join(". ") }, "ecos", data, {
    id, title: text(r0.STAT_NAME), item, units: text(r0.UNIT_NAME), frequency: cycle, weight: r0.WGT ?? null,
  });
}

async function bls(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const id = String(a.series_id).trim().toUpperCase();
  const year = Number(msStamp(ctx.now(), ctx.timeZone())!.local.slice(0, 4));
  const start = day(a.start), end = day(a.end);
  const env = await ctx.get("bls", `/publicAPI/v2/timeseries/data/${encodeURIComponent(id)}`, {
    params: { startyear: start ? Number(start.slice(0, 4)) : year - BLS_DEFAULT_YEARS, endyear: end ? Number(end.slice(0, 4)) : year, catalog: "true", ...asObject(a.params) },
  });
  if (!env.ok) return failed(env, "bls");
  const s0 = first(asObject(asObject(env.data).Results).series);
  const rows = Array.isArray(s0.data) ? s0.data.map(asObject) : [];
  const data: Obs[] = rows.map((o) => {
    const p = String(o.period ?? "");
    const notes = (Array.isArray(o.footnotes) ? o.footnotes : []).map((f) => text(asObject(f).text)).filter((t) => t !== null);
    return {
      date: p.startsWith("M") && p !== "M13" ? `${o.year}-${p.slice(1)}` : `${o.year}-${p}`,
      value: num(o.value), period_name: o.periodName ?? null, footnotes: notes.length ? notes : null,
    };
  }).reverse();                                   // BLS lists the newest first
  const cat = asObject(s0.catalog);
  return shaped(env, "bls", data, {
    id, title: text(cat.series_title), seasonality: text(cat.seasonality),
    units: "index or level as published (see title)", frequency: "M13 = annual average",
  });
}

async function dbnomics(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const id = String(a.series_id).trim().replace(/^\/+|\/+$/g, "");
  const start = day(a.start), end = day(a.end);
  const env = await ctx.get("dbnomics", `/v22/series/${segments(id)}`, { params: { observations: "1", ...asObject(a.params) } });
  if (!env.ok) return failed(env, "dbnomics");
  const docs = asObject(asObject(env.data).series).docs;
  const s0 = first(docs);
  const periods = Array.isArray(s0.period) ? s0.period : [], values = Array.isArray(s0.value) ? s0.value : [];
  const data: Obs[] = [];
  for (let i = 0; i < Math.min(periods.length, values.length); i++) {
    const p = String(periods[i]);
    let when: string | undefined;                 // only periods that read as a date are cut by start and end
    if (/^\d{4}/.test(p) && !p.includes("-Q")) {
      try { when = parseDay(p.slice(0, 10)); } catch { when = undefined; }
    }
    if (when !== undefined && ((start && when < start) || (end && when > end))) continue;
    data.push({ date: p, value: num(values[i]) });
  }
  return shaped(env, "dbnomics", data, {
    id, title: text(s0.series_name), frequency: text(s0["@frequency"]), indexed_at: text(s0.indexed_at), dimensions: s0.dimensions ?? null,
  });
}

const RUN: Record<Provider, (a: Record<string, unknown>, ctx: ConnectorContext) => Promise<Envelope>> = { fred, ecos, bls, dbnomics };

export const macro: ConnectorModule = {
  sourceUse: {
    ordered: false,
    how: "macro_series reads from one source: the one given in provider, or with provider auto the one the shape of series_id points to (fred, ecos, bls or dbnomics). "
      + "It does not fall back to another source when that one fails. One exception: a BLS-shaped id is read from fred when bls has no keys and fred has (fred mirrors BLS series; provider_note says so).",
  },
  tools: {
    series: {
      description: "One macro or statistical series (ECOS = Bank of Korea) as data: [{date, value}] (missing values are null) with series metadata and as_of.latest_observation. provider_chosen names the source; source, endpoint and audit_id are those of the data call. Values are as published.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return bad(v.errors.join("; "));
        const a = v.value;
        const id = String(a.series_id).trim();
        if (id === "") return bad("series_id is empty");
        const auto = a.provider === "auto";
        let provider = auto ? chooseProvider(id) : (a.provider as Provider);
        let note: string | undefined;
        // FRED mirrors BLS series: a BLS-shaped id goes to fred when only fred has keys.
        if (auto && provider === "bls" && !ctx.usable("bls") && ctx.usable("fred")) {
          provider = "fred";
          note = "The id looks like a BLS series, but bls has no keys; fred mirrors BLS series, so it was read from fred.";
        }
        const withNote = (env: Envelope): Envelope => (note ? { ...env, provider_note: note } : env);
        try {
          // Dates and shapes are checked before anything is sent.
          if (provider !== "ecos") { day(a.start); day(a.end); }
          if (!ctx.usable(provider)) {
            // While the hub that holds the keys is away, that is the reason, not a missing key.
            const why = ctx.unusableReason(provider), away = why?.cause === "unreachable";
            return withNote({
              ok: false, cause: away ? "unreachable" : "not_configured", provider_chosen: provider,
              error: away ? why.error : `macro_series needs ${provider} for this series, and its keys are not registered.`,
              next_steps: why?.next_steps ?? [askKey(provider)],
            });
          }
          const env = await RUN[provider](a, ctx);
          const stopped = env.ok && a.end === undefined ? stoppedNote((env.as_of as { latest_observation?: unknown } | undefined)?.latest_observation, ctx.now()) : undefined;
          if (stopped !== undefined) return withNote({ ...env, note: stopped });
          if (env.ok && a.start !== undefined && Array.isArray(env.data) && env.data.length === 0) {
            return withNote({ ...env, note: `no values from ${a.start} on: this series may have ended before that. Call again without start to see its last value; for a current one look for another source (find, or read_url on the publisher's own page)` });
          }
          if (env.ok !== false || env.cause === "bad_request") return withNote(env);
          const others = (["fred", "ecos", "bls", "dbnomics"] as Provider[]).filter((p) => p !== provider).join(", ");
          const steps = [
            ...(Array.isArray(env.next_steps) ? env.next_steps as unknown[] : []),
            `series_id is a ${provider} id; the same series may have a different id at ${others}; macro_series does not retry on another source`,
            ...(auto ? [`The source was inferred from the shape of series_id; provider: "<x>" overrides it`] : []),
          ];
          return withNote({ ...env, next_steps: steps });
        } catch (e) {
          if (e instanceof SonbalError && e.cause === "bad_request") return bad(e.message, provider);
          throw e;
        }
      },
    },
  },
};
