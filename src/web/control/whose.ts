// Which of several controls with the same name is which: a shop's list has "Add to cart" twenty times, and `snapshot -i`
// lists them without the products they belong to. Each gets what its own row says, as the engine's `hint="in:..."`.
import type { ToolSession } from "./tool-session.js";

/** Names looked up in one snapshot, and controls of one name. */
const NAMES_MAX = 20, SAME_MAX = 200;

/**
 * For each {role, name}: the row of every shown control that has it, in document order (open shadow roots included). A
 * control's row is the largest box around it that holds no other control of that name.
 */
const ROWS = `(function (wanted) {
  var sq = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); };
  var sel = { button: "button,[role=button],input[type=button],input[type=submit]", link: "a[href],[role=link]", checkbox: "input[type=checkbox],[role=checkbox]", radio: "input[type=radio],[role=radio]", textbox: "input,textarea,[role=textbox]", combobox: "select,[role=combobox]" };
  var all = [];
  (function walk(root) {
    root.querySelectorAll("*").forEach(function (e) { all.push(e); if (e.shadowRoot) walk(e.shadowRoot); });
  })(document);
  var nameOf = function (e) {
    var by = e.getAttribute("aria-labelledby"), t = by && by.split(/\\s+/).map(function (id) { var x = document.getElementById(id); return x ? x.textContent : ""; }).join(" ");
    return sq(t) || sq(e.getAttribute("aria-label")) || (e.labels && e.labels[0] ? sq(e.labels[0].textContent) : "") || (/^(button|submit)$/.test(e.type) && e.tagName === "INPUT" ? sq(e.value) : sq(e.innerText)) || sq((e.querySelector("img[alt]") || { alt: "" }).alt) || sq(e.getAttribute("title"));
  };
  return wanted.map(function (w) {
    if (!sel[w.role]) return [];
    var same = all.filter(function (e) {
      if (!e.matches(sel[w.role]) || (e.checkVisibility && !e.checkVisibility({ visibilityProperty: true })) || e.closest("[aria-hidden=true]")) return false;
      return nameOf(e) === w.name;
    });
    if (same.length !== w.count) return [];
    return same.map(function (e) {
      var row = e, p = e.parentElement;
      while (p && p !== document.body && !same.some(function (x) { return x !== e && p.contains(x); })) { row = p; p = p.parentElement; }
      var head = row.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]"), text = head && !e.contains(head) && !head.contains(e) ? sq(head.innerText) : "";
      return (text || sq(sq(row.innerText).replace(w.name, " "))).slice(0, 60);
    });
  });
})`;

const LINE = /^(\s*- ([\w-]+) ("(?:[^"\\]|\\.)*").*?)$/;

/** A line of a snapshot that says nothing: a group or a picture without a name, a ref or text. */
const SAYS_NOTHING = /^\s*- (?:generic|image|group|none)\s*$/;
/**
 * The snapshot without the parts beside the page's own that hold nothing but nameless groups and pictures: what another
 * extension draws over every page (a translator's floating button). Such a part inside the page stays.
 */
export function withoutOverlays(snapshot: string): string {
  const parts: string[][] = [];
  for (const line of snapshot.split("\n")) {
    if (line.startsWith("- ") || parts.length === 0) parts.push([line]);
    else parts.at(-1)!.push(line);
  }
  const kept = parts.filter((p) => !p.every((l) => SAYS_NOTHING.test(l)));
  return kept.length === 0 || kept.length === parts.length ? snapshot : kept.map((p) => p.join("\n")).join("\n");
}

/** The snapshot with `hint="in:<its row>"` on every control whose name another one has too; as given when there is none. */
export async function withRows(ts: ToolSession, tab: number, snapshot: string, timeoutMs: number): Promise<string> {
  try {
    const lines = snapshot.split("\n");
    const same = new Map<string, { role: string; name: string; at: number[] }>();
    lines.forEach((l, i) => {
      const m = LINE.exec(l);
      if (!m || !l.includes("[ref=") && !l.includes("ref=")) return;
      const name = (JSON.parse(m[3]!) as string).replace(/\s+/g, " ").trim(), key = `${m[2]} ${name}`;
      if (name === "") return;
      const s = same.get(key) ?? { role: m[2]!, name, at: [] };
      s.at.push(i);
      same.set(key, s);
    });
    const wanted = [...same.values()].filter((s) => s.at.length > 1 && s.at.length <= SAME_MAX).slice(0, NAMES_MAX);
    if (wanted.length === 0) return snapshot;
    const ask = wanted.map((w) => ({ role: w.role, name: w.name, count: w.at.length }));
    const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${ROWS}(${JSON.stringify(ask)})`, returnByValue: true }, { timeoutMs }) as { result?: { value?: unknown } };
    const rows = r?.result?.value;
    if (!Array.isArray(rows)) return snapshot;
    wanted.forEach((w, n) => {
      const texts = rows[n] as unknown;
      // Rows that all say the same tell nothing apart.
      if (!Array.isArray(texts) || texts.length !== w.at.length || new Set(texts).size < 2) return;
      w.at.forEach((line, k) => {
        const text = String(texts[k] ?? "");
        if (text !== "" && !lines[line]!.includes(' hint="')) lines[line] = lines[line]!.replace(/(ref=\w+\])/, (x) => `${x} hint="in:${text.replace(/["\\]/g, "'")}"`);
      });
    });
    return lines.join("\n");
  } catch { return snapshot; }   // only a help in the list
}
