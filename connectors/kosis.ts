// kosis_data: a KOSIS table has one to eight classifications, and a request must name every one it has and none it has not.
// Neither the search nor the table says how many, so callers guessed: obj2, then obj3, a call each. ALL leaves nothing
// out, so the number can be found here.
import type { ConnectorContext, ConnectorModule } from "../src/connectors/api.js";
import { toldIfEnded } from "../src/connectors/ended.js";
import type { Envelope } from "../src/core/types.js";

const LEVELS = ["obj1", "obj2", "obj3", "obj4", "obj5", "obj6", "obj7", "obj8"] as const;
const given = (v: unknown): boolean => v !== undefined && v !== null && String(v).trim() !== "";
const isAll = (v: unknown): boolean => String(v).trim().toUpperCase() === "ALL";
const failed = (env: Envelope, code: string, word = ""): boolean => !env.ok && String(env.error).includes(`KOSIS ${code}:`) && String(env.error).includes(word);

/** How many classifications a table was found to have: a program that reads one year after another tried anew each time, three calls for one. */
const FOUND = new Map<string, number>(), FOUND_MAX = 2000;
export const forgetFound = (): void => FOUND.clear();
/** The call with those of a table seen before added at once; undefined when nothing is known or nothing lacks. */
async function asFoundBefore(run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>, key: string): Promise<Envelope | undefined> {
  const lacks = LEVELS.slice(1, FOUND.get(key) ?? 0).filter((k) => !given(args[k]));
  if (lacks.length === 0) return undefined;
  const env = await run({ ...args, ...Object.fromEntries(lacks.map((k) => [k, "ALL"])) });
  if (failed(env, "20") || failed(env, "21")) { FOUND.delete(key); return undefined; }   // the table was changed, or another value is wrong: found out as before
  return env.ok ? { ...env, note: [env.note, `this table has ${FOUND.get(key)} classifications: ${lacks.join(" and ")} added as ALL`].filter(Boolean).join("; ") } : env;
}

/** The call with ALL added for a classification it lacked, or without the ALL ones the table does not have. */
export async function withItsLevels(run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>): Promise<Envelope> {
  const key = `${String(args.org)}|${String(args.table)}`, known = await asFoundBefore(run, args, key);
  if (known !== undefined) return known;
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
      if (more) { if (FOUND.size >= FOUND_MAX) FOUND.clear(); FOUND.set(key, n); }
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

async function data(run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const got = await withItsLevels(run, { ...args, ...(given(args.start) ? { start: asKosis(args.start) } : {}), ...(given(args.end) ? { end: asKosis(args.end) } : {}) });
  if (!got.ok || !Array.isArray(got.data)) return got;
  const of = (k: string): unknown[] => (got.data as unknown[]).map((x) => (x !== null && typeof x === "object" ? (x as Record<string, unknown>)[k] : undefined));
  const env = toldIfEnded(got, { periods: of("PRD_DE"), cycle: args.cycle, end: asKosis(args.end), now: ctx.now(), next: `The table that goes on has another number: kosis_search({query: "${String(of("TBL_NM")[0] ?? "<words>").replace(/"/g, "'").replace(/\s*\(.*$/, "")}", sort: "DATE"}), and take one whose END_PRD_DE is recent.` });
  if (!Array.isArray(env.data) || (args.cycle !== "Q" && args.cycle !== "H")) return env;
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
