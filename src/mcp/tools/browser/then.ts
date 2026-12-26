// Going on by the words on the page (design 2026-12-26-press-next): `then: ["Visit", "Opening hours"]` presses those
// things one after another in the same call, and the answer has the page it ends on. Each is found as `find text` finds
// it, on the page as it is at that moment, with the same checks, limits and filter; a site's layout, language or device is
// not known here. A name that is not there ends the way: nothing is guessed, and the answer has the page and its names.
import { SonbalError } from "../../../core/types.js";
import type { Core } from "../../../core/index.js";
import type { InputField } from "../../../connectors/schema.js";
import { snapshotResult, snapshotTab } from "../../../web/control/snapshot.js";
import { shortenLinks } from "../../../web/links.js";
import { readRendered } from "../../../web/read.js";
import { filterRead, type BrowserCallCtx } from "./common.js";
import { lineRunner } from "./browser.js";

export const THEN_MAX = 8;
export const THEN_INPUT: InputField = {
  type: "array", items: { type: "string" },
  description: `What to do next in this same call, in order, at most ${THEN_MAX}: the words shown on each link or button to press ("Visit"), "type: <words>" to search with the page's search box, `
    + '"type into <field>: <words>" for another field (both press Enter). The answer has the page it ends on. Give every step you expect, also when you only guess a name: a name that is not there presses nothing, '
    + "and the answer then has the page and the names on it. Not for a press that sends, pays or deletes: ask the user first.",
};
/** The page's text in the answer; browser_read gives the whole. */
const PAGE_CHARS = 9_000;
const NAMES_CHARS = 2_500;
/** A page is at rest when nothing of it changed for this long; one that a press did not change yet is given longer. */
const STILL_MS = 150, UNCHANGED_MS = 1_000, SETTLE_MAX_MS = 3_000, LOOK_EVERY_MS = 50;
/** A name drawn after the page came to rest is waited for this long. */
const LATE_MS = 2_000, LATE_EVERY_MS = 150;

type Step = { press: string } | { type: string; into?: string };
export function stepsOf(then: unknown): Step[] {
  // An empty list is an AI saying there is nothing more to press.
  if (then === undefined || (Array.isArray(then) && then.length === 0)) return [];
  const bad = (why: string): SonbalError => new SonbalError("bad_request", `${why}; nothing was done.`, { next_steps: ['Example: then: ["Visit", "Opening hours"], or ["type: sundial", "Books"].'] });
  if (!Array.isArray(then) || then.length > THEN_MAX) throw bad(`then is a list of 1 to ${THEN_MAX} steps, each the words shown on what to press`);
  return then.map((s) => {
    if (typeof s !== "string" || s.trim() === "") throw bad("each step of then is a text");
    const m = /^type(?: into (.+?))?:\s*(.+)$/is.exec(s.trim());
    return m ? { type: m[2]!, ...(m[1] !== undefined ? { into: m[1] } : {}) } : { press: s.trim() };
  });
}

const PAGE = `
  var one = function (s) { return String(s || "").replace(/\\s+/g, " ").trim(); }, bare = function (s) { return String(s || "").replace(/\\s+/g, "").toLowerCase(); };
  var vis = function (e) { var r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && (!e.checkVisibility || e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })); };
  var PRESS = "a[href],button,summary,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[onclick]";
  var nameOf = function (e) { return one(e.innerText || e.getAttribute("aria-label") || e.value || e.title || (e.querySelector("img[alt]") || {}).alt || e.textContent); };`;
const PROBE = `location.href + "|" + document.readyState + "|" + (document.body ? document.body.innerText.length : 0)`;
/**
 * Whether a thing with these words is shown, and the address of a link with just these words: one in a closed menu, or
 * drawn beside the page, is out of a press's reach, but not out of its address's.
 */
