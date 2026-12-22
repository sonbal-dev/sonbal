// What the page has that is like a text no element was found by: `find text "..."` failed with nothing to go on, and the
// next step was a whole snapshot.
import type { ToolSession } from "./tool-session.js";

const LIKE_MAX = 6;

/** The text a failed `find` looked for, from the engine's sentence. */
export const missedText = (error: string | undefined): string | undefined =>
  /^No element found by [\w -]+ '([\s\S]+?)'\. Verify/.exec(error ?? "")?.[1] ?? /^No element found: getByRole\('[^']*', \{ name: '([\s\S]+?)' \}\)/.exec(error ?? "")?.[1];

/** Shown elements that share words with the text, the most first; controls before other elements. */
const LOOK = `(function (want, max) {
  var norm = function (s) { return (s || "").replace(/\\s+/g, " ").trim(); };
  var low = norm(want).toLowerCase(), words = low.split(/[^\\p{L}\\p{N}]+/u).filter(function (w) { return w.length > 1; });
  if (!words.length) return [];
  var controls = "a,button,input,select,textarea,summary,label,[role]", seen = new Set(), out = [];
  document.querySelectorAll(controls + ",h1,h2,h3,h4,h5,h6,th,td,li,p,span,div").forEach(function (e) {
    var control = e.matches(controls);
    if (!control && e.children.length > 3) return;
    var text = norm(e.getAttribute("aria-label") || e.innerText || e.value || e.getAttribute("placeholder"));
    if (!text || text.length > 200 || e.type === "password") return;
    var t = text.toLowerCase(), hit = words.filter(function (w) { return t.includes(w); }).length;
    if (!hit || seen.has(text)) return;
    var r = e.getBoundingClientRect();
    if (!r.width || !r.height) return;
    seen.add(text);
    out.push({ text: text.slice(0, 80), kind: e.getAttribute("role") || e.tagName.toLowerCase(), score: hit / words.length + (control ? 0.3 : 0) - text.length / 1000 });
  });
  return out.sort(function (a, b) { return b.score - a.score; }).slice(0, max);
})`;

/** One line that names them, or undefined. What the user's context filter would take out is not named. */
export async function alike(ts: ToolSession, tab: number, want: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${LOOK}(${JSON.stringify(want)}, ${LIKE_MAX * 2})`, returnByValue: true }, { timeoutMs }) as { result?: { value?: unknown } };
    if (!Array.isArray(r?.result?.value)) return undefined;
    let found = r.result.value as { text: string; kind: string }[];
    const run = ts.session.textFilter(tab);
    if (run !== undefined && found.length > 0) {
      const { cuts } = await run(found.map((f) => f.text));
      found = found.filter((_, i) => (cuts[i] ?? []).length === 0);
    }
    if (found.length === 0) return undefined;
    return `Shown on the page and like it: ${found.slice(0, LIKE_MAX).map((f) => `${f.kind} ${JSON.stringify(f.text)}`).join(", ")}.`;
  } catch { return undefined; }   // only a help beside the failure
}

/** The page's shown fields by what names them (a label, a placeholder), in its own language. */
const FIELDS = `(function (max) {
  var sq = function (s) { return String(s || "").replace(/\\s+/g, " ").trim().slice(0, 40); };
  return Array.prototype.filter.call(document.querySelectorAll("input,textarea,select,[contenteditable=''],[contenteditable=true],[role=textbox],[role=combobox],[role=searchbox]"), function (e) {
    var r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !/^(hidden|submit|button|reset|image|checkbox|radio)$/.test(e.type || "") && (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true }));
  }).slice(0, max).map(function (e) {
    var label = e.labels && e.labels[0] ? sq(e.labels[0].textContent) : "", aria = sq(e.getAttribute("aria-label")), ph = sq(e.getAttribute("placeholder"));
    return { by: label ? "label" : aria ? "label" : ph ? "placeholder" : "", text: label || aria || ph };
  }).filter(function (f) { return f.text; });
})`;
const FIELDS_MAX = 10;

/** One line that names the fields, or undefined; as `alike`, without what the context filter takes out. */
export async function fieldsLine(ts: ToolSession, tab: number, timeoutMs: number): Promise<string | undefined> {
  try {
    const r = await ts.session.command(tab, "Runtime.evaluate", { expression: `${FIELDS}(${FIELDS_MAX})`, returnByValue: true }, { timeoutMs }) as { result?: { value?: unknown } };
    if (!Array.isArray(r?.result?.value)) return undefined;
    let found = r.result.value as { by: string; text: string }[];
    const run = ts.session.textFilter(tab);
    if (run !== undefined && found.length > 0) {
      const { cuts } = await run(found.map((f) => f.text));
      found = found.filter((_, i) => (cuts[i] ?? []).length === 0);
    }
    return found.length === 0 ? undefined : `The page's fields: ${found.map((f) => `${f.by} ${JSON.stringify(f.text)}`).join(", ")}.`;
  } catch { return undefined; }
}
