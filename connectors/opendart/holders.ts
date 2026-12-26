// opendart_holder_changes: in which companies one large holder (국민연금, a foreign fund) raised or cut its stake. The
// list of filings does not say which way a stake went, and the filings' own change column cannot be trusted: a holder
// back over 10% reports its whole holding as the increase (8.4 million shares for 0.5 million bought). So the last
// report of the span is compared with the last one before it.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { bad } from "../../src/connectors/helpers.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

type Row = Record<string, unknown>;
export const HOLDER_CHANGES: Record<string, InputField> = {
  holder: { type: "string", required: true, description: "The holder's name as it files, or a part of it: 국민연금, 블랙록, 한국투자밸류자산운용" },
  start: { type: "string", pattern: "^\\d{8}$", description: "First filing day, YYYYMMDD; default 89 days before end. At most 3 months" },
  end: { type: "string", pattern: "^\\d{8}$", description: "Last filing day, YYYYMMDD; default today" },
  market: { type: "string", enum: ["kospi", "kosdaq", "all"], default: "all", description: "kospi (코스피), kosdaq (코스닥) or both" },
  order: { type: "string", enum: ["rise", "fall"], default: "rise", description: "rise: the stakes raised most first; fall: those cut most first" },
  limit: { type: "integer", default: 30, description: "How many companies at most" },
};
export const HOLDER_CHANGES_SAYS = "In which Korean companies a large holder (국민연금, a fund, a foreign investor) bought or sold lately: every company where it filed a holding report (지분 공시, 대량보유, 5% 룰) in the span, with its stake now, "
  + "before, and the change in percentage points and shares, sorted by the change. Only stakes of 5% and more are filed; the National Pension Service files most of them in the first days of January, April, July and October. "
  + "One call; do not read the filings company by company.";

const AT_ONCE = 6, COMPANIES_MOST = 300, PAGES_MOST = 60, DAY = 864e5;
const compact = (t: number): string => new Date(t).toISOString().slice(0, 10).replaceAll("-", "");
const time = (d: string): number => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(4, 6)) - 1, Number(d.slice(6)));
const bare = (v: unknown): string => String(v ?? "").normalize("NFKC").toLowerCase().replace(/주식회사|\(주\)|\(유\)|\s/g, "");
const num = (v: unknown): number => Number(String(v ?? "").replaceAll(",", ""));

