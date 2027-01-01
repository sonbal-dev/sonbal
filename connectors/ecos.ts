// ecos_change: which items of a Bank of Korea table rose or fell most. A table of prices or exports has hundreds of
// items, and ecos_series reads one: asked which exports grew most this year, a model compared the two it had found.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { bad, tool } from "../src/connectors/helpers.js";
import type { InputField } from "../src/connectors/schema.js";
import { toldIfEnded } from "../src/connectors/ended.js";
import type { Envelope } from "../src/core/types.js";

type Row = Record<string, unknown>;
const MOST = 30_000;
const STEPS: Record<string, number> = { M: 12, Q: 4, A: 1 };

/** 202611 as a count of months (or quarters, years), and back. */
const count = (t: string, cycle: string): number => Number(t.slice(0, 4)) * STEPS[cycle]! + (cycle === "A" ? 0 : Number(t.slice(cycle === "Q" ? 5 : 4)) - 1);
const period = (n: number, cycle: string): string => {
  const per = STEPS[cycle]!, year = Math.floor(n / per), part = n % per + 1;
  return cycle === "A" ? String(year) : cycle === "Q" ? `${year}Q${part}` : `${year}${String(part).padStart(2, "0")}`;
};
const FORM: Record<string, RegExp> = { M: /^\d{4}(0[1-9]|1[0-2])$/, Q: /^\d{4}Q[1-4]$/, A: /^\d{4}$/ };

const INPUT: Record<string, InputField> = {
  stat_code: { type: "string", required: true, description: "Table: 수출금액지수 403Y001 (export value by item, in dollars), 수출물량지수 403Y002, 소비자물가지수 901Y009, 생산자물가지수 404Y014; others from ecos StatisticTableList" },
  cycle: { type: "string", enum: ["M", "Q", "A"], default: "M", description: "M month, Q quarter, A year" },
  start: { type: "string", description: "First period, e.g. 202601 (2026Q1, 2026); default the first of the year end is in (this year, or the newest with figures). For one month give it as start and end" },
  end: { type: "string", description: "Last period; default the newest there is" },
  against: { type: "string", enum: ["year", "previous"], default: "year", description: "Compared with: year = the same periods a year before; previous = as many periods just before start" },
  order: { type: "string", enum: ["rise", "fall"], default: "rise", description: "rise: what rose most first; fall: what fell most first" },
  level: { type: "string", enum: ["items", "all"], default: "items", description: "items: single items only; all: also the groups they add up to (반도체, 화학제품)" },
  limit: { type: "integer", default: 20, description: "How many rows at most" },
};

