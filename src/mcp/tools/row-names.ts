// Candles come as bare lists of values: [[1798765200000, "1594.81", ...]]. fields, where and a saved table had nothing to
// hold on to, and the order differs: Gate puts the close third, OKX fifth. The answer itself stays as the provider
// sends it, unless the caller asks for columns by name.
import type { ConnectorDef } from "../../connectors/schema.js";
import type { Envelope, ViewOptions } from "../../core/types.js";
import { isRecord } from "../../core/util.js";

type At = Array<string | number>;
const isRow = (r: unknown): r is unknown[] => Array.isArray(r) && r.length > 1 && r.every((v) => typeof v !== "object" || v === null);

/** Where the longest list of such rows is, outside any other list. */
function rowsAt(v: unknown, at: At = []): { at: At; rows: unknown[][] } | undefined {
  if (Array.isArray(v)) return v.length > 0 && v.every(isRow) ? { at, rows: v as unknown[][] } : undefined;
  if (!isRecord(v) || at.length > 3) return undefined;
  return Object.entries(v).map(([k, x]) => rowsAt(x, [...at, k])).filter((x) => x !== undefined).sort((a, b) => b.rows.length - a.rows.length)[0];
}
const put = (v: unknown, at: At, rows: unknown): unknown => (at.length === 0 ? rows : { ...(v as Record<string, unknown>), [String(at[0])]: put((v as Record<string, unknown>)[String(at[0])], at.slice(1), rows) });
const fits = (glob: string, path: string): boolean => new RegExp(`^${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(path);

/** A file whose rows need names. */
const TABLE_FILE = /\.(?:csv|tsv|xlsx|parquet)$/i;

export function withRowNames(given: Envelope, path: string, def: ConnectorDef | undefined, view: ViewOptions | undefined): Envelope {
  const unit = given.ok && given.unit === undefined ? def?.units?.find((d) => d.paths.some((p) => fits(p, path.split("?")[0]!)))?.unit : undefined;
  const env = unit === undefined ? given : { ...given, unit };
  const found = env.ok ? rowsAt(env.data) : undefined;
  if (found === undefined) return env;
  const known = def?.row_names?.find((d) => d.paths.some((p) => fits(p, path.split("?")[0]!)))?.names;
  const width = found.rows.reduce((n, r) => Math.max(n, r.length), 0);
  const names = Array.from({ length: width }, (_, i) => known?.[i] ?? String(i));
  const byName = (view?.fields?.length ?? 0) > 0 || Object.keys(view?.where ?? {}).length > 0 || TABLE_FILE.test(String(view?.save ?? ""));
  const say = (note: string): Envelope => ({ ...env, note: [env.note, note].filter(Boolean).join("; ") });
  if (!byName) return known === undefined ? env : say(`each row is [${names.join(", ")}]; with fields, where or save: "x.csv" the rows come with these names`);
  const rows = found.rows.map((r) => Object.fromEntries(r.map((v, i) => [names[i]!, v])));
  const out = say(known === undefined ? `the provider's rows have no column names: they are numbered from "0" to "${width - 1}" here` : `the provider's rows have no column names; they are named here: ${names.join(", ")}`);
  return { ...out, data: put(env.data, found.at, rows) };
}