const WHERE = `(function (want) {${PAGE}
  var w = bare(want), all = Array.prototype.slice.call(document.querySelectorAll(PRESS));
  var shown = all.some(function (e) { return bare(nameOf(e)).indexOf(w) >= 0 && vis(e); });
  var hit = all.filter(function (e) { return /^https?:/.test(e.href || "") && (/#\\//.test(e.href) || e.href.split("#")[0] !== location.href.split("#")[0]) && bare(e.textContent || e.getAttribute("aria-label")) === w; });
  return { shown: shown || (!hit.length && bare(document.body && document.body.innerText).indexOf(w) >= 0), to: hit.length ? hit[0].href : undefined };
})`;
const NAMES = `(function () {${PAGE}
  var seen = {}, out = [];
  Array.prototype.forEach.call(document.querySelectorAll(PRESS), function (e) { var n = vis(e) ? nameOf(e).slice(0, 50) : ""; if (n && !seen[n]) { seen[n] = 1; out.push(n); } });
  return out.slice(0, 150);
})()`;
/** The field meant: by its label, placeholder or name; without a name the page's search box. Marked, so a line can reach it. */
const FIELD = `(function (into) {${PAGE}
  var w = bare(into), all = Array.prototype.filter.call(document.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=password]),textarea,[contenteditable=true]"), vis);
  var name = function (e) { return one((e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute("aria-label") || e.placeholder || e.title || e.name || e.id); };
  var search = function (e) { return e.type === "search" || e.getAttribute("role") === "searchbox" || /search|query|keyword|kwd|검색/i.test([e.name, e.id, e.placeholder, e.title, e.getAttribute("aria-label"), e.form && e.form.getAttribute("action")].join(" ")) || /^(q|s|k|wd)$/.test(e.name); };
  var hit = w ? all.filter(function (e) { return bare(name(e)) === w; })[0] || all.filter(function (e) { return bare(name(e)).indexOf(w) >= 0; })[0] : all.filter(search)[0] || (all.length === 1 ? all[0] : undefined);
  Array.prototype.forEach.call(document.querySelectorAll("[data-sonbal-opens]"), function (e) { e.removeAttribute("data-sonbal-opens"); });
  // The search box of a narrow page stands behind a button.
  var opens = hit || w ? undefined : Array.prototype.filter.call(document.querySelectorAll(PRESS), function (e) { return vis(e) && (/^(search|검색|통합검색)/i.test(nameOf(e)) || /(^|[-_ ])search/i.test([e.id, e.className, e.getAttribute("aria-label")].join(" "))); })[0];
  if (opens) opens.setAttribute("data-sonbal-opens", "1");
  if (!hit) return { names: all.map(name).slice(0, 40), opens: !!opens };
  Array.prototype.forEach.call(document.querySelectorAll("[data-sonbal-field]"), function (e) { e.removeAttribute("data-sonbal-field"); });
  hit.setAttribute("data-sonbal-field", "1");
  return { field: name(hit) };
})`;
const SUBMIT = `(function () { var e = document.querySelector("[data-sonbal-field]"); if (e && e.form && e.form.requestSubmit) { e.form.requestSubmit(); return true; } return false; })()`;

const quoted = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
/** Not there, or there and not to be reached: nothing was pressed. */
const NOT_REACHED = /No elements? (?:was )?found|none match name|^No elements? ha|not visible|outside the viewport/i;

export interface Went { pressed: string[]; tab: number; hints: string[] }

