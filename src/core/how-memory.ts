// How to work the browser and the phone better (design 2026-12-26-how-memory): one short Markdown file for each,
// `<home>/memory/browser.md` and `phone.md`. Two kinds of lines: what the user asked for, in their words, and slips that
// came back in another conversation, with what to do instead. Nothing of one site or app is kept: no address, no menu, no
// words of a page. The code writes the slips (an AI asked to write did so in none of four long tasks); the user may change
// or delete any line, and a line they deleted is not written again.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./durable.js";
import { errorText } from "./util.js";

export const ABOUT = ["browser", "phone"] as const;
export type About = (typeof ABOUT)[number];

/** A slip seen so far. It is a line of the file from its second conversation on. */
interface Slip { text: string; seen: number; last: string; /** It stands in the file. */ shown?: true; /** The user took its line out. */ off?: true }

export const WISHES_MAX = 15;
const WISH_CHARS = 300;
/** Told of the slips, the ones seen most first. */
const TOLD_MAX = 6;
const SLIPS_MAX = 200;
/** Conversations a slip must turn up in before it is a line. */
const TWICE = 2;
/** A slip nobody made for this long is let go. */
const STALE_DAYS = 60;
const DAY = 86_400_000;

const TITLE: Record<About, string> = { browser: "Browser memory", phone: "Phone memory" };
const WISHES = "What the user asked for", LEARNED = "Slips that came back";
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const oneLine = (s: string): string => s.replace(/[\s\u0000-\u001f]+/g, " ").trim();
const lineOf = (s: Slip): string => `${s.text} (seen ${s.seen}, last ${s.last})`;
const bare = (line: string): string => line.replace(/ \(seen \d+, last \d{4}-\d{2}-\d{2}\)$/, "");

export function parseHow(text: string): { wishes: string[]; learned: string[] } {
  const out = { wishes: [] as string[], learned: [] as string[] };
  let at = out.wishes;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## ")) { at = line.slice(3).trim() === LEARNED ? out.learned : out.wishes; continue; }
    const l = line.startsWith("- ") ? oneLine(line.slice(2)) : "";
    // A line of the address book this file held for a day ("label :: address") is not about how to work.
    if (l !== "" && !l.includes(" :: ")) at.push(l);
  }
  return out;
}

export class HowMemory {
  private wishes: string[] = [];
  /** Lines under the slips' heading that the user wrote or changed. */
  private own: string[] = [];
  private slips = new Map<string, Slip>();
  private readAt = -1;

  constructor(private readonly dir: string, private readonly name: About, private readonly o: { on: () => boolean; now: () => number; warn: (m: string) => void }) {}

  on(): boolean { return this.o.on(); }
  get file(): string { return join(this.dir, `${this.name}.md`); }
  private get counts(): string { return join(this.dir, `${this.name}.seen.json`); }

  /** The files as they are now: the user may have changed the lines. */
  private load(): void {
    let at = 0;
    try { at = statSync(this.file).mtimeMs; } catch { at = 0; }
    if (at === this.readAt) return;
    try {
      if (this.readAt === -1) {
        try { this.slips = new Map(Object.entries(JSON.parse(readFileSync(this.counts, "utf8")) as Record<string, Slip>).filter(([, s]) => typeof s?.text === "string" && typeof s.seen === "number" && typeof s.last === "string")); } catch { /* none yet */ }
      }
      const f = at === 0 ? { wishes: [], learned: [] } : parseHow(readFileSync(this.file, "utf8"));
      const there = new Set(f.learned.map(bare)), ours = new Set([...this.slips.values()].map((s) => s.text));
      for (const s of this.slips.values()) if (s.shown === true && !there.has(s.text)) { delete s.shown; s.off = true; }
      this.wishes = f.wishes;
      this.own = f.learned.filter((l) => !ours.has(bare(l)));
      this.readAt = at;
    } catch (e) { this.o.warn(`memory: ${this.file} could not be read: ${errorText(e)}`); }
  }

  private save(): void {
    const now = this.o.now();
    for (const [k, s] of this.slips) if (now - Date.parse(s.last) > STALE_DAYS * DAY) this.slips.delete(k);
    for (const k of this.slips.keys()) { if (this.slips.size <= SLIPS_MAX) break; this.slips.delete(k); }
    const lines = [...this.slips.values()].filter((s) => s.off !== true && s.seen >= TWICE).sort((a, b) => b.seen - a.seen || b.last.localeCompare(a.last));
    for (const s of lines) s.shown = true;
    const text = [
      `# ${TITLE[this.name]}`, "", "Told to every AI when it starts to work here. Change or delete any line, or add your own (\"- ...\").", "",
      `## ${WISHES}`, ...this.wishes.map((w) => `- ${w}`), "", `## ${LEARNED}`, ...this.own.map((l) => `- ${l}`), ...lines.map((s) => `- ${lineOf(s)}`), "",
    ].join("\n");
    try {
      mkdirSync(this.dir, { recursive: true });
      writeDurable(this.counts, JSON.stringify(Object.fromEntries(this.slips)), { backup: false });
      if (this.wishes.length + this.own.length + lines.length > 0 || this.readAt > 0) { writeDurable(this.file, text, { backup: false }); this.readAt = statSync(this.file).mtimeMs; } else this.readAt = 0;
    } catch (e) { this.o.warn(`memory: ${this.file} was not saved: ${errorText(e)}`); }
  }

  /** A slip made in one more conversation. */
  slip(key: string, text: string): void {
    if (!this.on()) return;
    this.load();
    const s = this.slips.get(key), last = day(this.o.now());
    this.slips.delete(key);   // the one made longest ago is first, and goes first
    this.slips.set(key, s === undefined ? { text: oneLine(text), seen: 1, last } : { ...s, seen: s.seen + 1, last });
    this.save();
  }

  /** What the user asked for from now on. Answers why not when it was not kept. */
  wish(text: string): string | undefined {
    this.load();
    const w = oneLine(text);
    if (w === "") return "text is empty";
    if (w.length > WISH_CHARS) return `text is ${w.length} characters long; one line of at most ${WISH_CHARS} is kept`;
    if (this.wishes.includes(w)) return undefined;
    if (this.wishes.length >= WISHES_MAX) return `${WISHES_MAX} lines are kept already; forget one first`;
    this.wishes.push(w);
    this.save();
    return undefined;
  }

  /** Takes out the lines that hold `text`; answers them. */
  forget(text: string): string[] {
    this.load();
    const w = oneLine(text).toLowerCase(), hit = (l: string): boolean => w !== "" && l.toLowerCase().includes(w);
    const gone = [...this.wishes, ...this.own].filter(hit);
    this.wishes = this.wishes.filter((l) => !hit(l));
    this.own = this.own.filter((l) => !hit(l));
    for (const s of this.slips.values()) if (s.shown === true && hit(s.text)) { gone.push(s.text); delete s.shown; s.off = true; }
    if (gone.length > 0) this.save();
    return gone;
  }

  /** What an AI is told: the user's lines, then the slips seen most. */
  told(): { wishes: string[]; slips: string[] } {
    if (!this.on()) return { wishes: [], slips: [] };
    this.load();
    const slips = [...this.slips.values()].filter((s) => s.shown === true).sort((a, b) => b.seen - a.seen || b.last.localeCompare(a.last)).map((s) => s.text);
    return { wishes: this.wishes.slice(0, WISHES_MAX), slips: [...this.own, ...slips].slice(0, TOLD_MAX) };
  }
}