async function change(a: Row, ctx: ConnectorContext, back = 0): Promise<Envelope> {
  const cycle = String(a.cycle), stat = String(a.stat_code).trim().toUpperCase(), now = new Date(ctx.now() + 9 * 3600e3);
  const today = cycle === "A" ? String(now.getUTCFullYear()) : cycle === "Q" ? `${now.getUTCFullYear()}Q${Math.floor(now.getUTCMonth() / 3) + 1}` : now.toISOString().slice(0, 7).replace("-", "");
  const end = String(a.end ?? today), start = String(a.start ?? `${/^\d{4}/.exec(end)?.[0] ?? today.slice(0, 4)}${cycle === "A" ? "" : cycle === "Q" ? "Q1" : "01"}`);
  for (const [k, v] of [["start", start], ["end", end]] as const) if (!FORM[cycle]!.test(v)) return bad(`${k} must be written as ${period(count(today, cycle), cycle)} for cycle ${cycle}, not "${v}"`);
  const from = count(start, cycle), to = count(end, cycle);
  if (to < from) return bad(`end ${end} is before start ${start}`);
  if (!/^[0-9A-Z]+$/.test(stat)) return bad(`stat_code must be a table code such as 403Y001, not "${stat}"`);
  const shift = a.against === "previous" ? to - from + 1 : STEPS[cycle]!;
  const read = (x: number, y: number): Promise<Envelope> => ctx.get("ecos", `/api/StatisticSearch/{key}/json/kr/1/${MOST}/${stat}/${cycle}/${period(x, cycle)}/${period(y, cycle)}`);
  const [later, before, items] = await Promise.all([read(from, to), read(from - shift, to - shift), ctx.get("ecos", `/api/StatisticItemList/{key}/json/kr/1/5000/${stat}`)]);
  for (const env of [later, before, items]) if (!env.ok) return env;
  const rowsOf = (env: Envelope, service: string): { rows: Row[]; total: number } => {
    const s = (env.data as Record<string, { row?: Row[]; list_total_count?: number }> | undefined)?.[service];
    return { rows: s?.row ?? [], total: Number(s?.list_total_count ?? 0) };
  };
  const [now1, then] = [rowsOf(later, "StatisticSearch"), rowsOf(before, "StatisticSearch")];
  if (now1.total > now1.rows.length || then.total > then.rows.length) return bad(`table ${stat} has more than ${MOST} values in this span: give a shorter start to end`);

  // In January nothing of the year is out: the default answered with no rows (2027-01-01). The year before is what was meant.
  if (a.start === undefined && (a.end === undefined || back > 0) && now1.rows.length === 0 && back < 2) {
    const env = await change({ ...a, end: period(from - 1, cycle) }, ctx, back + 1);
    return back > 0 || !env.ok ? env : { ...env, note: `no figures of ${today.slice(0, 4)} are out yet, so this is the newest year that has them. ${String(env.note ?? "")}`.trim() };
  }
  const keyOf = (r: Row): string => [1, 2, 3, 4].map((i) => r[`ITEM_CODE${i}`]).filter(Boolean).join("/");
  const old = new Map(then.rows.map((r) => [`${keyOf(r)} ${count(String(r.TIME), cycle) + shift}`, Number(r.DATA_VALUE)]));
  const sums = new Map<string, { r: Row; now: number; then: number; n: number }>();
  let last = "";
  // Only periods that both sides have: the newest months of a year are not out yet.
  for (const r of now1.rows) {
    const key = keyOf(r), was = old.get(`${key} ${count(String(r.TIME), cycle)}`), is = Number(r.DATA_VALUE);
    if (was === undefined || !Number.isFinite(was) || !Number.isFinite(is)) continue;
    const s = sums.get(key) ?? { r, now: 0, then: 0, n: 0 };
    s.now += is; s.then += was; s.n++;
    sums.set(key, s);
    if (String(r.TIME) > last) last = String(r.TIME);
  }
  if (sums.size === 0) return { ...later, data: [], note: `table ${stat} has no item with values both in ${start} to ${end} and in the periods before: check the cycle and the span with ecos_items` };
  const most = Math.max(...[...sums.values()].map((s) => s.n));
  const parent = new Map(rowsOf(items, "StatisticItemList").rows.map((r) => [String(r.ITEM_CODE), r]));
  const groups = new Set([...parent.values()].map((r) => String(r.P_ITEM_CODE ?? "")));
  const isGroup = (key: string): boolean => key.split("/").some((code) => groups.has(code));
  const rounded = (x: number): number => Number(x.toPrecision(7));
  const all = [...sums].filter(([, s]) => s.n === most && s.then !== 0).map(([key, s]) => {
    const name = [1, 2, 3, 4].map((i) => s.r[`ITEM_NAME${i}`]).filter(Boolean).join(" / "), group = parent.get(key)?.P_ITEM_NAME;
    return { key, row: { item: name, code: key, ...(group ? { group } : {}), change_pct: Math.round((s.now / s.then - 1) * 1e4) / 100, value: rounded(s.now / s.n), before: rounded(s.then / s.n) } };
  });
  /** Out of the ranking for want of a figure, which "every item" would hide. */
  const without = new Set([...now1.rows.map(keyOf), ...then.rows.map(keyOf)]).size - all.length;
  const total = all.find(({ key }) => /^(\*AA|0)$/.test(key))?.row;
  const picked = all.filter(({ key, row }) => (a.level === "all" || !isGroup(key)) && row !== total)
    .sort((x, y) => (a.order === "fall" ? 1 : -1) * (x.row.change_pct - y.row.change_pct));
  const first = period(count(last, cycle) - most + 1, cycle), unit = String(now1.rows[0]?.UNIT_NAME ?? "");
  return {
    ok: true, source: later.source, endpoint: later.endpoint, retrieved_at: later.retrieved_at, unit: `change_pct in %; value and before: ${unit}${most > 1 ? ", mean of the periods" : ""}`,
    table: String(now1.rows[0]?.STAT_NAME ?? stat).replace(/^[\d.]+\s*/, ""), compared: `${first} to ${last} with ${period(count(first, cycle) - shift, cycle)} to ${period(count(last, cycle) - shift, cycle)}`,
    ...(total ? { total: { change_pct: total.change_pct, value: total.value, before: total.before } } : {}), items: picked.length,
    note: "change_pct is each item's own change, not its share in the total: a small item can lead the list." + (without > 0 ? ` ${without} item${without === 1 ? " is" : "s are"} not compared: no value in some of these months or none before (new, ended or late items).` : ""),
    data: picked.slice(0, Math.max(1, Number(a.limit))).map(({ row }, i) => ({ rank: i + 1, ...row })),
  };
}

export const ecos: ConnectorModule = {
  around: {
    series: async (run, args, ctx) => {
      const r = await run(args), rows = Array.isArray(r.data) ? r.data as Row[] : [];
      // As many rows as were asked for: the end may be cut off.
      if (rows.length === 0 || rows.length >= Number(args.rows ?? 10_000)) return r;
      return toldIfEnded(r, { periods: rows.map((x) => x?.TIME), cycle: args.cycle, end: args.end, now: ctx.now(), next: `ecos_items({stat_code: "${String(args.stat_code)}"}) has the last period of every item (END_TIME).` });
    },
  },
  tools: {
    change: tool(INPUT, "Which items of a Korean statistic rose or fell most (가장 많이 오른 품목, 품목별 증감): every item of a Bank of Korea table over one span against the same span a year before, ranked by change in %. "
      + "Exports by item, consumer prices by item, producer prices by item. One call; do not read the items one by one with ecos_series.", change),
  },
};
