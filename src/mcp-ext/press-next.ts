// Going on by the words on the screen (design 2026-12-26-press-next): a press or an app opened with `then: ["Display",
// "Screen timeout"]` presses those things one after another in the same call. Each name is looked for on the screen as it
// is at that moment, so no place, layout or app is known here: a phone held either way, a folded one and one with two
// panes are the same to it. A name that is not there, or stands twice, is never guessed: nothing more is pressed, and the
// answer has the screen and what to do.
import type { ConnectorDef } from "../connectors/schema.js";
import { wildcard } from "../core/effects.js";
import type { Rect } from "../web/image-fit.js";
import { parseScreen, type Row, type Screen } from "../filter/phone.js";

/** The option's name in a tool's arguments. */
export const THEN = "then";
export const THEN_MAX = 8;
export const THEN_SCHEMA = {
  type: "array", items: { type: "string" }, maxItems: THEN_MAX,
  description: "What to press next, in order, by the words shown on each thing, all in this same call: [\"Display\", \"Screen timeout\"]. Write them in the language the phone shows, not in English when it is another: on a Korean phone [\"디스플레이\", \"화면 자동 꺼짐\"]. "
    + "Each is waited for and scrolled to. Give every step you expect, also when you only guess a name: a name that is not there presses nothing, and the answer then has the screen and the names on it. "
    + "Not for a press that sends, pays or deletes: ask the user first.",
} as const;
export const THEN_NOTE = "With then: [\"...\", \"...\"] it goes straight on to the place you need, pressing one thing after another by its words, in this one call.";

/** A name nearly the same as the one asked for is shown to the caller, not pressed (0 to 1, shared pairs of letters). */
const NEAR = 0.6;
/** A name found nowhere ends the search after this. A real phone takes 0.5 to 1.1 s for one look, a whole list a few scrolls. */
export const SEARCH_MS = 8_000;
const SCROLLS_MAX = 16;
/** A scroll has run out after this; a look before it could be of a list still moving, and the next scroll would then pass over rows. */
const SCROLLED_MS = 350;
/** The thing got a new id between the look and the press: nothing was pressed, so it is looked for again, this often. */
const GONE = /not found/i, AGAIN = 2;
/** The screen has come to rest: the same words at the same places for this long after a change (measured: 200 ms gave unfinished screens). */
export const STILL_MS = 500;
const UNCHANGED_MS = 800, THIN_MS = 900, STILL_MAX_MS = 2_500, LOOK_EVERY_MS = 100;

/** The server's own tools that going on uses, when `tool` takes `then`; undefined when it does not, or the server lacks them. */
export function pressNextTools(def: ConnectorDef, tools: readonly { name: string }[], tool: string): { look: string; press: string; tap?: string; scroll?: string } | undefined {
  const d = def.press_next;
  if (d === undefined || def.screen_after === undefined || !d.on.some((p) => wildcard(p).test(tool))) return undefined;
  const find = (p: string | undefined): string | undefined => (p === undefined ? undefined : tools.find((t) => wildcard(p).test(t.name) && !(def.exclude ?? []).some((x) => wildcard(x).test(t.name)))?.name);
  const look = find(def.screen_after.look), press = find(d.press), tap = find(d.tap), scroll = find(d.scroll);
  return look === undefined || press === undefined ? undefined : { look, press, ...(tap !== undefined ? { tap } : {}), ...(scroll !== undefined ? { scroll } : {}) };
}

export interface Thing { row: Row; press: Row; pkg: string }

const norm = (s: string): string => s.normalize("NFC").replace(/[\s\u200b]+/g, " ").trim().toLowerCase();
const inside = (a: Rect, b: Rect): boolean => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
const area = (r: Rect): number => (r.right - r.left) * (r.bottom - r.top);
const key = (r: Rect): string => `${r.left},${r.top},${r.right},${r.bottom}`;
const has = (r: Row, flag: string): boolean => new RegExp(`\\b${flag}\\b`).test(r.flags);
const words = (r: Row): string => r.text || r.desc;
export const label = (r: Row): string => words(r).replace(/\s+/g, " ").slice(0, 60);

const BARS = /^com\.android\.systemui$|inputmethod/, NOT_APP = /^(?:SYSTEM|UNKNOWN|INPUT_METHOD|ACCESSIBILITY_OVERLAY)/;
/** The rows of the app in front: not the system's bars, a keyboard or the home screen behind it. */
export function rowsOf(s: Screen): { row: Row; pkg: string }[] {
  return s.windows.filter((w) => !BARS.test(w.pkg) && !NOT_APP.test(w.type ?? "")).flatMap((w) => w.rows.map((row) => ({ row, pkg: w.pkg })));
}

