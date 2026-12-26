// Tables: untangled, rebuilt, and what only looks like one.
import { collapseSpace } from "../../detect.js";
import { dense, queryAll, type Doc, type El } from "./dom.js";
import { MAX_SPAN } from "./images.js";

/** Rows a table for readers without scripts must have to be taken for the data. */
const NOSCRIPT_ROWS = 4;

/**
 * A page may draw its figures with scripts and keep them in a table for readers without (a statistics office's series,
 * in <noscript>): that table is put into the page, in place of the empty ones, unless the scripts drew it already.
 */
export function noscriptTables(document: Doc): void {
  const first = (t: El): string => dense(queryAll(t, "tr").filter((r) => r.querySelector("td") !== null).slice(0, 2).map((r) => r.textContent ?? "").join("|"));
  for (const n of queryAll(document, "body noscript")) {
    const full = queryAll(n, "table").filter((t) => queryAll(t, "tr").filter((r) => dense(r.textContent ?? "") !== "").length >= NOSCRIPT_ROWS);
    if (full.length === 0) continue;
    const others = queryAll(document, "table").filter((t) => t.closest("noscript") === null);
    if (full.some((t) => others.some((x) => first(x) === first(t)))) continue;
    for (const x of others) if (x.querySelector("td") === null && x.querySelector("tbody") !== null && full.some((t) => dense(t.querySelector("thead")?.textContent ?? "-") === dense(x.textContent ?? ""))) x.remove();
    n.replaceWith(...(Array.from(n.childNodes) as El[]));
  }
}

export const EMPTY_TABLE_PAGE_CHARS = 1500;
const TABLE_PARTS = /^(?:caption|colgroup|col|thead|tbody|tfoot|tr|script|style|template)$/;

/**
 * A table opened inside another, but in no cell of it (<table><table>), and whatever follows it there: a browser ends the
 * outer one first, this parser keeps them inside, where a table's rows are all that is looked at. They go after it.
 */
export function untangleTables(document: Doc): void {
  for (const t of queryAll(document, "table")) {
    const kids = Array.from(t.childNodes) as El[], from = kids.findIndex((k) => k.localName === "table");
    if (from < 0) continue;
    let after: El = t;
    for (const k of kids.slice(from)) if (k.localName === undefined || !TABLE_PARTS.test(k.localName)) { after.after(k); after = k; }
    if (dense(t.textContent ?? "") === "" && t.querySelector("img") === null) t.remove();
  }
}

/** A comment's own links (parent, next, hide), its arrows and its empty places. */
const THREAD_CONTROLS = "[class~=navs], [aria-hidden=true], a[href^='javascript:'], [class~=votelinks], [class~=reply]";
const THREAD_ROWS = 2, THREAD_STEP_PX = 40;

/**
 * A discussion drawn as a table, each comment in a row of its own whose first cell only indents it: as a table its
 * paragraphs would run together in one cell and nobody could tell what answers what. Each becomes a block: who and when,
 * how deep it answers, then its text.
 */
