// align: several time series on the same dates in one table, with their correlation (design 2026-12-25-align). The
// calls inside go the way batch's do: reads only, each with its own limits, audit record and token check.
import { correlations, EVERY, farthest, joined, perPeriod, pointsOf, type Every, type Take } from "../../core/align.js";
import { narrow } from "../../core/envelope.js";
import { isRecord } from "../../core/util.js";
import { whereProblem } from "../../core/where.js";
import { stepCall, withMain, type ToolSpec, type Toolset } from "../toolset.js";
import { fail } from "./common.js";

const MOST = 10;
/** Tools whose answer is no series, or that would nest. */
const NOT_HERE = new Set(["batch", "align", "sequence", "secret_request", "read_url", "read_image"]);
/** How an answer is shown means nothing inside: the whole of it is read. */
const DROPPED = ["fmt", "max_chars", "offset", "fields", "save", "where"];

export function alignTool(toolset: Toolset): ToolSpec {
  return {
    name: "align",
    description: `Put 2 to ${MOST} time series on the same dates in one table, and get their correlation. Use it for any comparison of series over time (prices, rates, indices, 상관계수, 금리 차, 나란히 놓기); it does the arithmetic, so never compute a correlation yourself. `
      + 'Example: align({"series": [{"name": "USDKRW", "tool": "macro_series", "args": {"series_id": "DEXKOUS", "start": "2026-01-01"}}, {"name": "Samsung", "tool": "equity_ohlcv", "args": {"symbol": "005930.KS", "start": "2026-01-01"}}], "every": "day"}). For a file with one row a date add "save": "<name>.csv". '
      + "Each series is a call of get or a read tool whose rows have a date and a number; the date column and the value column (the close of prices) are found by themselves. "
      + "Answer: data is a list of {date, <name>: value, ...}, oldest first, null where a series has nothing; correlation gives for each pair `changes` (of the row-to-row percent changes: the usual one for prices) and `values`; series says which column was used and from when to when each reaches.",
    input: {
      series: { type: "array", required: true, items: { type: "object" }, description: `2 to ${MOST} items {name, tool, args}: name is the column's heading. value or date in an item names its column when the wrong one was taken.` },
      every: { type: "string", enum: [...EVERY], default: "day", description: "One row a day, week (its Monday), month, quarter or year. Take the longest step any of the series has: month for a monthly one." },
      take: { type: "string", enum: ["last", "first", "mean"], default: "last", description: "Which value stands for a period with several: the last (month end), the first or their mean" },
      fill: { type: "boolean", default: false, description: "true: a gap takes the value before it, for a rate that holds until it is changed. Off for prices." },
      difference: { type: "boolean", default: false, description: "true with exactly 2 series of the same unit: adds the column difference (first minus second) and where it is highest and lowest" },
    },
    readOnly: true,
    view: true,
    auditArgs: ["every"],
    async handler(a, t) {
      const items = a.series as unknown[];
      const bad = (error: string) => fail(error, "bad_request", { next_steps: ['Call align again like this: {"series": [{"name": "A", "tool": "macro_series", "args": {...}}, {"name": "B", "tool": "equity_ohlcv", "args": {...}}], "every": "month"}.'] });
      if (items.length < 2 || items.length > MOST) return bad(`align takes 2 to ${MOST} series, got ${items.length}`);
      if (a.difference === true && items.length !== 2) return bad("difference needs exactly 2 series");
      const every = a.every as Every, names: string[] = [];
      for (const [i, s] of items.entries()) {
        if (!isRecord(s) || typeof s.tool !== "string" || (s.args !== undefined && !isRecord(s.args))) return bad(`series ${i} needs "tool" (a tool's name) and "args" (an object)`);
        if (NOT_HERE.has(s.tool) || toolset.readOnlyOf(s.tool) === false) return bad(`series ${i}: ${s.tool} cannot be used inside align, which takes get and read tools that answer with rows`);
        const where = whereProblem(s.args?.where);
        if (where !== undefined) return bad(`series ${i}: ${where}`);
        const name = typeof s.name === "string" && s.name.trim() !== "" ? s.name.trim() : `${s.tool} ${i + 1}`;
        if (names.includes(name) || name === "date" || name === "difference") return bad(`series ${i}: the name "${name}" is taken; give each series its own`);
        names.push(name);
      }
      const read = await Promise.all(items.map(async (x, i) => {
        const s = x as { tool: string; args?: Record<string, unknown>; date?: unknown; value?: unknown };
        const args = Object.fromEntries(Object.entries(s.args ?? {}).filter(([k]) => !DROPPED.includes(k)));
        const run = await toolset.run(s.tool, args, { ...t, mode: "get", via: "batch", ...stepCall(t, `series ${i + 1}/${items.length}: ${s.tool}`) });
        const env = narrow(run, undefined, s.args?.where as Record<string, unknown> | undefined);
        if (!env.ok) return { env, problem: String(env.error ?? "failed").slice(0, 400) };
        const found = pointsOf(env.data, { ...(typeof s.date === "string" ? { date: s.date } : {}), ...(typeof s.value === "string" ? { value: s.value } : {}) });
        return "problem" in found ? { env, problem: found.problem } : { env, found };
      }));
      const about = read.map((r, i) => {
        const s = items[i] as { tool: string }, e = r.env;
        const kept = Object.fromEntries(["source", "endpoint", "retrieved_at", "unit", "adjusted", "as_of", "audit_id", "pages", "coverage"].filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
        if (!r.found) return { name: names[i]!, tool: s.tool, ok: false, error: r.problem, ...kept };
        const days = r.found.points.map((p) => p.t.slice(0, 10)).sort();
        return { name: names[i]!, tool: s.tool, ok: true, column: r.found.value, points: days.length, first: days[0]!, last: days.at(-1)!, ...kept };
      });
      const good = read.flatMap((r, i) => (r.found ? [{ name: names[i]!, by: perPeriod(r.found.points, every, a.take as Take) }] : []));
      const failed = about.filter((x) => !x.ok) as Array<{ name: string; error?: string }>;
      const said = failed.map((x) => `${x.name}: ${x.error}`).join("; ");
      if (good.length === 0) return { ...fail(`No series could be read. ${said}`, String(read[0]!.env.cause ?? "bad_request") as "bad_request"), series: about };
      const rows = joined(good, a.fill === true), notes: string[] = [];
      if (failed.length > 0) notes.push(`NOT in the table, say so: ${said}`);
      const full = rows.filter((r) => good.every((g) => r[g.name] !== null)).length;
      if (good.length > 1 && full < rows.length) notes.push(`${full} of the ${rows.length} rows have every series; the rest have a gap (null)`);
      if (good.length > 1 && full < 3) notes.push(`too few rows in common for a correlation: use a longer step (every: "month") or the same start for every series`);
      const starts = about.flatMap((x) => (x.ok && "first" in x ? [x] : [])), latest = starts.reduce((m, x) => (x.first > m ? x.first : m), "");
      const short = starts.filter((x) => (Date.parse(latest) - Date.parse(x.first)) / 86_400_000 > 45);
      if (short.length > 0) notes.push(`the series do not start together: ${starts.map((x) => `${x.name} from ${x.first}`).join(", ")}. If one should reach further back, its tool gave only a part (all: true in its args, or a tool with a longer history)`);
      let far: Record<string, unknown> | undefined;
      if (a.difference === true && good.length === 2) {
        const [p, q] = [good[0]!.name, good[1]!.name];
        for (const r of rows) r.difference = r[p] === null || r[q] === null ? null : Number(((r[p] as number) - (r[q] as number)).toPrecision(12));
        far = farthest(rows, "difference");
        if (far) far = { is: `${p} minus ${q}`, ...far };
      }
      return withMain({
        ok: true, data: rows, every, take: a.take, series: about,
        ...(good.length > 1 ? { correlation: correlations(rows, good.map((g) => g.name)) } : {}),
        ...(far ? { difference: far } : {}), ...(notes.length > 0 ? { note: notes.join(". ") } : {}),
      }, []);
    },
  };
}