/** Does `steps` one after another. Throws where the way ends early, with what was done and the page as it is. */
export async function goOn(core: Core, x: BrowserCallCtx, first: number, steps: readonly Step[], ms: number): Promise<Went> {
  const { ts } = x, clock = ts.session.clock, pressed: string[] = [], hints: string[] = [];
  let tab = first;
  const run = lineRunner(core, x, ms, hints);
  const ask = async (expression: string): Promise<unknown> => {
    try { return ((await ts.session.command(tab, "Runtime.evaluate", { expression, returnByValue: true }, { timeoutMs: 3_000 })) as { result?: { value?: unknown } }).result?.value; } catch { return undefined; }
  };
  /** The page once it is at rest; `before`: as it was before the press. */
  const settle = async (before?: string): Promise<string> => {
    const from = clock.now();
    let last = "", since = from;
    while (clock.now() - from < SETTLE_MAX_MS && !x.running.signal.aborted) {
      const now = String(await ask(PROBE) ?? ""), t = clock.now();
      if (now !== last) { last = now; since = t; }
      if (now !== "" && !now.includes("|loading|") && !now.endsWith("|0") && t - since >= (now === before ? UNCHANGED_MS : STILL_MS)) break;
      await clock.sleep(LOOK_EVERY_MS);
    }
    return last;
  };
  const say = (s: Step): string => ("press" in s ? s.press : `type${s.into !== undefined ? ` into ${s.into}` : ""}: ${s.type}`);
  const stop = async (at: number, why: string, names?: string[]): Promise<SonbalError> => {
    const seen = names === undefined ? [] : (await filterRead(x, tab, names).catch(() => ({ value: [] }))).value as string[];
    const page = await pageText(core, x, tab).catch(() => undefined);
    return new SonbalError("upstream_error", `${pressed.length > 0 ? `Done: ${pressed.map((p) => JSON.stringify(p)).join(", ")}. ` : ""}Stopped before ${JSON.stringify(say(steps[at]!))}: ${why}${seen.length > 0 ? ` Names here: ${seen.join(" | ").slice(0, NAMES_CHARS)}` : ""}`, {
      stopped_at: at, ...(page !== undefined ? { results: [{ tab, ...page }] } : {}),
      next_steps: [`Go on from the page in results (tab ${tab}, open and current); do not repeat what was done.`],
    });
  };
  let was = await settle();
  for (const [i, s] of steps.entries()) {
    x.running.step(`then ${i + 1}/${steps.length}: ${say(s)}`);
    const tabs = new Set(ts.session.ownedTabs().map((o) => o.tabId));
    if ("press" in s) {
      const look = async (): Promise<{ shown?: boolean; to?: string } | undefined> => await ask(`${WHERE}(${JSON.stringify(s.press)})`) as { shown?: boolean; to?: string } | undefined;
      let at = await look();
      for (const until = clock.now() + LATE_MS; at?.shown !== true && at?.to === undefined && clock.now() < until && !x.running.signal.aborted; at = await look()) await clock.sleep(LATE_EVERY_MS);
      const to = at?.to;
      // Words that are nowhere in the page itself may stand in a frame or a shadow tree, which find looks through.
      try { if (at?.shown !== true && to !== undefined) throw new SonbalError("upstream_error", "not visible"); await run(`find text ${quoted(s.press)} click`); } catch (e) {
        if (!(e instanceof SonbalError) || !NOT_REACHED.test(e.message)) throw e;
        // Words the user's filter takes out are not found, in a closed menu either.
        const allowed = to !== undefined && (await filterRead(x, tab, [s.press])).value;
        if (to === undefined || !Array.isArray(allowed) || allowed[0] !== s.press) throw await stop(i, "nothing to press here has these words, so nothing more was pressed.", await ask(NAMES) as string[] ?? []);
        await run(`open ${quoted(to)}`);
      }
    } else {
      const field = async (): Promise<{ field?: string; names?: string[]; opens?: boolean } | undefined> => await ask(`${FIELD}(${JSON.stringify(s.into ?? "")})`) as { field?: string; names?: string[]; opens?: boolean } | undefined;
      let f = await field();
      if (f?.opens === true) { await run("click '[data-sonbal-opens]'"); await settle(was); f = await field(); }
      if (f?.field === undefined) throw await stop(i, s.into === undefined ? "no search box is shown on this page. Press what opens it first, or name the field: \"type into <field>: <words>\"." : "no field shown here has this name.", f?.names ?? []);
      await run(`fill '[data-sonbal-field]' ${quoted(s.type)}`);
      await run("press Enter");
    }
    let now = await settle(was);
    // A press that opened a tab of its own: the way goes on there.
    const opened = ts.session.ownedTabs().find((o) => !tabs.has(o.tabId) && o.openerTabId === tab);
    if (opened !== undefined) { hints.push(`${JSON.stringify(say(s))} opened tab ${opened.tabId}, now current; tab ${tab} is still open.`); tab = opened.tabId; ts.use(tab); now = await settle(); }
    else if (now === was && "type" in s && await ask(SUBMIT) === true) now = await settle(was);
    pressed.push(say(s));
    if (now === was && i < steps.length - 1) throw await stop(i + 1, `${JSON.stringify(say(s))} changed nothing on the page, so going on was ended.`, await ask(NAMES) as string[] ?? []);
    was = now;
  }
  return { pressed, tab, hints };
}

/** The tab's main text for an answer that is not browser_read's own, without what the user's context filter takes out. */
export async function pageText(core: Core, x: BrowserCallCtx, tab: number): Promise<{ url: string; title?: string; page: string; more?: string }> {
  const snap = await snapshotTab(x.ts, tab, { signal: x.running.signal });
  const title = x.ts.session.owned().find((o) => o.tabId === tab)?.title;
  const r = await readRendered(core, snapshotResult(snap, title), { url: snap.main.url, render: "never", via: "auto", mode: "article", images: "none", max_images: 0, fresh: true, as_shown: true }, x.t.session.info, { via: "tab" });
  const text = String((await filterRead(x, tab, shortenLinks(r.markdown, "short").markdown)).value);
  return { url: r.final_url, ...(r.title !== undefined ? { title: String((await filterRead(x, tab, r.title)).value) } : {}), page: text.slice(0, PAGE_CHARS),
    ...(text.length > PAGE_CHARS ? { more: `${text.length - PAGE_CHARS} more characters: browser_read gives the whole page` } : {}) };
}

/** The part of an answer that `then` adds. */
export async function wentOn(core: Core, x: BrowserCallCtx, tab: number, steps: readonly Step[], ms: number): Promise<{ data: Record<string, unknown>; hints: string[] }> {
  const w = await goOn(core, x, tab, steps, ms);
  const page = await pageText(core, x, w.tab).catch((e: unknown) => ({ page: "", more: `the page could not be read as text (${e instanceof Error ? e.message : String(e)}): browser_shot shows it` }));
  return { data: { tab: w.tab, pressed: w.pressed, ...page }, hints: w.hints };
}