export function threadTables(document: Doc): void {
  const depthOf = (row: El): number | undefined => {
    const cell = row.querySelector("td[indent]") as El | null;
    if (cell === null) return undefined;
    const n = Number(cell.getAttribute("indent")), px = Number(cell.querySelector("img")?.getAttribute("width"));
    return Number.isInteger(n) && n >= 0 ? n : px >= 0 ? Math.round(px / THREAD_STEP_PX) : undefined;
  };
  for (const table of queryAll(document, "table")) {
    const rows = (Array.from(table.querySelectorAll("tr")) as El[]).filter((r) => r.closest("table") === table && dense(r.textContent ?? "") !== "");
    const depths = rows.map((r) => (r.children.length === 1 && r.querySelector("table") !== null ? depthOf(r) : undefined));
    if (depths.filter((d) => d !== undefined).length < THREAD_ROWS) continue;
    const thread = document.createElement("div") as El;
    rows.forEach((r, i) => {
      const depth = depths[i];
      for (const e of queryAll(r, THREAD_CONTROLS)) e.remove();
      const head = r.querySelector("[class~=comhead]") as El | null;
      if (head !== null) {
        const p = document.createElement("p") as El;
        while (head.firstChild) p.appendChild(head.firstChild);
        if (depth !== undefined && depth > 0) p.appendChild(document.createTextNode(` · reply, level ${depth}`));
        thread.appendChild(p);
      }
      const text = (r.querySelector("[class~=commtext]") ?? r.querySelector("[class~=comment]") ?? r) as El;
      // Its first paragraph often stands bare before the others.
      const first = document.createElement("p") as El;
      while (text.firstChild && !/^(?:p|div|pre|ul|ol|blockquote)$/.test((text.firstChild as El).localName ?? "")) first.appendChild(text.firstChild);
      if (dense(first.textContent ?? "") !== "") thread.appendChild(first);
      while (text.firstChild) thread.appendChild(text.firstChild);
    });
    // What is discussed (its link, who posted it) stands in a table before it.
    let before = table.previousElementSibling as El | null;
    while (before !== null && before.localName === "br") before = before.previousElementSibling as El | null;
    if (before?.localName === "table") {
      const lines = (Array.from(before.querySelectorAll("tr")) as El[]).filter((r) => r.querySelector("table, form, textarea") === null && dense(r.textContent ?? "") !== "").map((r) => {
        const p = document.createElement("p") as El;
        for (const e of queryAll(r, THREAD_CONTROLS)) e.remove();
        for (const c of Array.from(r.children) as El[]) while (c.firstChild) p.appendChild(c.firstChild);
        return p;
      });
      thread.prepend(...lines);
      before.remove();
    }
    table.replaceWith(thread);
    // The tables around it only place it on the page.
    for (let frame = thread.closest("table") as El | null; frame !== null; frame = thread.closest("table") as El | null) {
      const parts = document.createElement("div") as El;
      for (const c of (Array.from(frame.querySelectorAll("td, th")) as El[]).filter((c) => c.closest("table") === frame)) {
        const part = document.createElement("div") as El;
        while (c.firstChild) part.appendChild(c.firstChild);
        parts.appendChild(part);
      }
      frame.replaceWith(parts);
    }
  }
}

/** A table inside another with this many rows, and this share of its text, is the content; the outer one only places it. */
const PLACED_ROWS = 4, PLACED_SHARE = 0.5;
/** A cell that holds this much text in this many blocks, or a table of this many rows, is the page's text and no cell. */
const CONTENT_CELL_CHARS = 500, CONTENT_CELL_BLOCKS = 3, CONTENT_CELL_ROWS = 3;

/**
 * A board that shows a post as a table (writer, date; then the text in a cell of its own row): the text is taken out of
 * the table, between the rows above it and below, so that its own tables and paragraphs stay what they are.
 */
function liftContent(document: Doc, table: El): void {
  if (table.parentElement?.closest("table")) return;
  const rows = (Array.from(table.querySelectorAll("tr")) as El[]).filter((r) => r.closest("table") === table);
  const holds = (r: El): El | undefined => {
    const cells = Array.from(r.children) as El[], cell = cells[0];
    if (cell?.localName !== "td" || cells.length !== 1 || !(Number(cell.getAttribute("colspan")) >= 2)) return undefined;
    if (queryAll(cell, "table").some((t) => t.querySelectorAll("tr").length >= CONTENT_CELL_ROWS)) return cell;
    return dense(cell.textContent ?? "").length >= CONTENT_CELL_CHARS && cell.querySelectorAll("p, div, br, li").length >= CONTENT_CELL_BLOCKS ? cell : undefined;
  };
  // A table of long texts is one (a comparison, a list of terms): a post has one such cell, or two.
  const found = rows.map((r) => holds(r));
  const n = found.filter((c) => c !== undefined).length;
  if (rows.length < 2 || n === 0 || n > 2) return;
  const parts: El[] = [];
  let part: El | undefined;
  rows.forEach((r, i) => {
    const cell = found[i];
    if (cell === undefined) {
      if (part === undefined) { part = document.createElement("table") as El; parts.push(part); }
      part.appendChild(r);
      return;
    }
    part = undefined;
    const block = document.createElement("div") as El;
    while (cell.firstChild) block.appendChild(cell.firstChild);
    parts.push(block);
  });
  // In one box: extraction takes the text with what stands beside it in its own box, and leaves out a small table before it.
  const text = parts.find((p) => p.localName === "div")!, at = parts.indexOf(text);
  for (const p of parts.slice(0, at).reverse()) text.insertBefore(p, text.firstChild);
  for (const p of parts.slice(at + 1)) text.appendChild(p);
  table.replaceWith(text as never);
}

