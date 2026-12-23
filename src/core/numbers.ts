// The sum, mean, lowest and highest of a list's number columns, reckoned here: a model that adds up a thousand rows itself
// gets it wrong or gives up. Told in the summary of a saved answer and beside a long list.
type Row = Readonly<Record<string, unknown>>;
export interface ColumnNumbers { count: number; sum: number; mean: number; median: number; min: number; min_at?: unknown; max: number; max_at?: unknown }

const GIVEN = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+|\d*\.\d+)(?:\.\d*)?(?:e[+-]?\d+)?$/i;
/** Columns whose sum says nothing: times, dates and codes. */
const TIME = /time|date|timestamp|_at$|(?:^|_)(?:year|month|day|period|dt)$|(?:Year|Month|Day)$|^PRD_DE$|^TIME_PERIOD$|^basDt$/;
const CODE = /(?:^|_)(?:id|no|code|cd|seq|index)$|(?:Id|No|Code|Cd)$/;
const near = (n: number): number => Number(n.toPrecision(12));
const blank = (v: unknown): boolean => v === null || v === undefined || v === "" || v === "-" || v === ".";

const middle = (v: number[]): number => { const s = v.sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 === 1 ? s[h]! : (s[h - 1]! + s[h]!) / 2; };

/** The numbers of up to `most` columns; undefined when the rows have none or are fewer than two. */
export function numbersOf(rows: readonly Row[], most = 12): Record<string, ColumnNumbers> | undefined {
  if (rows.length < 2) return undefined;
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  // Where the lowest and highest stand is told by the row's time, else by its first text (a name).
  const label = columns.find((c) => TIME.test(c) && rows.every((r) => typeof r[c] === "string" || typeof r[c] === "number"))
    ?? columns.find((c) => rows.every((r) => typeof r[c] === "string" && r[c] !== "" && !GIVEN.test(r[c])));
  const out: Array<[string, ColumnNumbers]> = [];
  for (const c of columns) {
    if (out.length === most) break;
    if (TIME.test(c) || CODE.test(c)) continue;
    const cells: Array<{ v: number; row: Row }> = [];
    let other = false;
    for (const row of rows) {
      const raw = row[c];
      if (blank(raw)) continue;
      const text = typeof raw === "string" ? raw.trim() : undefined;
      // A leading zero (005930) is a code.
      if (typeof raw === "number" ? !Number.isFinite(raw) : text === undefined || !GIVEN.test(text) || /^0\d/.test(text)) { other = true; break; }
      cells.push({ v: typeof raw === "number" ? raw : Number(text!.replaceAll(",", "")), row });
    }
    if (other || cells.length < 2) continue;
    // A day (20261224) or an epoch in milliseconds under another name.
    if (cells.every(({ v }) => Number.isInteger(v) && ((v >= 19000101 && v <= 21001231) || (v >= 1e12 && v < 1e13)))) continue;
    let low = cells[0]!, high = cells[0]!, sum = 0;
    for (const x of cells) { if (x.v < low.v) low = x; if (x.v > high.v) high = x; sum += x.v; }
    // What is left of terms that cancel out is rounding, not a sum.
    if (Math.abs(sum) < 1e-12 * Math.max(Math.abs(low.v), Math.abs(high.v))) sum = 0;
    const at = (row: Row): unknown => (label !== undefined ? row[label] : undefined);
    out.push([c, {
      count: cells.length, sum: near(sum), mean: near(sum / cells.length), median: near(middle(cells.map((x) => x.v))),
      min: low.v, ...(label !== undefined ? { min_at: at(low.row) } : {}), max: high.v, ...(label !== undefined ? { max_at: at(high.row) } : {}),
    }]);
  }
  return out.length > 0 ? Object.fromEntries(out) : undefined;
}
