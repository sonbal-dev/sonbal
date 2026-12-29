// How to work better with Sonbal (design 2026-12-26-how-memory): one short Markdown file for each kind of work,
// `<home>/memory/browser.md`, `phone.md` and `sonbal.md` (every other tool). Mainly lessons: a slip that turned up in a
// second conversation and was got past is put to the AI that got past it, which says in one line what to do instead
// (src/mcp/slips.ts). A lesson that does not keep its slip away is put to the AI again, and dropped when it never helps.
// In the browser's and the phone's also what the user asked for, in their words. Nothing of one site or app is kept.
// The user may change or delete any line, and a line they deleted is not asked for again.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./durable.js";
import { errorText } from "./util.js";

export const ABOUT = ["browser", "phone", "sonbal"] as const;
export type About = (typeof ABOUT)[number];

/** A slip, by how often it was made; with its lesson once an AI wrote one. */
interface Slip { seen: number; last: string; lesson?: string; /** Conversations it was made in although its lesson was told. */ back?: number; /** The user took its line out. */ off?: true }
/** What to ask of the AI that just got past a slip. */
export type Ask = { kind: "new" } | { kind: "fix"; lesson: string };

export const WISHES_MAX = 15;
export const LESSONS_MAX = 10;
const WISH_CHARS = 300, LESSON_CHARS = 300;
const SLIPS_MAX = 300;
/** Conversations a slip must turn up in before it is worth a line. */
const TWICE = 2;
/** A lesson told this often while its slip came back all the same is dropped. */
const NO_HELP = 3;
/** A slip without a lesson that nobody made for this long is let go. */
const STALE_DAYS = 60;
const DAY = 86_400_000;

const TITLE: Record<About, string> = { browser: "Browser memory", phone: "Phone memory", sonbal: "Sonbal memory" };
const WISHES = "What the user asked for", LEARNED = "What was learned", LEARNED_BEFORE = "Slips that came back";
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const oneLine = (s: string): string => s.replace(/[\s\u0000-\u001f]+/g, " ").trim();
/** Until 2026-12-28 the code wrote the lines itself, each with this at its end: they said little, and are not read again. */
const BY_CODE = / \(seen \d+, last \d{4}-\d{2}-\d{2}\)$/;
/** An address, a mail address or a long number: of one site, app or person. */
const OF_ONE_PLACE = /https?:|www\.|\S@\S+\.\S|\b[\w-]+\.(?:com|net|org|io|kr|jp|cn|dev|app|ai|co|gov|example)\b|\b\d{5,}\b/i;
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length > 1));
/** Two lines that say the same in nearly the same words; with a lower share, that they are about the same thing. */
export function alike(a: string, b: string, share = 0.6): boolean {
  const x = words(a), y = words(b), both = [...x].filter((w) => y.has(w)).length;
  return both > 0 && both / (x.size + y.size - both) >= share;
}

export function parseHow(text: string): { wishes: string[]; learned: string[] } {
  const out = { wishes: [] as string[], learned: [] as string[] };
  let at = out.wishes;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## ")) { at = [LEARNED, LEARNED_BEFORE].includes(line.slice(3).trim()) ? out.learned : out.wishes; continue; }
    const l = line.startsWith("- ") ? oneLine(line.slice(2)) : "";
    // A line of the address book this file held for a day ("label :: address") is not about how to work.
    if (l !== "" && !l.includes(" :: ")) at.push(l);
  }
  return out;
}