/** A table that only lays the page out (an old site's frame around its list) gives way to its cells, one block each. */
function unwrapLayout(document: Doc, table: El): void {
  if (table.querySelector("th, caption") !== null && Array.from(table.querySelectorAll("th, caption")).some((h) => h.closest("table") === table)) return;
  const total = dense(table.textContent ?? "").length;
  // One row whose cells hold a headed text is a page's frame (menu, content), however much text stands around the inner table.
  const frame = Array.from(table.querySelectorAll("tr")).filter((r) => r.closest("table") === table && dense(r.textContent ?? "") !== "").length === 1;
  const placed = Array.from(table.querySelectorAll("table")).some((t) => {
    const rows = Array.from(t.querySelectorAll("tr")).filter((r) => r.closest("table") === t && dense(r.textContent ?? "") !== "").length;
    if (rows < PLACED_ROWS) return false;
    const headed = Array.from(table.querySelectorAll("h1, h2, h3")).some((h) => h.closest("table") === table);
    return (frame && headed) || dense(t.textContent ?? "").length >= PLACED_SHARE * total;
  });
  if (!placed) return;
  const box = document.createElement("div"), menus: El[] = [];
  for (const cell of Array.from(table.querySelectorAll("td")).filter((c) => c.closest("table") === table)) {
    const block = document.createElement("div");
    // The frame's menu cell (links only) comes after what the page is about.
    const links = queryAll(cell, "a").reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
    const menu = frame && cell.querySelector("h1, h2, h3, table") === null && links > 0.9 * dense(cell.textContent ?? "").length;
    while (cell.firstChild) block.appendChild(cell.firstChild);
    if (menu) menus.push(block); else box.appendChild(block);
  }
  for (const m of menus) box.appendChild(m);
  table.replaceWith(box);
}

const colOf = (c: El): number => Number(c.getAttribute("aria-colindex") ?? NaN), colsOf = (c: El): number => Math.max(1, Number(c.getAttribute("aria-colspan") ?? 1) || 1);

/**
 * The heading rows of a grid that names groups of columns above the columns ("Cars" over "announced", "left") as one
 * row with a name for every column: the group goes before a name that another column has too. Undefined when the rows
 * do not say which columns they are for.
 */
function oneHeading(document: Doc, rows: El[][]): El[] | undefined {
  if (rows.length < 2 || rows.some((r) => r.some((c) => !Number.isInteger(colOf(c)) || c.getAttribute("role") !== "columnheader"))) return undefined;
  const last = Math.max(...rows.flat().map((c) => colOf(c) + colsOf(c) - 1)), own = new Map<number, El>(), over = new Map<number, string>();
  for (const row of rows) for (const c of row) for (let i = colOf(c); i < colOf(c) + colsOf(c); i++) {
    const above = own.get(i);
    if (above !== undefined && above !== c) over.set(i, [over.get(i), collapseSpace(above.textContent ?? "").trim()].filter(Boolean).join(" "));
    own.set(i, c);
  }
  const text = (i: number): string => collapseSpace(own.get(i)?.textContent ?? "").trim();
  const names = Array.from({ length: last }, (_, i) => text(i + 1));
  return names.map((name, i) => {
    const cell = document.createElement("div");
    cell.setAttribute("role", "columnheader");
    cell.setAttribute("aria-colindex", String(i + 1));
    const group = over.get(i + 1);
    cell.textContent = group && names.indexOf(name) !== names.lastIndexOf(name) ? `${group} ${name}` : name;
    return cell;
  });
}