/** Runs `work` on every item, a few at once; the first failed envelope ends it. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<Envelope | undefined>): Promise<Envelope | undefined> {
  let i = 0, failed: Envelope | undefined;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (i < items.length && failed === undefined) { const env = await work(items[i++]!); if (env !== undefined && !env.ok) failed ??= env; }
  }));
  return failed;
}

interface Report { day: string; no: string; pct: number; shares: number; ownChange?: number }

export async function holderChanges(a: Row, ctx: ConnectorContext): Promise<Envelope> {
  const holder = bare(a.holder);
  if (holder.length < 2) return bad("holder must be a name of two letters or more, e.g. 국민연금");
  const end = String(a.end ?? compact(ctx.now() + 9 * 3600e3)), start = String(a.start ?? compact(time(end) - 89 * DAY));
  if (time(start) > time(end)) return bad(`start ${start} is after end ${end}`);
  if (time(end) - time(start) > 92 * DAY) return bad("DART lists the filings of every company for 3 months at most: give a start nearer to end");
  const filed = new Map<string, { name: string; stock: string; market: string }>();
  /** Every filer with the companies it filed on, for a holder that is not among them: names are written as FILLIMITED or 피델리티매니지먼트앤리서치컴퍼니엘엘씨. */
  const filers = new Map<string, Set<string>>();
  let source: Envelope | undefined;
  const take = (env: Envelope): void => {
    for (const r of ((env.data as { list?: Row[] } | undefined)?.list ?? [])) {
      const name = String(r.flr_nm ?? "").trim();
      filers.set(name, (filers.get(name) ?? new Set()).add(String(r.corp_code)));
      if (bare(name).includes(holder)) filed.set(String(r.corp_code), { name: String(r.corp_name), stock: String(r.stock_code), market: r.corp_cls === "Y" ? "KOSPI" : "KOSDAQ" });
    }
  };
  const listPage = (cls: string, page: number): Promise<Envelope> => ctx.get("opendart", "/api/list.json", { params: { bgn_de: start, end_de: end, pblntf_ty: "D", corp_cls: cls, page_no: String(page), page_count: "100" } });
  const pages: [string, number][] = [];
  for (const cls of a.market === "kospi" ? ["Y"] : a.market === "kosdaq" ? ["K"] : ["Y", "K"]) {
    const first = await listPage(cls, 1);
    if (!first.ok) return first;
    source = first; take(first);
    const n = Number((first.data as { total_page?: number } | undefined)?.total_page ?? 1);
    if (n > PAGES_MOST) return bad(`${n} pages of filings in this span: give a start nearer to end, or one market`);
    for (let p = 2; p <= n; p++) pages.push([cls, p]);
  }
  const lost = await each(pages, async ([cls, p]) => { const env = await listPage(cls, p); if (env.ok) take(env); return env; });
  if (lost) return lost;
  if (filed.size > COMPANIES_MOST) return bad(`${filed.size} companies have a filing by a holder whose name holds "${String(a.holder)}": write the name more exactly`);

  const found: Row[] = [], only: string[] = [], holders = new Set<string>();
  const from = `${start.slice(0, 4)}-${start.slice(4, 6)}-${start.slice(6)}`, to = `${end.slice(0, 4)}-${end.slice(4, 6)}-${end.slice(6)}`;
  const failed = await each([...filed], async ([corp_code, c]) => {
    const [major, own] = await Promise.all(["majorstock", "elestock"].map((p) => ctx.get("opendart", `/api/${p}.json`, { params: { corp_code } })));
    for (const env of [major!, own!]) if (!env.ok) return env;
    const listOf = (env: Envelope): Row[] => ((env.data as { list?: Row[] } | undefined)?.list ?? []).filter((r) => bare(r.repror).includes(holder));
    /** "미래에셋" is an asset manager and a securities firm: the reports of one are never compared with the other's. */
    const names: string[] = [];
    for (const r of [...listOf(major!), ...listOf(own!)]) {
      const n = bare(r.repror), at = names.findIndex((x) => x.includes(n) || n.includes(x));
      if (at < 0) names.push(n); else if (n.length < names[at]!.length) names[at] = n;
    }
    for (const who of names) one(who);
    return undefined;
    function one(who: string): void {
      const his = (r: Row): boolean => bare(r.repror).includes(who);
      const reports: Report[] = [
        ...listOf(major!).filter(his).map((r) => ({ day: String(r.rcept_dt), no: String(r.rcept_no), pct: num(r.stkrt), shares: num(r.stkqy), ownChange: num(r.stkrt_irds) })),
        ...listOf(own!).filter(his).map((r) => ({ day: String(r.rcept_dt), no: String(r.rcept_no), pct: num(r.sp_stock_lmp_rate), shares: num(r.sp_stock_lmp_cnt) })),
      ].filter((r) => Number.isFinite(r.pct) && r.day <= to).sort((x, y) => (x.no < y.no ? -1 : 1));
      const last = reports.at(-1), before = reports.filter((r) => r.day < from).at(-1);
      if (last === undefined || last.day < from) return;
      const name = String([...listOf(major!), ...listOf(own!)].filter(his)[0]!.repror).trim();
      holders.add(who);
      const base = { company: c.name, holder: name, code: c.stock, market: c.market, reported: last.day, stake_pct: last.pct, shares: last.shares };
      if (before === undefined) { only.push(c.name); found.push({ ...base, change_pp: null, first_report: true }); }
      else found.push({ ...base, before_pct: before.pct, before_reported: before.day, change_pp: Math.round((last.pct - before.pct) * 100) / 100, shares_change: last.shares - before.shares });
    }
  });
  if (failed) return failed;
  const sign = a.order === "fall" ? 1 : -1;
  const known = found.filter((r) => r.change_pp !== null).sort((x, y) => sign * (Number(x.change_pp) - Number(y.change_pp)) || (String(x.reported) < String(y.reported) ? 1 : -1));
  // One holder files under a longer and a shorter name (국민연금, 국민연금공단): that is one.
  for (const h of [...holders]) if ([...holders].some((o) => o !== h && h.includes(o))) holders.delete(h);
  // The holder's name stands in a row only where there is more than one.
  const rows = [...known, ...found.filter((r) => r.change_pp === null)].map(({ holder: name, ...r }) => (holders.size > 1 ? { company: r.company, holder: name, ...r } : r) as Row);
  const filedAs = String(found[0]?.holder ?? "");
  const companies = new Set(rows.map((r) => `${String(r.code)} ${String(r.company)}`)).size;
  const limit = Math.max(1, Number(a.limit));
  const many = [...filers].filter(([, on]) => on.size > 1).sort((x, y) => y[1].size - x[1].size).slice(0, 20).map(([name, on]) => `${name} (${on.size})`);
  const count = (f: (n: number) => boolean): number => known.filter((r) => f(Number(r.change_pp))).length;
  return {
    ok: true, source: source!.source, endpoint: source!.endpoint, retrieved_at: source!.retrieved_at, unit: "stake_pct and before_pct in % of the shares; change_pp in percentage points",
    span: `${from} to ${to}`, companies, raised: count((n) => n > 0), cut: count((n) => n < 0),
    note: found.length === 0 ? `no holding report by "${String(a.holder)}" from ${from} to ${to}: check the name as it files, or take another span.${many.length > 0 ? ` Holders that filed on several companies then (number of companies): ${many.join(", ")}.` : ""}`
      : `${rows.length > limit ? `Shown: ${limit} of ${rows.length} ${holders.size > 1 ? "rows" : "companies"} (limit: ${rows.length} gives all). ` : ""}${holders.size > 1 ? `${holders.size} holders have "${String(a.holder)}" in their names: a row is one company and one holder. ` : bare(filedAs) !== bare(a.holder) ? `The holder files as ${filedAs}. ` : ""}Compared: the last report of the span with the last one before ${from} (before_reported, which can be months older). A share issue moves the percentage without a trade: look at shares_change too.${only.length > 0 ? ` No earlier report, so no change is known: ${only.slice(0, 8).join(", ")}${only.length > 8 ? ` and ${only.length - 8} more` : ""}.` : ""}`,
    data: rows.slice(0, limit),
  };
}
