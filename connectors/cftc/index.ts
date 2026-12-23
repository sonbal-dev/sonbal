// cftc_cot: Commitments of Traders for a market given as a code or a name. The report (and options included or not)
// picks the dataset, default columns keep the answer short, and the net position of the main trader group is computed.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { num } from "../../src/core/annotate.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

type Report = "legacy" | "disaggregated" | "tff";

const DATASETS: Record<Report, { futures: string; combined: string }> = {
  legacy: { futures: "6dca-aqww", combined: "jun7-fc8e" },
  disaggregated: { futures: "72hh-3qpy", combined: "kh3c-gbw2" },
  tff: { futures: "gpe5-46if", combined: "yw9f-hn96" },
};

const BASE_COLS = ["report_date_as_yyyy_mm_dd", "market_and_exchange_names", "cftc_contract_market_code",
  "open_interest_all", "change_in_open_interest_all"];
// The spellings "postions" and "swap__" are the CFTC's own column names.
const GROUP_COLS: Record<Report, string[]> = {
  legacy: ["noncomm_positions_long_all", "noncomm_positions_short_all", "noncomm_postions_spread_all",
    "change_in_noncomm_long_all", "change_in_noncomm_short_all", "comm_positions_long_all",
    "comm_positions_short_all", "nonrept_positions_long_all", "nonrept_positions_short_all",
    "computed_net_noncommercial"],
  disaggregated: ["prod_merc_positions_long", "prod_merc_positions_short", "swap_positions_long_all",
    "swap__positions_short_all", "m_money_positions_long_all", "m_money_positions_short_all",
    "m_money_positions_spread", "change_in_m_money_long_all", "change_in_m_money_short_all",
    "other_rept_positions_long", "other_rept_positions_short", "computed_net_managed_money"],
  tff: ["dealer_positions_long_all", "dealer_positions_short_all", "asset_mgr_positions_long",
    "asset_mgr_positions_short", "lev_money_positions_long", "lev_money_positions_short",
    "change_in_lev_money_long", "change_in_lev_money_short", "other_rept_positions_long",
    "other_rept_positions_short", "computed_net_leveraged_funds"],
};
const NET: Record<Report, [string, string, string]> = {
  legacy: ["noncomm_positions_long_all", "noncomm_positions_short_all", "computed_net_noncommercial"],
  disaggregated: ["m_money_positions_long_all", "m_money_positions_short_all", "computed_net_managed_money"],
  tff: ["lev_money_positions_long", "lev_money_positions_short", "computed_net_leveraged_funds"],
};

/** A name matches several contracts (BITCOIN: three), each with a row a report: room for them all. */
const MARKETS_OF_A_NAME = 12;
const INPUT: Record<string, InputField> = {
  market: {
    type: "string", required: true,
    description: "6-character CFTC contract market code (067651 WTI crude, 088691 gold, 13874A E-mini S&P 500, 133741 Bitcoin CME) or part of the market name (WTI, GOLD). Six letters/digits with a digit among them are read as a code. cftc_cot_search finds the exact name.",
  },
  report: {
    type: "string", enum: ["legacy", "disaggregated", "tff"],
    description: "Leave it out: commodities are read from disaggregated, currencies, indices and coins from tff. disaggregated: producer, swap, managed money (commodities). legacy: commercial / non-commercial. tff: dealer, asset manager, leveraged funds (financials).",
  },
  combined: { type: "boolean", default: false, description: "true: futures and options combined." },
  weeks: { type: "integer", default: 12, description: "Weeks of reports, newest first (1-260): two reports a week since 2026-12-14, one before. Ignored with all: true, which returns every report of the market (fetched 1000 rows per page)." },
  all_fields: { type: "boolean", default: false, description: "true: all ~150 CFTC columns instead of the key ones." },
};

/** The CFTC's release schedule (cftc.gov ReleaseSchedule, checked 2026-12-23): the first Monday report holds 2026-12-14. */
const REPORTS_A_WEEK = 2;
const FREQUENCY = "twice a week from 2026-12-14 (positions of Monday, released Wednesday; of Wednesday, released Friday); weekly before (Tuesday, released Friday). change_* columns are against the report before, so their span differs across that date";

const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });

export const cftc: ConnectorModule = {
  tools: {
    cot: {
      description: "The reports of the latest `weeks` weeks for one market (code or name), newest first, with the key columns (open interest, each trader group's long/short and its change from the report before) and a computed net position (long - short). Positions are as of Tuesday, released Friday (US/Eastern). dataset names the CFTC dataset used.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return bad(v.errors.join("; "));
        const a = v.value;
        let report = (a.report ?? "disaggregated") as Report;
        const combined = a.combined === true;
        const market = String(a.market).trim().replace(/'/g, "");
        if (market === "") return bad("market is empty: give a 6-character CFTC contract market code or part of a market name");
        const weeks = Math.max(1, Math.min(Math.trunc(Number(a.weeks)), 260));
        const setOf = (r: Report): string => (combined ? DATASETS[r].combined : DATASETS[r].futures);
        const byCode = /^[A-Za-z0-9]{6}$/.test(market) && /\d/.test(market);
        const where = byCode
          ? `cftc_contract_market_code='${market.toUpperCase()}'`
          : `upper(market_and_exchange_names) like '%${market.toUpperCase()}%'`;
        // :id breaks ties between rows of the same date, so pages of all: true neither overlap nor skip rows (Socrata
        // rows have no implicit order). With all: true the declared page size (1000) applies and weeks is not used.
        const all = ctx.allPages();
        const read = (r: Report) => ctx.get("cftc", `/resource/${setOf(r)}.json`, {
          params: { $where: where, $order: "report_date_as_yyyy_mm_dd DESC,:id", ...(all ? {} : { $limit: Math.min(weeks * REPORTS_A_WEEK * (byCode ? 1 : MARKETS_OF_A_NAME), 1000) }) },
        });
        let env = await read(report), other = "";
        // The default report has commodities only: a currency, an index or a coin is in the financials' one.
        if (a.report === undefined && env.ok && Array.isArray(env.data) && env.data.length === 0) {
          const next = await read("tff");
          if (next.ok && Array.isArray(next.data) && next.data.length > 0) { env = next; report = "tff"; other = "from the tff report (dealer, asset manager, leveraged funds): disaggregated has commodities only"; }
          else if (!next.ok) return next;
        }
        const dataset = setOf(report);
        if (!env.ok || !Array.isArray(env.data)) return env;
        const label = `${report}${combined ? " combined" : ""}`;
        if (env.data.length === 0) {
          return {
            ...env, ok: false, cause: "bad_request", error: `no COT rows for '${String(a.market).trim()}' in ${label}`,
            next_steps: [
              `Call cftc_cot_search with a word of the market's name (without dataset): it lists the exact names and codes; then cftc_cot with that code and no report`,
              "Check that the report fits the market: financials are in tff, commodities in disaggregated; combined adds options",
            ],
          };
        }
        const [longKey, shortKey, netKey] = NET[report];
        const keep = a.all_fields === true ? undefined : new Set([...BASE_COLS, ...GROUP_COLS[report]]);
        const dayOf = (r: Record<string, unknown>): string => String(r.report_date_as_yyyy_mm_dd ?? "").slice(0, 10);
        const found = env.data.filter(isRecord);
        const newest = found.length > 0 ? Date.parse(`${dayOf(found[0]!)}T00:00:00Z`) : NaN;
        // The limit counts reports; the weeks asked for are counted back from the newest one.
        const wanted = all || Number.isNaN(newest) ? found : found.filter((r) => !(Date.parse(`${dayOf(r)}T00:00:00Z`) <= newest - weeks * 7 * 86_400_000));
        const rows = wanted.map((r) => {
          const out: Record<string, unknown> = keep ? Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k))) : { ...r };
          const l = num(r[longKey]), s = num(r[shortKey]);
          if (l !== null && s !== null) out[netKey] = Math.trunc(l - s);
          return out;
        });
        const markets = [...new Set(rows.map((r) => r.market_and_exchange_names).filter((n): n is string => typeof n === "string"))].sort();
        const latest = rows[0]?.report_date_as_yyyy_mm_dd;
        return {
          ...env, data: rows, markets_matched: markets,
          ...(all && isRecord(env.pages) ? { pages: { ...env.pages, note: "weeks is ignored with all: true: every report is fetched, 1000 rows per page." } } : {}),
          as_of: { positions_date: typeof latest === "string" ? latest.slice(0, 10) : null, timezone: "US/Eastern" },
          frequency: FREQUENCY, dataset, ...(other !== "" ? { note: other } : {}),
          unit: "contracts; computed_* = long - short (calculated, not published by the CFTC)",
        };
      },
    },
  },
};