/** The most rows a table of divs is rebuilt from. */
const ARIA_ROWS_MAX = 20_000;
const ARIA_TABLE = "[role=table], [role=grid], [role=treegrid]", ARIA_CELL = "[role=cell], [role=gridcell], [role=columnheader], [role=rowheader]";

/**
 * A table drawn with divs and named one for screen readers (Nasdaq's tables, AG Grid, MUI) becomes a table: as divs its
 * cells come out one under the other. Parts of one row in separate boxes (pinned columns) are joined and rows drawn out
 * of order are sorted, by aria-rowindex. How many rows the page says such tables have beyond those it drew.
 */
export function ariaTables(document: Doc): { shown: number; total: number } | undefined {
  let cut: { shown: number; total: number } | undefined;
  for (const grid of queryAll(document, ARIA_TABLE).reverse()) {
    if (grid.localName === "table" || grid.querySelector("table") !== null) continue;
    const own = (e: El, of: string): boolean => (e.parentElement?.closest(of) as El | null) === grid;
    const rows: Array<{ at: number | undefined; cells: El[] }> = [];
    const byIndex = new Map<number, { cells: El[] }>();
    const drawn = queryAll(grid, "[role=row]");
    for (const row of drawn.slice(0, ARIA_ROWS_MAX)) {
      if (!own(row, ARIA_TABLE)) continue;
      const cells = queryAll(row, ARIA_CELL).filter((c) => c.parentElement?.closest("[role=row]") === row && c.parentElement?.closest(ARIA_CELL) === row.parentElement?.closest(ARIA_CELL));
      if (cells.length === 0) continue;
      const n = Number(row.getAttribute("aria-rowindex") ?? NaN), at = Number.isInteger(n) ? n : undefined;
      const same = at === undefined ? undefined : byIndex.get(at);
      if (same) { same.cells.push(...cells); continue; }
      const made = { at, cells };
      rows.push(made);
      if (at !== undefined) byIndex.set(at, made);
    }
    if (rows.length < 2 || Math.max(...rows.map((r) => r.cells.length)) < 2) continue;
    if (rows.every((r) => r.at !== undefined)) rows.sort((a, b) => a.at! - b.at!);
    const table = document.createElement("table");
    const found = rows.length, below = rows.findIndex((r) => r.cells.some((c) => c.getAttribute("role") !== "columnheader"));
    const heading = below > 1 ? oneHeading(document, rows.slice(0, below).map((r) => r.cells)) : undefined;
    if (heading !== undefined) rows.splice(0, below, { at: undefined, cells: heading });
    for (const r of rows) {
      if (r.cells.every((c) => Number.isInteger(colOf(c)))) r.cells.sort((a, b) => colOf(a) - colOf(b));
      const tr = document.createElement("tr");
      for (const c of r.cells) {
        const cell = document.createElement(/header$/.test(c.getAttribute("role") ?? "") ? "th" : "td");
        const span = colsOf(c);
        if (span > 1) cell.setAttribute("colspan", String(span));
        while (c.firstChild) cell.appendChild(c.firstChild);
        tr.appendChild(cell);
      }
      table.appendChild(tr);
    }
    const total = Math.max(Number(grid.getAttribute("aria-rowcount") ?? 0) || 0, drawn.length > ARIA_ROWS_MAX ? drawn.length : 0);
    if (total > found && (cut === undefined || total > cut.total)) cut = { shown: found, total };
    grid.replaceWith(table);
  }
  return cut;
}

/** How far up the box of a table drawn as two is looked for; the fixed part has at most this many columns. */
const PAIR_DEPTH = 6, FIXED_COLUMNS = 2, FIXED_ROWS = 4;