/** The smallest clickable thing around the node `id` that was drawn before it: the row or button these words stand in. */
export function holderOf(s: Screen, id: string): Row | undefined {
  const all = rowsOf(s), at = all.findIndex((x) => x.row.id === id), it = all[at];
  if (it?.row.bounds === undefined) return undefined;
  return all.slice(0, at).filter((b) => b.pkg === it.pkg && has(b.row, "clk") && b.row.bounds !== undefined && inside(it.row.bounds!, b.row.bounds)).sort((a, b) => area(a.row.bounds!) - area(b.row.bounds!))[0]?.row;
}

/** The things named `name`: the same words first, then words that begin with it, then words that hold it. */
export function named(s: Screen, name: string): Thing[] {
  const q = norm(name);
  if (q === "") return [];
  const all = rowsOf(s).filter((x) => has(x.row, "on") && x.row.bounds !== undefined), buttons = all.filter((x) => has(x.row, "clk"));
  // What is pressed is the smallest clickable thing around the words: the row of a list, the words of a button. It is listed
  // before them; a button listed after them that lies on the same place floats over them (a search button over a list).
  const place = new Map(all.map((x, i) => [x.row, i]));
  const around = (x: { row: Row; pkg: string }): Row | undefined => buttons.filter((b) => b.pkg === x.pkg && place.get(b.row)! <= place.get(x.row)! && inside(x.row.bounds!, b.row.bounds!)).sort((a, b) => area(a.row.bounds!) - area(b.row.bounds!))[0]?.row;
  for (const fits of [(t: string) => t === q, (t: string) => t.startsWith(q), (t: string) => t.includes(q)]) {
    const hits = all.filter((x) => fits(norm(x.row.text)) || fits(norm(x.row.desc))).map((x) => ({ ...x, press: around(x) }));
    if (hits.length === 0) continue;
    // A heading that says the same as the row under it is not a second place.
    const pressable = hits.filter((h) => h.press !== undefined), use = pressable.length > 0 ? pressable : hits;
    return [...new Map(use.map((h) => { const press = h.press ?? h.row; return [key(press.bounds!), { row: h.row, press, pkg: h.pkg }]; })).values()];
  }
  return [];
}

/** Every part of the screen that scrolls by itself (a wide screen has two), without the frames around them. */
export function regions(s: Screen): Row[] {
  const r = rowsOf(s).map((x) => x.row).filter((x) => has(x, "scr") && has(x, "on") && x.bounds !== undefined && x.bounds.bottom - x.bounds.top > s.height / 10);
  // A frame and its list can fill the same place (a title that folded away): the later of the two is the list inside.
  return r.filter((x, i) => !r.some((y, j) => y !== x && inside(y.bounds!, x.bounds!) && (key(y.bounds!) === key(x.bounds!) ? j > i : area(y.bounds!) > 0.5 * area(x.bounds!))));
}

/**
 * Whether `name`, or one nearly the same, stands beside the list that `pressed` is in. On a wide screen a list has what it
 * opens next to it: a place that was open already changes nothing when it is pressed, and what it holds is there.
 */
function besideList(s: Screen, pressed: Rect, name: string): boolean {
  const list = regions(s).find((r) => inside(pressed, r.bounds!)), hits = named(s, name).map((x) => x.row), near = hits.length === 0 ? nearest(s, name) : undefined;
  const found = near === undefined ? hits : [near];
  return list !== undefined && found.length > 0 && found.every((r) => r.bounds !== undefined && (r.bounds.left >= list.bounds!.right || r.bounds.right <= list.bounds!.left));
}

const signature = (s: Screen, within?: Rect): string => rowsOf(s).filter((x) => within === undefined || (x.row.bounds !== undefined && inside(x.row.bounds, within))).map((x) => words(x.row) + (x.row.bounds ? key(x.row.bounds) : "")).join("|");

