// A PDF page's text with its tables of numbers kept as tables. A PDF holds no tables, only text at places: read line by
// line, an empty cell vanishes and the numbers after it slide into the wrong column. Where rows of numbers stand under
// each other, their columns are found from where the text stands. Anything less certain stays plain lines, as before.

/** What pdf.js answers for each piece of text (the parts used). */
export interface PdfItem { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean }

interface Piece { text: string; from: number; to: number }
type Span = Pick<Piece, "from" | "to">;
interface Line { text: string; pieces: Piece[]; at: number; size: number }

/** Dots that lead the eye from a label to its number: one "…" says as much. */
const LEADERS = /(?:[ \t]?[.·…]){5,}/g;
const LEADERS_END = /(?:[ \t]?[.·…]){3,}\s*$/;
export const shortLeaders = (s: string): string => s.replace(LEADERS, " …");

/** A gap this many times the text's height parts two cells; beside a number less will do, between two numbers still less. */
const CELL_GAP = 1, BESIDE_NUMBER_GAP = 0.75, NUMBER_GAP = 0.55;
/** A number as tables write it: signs, currency, percent, a range, a footnote mark; or a mark for "none". */
const NUMBER = /^(?:[(\[<>~±+\-–−△▲▼$€£¥₩ ]*\d[\d,.:/ ]*(?:\s?[-–~]\s?[\d][\d,.]*)?\s*[%)\]*†‡a-z]{0,3}|[-–—…]|\(?[A-Z]\)|n\.?a\.?|N\/?A)$/;
const isNumber = (s: string): boolean => NUMBER.test(s);

/** Rows of numbers needed for a table, pieces and numbers a row must have, and other lines that may stand between two such rows. */
const ROWS_MIN = 3, PIECES_MIN = 3, NUMBERS_MIN = 2, BETWEEN_MAX = 2;
/** Lines of headings taken in above the first row of numbers. */
const HEADS_MAX = 3;
/** A row further below the last than this many text heights starts something else. */
const ROW_GAP = 5;
/** More rows than this share with two values in one column: the columns are not understood. */
const CLASH_SHARE = 0.1;
const COLUMNS_MAX = 40;
/** How many lines back the row a line of numbers goes on may be. */
const BACK = 4;

const numbersIn = (l: Line): number => l.pieces.filter((p) => isNumber(p.text)).length;

function linesOf(items: PdfItem[]): Line[] {
  const lines: Line[] = [];
  let line: Line | undefined;
  for (const it of items) {
    const [a = 1, b = 0, c = 0, d = 0, x = 0, y = 0] = it.transform;
    const len = Math.hypot(a, b) || 1;
    // Along and across the way the text runs, so a page of turned text reads like any other.
    const from = (x * a + y * b) / len, at = (x * b - y * a) / len, size = it.height || Math.hypot(c, d);
    line ??= { text: "", pieces: [], at, size: 0 };
    line.text += it.str;
    if (it.str.trim() !== "") {
      if (line.pieces.length === 0) line.at = at;
      line.size = Math.max(line.size, size);
      const last = line.pieces.at(-1), gap = last === undefined ? 0 : from - last.to, text = it.str.trim();
      const near = last !== undefined && gap > -size && gap <= [CELL_GAP, BESIDE_NUMBER_GAP, NUMBER_GAP][Number(isNumber(text)) + Number(isNumber(last.text))]! * size && !LEADERS_END.test(last.text);
      // A currency sign set apart at its column's edge belongs to the number after it; a percent sign or bracket to the one before.
      if (last !== undefined && gap > -size && /^[$€£¥₩]$/.test(last.text) && isNumber(text)) { last.text += text; last.from = from; last.to = from + it.width; }
      else if (last !== undefined && gap > -size && gap < 2 * size && /^[%)]+$/.test(text) && isNumber(last.text)) { last.text += text; last.to = from + it.width; }
      else if (near) { last.text += (gap > 0.12 * size || /\s$/.test(line.text.slice(0, -it.str.length)) || /^\s/.test(it.str) ? " " : "") + text; last.to = from + it.width; } else line.pieces.push({ text, from, to: from + it.width });
    }
    if (it.hasEOL) { lines.push(line); line = undefined; }
  }
  if (line !== undefined) lines.push(line);
  // A row whose cells were written one by one comes as lines at the same height, a cell of two lines between them.
  const rows: Line[] = [];
  for (const l of lines) {
    const first = l.pieces[0];
    const up = first === undefined ? undefined : rows.slice(-BACK).findLast((r, k, all) => r.pieces.length > 0 && (k === all.length - 1 || (numbersIn(l) >= NUMBERS_MIN && numbersIn(r) >= NUMBERS_MIN)) && Math.abs(l.at - r.at) < 0.3 * Math.min(l.size, r.size) && first.from > r.pieces.at(-1)!.to);
    if (up === undefined) { rows.push(l); continue; }
    up.text += ` ${l.text}`;
    up.pieces.push(...l.pieces);
    up.size = Math.max(up.size, l.size);
  }
  for (const r of rows) if (numbersIn(r) >= NUMBERS_MIN) joinSpread(r);
  return rows;
}

