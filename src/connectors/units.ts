// A moment given in another unit than the address counts in. Binance and Bybit read seconds as milliseconds of January 1970 and answer
// with the oldest rows they have; Bybit ignores a day written 2026-01-01 and answers with the newest (2027-01-01). Which parameter is
// in which unit stands in the definition (times), so the value has one meaning only, and the answer says what was sent.
import { splitPath } from "./paths.js";
import type { ConnectorDef } from "./schema.js";
import { epochOf, renderTemplate } from "./template.js";

type Unit = "ms" | "s" | "day" | "until";
interface Req { method?: string; path: string; params?: Record<string, unknown> }
const fits = (form: string | undefined, path: string): boolean => form === undefined || new RegExp(`^${form.split("*").map((x) => x.replace(/[.+?^$()|[\]{}\\]/g, "\\$&")).join(".*")}$`).test(path);

function inUnit(name: string, value: string, unit: Unit, bare: boolean): string {
  const v = value.trim();
  if (unit !== "ms" && unit !== "s") {
    const m = /^((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(v); const day = m ? `${m[1]}-${m[2]}-${m[3]}` : value;
    return unit === "day" ? day : /^\d{4}-\d{2}-\d{2}$/.test(day.trim()) ? renderTemplate(bare ? "{{t|korean_day_end|korean_time}}" : "{{t|korean_day_end}}", { t: day.trim() }) ?? value : value;
  }
  if (unit === "ms" && /^1\d{9}$/.test(v)) return `${v}000`;
  if (unit === "s" && /^1\d{12}$/.test(v)) return v.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return value;
  // A day that ends a period is in it.
  const end = /^(?:to|until)$|end/i.test(name);
  return String(epochOf(v, unit === "ms" ? (end ? "epoch_ms_end" : "epoch_ms") : end ? "epoch_s_end" : "epoch_s"));
}

/** The request with its moments in the units the address takes, and what was changed; the request as it is when nothing was. */
export function inItsUnits<R extends Req>(def: ConnectorDef, req: R): { req: R; told?: string } {
  if (def.times === undefined || String(req.method ?? "").toUpperCase() !== "GET") return { req };
  const split = splitPath(req.path, req.params), said: string[] = [], out: Record<string, string | string[]> = {};
  for (const [k, v] of split.params) {
    const t = def.times.find((x) => fits(x.path, split.path) && [x.ms, x.s, x.day, x.until].some((l) => l?.includes(k)));
    const unit = t === undefined ? undefined : t.ms?.includes(k) ? "ms" : t.s?.includes(k) ? "s" : t.day?.includes(k) ? "day" : "until";
    const is = unit === undefined ? v : inUnit(k, v, unit, t!.bare === true);
    if (is !== v) said.push(`${k} ${v} as ${is}${unit === "day" ? "" : unit === "until" ? " (the end of that day)" : ` (${unit === "ms" ? "milliseconds" : "seconds"}, ${new Date(Number(is) * (unit === "ms" ? 1 : 1000)).toISOString().slice(0, 19)}Z)`}`);
    const was = out[k];
    out[k] = was === undefined ? is : [...(Array.isArray(was) ? was : [was]), is];
  }
  return said.length === 0 ? { req } : { req: { ...req, path: split.path, params: out }, told: `Sent ${said.join(", ")}: the form this address takes.` };
}