/**
 * A table drawn as two side by side (its first columns fixed while the rest scrolls) or one over the other (heads that
 * stay over a scrolled body) becomes one: apart, nobody can tell which row of figures is whose. Only two that share a box
 * with nothing else said in it, and that fit: the same rows, or the same columns.
 */
function joinDrawnApart(document: Doc): void {
  const rowsOf = (t: El): El[] => queryAll(t, "tr").filter((r) => r.closest("table") === t);
  const cellsOf = (r: El): El[] => (Array.from(r.children) as El[]).filter((c) => /^T[DH]$/.test(c.tagName));
  const wide = (rows: El[]): number => Math.max(0, ...rows.map((r) => cellsOf(r).length));
  const gone = new Set<El>(), all = queryAll(document, "table");
  const inside = (t: El | undefined, box: El): boolean => { for (let up = t as El | null | undefined; up; up = up.parentElement as El | null) if (up === box) return true; return false; };
  let before: El | undefined;   // the table before this one that is still there
  for (const [i, a] of all.entries()) {
    const prior = before; before = a;
    if (gone.has(a) || a.querySelector("table, [rowspan]:not([rowspan='1'])") !== null) continue;
    // The nearest box that holds another table, which is the next one or the one before; asking every box for its tables
    // took 1.4 s on a page of 500 tables.
    const b = all[i + 1];
    let box = a.parentElement as El | null, up = 0;
    while (box !== null && up < PAIR_DEPTH && !inside(b, box) && !inside(prior, box)) { up++; box = box.parentElement as El | null; }
    if (b === undefined || box === null || up === PAIR_DEPTH || inside(prior, box) || inside(all[i + 2], box)) continue;
    const left = rowsOf(a), right = rowsOf(b);
    if (b.querySelector("table, [rowspan]:not([rowspan='1'])") !== null || dense(box.textContent ?? "") !== dense(a.textContent ?? "") + dense(b.textContent ?? "")) continue;
    const n = wide(left), m = wide(right);
    if (left.length === right.length && left.length >= FIXED_ROWS && n >= 1 && n <= FIXED_COLUMNS && m > n) {
      const start = (r: El): string => dense(cellsOf(r).slice(0, n).map((c) => c.textContent ?? "").join(""));
      if (!left.every((r, i) => dense(r.textContent ?? "") === start(right[i]!))) left.forEach((r, i) => right[i]!.prepend(...cellsOf(r)));
    } else if (left.length === 1 && n >= 3 && m === n && right.length >= 2 && cellsOf(left[0]!).every((c) => c.tagName === "TH")) {
      if (dense(right[0]!.textContent ?? "") !== dense(left[0]!.textContent ?? "")) right[0]!.parentElement!.insertBefore(left[0]!, right[0]!);
    } else continue;
    a.remove();
    before = prior;
    gone.add(b);
  }
}

/**
 * Make every table plain enough for GFM: a table nested in a cell becomes its text, colspan/rowspan are expanded so
 * each row has the same column count, and the first row becomes the header. A rowspan's text is repeated down its rows
 * and a header cell's across its columns (a group heading over its columns); a data cell's colspan, and any cell that
 * spans the whole table, leave the cells beside it empty (an infobox's "Area | Area | 605 km² | 605 km²").
 */
export function normalizeTables(document: Doc): void {
  // What a cell holds for sorting only, never shown (0000000019480724 before a date).
  for (const e of queryAll(document, 'td span[style*="display:none"], td span[style*="display: none"], th span[style*="display:none"], td .sortkey')) e.remove();
  for (const t of queryAll(document, "table")) liftContent(document, t);
  for (const t of queryAll(document, "table")) unwrapLayout(document, t);
  joinDrawnApart(document);
  const tables = Array.from(document.querySelectorAll("table"));
  for (const t of tables.reverse()) { // innermost first, so an outer nested table already holds plain text
    if (!t.parentElement?.closest("td, th")) continue;
    const cells = Array.from(t.querySelectorAll("td, th")).map((c) => collapseSpace(c.textContent ?? "")).filter(Boolean);
    t.replaceWith(document.createTextNode(cells.join(" / ")));
  }
  for (const t of Array.from(document.querySelectorAll("table"))) rebuildTable(document, t);
}

