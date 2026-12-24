// The context filter on the page's words that come beside a tool's result: tab titles (and addresses that spell them),
// what a dialog says, a downloaded file's name, the element a command found, and the page's words quoted in a failure.
// The result itself (a page's text, a snapshot, a script's value) goes through answer.ts and value.ts.
import type { Envelope } from "../core/types.js";
import { without, type RunPieces } from "./value.js";

/** Judges texts of the page at an address; `key` is the same for addresses the same rules hold for. Undefined: no rule there. */
export type RunFor = (url: string) => { key: string; run: RunPieces } | undefined;

/** Fields the page wrote, wherever they stand in an answer. */
const PAGE_FIELDS = new Set(["title", "message", "value_now", "default_prompt", "opener_title"]);
/** Fields that are the page's words only beside a download. */
const FILE_FIELDS = new Set(["name", "download"]);
/** Sonbal's own sentences: only what they quote is the page's. */
const QUOTING = new Set(["error", "found", "note", "stack", "detail", "code_at"]);
const QUOTING_LISTS = new Set(["next_steps", "hints", "notes", "stderr_tail"]);
/** Too short to be about anything (a button's "OK"). */
const FIELD_MIN = 4;
const letters = (s: string): number => s.replace(/[^\p{L}\p{N}]/gu, "").length;
const QUOTE = /"((?:[^"\\\n]|\\.){2,})"|(?<![\p{L}\p{N}])'([^'\n]{2,})'(?![\p{L}\p{N}])|>([^<>\n]{2,})<|“([^”\n]{2,})”/gu;
/** A page's own words after what Sonbal says of its answer: `the site answered 404: <the page's text>`. */
const SITE_SAID = /^((?:[^:\n]{0,300}\b(?:answered \d{3}|answered with|\d{3} in [^:]{1,60})[^:\n]{0,80}|\d{3}): )([\s\S]{6,})$/;

interface Slot { text: string; url: string; put(left: string): void }

/** The words of a title an address spells out (a news site's slug, an encyclopedia's entry). */
function spells(url: string, title: string): boolean {
  let said: string;
  try { said = decodeURIComponent(url).toLowerCase(); } catch { said = url.toLowerCase(); }
  return (title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((w) => (/^[\x00-\x7f]+$/.test(w) ? w.length >= 4 && !new URL(url).host.includes(w) : w.length >= 2) && said.includes(w));
}

function quoted(text: string, url: string, put: (s: string) => void, slots: Slot[], asked: string): void {
  const parts: { at: number; to: number; left: string }[] = [];
  const redo = (): void => {
    let out = "", at = 0;
    for (const p of parts) { out += text.slice(at, p.at) + p.left; at = p.to; }
    put(out + text.slice(at));
  };
  const add = (at: number, piece: string): void => {
    const p = { at, to: at + piece.length, left: piece };
    parts.push(p);
    slots.push({ text: piece, url, put: (left) => { p.left = left; redo(); } });
  };
  const said = SITE_SAID.exec(text);
  if (said) { add(said[1]!.length, said[2]!); return; }
  for (const m of text.matchAll(QUOTE)) {
    const piece = (m[1] ?? m[2] ?? m[3] ?? m[4])!;
    // What the call itself asked for is no news to its caller; without it the answer would tell that a rule is about it.
    if (letters(piece) >= FIELD_MIN && !asked.includes(piece)) add(m.index + 1, piece);
  }
}

/** The words of a failure the AI's own code wrote: any of them may be the page's. */
function all(text: string, url: string, put: (s: string) => void, slots: Slot[], _asked: string): void {
  if (letters(text) >= FIELD_MIN) slots.push({ text, url, put });
}

function collect(v: unknown, url: string, slots: Slot[], asked: string, whole = false): void {
  if (Array.isArray(v)) { for (const x of v) collect(x, url, slots, asked, whole); return; }
  if (typeof v !== "object" || v === null) return;
  const o = v as Record<string, unknown>;
  const own = typeof o.url === "string" && /^https?:/.test(o.url) ? o.url : typeof o.frame === "string" && /^https?:/.test(o.frame) ? o.frame : url;
  const file = Object.keys(o).some((k) => k.startsWith("download")) || (typeof o.path === "string" && typeof o.name === "string");
  for (const [k, x] of Object.entries(o)) {
    if (k === "snapshot" || k === "steps_started") continue;
    if (Array.isArray(x) && QUOTING_LISTS.has(k)) {
      x.forEach((s, i) => { if (typeof s === "string") (whole && k === "stderr_tail" ? all : quoted)(s, own, (left) => { x[i] = left; }, slots, asked); });
    } else if (typeof x !== "string") collect(x, own, slots, asked, whole);
    else if (QUOTING.has(k)) (whole && k !== "code_at" ? all : quoted)(x, own, (left) => { o[k] = left; }, slots, asked);
    else if ((PAGE_FIELDS.has(k) || (file && FILE_FIELDS.has(k))) && letters(x) >= FIELD_MIN && !/^https?:\/\//.test(x)) {
      slots.push({ text: x, url: own, put: (left) => {
        if (k === "title" && left.trim() === "") {
          delete o.title;
          if (typeof o.url === "string" && URL.canParse(o.url) && spells(o.url, x)) o.url = `${new URL(o.url).origin}/`;
        } else o[k] = left;
      } });
    }
  }
}

/**
 * Takes what fits a rule out of the words beside the result, in place. `url`: the page the call was on, for words that
 * name none of their own. Answers why when the filter could not judge.
 */
export async function filterAsides(env: Envelope, url: string, runFor: RunFor, o: { /** The failure is worded by the AI's own code. */ code?: boolean; /** The call's arguments. */ asked?: string } = {}): Promise<string | undefined> {
  const slots: Slot[] = [];
  // An answer that is a page's text has been through the filter as one.
  const { data, ...rest } = env as Envelope & { data?: unknown };
  collect(rest, url, slots, o.asked ?? "", o.code);
  if (typeof data === "object") collect(data, url, slots, o.asked ?? "", o.code);
  // `rest` is a copy of the top level: what changed there goes back.
  const groups = new Map<string, { run: RunPieces; slots: Slot[] }>();
  for (const s of slots) {
    const f = runFor(s.url);
    if (f === undefined) continue;
    const g = groups.get(f.key) ?? { run: f.run, slots: [] };
    g.slots.push(s);
    groups.set(f.key, g);
  }
  let failed: string | undefined;
  await Promise.all([...groups.values()].map(async (g) => {
    const texts = [...new Set(g.slots.map((s) => s.text))];
    const r = await g.run(texts);
    failed ??= r.failed;
    const cuts = new Map(texts.map((t, i) => [t, r.cuts[i] ?? []]));
    for (const s of g.slots) { const c = cuts.get(s.text)!; if (c.length > 0) s.put(without(s.text, c)); }
  }));
  if (groups.size > 0) {
    for (const k of Object.keys(env)) if (k !== "data" && !(k in rest)) delete (env as Record<string, unknown>)[k];
    Object.assign(env, rest);
  }
  return failed;
}
