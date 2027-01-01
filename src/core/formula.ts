// The arithmetic of align: a column worked out from the others, "upbit / (binance * usdkrw) - 1". Without it a model went
// through 365 rows by eye to find the day of the highest kimchi premium (2027-01-01).

type Row = Readonly<Record<string, string | number | null>>;
/** The value of one row; null where a series it needs has none there. `i` is the row's place, for what looks back. */
export type Formula = (rows: readonly Row[], i: number) => number | null;

const cellOf = (r: Row | undefined, name: string): number | null => { const v = r?.[name]; return typeof v === "number" ? v : null; };
/** The row of the same month, quarter or year a year before; by its date, as a month no series has is no row at all. */
const places = new WeakMap<readonly Row[], Map<string, Row>>();
function yearBefore(rows: readonly Row[], i: number): Row | undefined {
  let by = places.get(rows);
  if (by === undefined) places.set(rows, by = new Map(rows.map((r) => [String(r.date), r])));
  const d = String(rows[i]!.date);
  return by.get(`${Number(d.slice(0, 4)) - 1}${d.slice(4)}`);
}
const two = (a: Formula, b: Formula, f: (x: number, y: number) => number): Formula => (rows, i) => {
  const x = a(rows, i), y = b(rows, i), v = x === null || y === null ? NaN : f(x, y);
  return Number.isFinite(v) ? v : null;   // 1 / 0 is no number of a table
};

/** Reads + - * / ( ), numbers, the names of the series and yoy(name); `yearly`: whether the rows are months, quarters or years, so that yoy can be told. */
export function formulaOf(text: string, names: readonly string[], yearly: boolean): { at: Formula; uses: string[] } | { problem: string } {
  const src = text.replace(/[×✕]/g, "*").replace(/÷/g, "/").replace(/−/g, "-"), longest = [...names].sort((a, b) => b.length - a.length), uses = new Set<string>();
  let p = 0;
  const fail = (why: string): never => { throw new Error(why); };
  const space = (): void => { while (/\s/.test(src[p] ?? "")) p++; };
  const take = (c: string): boolean => { space(); if (src[p] !== c) return false; p++; return true; };
  // A name may have spaces or signs of its own ("US-10Y"): the longest that stands here, as a whole word.
  const name = (): string | undefined => {
    space();
    const quote = /^["'`]/.exec(src.slice(p))?.[0], at = p + (quote ? 1 : 0), here = src.slice(at).toLowerCase();
    const n = longest.find((x) => here.startsWith(x.toLowerCase()) && (quote ? src[at + x.length] === quote : !/[\p{L}\p{N}_]/u.test(src[at + x.length] ?? "") || !/[\p{L}\p{N}_]$/u.test(x)));
    if (n === undefined) return undefined;
    p = at + n.length + (quote ? 1 : 0); uses.add(n);
    return n;
  };
  const known = `the series are ${names.map((n) => JSON.stringify(n)).join(", ")}`;
  const atom = (): Formula => {
    space();
    if (take("(")) { const v = sum(); if (!take(")")) fail('a "(" is not closed'); return v; }
    if (take("-")) { const v = atom(); return (rows, i) => { const x = v(rows, i); return x === null ? null : -x; }; }
    if (/^yoy\s*\(/i.test(src.slice(p)) && !names.some((n) => /^yoy/i.test(n))) {
      p = src.indexOf("(", p) + 1;
      const n = name() ?? fail(`yoy( ) takes the name of one series; ${known}`);
      if (!take(")")) fail("yoy( is not closed");
      if (!yearly) fail("yoy( ) needs every: month, quarter or year");
      return (rows, i) => { const now = cellOf(rows[i], n), then = cellOf(yearBefore(rows, i), n); return now === null || then === null || then === 0 ? null : (now / then - 1) * 100; };
    }
    const n = name();
    if (n !== undefined) return (rows, i) => cellOf(rows[i], n);
    const m = /^\d+(?:\.\d+)?(?:e[+-]?\d+)?/i.exec(src.slice(p));
    if (m) { p += m[0].length; const v = Number(m[0]); return () => v; }
    return fail(p >= src.length ? "it ends too early" : `"${src.slice(p, p + 20)}" is no series, number or sign; ${known}`);
  };
  const product = (): Formula => { let v = atom(); for (;;) { if (take("*")) v = two(v, atom(), (x, y) => x * y); else if (take("/")) v = two(v, atom(), (x, y) => x / y); else return v; } };
  const sum = (): Formula => { let v = product(); for (;;) { if (take("+")) v = two(v, product(), (x, y) => x + y); else if (take("-")) v = two(v, product(), (x, y) => x - y); else return v; } };
  try {
    const at = sum();
    space();
    if (p < src.length) fail(`"${src.slice(p, p + 20)}" is left over; it takes + - * / ( ), numbers, yoy(name) and the names of the series; ${known}`);
    if (uses.size === 0) fail(`it names no series; ${known}`);
    return { at, uses: [...uses] };
  } catch (e) { return { problem: (e as Error).message }; }
}

/** The stretches of rows in which a column stays below zero, when it is not always there: when a yield curve was inverted. */
export function belowZero(rows: readonly Row[], column: string): Array<{ from: string; to: string; rows: number; lowest: number }> {
  const out: Array<{ from: string; to: string; rows: number; lowest: number }> = [], have = rows.filter((r) => typeof r[column] === "number");
  if (!have.some((r) => (r[column] as number) >= 0)) return [];
  let open: (typeof out)[number] | undefined;
  for (const r of have) {
    const v = r[column] as number;
    if (v >= 0) { open = undefined; continue; }
    if (open === undefined) out.push(open = { from: String(r.date), to: String(r.date), rows: 0, lowest: v });
    open.to = String(r.date); open.rows++; open.lowest = Math.min(open.lowest, v);
  }
  return out;
}