interface Cell { th: boolean; text: string; html: string; empty: boolean }
/** What makes a cell without text more than spacing. */
const NOT_EMPTY = "img, svg, input, select, textarea, button, video, audio, iframe, canvas";
const SIGN_BEFORE = /^(?:[A-Z]{1,3})?[$€£¥₩]$/, SIGN_AFTER = /^(?:%|\)|\)%|%\)|pts?|bps?)$/, FIGURE = /^\(?[-–−+]?[\d][\d,.]*\)?$|^[—–-]$/, OPEN_FIGURE = /^\(?[-–−+]?\d[\d,.]*\)?$/, SIGN_START = /^(?:[A-Z]{1,3})?[$€£¥₩]/;

/**
 * A number whose currency sign, percent sign or closing bracket stands in a cell of its own (US filings) is put back
 * together, in the first of those cells: rows with a sign and rows without then have their numbers in one column.
 */
function joinSigns(cells: Cell[][]): void {
  const next = (row: Cell[], c: number, step: 1 | -1): number | undefined => {
    for (let k = c + step, n = 0; n < 2 && row[k] !== undefined; k += step, n++) if (!row[k]!.empty) return k;
    return undefined;
  };
  const clear = (c: Cell): void => { c.html = ""; c.text = ""; c.empty = true; };
  for (const row of cells) {
    for (let c = 0; c < row.length; c++) {
      const cell = row[c]!;
      if (SIGN_BEFORE.test(cell.text)) {
        const k = next(row, c, 1);
        if (k === undefined || !FIGURE.test(row[k]!.text)) continue;
        cell.html = cell.text + row[k]!.html.trim();
        cell.text += row[k]!.text;
        clear(row[k]!);
      } else if (SIGN_AFTER.test(cell.text)) {
        const k = next(row, c, -1);
        if (k === undefined || !OPEN_FIGURE.test(row[k]!.text.replace(SIGN_START, ""))) continue;
        row[k]!.html = row[k]!.html.trim() + (/^[a-z]/.test(cell.text) ? " " : "") + cell.text;
        row[k]!.text += cell.text;
        clear(cell);
      }
    }
  }
}

/** A row of nothing but the same picture buttons in each cell (a statistics table's "sort up, sort down"): no data. */
function buttonsOnly(row: Cell[]): boolean {
  const filled = row.filter((c) => !c.empty);
  if (filled.length < 3 || filled.some((c) => c.text !== "")) return false;
  const pictures = (c: Cell): string => [...c.html.matchAll(/<img\b[^>]*?\bsrc="([^"]*)"/gi)].map((m) => m[1]).join("|");
  const first = pictures(filled[0]!);
  return first.includes("|") && filled.every((c) => pictures(c) === first);
}