const LETTER = /^[가-힣]$/, SPREAD = /^[가-힣](?: [가-힣])+$/, SPREAD_GAP = 8;
/** A Korean table spreads a name over its cell ("반   도   체"): in a row of numbers, letters one by one before a number are that name. */
function joinSpread(l: Line): void {
  const out: Piece[] = [];
  for (let i = 0; i < l.pieces.length; i++) {
    const p = l.pieces[i]!, before = out.at(-1);
    let k = i;
    while (k + 1 < l.pieces.length && LETTER.test(l.pieces[k]!.text) && LETTER.test(l.pieces[k + 1]!.text) && l.pieces[k + 1]!.from - l.pieces[k]!.to <= SPREAD_GAP * l.size) k++;
    const next = l.pieces[k + 1], alone = (before === undefined || isNumber(before.text)) && next !== undefined && isNumber(next.text);
    if (alone && k > i) { out.push({ text: l.pieces.slice(i, k + 1).map((x) => x.text).join(""), from: p.from, to: l.pieces[k]!.to }); i = k; }
    else out.push(alone && SPREAD.test(p.text) ? { ...p, text: p.text.replace(/ /g, "") } : p);
  }
  l.pieces = out;
}

const ofNumbers = (l: Line): boolean => l.pieces.length >= PIECES_MIN && numbersIn(l) >= NUMBERS_MIN;
const follows = (up: Line, l: Line): boolean => l.at > up.at && l.at - up.at <= ROW_GAP * Math.max(up.size, l.size);

/** The lines as a Markdown table; undefined when their columns are not clear. */
function table(lines: Line[]): string | undefined {
  // The numbers make the columns; words (a unit, a name) one of their own only where they stand beside them all.
  const pieces = lines.filter(ofNumbers).flatMap((l) => l.pieces.map((p, i) => ({ from: p.from, to: p.to, number: isNumber(p.text), first: i === 0 })));
  const join = (spans: Span[]): Span[] => {
    const out: Span[] = [];
    for (const s of spans.sort((a, b) => a.from - b.from)) {
      const last = out.at(-1);
      if (last !== undefined && s.from < last.to) last.to = Math.max(last.to, s.to); else out.push({ from: s.from, to: s.to });
    }
    return out;
  };
  const numbers = join(pieces.filter((p) => p.number));
  const cols = join([...numbers, ...pieces.filter((p) => !p.number && !p.first && !numbers.some((c) => p.from < c.to && p.to > c.from))]);
  if (cols.length < NUMBERS_MIN || cols.length > COLUMNS_MAX) return undefined;
  let clashes = 0, labels = false;
  const rows = lines.map((l) => {
    const row: string[] = Array.from({ length: cols.length + 1 }, () => "");
    let clash = false;
    for (const p of l.pieces) {
      const text = p.text.replace(LEADERS, "").replace(/\|/g, "\\|").trim();
      if (text === "") continue;
      let k = cols.findIndex((c) => p.from < c.to && p.to > c.from) + 1;
      // Beside every column: the label before the first, else the column it stands nearest to.
      if (k === 0 && p.to > cols[0]!.from) k = 1 + cols.reduce((best, c, i) => { const far = (x: Span): number => Math.max(x.from - p.to, p.from - x.to); return far(c) < far(cols[best]!) ? i : best; }, 0);
      if (k === 1 && p.from < cols[0]!.from && !isNumber(p.text)) k = 0;
      if (k === 0) labels = true;
      if (row[k] !== "") { clash ||= isNumber(p.text); row[k] += ` ${text}`; } else row[k] = text;
    }
    if (clash) clashes++;
    return row;
  });
  if (clashes > CLASH_SHARE * lines.length) return undefined;
  const cells = labels ? rows : rows.map((r) => r.slice(1));
  const md = cells.map((r) => `| ${r.join(" | ")} |`);
  md.splice(1, 0, `|${" --- |".repeat(cells[0]!.length)}`);
  return md.join("\n");
}

/** A page's text from its pieces. */
export function pageText(items: PdfItem[]): string {
  const lines = linesOf(items), out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!ofNumbers(lines[i]!)) { out.push(shortLeaders(lines[i]!.text)); i++; continue; }
    let end = i, rows = 1;
    for (let k = i + 1; k < lines.length && k - end <= BETWEEN_MAX + 1 && follows(lines[k - 1]!, lines[k]!); k++) if (ofNumbers(lines[k]!)) { end = k; rows++; }
    let from = i;
    while (rows >= ROWS_MIN && from > 0 && i - from < HEADS_MAX && lines[from - 1]!.pieces.length >= 2 && follows(lines[from - 1]!, lines[from]!) && out.length > 0) from--;
    const md = rows >= ROWS_MIN ? table(lines.slice(from, end + 1)) : undefined;
    if (md === undefined) { for (; i <= end; i++) out.push(shortLeaders(lines[i]!.text)); continue; }
    out.length -= i - from;
    out.push(`\n${md}\n`);
    i = end + 1;
  }
  return out.join("\n");
}
