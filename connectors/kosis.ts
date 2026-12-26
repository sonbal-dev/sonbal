// kosis_data: a KOSIS table has one to eight classifications, and a request must name every one it has and none it has not.
// Neither the search nor the table says how many, so callers guessed: obj2, then obj3, a call each. ALL leaves nothing
// out, so the number can be found here.
import type { ConnectorModule } from "../src/connectors/api.js";
import type { Envelope } from "../src/core/types.js";

const LEVELS = ["obj1", "obj2", "obj3", "obj4"] as const;
const given = (v: unknown): boolean => v !== undefined && v !== null && String(v).trim() !== "";
const isAll = (v: unknown): boolean => String(v).trim().toUpperCase() === "ALL";
const failed = (env: Envelope, code: string, word = ""): boolean => !env.ok && String(env.error).includes(`KOSIS ${code}:`) && String(env.error).includes(word);

/** The call with ALL added for a classification it lacked, or without the ALL ones the table does not have. */
export async function withItsLevels(run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>): Promise<Envelope> {
  const first = await run(args);
  const more = failed(first, "20", "objL");
  if (!more && !failed(first, "21")) return first;
  const now = { ...args };
  for (let env = first; ;) {
    const next = more ? LEVELS.find((k) => k !== "obj1" && !given(now[k])) : LEVELS.findLast((k) => k !== "obj1" && given(now[k]));
    // Code 21 is any wrong value: only an ALL can be left out without changing what was asked for.
    if (next === undefined || (!more && !isAll(now[next]))) return first;
    if (more) now[next] = "ALL"; else delete now[next];
    env = await run(now);
    if (env.ok) {
      const said = more ? `${LEVELS.filter((k) => given(now[k]) && !given(args[k])).join(" and ")} added as ALL` : `${LEVELS.filter((k) => !given(now[k]) && given(args[k])).join(" and ")} left out`;
      const n = LEVELS.filter((k) => k === "obj1" || given(now[k])).length;
      return { ...env, note: [env.note, `this table has ${n} classification${n === 1 ? "" : "s"}: ${said}`].filter(Boolean).join("; ") };
    }
    if (!failed(env, more ? "20" : "21", more ? "objL" : "")) return more ? env : first;
  }
}

const QUARTERS = ["Jan-Mar", "Apr-Jun", "Jul-Sep", "Oct-Dec"], HALVES = ["Jan-Jun", "Jul-Dec"];

/** 202603 of a quarterly table is the third quarter. It was read as March, and the newest figure told as the first quarter's. */
function periodOf(cycle: unknown, period: unknown): string | undefined {
  const m = /^(\d{4})0([1-4])$/.exec(String(period)), n = Number(m?.[2]);
  if (!m) return undefined;
  if (cycle === "Q") return `${m[1]} Q${n} (${QUARTERS[n - 1]})`;
  return cycle === "H" && n <= 2 ? `${m[1]} H${n} (${HALVES[n - 1]})` : undefined;
}

/** 2026Q3, as other providers write a quarter, in KOSIS's form. */
const asKosis = (v: unknown): unknown => (typeof v === "string" ? v.trim().replace(/^(\d{4})[ -]?[QHqh]([1-4])$/, "$10$2") : v);

async function data(run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>): Promise<Envelope> {
  const env = await withItsLevels(run, { ...args, ...(given(args.start) ? { start: asKosis(args.start) } : {}), ...(given(args.end) ? { end: asKosis(args.end) } : {}) });
  if (!env.ok || !Array.isArray(env.data) || (args.cycle !== "Q" && args.cycle !== "H")) return env;
  return {
    ...env,
    data: env.data.map((row: unknown) => {
      const said = row !== null && typeof row === "object" ? periodOf(args.cycle, (row as { PRD_DE?: unknown }).PRD_DE) : undefined;
      if (said === undefined) return row;
      return Object.fromEntries(Object.entries(row as object).flatMap(([k, v]) => (k === "PRD_DE" ? [[k, v], ["PRD_read", said]] : [[k, v]])));
    }),
  };
}

export const kosis: ConnectorModule = { around: { data } };
