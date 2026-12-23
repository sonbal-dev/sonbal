// A list that loads more of itself as it is scrolled ends in a "loading" line that never goes away. The part read looks
// like the whole: asked how many goods a shop has, a model counted the 40 that were there of 137.
interface Node { children: ArrayLike<Node>; textContent: string | null; tagName: string; className: unknown; parentElement: Node | null; previousElementSibling: Node | null; hasAttribute(name: string): boolean }

const LOADING = /^(?:(?:더|상품을?|목록을?|게시물을?|데이터를?)\s*)?(?:불러오는\s*중|불러오고\s*있습니다|로딩\s*중|로드\s*중)(?:입니다)?\s*[.…]*$|^loading(?:\s+(?:more|items|posts|results|products))?\s*[.…]*$|^読み込み中\s*[.…]*$|^加载中\s*[.…]*$/i;
const ROWS_MIN = 8, UP = 3;

/** The longest list in `e`, itself or at most two levels down: how many alike children, and the selector of one. */
function alike(e: Node, depth = 0): { n: number; row: string } {
  const counts = new Map<string, number>();
  let best = { n: 0, row: "" };
  for (const c of Array.from(e.children)) {
    const name = typeof c.className === "string" ? c.className.trim().split(/\s+/)[0]! : "";
    const k = `${c.tagName.toLowerCase()}${/^[\w-]+$/.test(name) ? `.${name}` : ""}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  for (const [row, n] of counts) if (n > best.n) best = { n, row };
  if (depth < 2) for (const c of Array.from(e.children)) { const inner = alike(c, depth + 1); if (inner.n > best.n) best = inner; }
  return best;
}

/** The note for a page whose list goes on below what was loaded, or undefined. `leaves`: the page's elements, in order. */
export function growingListNote(leaves: Iterable<Node>): string | undefined {
  for (const e of leaves) {
    const said = (e.textContent ?? "").replace(/\s+/g, " ").trim();
    if (said.length > 40 || e.children.length > 2 || e.hasAttribute("hidden") || !LOADING.test(said)) continue;
    let at: Node | null = e;
    for (let up = 0; at !== null && up < UP; up++, at = at.parentElement) {
      const before = at.previousElementSibling;
      const rows = before === null ? { n: 0, row: "" } : alike(before);
      if (rows.n >= ROWS_MIN) {
        return `the list on this page is NOT whole: ${rows.n} rows were loaded and it ends in "${said}", so more come as it is scrolled. Do not count or compare from this part. For all of it: browser_tabs new with the address, `
          + `then browser_run with code: return await sonbal.collectScroll("${rows.row}") (the selector of one row)`;
      }
    }
  }
  return undefined;
}