const pairs = (t: string): Map<string, number> => {
  const x = [...t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")], g = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) { const p = x[i]! + x[i + 1]!; g.set(p, (g.get(p) ?? 0) + 1); }
  return g;
};
export function likeness(a: string, b: string): number {
  const x = pairs(a), y = pairs(b);
  let shared = 0, all = 0;
  for (const [k, v] of x) { shared += Math.min(v, y.get(k) ?? 0); all += v; }
  for (const v of y.values()) all += v;
  return all === 0 ? 0 : (2 * shared) / all;
}
function nearest(s: Screen, name: string): Row | undefined {
  return rowsOf(s).filter((x) => has(x.row, "on") && words(x.row) !== "").map((x) => ({ row: x.row, like: likeness(label(x.row), name) })).filter((x) => x.like >= NEAR).sort((a, b) => b.like - a.like)[0]?.row;
}

/** What going on needs of the phone. `press` and `scroll` answer why they did not happen, or nothing. */
export interface Hands {
  /** The screen as the phone gives it: only compared with itself, never shown. */
  look(): Promise<string>;
  /** That screen as the caller may see it (the user's filter): names are looked for in this one. */
  shown(text: string): Promise<string>;
  press(node: Row): Promise<string | undefined>;
  scroll(node: Row, direction: "down" | "up"): Promise<string | undefined>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Told before each step ("pressing Display (1 of 2)"). */
  step?(what: string): void;
  stopped?(): boolean;
}
export interface Went { done: string[]; screen: string; stopped_at?: string; why?: string }

/** The screen once it is at rest after a press; on the way to `next`, as soon as that stands still where it is. */
async function settled(h: Hands, before: Screen | undefined, next: string | undefined): Promise<string> {
  const from = h.now(), old = before ? signature(before) : "", count = before ? rowsOf(before).length : 0;
  let text = "", last: string | undefined, since = from, at = "";
  while (h.now() - from < STILL_MAX_MS && h.stopped?.() !== true) {
    const t = h.now();
    text = await h.look();
    const s = parseScreen(text), sig = signature(s), n = rowsOf(s).length;
    if (sig !== last) { last = sig; since = t; }
    const need = sig === old || n === 0 ? UNCHANGED_MS : n < count / 2 ? THIN_MS : STILL_MS;
    if (next !== undefined && sig !== old) {
      const hit = named(s, next);
      if (hit.length === 1) { const k = key(hit[0]!.press.bounds!); if (k === at) return text; at = k; } else at = "";
    }
    if (h.now() - since >= need) return text;
    await h.sleep(Math.max(10, LOOK_EVERY_MS - (h.now() - t)));
  }
  return text;
}

/** The screen after a scroll of the search: taken at once when it moved on and `name` is not on it, at rest when it is or when nothing moved. */
async function scrolledOn(h: Hands, before: Screen, name: string): Promise<string> {
  const from = h.now(), old = signature(before);
  let text = "", last: string | undefined;
  await h.sleep(SCROLLED_MS);
  while (h.now() - from < STILL_MAX_MS && h.stopped?.() !== true) {
    text = await h.look();
    const s = parseScreen(text), sig = signature(s);
    if (sig === last || (sig !== old && rowsOf(s).length > 0 && named(s, name).length === 0 && nearest(s, name) === undefined)) return text;
    last = sig;
    await h.sleep(LOOK_EVERY_MS);
  }
  return text;
}

/** Presses `names` one after another, from the screen as it is now or (`opened`) as it becomes after the press before. */
export async function goOn(h: Hands, names: readonly string[], opened?: string): Promise<Went> {
  const done: string[] = [];
  let was = opened === undefined ? undefined : parseScreen(opened);
  let raw = await settled(h, opened === undefined ? undefined : parseScreen(opened), names[0]);
  let text = await h.shown(raw), now = parseScreen(text);
  const stop = (name: string, why: string): Went => ({ done, screen: text, stopped_at: name, why });
  const apps = (): Set<string> => new Set(rowsOf(now).filter((x) => has(x.row, "clk")).map((x) => x.pkg));
  for (const [i, name] of names.entries()) {
    h.step?.(`pressing ${name} (${i + 1} of ${names.length})`);
    const seen = new Set<string>();
    const there = apps(), passed: string[] = [];
    /** What the user's filter leaves of the screens passed over, asked for together and only when the search ends: it may ask a model about each. */
    const tell = async (): Promise<void> => { const all = [...new Set(passed.filter((x) => x !== raw)), raw], had = await Promise.all(all.map((x) => h.shown(x))); for (const x of had) look(x); };
    const look = (t: string): Thing[] => { text = t; now = parseScreen(t); for (const x of rowsOf(now)) if (has(x.row, "on") && label(x.row) !== "") seen.add(label(x.row)); return named(now, name); };
    let hits = look(text), near = hits.length === 0 ? nearest(now, name) : undefined;
    const until = h.now() + SEARCH_MS;
    // What the last press opened is searched first: its part of the screen changed. Then the one that stands first: beside each other, the list of places is before what it opens.
    const old = new Set(was === undefined ? [] : rowsOf(was).map((x) => words(x.row)));
    const fresh = (r: Row): boolean => { const all = rowsOf(now).filter((x) => x.row.bounds !== undefined && inside(x.row.bounds, r.bounds!) && words(x.row) !== "").map((x) => words(x.row)); return all.filter((t) => !old.has(t)).length > all.length / 2; };
    const changed = was === undefined ? [] : regions(now).filter(fresh).map((r) => key(r.bounds!));
    const order = (r: Row): number => (changed.includes(key(r.bounds!)) ? 0 : 1);
    for (const direction of ["down", "up"] as const) {
      const ended = new Set<string>();
      for (let n = 0; hits.length === 0 && near === undefined && n < SCROLLS_MAX && h.now() < until && h.stopped?.() !== true; n++) {
        const part = regions(now).filter((r) => !ended.has(key(r.bounds!))).sort((a, b) => order(a) - order(b) || a.bounds!.left - b.bounds!.left || a.bounds!.top - b.bounds!.top)[0];
        if (part === undefined) break;
        const before = now, failed = await h.scroll(part, direction);
        if (failed === undefined) {
          raw = await scrolledOn(h, parseScreen(raw), name); now = parseScreen(raw);
          // A name that is not on the screen as it is cannot be on what the filter leaves of it.
          if (named(now, name).length > 0 || nearest(now, name) !== undefined) hits = look(await h.shown(raw)); else passed.push(raw);
        }
        const front = apps();
        if (there.size > 0 && front.size > 0 && ![...front].some((x) => there.has(x))) { await tell(); return stop(name, "Another app came to the front while this was looked for, so nothing more was pressed."); }
        if (failed !== undefined || signature(now, part.bounds) === signature(before, part.bounds)) ended.add(key(part.bounds!));
        if (hits.length === 0) near = nearest(now, name);
      }
    }
    if (hits.length === 0) { await tell(); near = nearest(now, name); }
    if (h.stopped?.() === true) return stop(name, "The call was stopped.");
    if (hits.length === 0 && near !== undefined) {
      const rest = names.slice(i + 1);
      return stop(name, `Nothing here is named "${name}", so it was not pressed. The nearest name on the screen is "${label(near)}" (${near.id}): if that is meant, press it by its node_id${rest.length > 0 ? ` with ${THEN}: ${JSON.stringify(rest)}` : ""}.`);
    }
    if (hits.length === 0) return stop(name, `Nothing here is named "${name}", so nothing more was pressed. Names seen here, scrolled through: ${[...seen].join(" | ").slice(0, 3_000)}`);
    if (hits.length > 1) return stop(name, `"${name}" stands ${hits.length} times on this screen, so none was pressed. Press the right one by its node_id: ${hits.slice(0, 10).map((x) => `${x.press.id} (${label(x.row)}, at ${x.press.bounds!.left},${x.press.bounds!.top})`).join("; ")}`);
    let hit = hits[0]!, failed = await h.press(hit.press);
    for (let n = 0; n < AGAIN && failed !== undefined && GONE.test(failed) && h.stopped?.() !== true; n++) {
      raw = await h.look(); hits = look(await h.shown(raw));
      if (hits.length !== 1) break;
      hit = hits[0]!; failed = await h.press(hit.press);
    }
    const before = now;
    if (failed !== undefined) return stop(name, `"${label(hit.row)}" could not be pressed: ${failed}`);
    done.push(label(hit.row));
    const earlier = parseScreen(raw);
    raw = await settled(h, earlier, names[i + 1]);
    text = await h.shown(raw); was = before; now = parseScreen(text);
    // The next name may stand on this same screen for another reason: a press that did nothing ends the way.
    if (names[i + 1] !== undefined && signature(parseScreen(raw)) === signature(earlier) && !besideList(now, hit.press.bounds!, names[i + 1]!)) return stop(names[i + 1]!, `Pressing "${label(hit.row)}" changed nothing on the screen, so going on was ended.`);
  }
  return { done, screen: text };
}