export class HowMemory {
  private wishes: string[] = [];
  /** Lines under the lessons' heading that the user wrote or changed. */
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
        try {
          const kept = JSON.parse(readFileSync(this.counts, "utf8")) as { v?: number; slips?: Record<string, Slip> };
          if (kept.v === 2) this.slips = new Map(Object.entries(kept.slips ?? {}).filter(([, s]) => typeof s?.seen === "number" && typeof s.last === "string"));
        } catch { /* none yet, or not readable: counted anew */ }
      }
      const f = at === 0 ? { wishes: [], learned: [] } : parseHow(readFileSync(this.file, "utf8"));
      const lines = f.learned.filter((l) => !BY_CODE.test(l)), there = new Set(lines), ours = new Set([...this.slips.values()].map((s) => s.lesson));
      for (const s of this.slips.values()) if (s.lesson !== undefined && !there.has(s.lesson)) { delete s.lesson; s.off = true; }
      this.wishes = f.wishes;
      this.own = lines.filter((l) => !ours.has(l));
      this.readAt = at;
    } catch (e) { this.o.warn(`memory: ${this.file} could not be read: ${errorText(e)}`); }
  }

  /** The lessons, the newest first. */
  private lessons(): string[] {
    return [...new Set([...this.slips.values()].filter((s) => s.lesson !== undefined).sort((a, b) => b.last.localeCompare(a.last)).map((s) => s.lesson!))];
  }

  private save(): void {
    const now = this.o.now();
    for (const [k, s] of this.slips) if (s.lesson === undefined && now - Date.parse(s.last) > STALE_DAYS * DAY) this.slips.delete(k);
    for (const [k, s] of this.slips) { if (this.slips.size <= SLIPS_MAX) break; if (s.lesson === undefined) this.slips.delete(k); }
    const lessons = this.lessons();
    const text = [
      `# ${TITLE[this.name]}`, "", "Told to every AI when it starts to work here. Change or delete any line, or add your own (\"- ...\").", "",
      ...(this.name === "sonbal" ? [] : [`## ${WISHES}`, ...this.wishes.map((w) => `- ${w}`), ""]), `## ${LEARNED}`, ...[...this.own, ...lessons].map((l) => `- ${l}`), "",
    ].join("\n");
    try {
      mkdirSync(this.dir, { recursive: true });
      writeDurable(this.counts, JSON.stringify({ v: 2, slips: Object.fromEntries(this.slips) }), { backup: false });
      if (this.wishes.length + this.own.length + lessons.length > 0 || this.readAt > 0) { writeDurable(this.file, text, { backup: false }); this.readAt = statSync(this.file).mtimeMs; } else this.readAt = 0;
    } catch (e) { this.o.warn(`memory: ${this.file} was not saved: ${errorText(e)}`); }
  }

  /** A slip made and got past in one more conversation. Answers what to ask of the AI, if anything. `told`: this conversation had the lessons. */
  slip(key: string, told = false): Ask | undefined {
    if (!this.on()) return undefined;
    this.load();
    const old = this.slips.get(key), s: Slip = { ...old, seen: (old?.seen ?? 0) + 1, last: day(this.o.now()) };
    this.slips.delete(key);   // the one made longest ago is first, and goes first
    this.slips.set(key, s);
    let ask: Ask | undefined;
    if (s.lesson !== undefined && told) {
      s.back = (s.back ?? 0) + 1;
      // It was told and did not help, more than once: a new one may.
      if (s.back >= NO_HELP) { this.drop(s.lesson); ask = { kind: "new" }; } else ask = { kind: "fix", lesson: s.lesson };
    } else if (s.lesson === undefined && s.off !== true && s.seen >= TWICE) ask = { kind: "new" };
    this.save();
    return ask;
  }

  private drop(lesson: string): void {
    for (const s of this.slips.values()) if (s.lesson === lesson) { delete s.lesson; delete s.back; }
  }

  /** What to do instead, in the words of the AI that got past the slip. Answers why not when it was not kept. */
  learn(key: string, text: string): string | undefined {
    this.load();
    const l = oneLine(text).replace(/^- /, "");
    if (l === "") return "lesson is empty";
    if (l.length > LESSON_CHARS) return `lesson is ${l.length} characters long; one line of at most ${LESSON_CHARS} is kept`;
    if (OF_ONE_PLACE.test(l)) return "the lesson names an address, a site or a long number; only what holds on any site or app is kept";
    for (const old of this.lessons()) if (alike(old, l)) this.drop(old);
    const s = this.slips.get(key) ?? { seen: 1, last: "" };
    // Another thing about the same slip stands beside the first.
    this.slips.set(s.lesson === undefined ? key : `${key}|${this.slips.size}|${l.slice(0, 40)}`, { seen: s.seen, last: day(this.o.now()), lesson: l });
    // The oldest makes room; the user's own lines stay.
    for (const old of this.lessons().slice(Math.max(1, LESSONS_MAX - this.own.length))) this.drop(old);
    this.save();
    return undefined;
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

  /** Takes out the lines that hold `text`; answers them. `anew`: another line takes their place, so their slips may be asked about again. */
  forget(text: string, anew = false): string[] {
    this.load();
    const w = oneLine(text).toLowerCase(), hit = (l: string): boolean => w !== "" && l.toLowerCase().includes(w);
    const gone = [...this.wishes, ...this.own].filter(hit);
    this.wishes = this.wishes.filter((l) => !hit(l));
    this.own = this.own.filter((l) => !hit(l));
    for (const l of this.lessons().filter(hit)) { gone.push(l); for (const s of this.slips.values()) if (s.lesson === l) { delete s.lesson; delete s.back; if (!anew) s.off = true; } }
    if (gone.length > 0) this.save();
    return gone;
  }

  /** What an AI is told: the user's lines, then the lessons. */
  told(): { wishes: string[]; lessons: string[] } {
    if (!this.on()) return { wishes: [], lessons: [] };
    this.load();
    return { wishes: this.wishes.slice(0, WISHES_MAX), lessons: [...this.own, ...this.lessons()].slice(0, LESSONS_MAX) };
  }
}