function rebuildTable(document: Doc, table: El): void {
  const rows = Array.from(table.querySelectorAll("tr"));
  if (!rows.some((row) => Array.from(row.children).some((cell) => /^(?:TD|TH)$/i.test(cell.tagName)))) {
    // No cells (a caption only, an empty tbody or empty rows): the GFM table rule would fail on it; keep its text.
    const text = collapseSpace(table.textContent ?? "");
    if (!text) { table.remove(); return; }
    const p = document.createElement("p");
    p.textContent = text;
    table.replaceWith(p);
    return;
  }
  const isCell = (c: El): boolean => /^(?:TD|TH)$/i.test(c.tagName);
  // A colspan reaches at most as many columns as the row with the most cells has: "100%" or 100 on a row that spans
  // the table (a board's "more notices" bar) is one cell, not a hundred copies of it.
  const span = Math.max(1, ...rows.map((row) => Array.from(row.children).filter((c) => isCell(c as El)).length));
  const grid: (El | undefined)[][] = rows.map(() => []);
  /** Cells filled by a colspan, right of the cell it starts at. */
  const beside: boolean[][] = rows.map(() => []);
  const spans = new Map<El, number>();
  rows.forEach((row, r) => {
    let col = 0;
    for (const cell of Array.from(row.children)) {
      if (!/^(?:TD|TH)$/i.test(cell.tagName)) continue;
      while (grid[r]![col]) col++;
      const cs = Math.min(Math.max(parseInt(cell.getAttribute("colspan") ?? "", 10) || 1, 1), MAX_SPAN, span);
      const rs = Math.min(Math.max(parseInt(cell.getAttribute("rowspan") ?? "", 10) || 1, 1), rows.length - r);
      spans.set(cell as El, cs);
      for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) { grid[r + i]![col + j] = cell; beside[r + i]![col + j] = j > 0; }
      col += cs;
    }
  });
  const width = Math.max(...grid.map((g) => g.length));
  const cells: Cell[][] = grid.map((g, r) => Array.from({ length: width }, (_, c) => {
    const src = g[c], th = src?.tagName.toUpperCase() === "TH";
    const from = !beside[r]![c] || (th && (spans.get(src!) ?? 1) < width) ? src : undefined;
    const text = collapseSpace(from?.textContent ?? "");
    return { th, text, html: from?.innerHTML ?? "", empty: from === undefined || (text === "" && from.querySelector(NOT_EMPTY) === null) };
  }));
  joinSigns(cells);
  // A row or a column with nothing in it is spacing (a filing's tables have more of it than of numbers).
  const full = cells.filter((row) => row.some((c) => !c.empty)).filter((row) => !buttonsOnly(row));
  const columns = Array.from({ length: width }, (_, c) => c).filter((c) => full.some((row) => !row[c]!.empty));
  if (full.length === 0) { table.remove(); return; }
  const build = (row: Cell[], header: boolean): El => {
    const tr = document.createElement("tr");
    for (const c of columns) {
      const el = document.createElement(header || row[c]!.th ? "th" : "td");
      el.innerHTML = row[c]!.html;
      tr.appendChild(el);
    }
    return tr;
  };
  const thead = document.createElement("thead");
  thead.appendChild(build(full[0]!, true));
  const tbody = document.createElement("tbody");
  for (const row of full.slice(1)) tbody.appendChild(build(row, false));
  // The caption is the table's title: captionsOut writes it over the table.
  const caption = Array.from(table.children).find((c) => c.localName === "caption");
  table.replaceChildren(...(caption ? [caption] : []), thead, tbody);
}

/** A table's caption as a line over it: Markdown tables have none, and it was lost. One that repeats what stands above goes. */
export function captionsOut(document: Doc, root: El): void {
  for (const caption of queryAll(root, "table > caption")) {
    const table = caption.parentElement as El, text = collapseSpace(caption.textContent ?? "");
    caption.remove();
    let above: El | null = table;
    while (above !== null && above !== root && above.previousElementSibling === null) above = above.parentElement as El | null;
    const before = above === null || above === root ? "" : collapseSpace((above.previousElementSibling as El | null)?.textContent ?? "");
    if (text === "" || before.endsWith(text) || table.parentElement === null) continue;
    const p = document.createElement("p");
    p.textContent = text;
    table.parentElement.insertBefore(p, table);
  }
}

/** A column that repeats the one before it, its heading too, is the same column for another width of window (GitHub's file list). */
export function dropTwinColumns(document: Doc): void {
  for (const t of queryAll(document, "table")) {
    if (t.querySelector("table, [rowspan]") !== null) continue;
    const rows = queryAll(t, "tr").map((r) => [...r.children] as unknown as El[]);
    const text = rows.map((r) => r.map((c) => collapseSpace(c.textContent ?? "")));
    for (let c = Math.max(0, ...rows.map((r) => r.length)) - 1; c > 0; c--) {
      if (!text[0]?.[c] || text[0][c] !== text[0][c - 1]) continue;
      const told = text.filter((r) => (r[c] ?? "") !== "");
      if (told.length >= 3 && told.every((r) => r[c] === r[c - 1])) for (const r of rows) r[c]?.remove();
    }
  }
}
