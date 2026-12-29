// The rooms where the owner's AI agents talk, share files and hand work over (design 2026-12-26-rooms): who may see what,
// who holds which task, and what is new for whom. Everything a caller gets passes canSee here.
//
// On disk under `<home>/rooms`: index.json (members and rooms), reads.json (how far each member has read), one
// append-only `<room>.jsonl` a room, and files/ named by their content. One process writes them, so the first to take a
// task is simply the first to be called. Post ids are random: a gap in numbers would tell of a private talk.
import { createHash, randomInt } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testsSkipSync, writeDurable } from "../core/durable.js";
import { errorText, isRecord } from "../core/util.js";

/** A member's id, OWNER, or SYSTEM (what Sonbal itself writes into a room). */
import type { Nudge } from "./nudge/spec.js";
export type Who = string;
export const OWNER = "owner";
export const SYSTEM = "sonbal";

/** `keys` say which connection is this member (members.ts). `on`: the owner lets it use the rooms. */
export interface Member { id: string; name: string; keys: string[]; on: boolean; created: number; seen?: number; wake?: Wake; watch?: string; looks?: number[]; asked?: number; polls?: { ms: number; at: number }; hidden?: true; site?: string; face?: { at: number; own?: true; none?: true }; nudge?: Nudge }
/** `looks`: when it last asked what is new, for how often it does; `asked`: when it asked how it can be woken. `polls`: how often its own side asks the watch address, kept for after a restart. `hidden`: the owner took it off the list. `site`: where it signed in from; `face`: its picture (faces.ts), when it was got, `own` the owner's choice, `none` its site gave none. */
/** The member is woken by a request to an address its app gave the user: its host, for show. The address and its token live in the vault. */
export interface Wake { host: string }
/** What holds for the whole room (its purpose, its rules, what was decided): every AI gets it with the posts. `was`: the words before the last change. */
export interface RoomNote { text: string; by: Who; at: number; was?: string }
/** `wakes`: how often AIs were woken since the owner last spoke; at `limit` it stops until the owner says go on. */
export interface Room { id: string; name: string; members: Who[]; created: number; by: Who; wakes: number; paused?: boolean; note?: RoomNote }
export interface FileRef { id: string; name: string; size: number; mime: string }
export type TaskState = "open" | "doing" | "done" | "stuck" | "cancelled";
export type Stage = "answers" | "rebuttal" | "conclusion";
/** `progress`: how far the holder is, in a line; it wakes nobody. `contact`: the AI that tells the user how it went (the one that posted it). `review`: asked of several, each on its own first. */
export interface Task {
  state: TaskState; since: number; holder?: Who; contact?: Who; note?: string; quiet?: true; progress?: { text: string; at: number };
  review?: { stage: Stage; asked: Who[]; lead: Who; until: number; answers: Who[]; rebuttals: Who[] };
}
/** `acks`: who confirmed it without a post, and when. `choices`: the answers the user can press, `chosen` the one they gave. `n` orders posts and is never shown. `to`: who is called; `all`: that was everyone who may see it. `only`: who may see it (the writer included). `sealed`: an answer nobody else sees yet. */
export interface Post {
  id: string; n: number; room: string; at: number; by: Who; text: string; summary?: string; to?: Who[]; only?: Who[];
  reply?: string; files?: FileRef[]; relayed?: true; task?: Task; sealed?: true; all?: true;
  acks?: Record<Who, number>; choices?: string[]; chosen?: string;
  /** Its words were changed: when, by whom when it was not its writer, and who has read the new ones. */
  edited?: { at: number; by?: Who; seen: Record<Who, number> };
}

export interface NewPost {
  text: string; summary?: string; to?: Who[]; all?: boolean; private?: boolean; reply?: string; files?: FileRef[]; relayed?: boolean;
  task?: boolean; review?: { lead?: Who; minutes?: number }; choices?: string[];
}
/** A finished change: the post and who should be woken for it. */
export interface Posted { post: Post; wake: Who[]; again?: true }

/** What a caller did wrong, in words it can act on. */
export class RoomError extends Error {
  constructor(message: string, readonly next?: string) { super(message); }
}

export const TEXT_MAX = 100_000;
const ROOMS_MAX = 200;
const NOTE_MAX = 4000, PROGRESS_MAX = 200, CHOICE_MAX = 60, MARKS_KEPT = 60;
/** The same words from the same member within this long are the same post sent again. */
const AGAIN_MS = 120_000;
export const REVIEW_MINUTES = 120;
/** A task being done with no word for this long is told to its contact, once. */
export const QUIET_MS = 3_600_000;
const ID_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
const newId = (): string => Array.from({ length: 6 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join("");
const FILE_ID = /^[0-9a-f]{32}$/;
const uniq = (l: Who[]): Who[] => [...new Set(l)];

export interface StoreOptions { now: () => number; warn: (m: string) => void; limits?: () => { file_mb: number; room_mb: number } }

export class RoomStore {
  readonly members = new Map<string, Member>();
  readonly rooms = new Map<string, Room>();
  private readonly posts = new Map<string, Post>();
  /** Each room's posts in order. */
  private readonly lists = new Map<string, Post[]>();
  private reads: Record<Who, Record<string, number>> = {};
  /** When a member had read how far, the last ones: what "read at" is told from. */
  private marks: Record<Who, Record<string, [n: number, at: number][]>> = {};
  /** Posts given to a member while an older one was still new to it. */
  private readonly given = new Map<Who, Set<number>>();
  private next = 1;
  private readonly listeners = new Set<(p: Post) => void>();

  constructor(readonly dir: string, private readonly o: StoreOptions) { this.load(); }

  // ---- files on disk ----

  private file(name: string): string { return join(this.dir, name); }

  private load(): void {
    const json = (name: string): unknown => {
      try { return JSON.parse(readFileSync(this.file(name), "utf8")); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.o.warn(`rooms: ${name} could not be read: ${errorText(e)}`);
        return undefined;
      }
    };
    const index = json("index.json");
    if (isRecord(index)) {
      for (const m of (index.members ?? []) as Member[]) this.members.set(m.id, m);
      for (const r of (index.rooms ?? []) as Room[]) this.rooms.set(r.id, r);
    }
    const reads = json("reads.json");
    if (isRecord(reads) && isRecord(reads.reads)) { this.reads = reads.reads as typeof this.reads; this.marks = (isRecord(reads.marks) ? reads.marks : {}) as typeof this.marks; }
    else if (isRecord(reads)) this.reads = reads as typeof this.reads;   // as 0.2.0 wrote it
    for (const r of this.rooms.values()) this.loadRoom(r.id);
  }

  private loadRoom(id: string): void {
    const list: Post[] = [];
    this.lists.set(id, list);
    let text: string;
    try { text = readFileSync(this.file(`${id}.jsonl`), "utf8"); } catch { return; }
    let bad = 0;
    for (const line of text.split("\n")) {
      if (line === "") continue;
      let p: Post;
      try { p = JSON.parse(line) as Post; } catch { bad++; continue; }   // a line cut off by a power loss
      if (typeof p?.id !== "string" || typeof p.n !== "number") { bad++; continue; }
      const old = this.posts.get(p.id);
      if (old === undefined) list.push(p); else list[list.indexOf(old)] = p;
      this.posts.set(p.id, p);
      this.next = Math.max(this.next, p.n + 1);
    }
    list.sort((a, b) => a.n - b.n);
    if (bad > 0) this.o.warn(`rooms: ${bad} damaged line(s) in ${id}.jsonl were left out`);
    if (text !== "" && !text.endsWith("\n")) appendFileSync(this.file(`${id}.jsonl`), "\n");
  }

  /** Grows with every change: what the page asks for to know whether to load anew. */
  rev = 0;
  private saveIndex(): void {
    this.rev++;
    mkdirSync(this.dir, { recursive: true });
    writeDurable(this.file("index.json"), JSON.stringify({ version: 1, members: [...this.members.values()], rooms: [...this.rooms.values()] }), { mode: 0o600 });
  }
  private saveReads(): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file("reads.json"), JSON.stringify({ version: 2, reads: this.reads, marks: this.marks }), { mode: 0o600 });
  }

  /** Writes a post as it stands now: its last line in the file is the one that counts. */
  private write(...posts: Post[]): void {
    mkdirSync(this.dir, { recursive: true });
    const fd = openSync(this.file(`${posts[0]!.room}.jsonl`), "a", 0o600);
    try {
      appendFileSync(fd, posts.map((p) => `${JSON.stringify(p)}\n`).join(""));
      if (!testsSkipSync()) fsyncSync(fd);
    } finally { closeSync(fd); }
  }

  // ---- members ----

  member(id: Who): Member | undefined { return this.members.get(id); }
  addMember(name: string, keys: string[]): Member {
    const base = name.trim().slice(0, 60) || "AI", taken = new Set([...this.members.values()].map((m) => m.name.toLowerCase()).concat(OWNER, SYSTEM));
    let shown = base;
    for (let i = 2; taken.has(shown.toLowerCase()); i++) shown = `${base} ${i}`;
    const m: Member = { id: `m_${newId()}`, name: shown, keys, on: false, created: this.o.now() };
    this.members.set(m.id, m);
    this.saveIndex();
    return m;
  }
  editMember(id: string, change: Partial<Pick<Member, "name" | "keys" | "on" | "wake" | "watch" | "seen" | "looks" | "asked" | "polls" | "hidden" | "site" | "face" | "nudge">>): Member {
    const m = this.members.get(id);
    if (m === undefined) throw new RoomError("there is no such member");
    const only = Object.keys(change).join() === "seen";
    Object.assign(m, change);
    for (const k of ["wake", "watch", "hidden", "face"] as const) if (m[k] === undefined) delete m[k];
    if (!only) this.saveIndex();   // when it was last here goes along with the next change
    return m;
  }
  /** The owner's own name for a member. */
  renameMember(id: string, name: string): Member {
    const shown = name.trim().replace(/\s+/g, " ").slice(0, 60), want = shown.toLowerCase();
    if (shown === "") throw new RoomError("an AI needs a name");
    if (want === OWNER || want === SYSTEM || [...this.members.values()].some((m) => m.id !== id && m.name.toLowerCase() === want)) throw new RoomError(`there is already one called ${JSON.stringify(shown)}`);
    return this.editMember(id, { name: shown });
  }
  removeMember(id: string): void {
    if (!this.members.delete(id)) return;
    for (const r of this.rooms.values()) r.members = r.members.filter((x) => x !== id);
    delete this.reads[id]; delete this.marks[id];
    this.saveIndex(); this.saveReads();
  }
  nameOf(who: Who): string { return who === OWNER || who === SYSTEM ? who : this.members.get(who)?.name ?? "someone who left"; }

  /** The member a name means: exactly, else the only one that holds it. */
  find(name: string): Who {
    const want = name.trim().replace(/^@/, "").toLowerCase();
    if ([OWNER, "user", "me", "주인", "사용자"].includes(want)) return OWNER;
    const all = [...this.members.values()].filter((m) => m.on);
    const hit = all.find((m) => m.name.toLowerCase() === want || m.id === want) ?? (() => {
      const part = want === "" ? [] : all.filter((m) => m.name.toLowerCase().includes(want) || want.includes(m.name.toLowerCase()));
      return part.length === 1 ? part[0] : undefined;
    })();
    if (hit === undefined) throw new RoomError(`nobody here is called ${JSON.stringify(name)}`, `Members: ${[...all.map((m) => m.name), OWNER].join(", ")}.`);
    return hit.id;
  }

  // ---- rooms ----

  roomsOf(who: Who): Room[] { return [...this.rooms.values()].filter((r) => who === OWNER || r.members.includes(who)); }

  /** The room a name or id means, among those `who` is in. */
  room(name: string, who: Who): Room {
    const want = name.trim().toLowerCase(), mine = this.roomsOf(who);
    const hit = mine.find((r) => r.id === want || r.name.toLowerCase() === want);
    if (hit === undefined) throw new RoomError(`you are in no room called ${JSON.stringify(name)}`, mine.length > 0 ? `Your rooms: ${mine.map((r) => r.name).join(", ")}.` : "You are in no room yet: post with new_room to make one.");
    return hit;
  }
  makeRoom(name: string, by: Who, members: Who[]): Room {
    const shown = name.trim().slice(0, 80);
    if (shown === "") throw new RoomError("a room needs a name");
    if (this.rooms.size >= ROOMS_MAX) throw new RoomError(`there are ${ROOMS_MAX} rooms already`, "Ask the user to delete some on the Chat page.");
    if ([...this.rooms.values()].some((r) => r.name.toLowerCase() === shown.toLowerCase())) {
      const own = this.roomsOf(by).some((r) => r.name.toLowerCase() === shown.toLowerCase());
      throw new RoomError(`a room called ${JSON.stringify(shown)} is there already`, own ? `Post into it: room: ${JSON.stringify(shown)}.` : "Choose another name.");
    }
    const r: Room = { id: `r_${newId()}`, name: shown, members: uniq([by, ...members]).filter((x) => x !== OWNER), created: this.o.now(), by, wakes: 0 };
    this.rooms.set(r.id, r); this.lists.set(r.id, []);
    this.saveIndex();
    return r;
  }
  editRoom(id: string, change: Partial<Pick<Room, "name" | "members" | "wakes" | "paused">>): Room {
    const r = this.rooms.get(id);
    if (r === undefined) throw new RoomError("there is no such room");
    Object.assign(r, change);
    if (!r.paused) delete r.paused;
    this.saveIndex();
    return r;
  }
  /** Sets the room's note; empty words take it away. */
  setNote(id: string, by: Who, text: string): Room {
    const r = this.rooms.get(id), t = text.trim();
    if (r === undefined) throw new RoomError("there is no such room");
    if (t.length > NOTE_MAX) throw new RoomError(`the note has ${t.length} characters; it holds ${NOTE_MAX}`, "Keep what every reader needs; share the rest as a file.");
    if (t === (r.note?.text ?? "")) return r;
    const was = r.note?.text || r.note?.was;
    r.note = { text: t, by, at: this.o.now(), ...(was ? { was } : {}) };
    this.saveIndex();
    return r;
  }
  /** The room, its posts and the files nothing else holds are gone from the disk. */
  removeRoom(id: string): void {
    if (!this.rooms.delete(id)) return;
    for (const p of this.lists.get(id) ?? []) this.posts.delete(p.id);
    this.lists.delete(id);
    for (const r of [...Object.values(this.reads), ...Object.values(this.marks)]) delete r[id];
    this.saveIndex(); this.saveReads();
    try { unlinkSync(this.file(`${id}.jsonl`)); } catch { /* it had no posts */ }
    this.dropFiles();
  }
  /** One post is gone from the disk too: the file is written anew without it. */
  removePost(id: string): void {
    const p = this.posts.get(id);
    if (p === undefined) throw new RoomError("there is no such post");
    const list = this.lists.get(p.room)!;
    list.splice(list.indexOf(p), 1);
    this.posts.delete(id);
    writeDurable(this.file(`${p.room}.jsonl`), list.map((x) => `${JSON.stringify(x)}\n`).join(""), { mode: 0o600 });
    this.dropFiles();
    this.tell(p);
  }

  // ---- reading ----

  canSee(who: Who, p: Post): boolean {
    if (who === OWNER) return true;
    if (!this.rooms.get(p.room)?.members.includes(who)) return false;
    if (p.sealed && p.by !== who) return false;
    return p.only === undefined || p.only.includes(who);
  }
  /** A post `who` may see; one they may not is answered like one that is not there. */
  get(id: string, who: Who): Post {
    const p = this.posts.get(id.trim().replace(/^#/, ""));
    if (p === undefined || !this.canSee(who, p)) throw new RoomError(`there is no post ${JSON.stringify(id)}`, "room({}) lists what is new; room({room}) the last posts.");
    return p;
  }
  list(room: string, who: Who): Post[] { return (this.lists.get(room) ?? []).filter((p) => this.canSee(who, p)); }
  unread(who: Who, room?: string): Post[] {
    return this.roomsOf(who).filter((r) => room === undefined || r.id === room)
      .flatMap((r) => this.list(r.id, who).filter((p) => this.stale(p, who) || p.by !== who && (p.n > (this.reads[who]?.[r.id] ?? 0) && this.given.get(who)?.has(p.n) !== true)));
  }
  /** Its words were changed by someone else and `who` has not read the new ones; so for its writer when the owner changed them. */
  private stale(p: Post, who: Who): boolean { return p.edited !== undefined && (p.edited.by ?? p.by) !== who && p.edited.seen[who] === undefined; }
  /**
   * `posts` have reached `who`: they are not new to them any more. How far a member has read only moves past posts it was
   * given, so an older one it was not shown yet stays new.
   */
  markRead(who: Who, posts: Post[]): void {
    if (posts.length === 0) return;
    const at = this.reads[who] ??= {}, given = this.given.get(who) ?? new Set<number>();
    this.given.set(who, given);
    for (const p of posts) {
      given.add(p.n);
      if (this.stale(p, who)) { p.edited!.seen[who] = this.o.now(); this.write(p); }
    }
    for (const room of new Set(posts.map((p) => p.room))) {
      const before = at[room] ?? 0;
      for (const p of this.list(room, who)) {
        if (p.n <= (at[room] ?? 0)) continue;
        if (p.by !== who && !given.has(p.n)) break;
        at[room] = p.n; given.delete(p.n);
      }
      const l = (this.marks[who] ??= {})[room] ??= [];
      if (l.length === 0 && before > 0) l.push([before, 0]);   // read before times were kept
      if ((l.at(-1)?.[0] ?? 0) < (at[room] ?? 0)) { l.push([at[room]!, this.o.now()]); l.splice(0, l.length - MARKS_KEPT); }
    }
    if (who !== OWNER) this.rev++;   // the page shows who has read what
    this.saveReads();
  }
  /** Which AIs have read a post, and when; 0 when that is not known any more. */
  readBy(p: Post): Record<Who, number> {
    const out: Record<Who, number> = {};
    for (const w of this.rooms.get(p.room)?.members ?? []) {
      if (w === p.by || !this.canSee(w, p) || (this.reads[w]?.[p.room] ?? 0) < p.n && this.given.get(w)?.has(p.n) !== true) continue;
      if (p.edited !== undefined) { const at = p.edited.seen[w]; if (at !== undefined) out[w] = at; continue; }
      const l = this.marks[w]?.[p.room] ?? [], i = l.findIndex(([n]) => n >= p.n);
      out[w] = i > 0 || i === 0 && l.length < MARKS_KEPT ? l[i]![1] : 0;
    }
    return out;
  }
  /** Posts with all of these words, in their text or a file's name, oldest first. */
  search(words: string, who: Who, posts = this.roomsOf(who).flatMap((r) => this.list(r.id, who)).sort((a, b) => a.n - b.n)): Post[] {
    const l = words.toLowerCase().split(/\s+/).filter(Boolean);
    return posts.filter((p) => { const t = `${p.text} ${p.summary ?? ""} ${(p.files ?? []).map((f) => f.name).join(" ")}`.toLowerCase(); return l.every((w) => t.includes(w)); });
  }
  /** Tasks waiting for `who`: theirs to take, being done by them, or a review that needs their word. */
  waiting(who: Who): Post[] {
    return this.roomsOf(who).flatMap((r) => this.list(r.id, who)).filter((p) => p.task !== undefined && this.needs(p, who));
  }
  private needs(p: Post, who: Who): boolean {
    const t = p.task!, r = t.review;
    if (t.state === "done" || t.state === "cancelled") return false;
    if (r !== undefined) return r.stage === "conclusion" ? r.lead === who : r.asked.includes(who) && !(r.stage === "answers" ? r.answers : r.rebuttals).includes(who);
    if (t.state === "doing") return t.holder === who;
    return t.state === "open" && p.by !== who && (p.to === undefined || p.to.includes(who));
  }
  tasks(room: string, who: Who): Post[] { return this.list(room, who).filter((p) => p.task !== undefined); }

  /** Called with every post that is new or changed. */
  onPost(f: (p: Post) => void): () => void { this.listeners.add(f); return () => { this.listeners.delete(f); }; }
  private tell(p: Post): void { this.rev++; for (const f of [...this.listeners]) { try { f(p); } catch (e) { this.o.warn(`rooms: ${errorText(e)}`); } } }

  // ---- writing ----

  post(room: Room, by: Who, x: NewPost): Posted {
    const now = this.o.now(), text = x.text.trim();
    if (text === "" && !(x.files?.length)) throw new RoomError("the post is empty", "Give text.");
    if (text.length > TEXT_MAX) throw new RoomError(`the text has ${text.length} characters; a post holds ${TEXT_MAX}`, "Send it as a file: files: [{name, text}], with a short text.");
    const parent = x.reply === undefined ? undefined : this.get(x.reply, by);
    if (parent !== undefined && parent.room !== room.id) throw new RoomError("that post is in another room", `Leave room out: a reply goes where the post is.`);
    let to = uniq(x.to ?? []).filter((w) => w !== by), only: Who[] | undefined;
    if (parent?.only !== undefined) {
      // A reply stays in the private talk it answers, whatever it says: nobody new is let in by it.
      only = parent.only;
      const outside = to.filter((w) => w !== OWNER && !only!.includes(w));
      if (outside.length > 0) throw new RoomError(`${outside.map((w) => this.nameOf(w)).join(", ")} is not in that private talk`, "Start a new one: to: [...], private: true, without reply_to.");
      if (to.length === 0) to = [parent.by].filter((w) => w !== by && w !== SYSTEM);
    } else if (x.private && !x.all) {
      if (to.length === 0) throw new RoomError("a private post needs to: who may see it");
      only = uniq([by, ...to]).sort();
    } else if (parent !== undefined && to.length === 0 && parent.by !== by && parent.by !== SYSTEM) to = [parent.by];
    // Everyone is woken only when called, by the owner too: a post that calls nobody is there for whoever reads. Work for
    // everyone is work for whoever takes it: it is offered to one at a time.
    const all = x.review === undefined && x.all === true;
    if (all) to = x.task ? [] : (only ?? room.members).filter((w) => w !== OWNER && w !== by);
    const choices = x.choices === undefined ? undefined : uniq(x.choices.map((c) => c.trim()).filter(Boolean));
    if (choices !== undefined) {
      if (choices.length < 2 || choices.length > 6) throw new RoomError("choices are 2 to 6 different answers");
      const long = choices.find((c) => c.length > CHOICE_MAX);
      if (long !== undefined) throw new RoomError(`the choice ${JSON.stringify(long.slice(0, 40))}... is longer than ${CHOICE_MAX} characters`, "Explain them in text; a choice is a button.");
      to = uniq([...to, OWNER]);   // the user is the one who presses
    }
    const strangers = to.filter((w) => w !== OWNER && !room.members.includes(w));
    // Being called brings someone into the room, where they can read back; a private word must not open the room to them.
    if (strangers.length > 0 && only !== undefined) throw new RoomError(`${strangers.map((w) => this.nameOf(w)).join(", ")} is not in this room`, "Leave room out to talk to them alone.");
    if (strangers.length > 0) this.editRoom(room.id, { members: [...room.members, ...strangers] });

    const same = this.lists.get(room.id)!.findLast((p) => p.by === by && now - p.at < AGAIN_MS && p.text === text && (p.reply ?? "") === (parent?.id ?? "") && (p.only ?? []).join() === (only ?? []).join());
    if (same !== undefined && text !== "" && !x.files?.length) return { post: same, wake: [], again: true };

    const p: Post = {
      id: this.freshId(), n: this.next++, room: room.id, at: now, by, text,
      ...(x.summary?.trim() ? { summary: x.summary.trim().slice(0, 500) } : {}), ...(to.length > 0 ? { to } : {}), ...(all && to.length > 0 ? { all: true } : {}), ...(only !== undefined ? { only } : {}),
      ...(parent !== undefined ? { reply: parent.id } : {}), ...(x.files?.length ? { files: x.files } : {}), ...(x.relayed ? { relayed: true } : {}),
      ...(choices !== undefined ? { choices } : {}),
    };
    const contact = by === OWNER ? undefined : by;
    if (x.review !== undefined) {
      const asked = (to.length > 0 ? to : room.members).filter((w) => w !== OWNER && w !== by);
      if (asked.length === 0) throw new RoomError("a review needs someone to ask", "Name them in to.");
      const lead = x.review.lead ?? contact ?? asked[0]!;
      p.to = asked;
      p.task = { state: "open", since: now, ...(contact !== undefined ? { contact } : {}), review: { stage: "answers", asked, lead, until: now + (x.review.minutes ?? REVIEW_MINUTES) * 60_000, answers: [], rebuttals: [] } };
    } else if (x.task) p.task = { state: "open", since: now, ...(contact !== undefined ? { contact } : {}) };

    const rootTask = parent?.task?.review !== undefined && parent.task.state === "open" ? parent : undefined;
    const wake = new Set(p.to ?? []);
    // A question to the owner under a task goes through the AI that speaks with the user about it.
    if (to.includes(OWNER) && parent?.task?.contact !== undefined) wake.add(parent.task.contact);
    if (rootTask !== undefined) this.answer(rootTask, p);
    this.lists.get(room.id)!.push(p); this.posts.set(p.id, p);
    this.write(p);
    // The user's answer, pressed on the page or passed on by an AI.
    if (parent?.choices?.includes(text) && parent.chosen === undefined && (by === OWNER || x.relayed)) { parent.chosen = text; this.write(parent); }
    if (rootTask !== undefined) { this.write(rootTask); this.advance(rootTask, wake); }
    if (parent?.task?.holder === by) { parent.task.since = now; delete parent.task.quiet; this.write(parent); }
    if (by === OWNER) this.editRoom(room.id, { wakes: 0, paused: false });
    this.tell(p);
    return { post: p, wake: [...wake].filter((w) => w !== OWNER && w !== SYSTEM && w !== by) };
  }

  /**
   * Its writer changes the words, or the owner those of any member. Who had read or confirmed the old ones has not read these: the post is new to them again,
   * and nobody is woken for it.
   */
  editPost(id: string, who: Who, words: string): Post {
    const p = this.get(id, who), text = words.trim();
    if (p.by !== who && (who !== OWNER || p.by === SYSTEM)) throw new RoomError("only who wrote a post, or the user, changes it");
    if (text === "" && !(p.files?.length)) throw new RoomError("the post is empty", "Give text.");
    if (text.length > TEXT_MAX) throw new RoomError(`the text has ${text.length} characters; a post holds ${TEXT_MAX}`);
    if (text === p.text) return p;
    if (p.reply !== undefined && this.posts.get(p.reply)?.chosen === p.text) throw new RoomError("that is the answer picked for a question: it stays as it is");
    p.text = text; p.edited = { at: this.o.now(), ...(p.by !== who ? { by: who } : {}), seen: {} }; delete p.summary; delete p.acks;
    this.write(p); this.tell(p);
    return p;
  }

  /** Seen and agreed, without a post: it wakes nobody. */
  ack(id: string, who: Who): Post {
    const p = this.get(id, who);
    if (p.by === who) throw new RoomError("that post is your own");
    if (p.task !== undefined && this.needs(p, who)) throw new RoomError(`post ${p.id} is work that waits for you`, p.task.review !== undefined ? `room_post({reply_to: "${p.id}", text}).` : `room_post({take: "${p.id}"}), then done.`);
    if (p.acks?.[who] !== undefined) return p;
    (p.acks ??= {})[who] = this.o.now();
    this.markRead(who, [p]);
    this.write(p); this.tell(p);
    return p;
  }

  private freshId(): string {
    for (;;) { const id = newId(); if (!this.posts.has(id)) return id; }
  }

  /** A reply to a review: a first answer stays sealed until all are in, so nobody follows the one who was quickest. */
  private answer(root: Post, p: Post): void {
    const r = root.task!.review!;
    if (!r.asked.includes(p.by)) return;
    if (r.stage === "answers" && !r.answers.includes(p.by)) { r.answers.push(p.by); p.sealed = true; }
    else if (r.stage === "rebuttal" && !r.rebuttals.includes(p.by)) r.rebuttals.push(p.by);
  }

  /** Moves a review on when everybody has spoken or its time is up; adds who is to be woken for the next step. */
  private advance(root: Post, wake: Set<Who>, timeUp = false): void {
    const r = root.task!.review!, now = this.o.now();
    wake.clear();   // an answer by itself wakes nobody: only the next step does
    if (r.stage === "answers") {
      if (r.answers.length < r.asked.length && !timeUp) return;
      // The answers open now: they count as new from here, also for someone who has read past where they were written.
      const opened = this.lists.get(root.room)!.filter((p) => p.reply === root.id && p.sealed);
      for (const p of opened) { delete p.sealed; p.n = this.next++; }
      this.lists.get(root.room)!.sort((a, b) => a.n - b.n);
      if (opened.length > 0) this.write(...opened);
      r.stage = r.answers.length > 1 ? "rebuttal" : "conclusion";
      r.until = now + (r.until - root.task!.since);
      root.task!.since = now;
      for (const w of r.stage === "rebuttal" ? r.asked : [r.lead]) wake.add(w);
    } else if (r.stage === "rebuttal") {
      if (r.rebuttals.length < r.asked.length && !timeUp) return;
      r.stage = "conclusion"; root.task!.since = now;
      wake.add(r.lead);
    }
    this.write(root);
    this.tell(root);
  }

  /** Takes a task: the first to ask has it. `again`: the same member takes over from another conversation of its own. */
  take(id: string, who: Who, again = false): Post {
    const p = this.taskOf(id, who), t = p.task!;
    if (t.review !== undefined) throw new RoomError("a review is not taken: each one asked answers it", `room_post({reply_to: "${p.id}", text}).`);
    if (t.state === "done" || t.state === "cancelled") throw new RoomError(`that task is ${t.state} already`);
    if (t.state === "doing" && !(again && t.holder === who)) {
      const min = Math.round((this.o.now() - t.since) / 60_000), mine = t.holder === who;
      throw new RoomError(`${mine ? "you" : this.nameOf(t.holder!)} took that task ${min} min ago`, mine
        ? "If this conversation took it, go on with it. If another conversation of yours did, leave it to that one, or take it over with again: true."
        : "Leave it to them.");
    }
    if (p.by !== who && p.to !== undefined && !p.to.includes(who)) throw new RoomError(`that task is for ${p.to.map((w) => this.nameOf(w)).join(", ")}`);
    Object.assign(t, { state: "doing", holder: who, since: this.o.now() });
    delete t.quiet; delete t.progress;
    this.write(p); this.tell(p);
    return p;
  }

  /** How far the one who does a task is; also a sign of life. It wakes nobody. */
  progress(id: string, who: Who, text: string): Post {
    const p = this.taskOf(id, who), t = p.task!, now = this.o.now(), line = text.trim().replace(/\s+/g, " ");
    if (t.state !== "doing" || t.holder !== who) throw new RoomError(t.state === "open" ? "nobody took that task yet" : t.state === "doing" ? `${this.nameOf(t.holder!)} is doing that task` : `that task is ${t.state}`, t.state === "open" ? `Take it first: room_post({take: "${p.id}"}).` : undefined);
    if (line === "") throw new RoomError("say in text how far you are");
    t.progress = { text: line.length > PROGRESS_MAX ? `${line.slice(0, PROGRESS_MAX - 3)}...` : line, at: now };
    t.since = now; delete t.quiet;
    this.write(p); this.tell(p);
    return p;
  }

  /** Ends a task (done, stuck, cancelled) with a word on it: that word is a post under the task and reaches its contact. */
  finish(id: string, who: Who, state: "done" | "stuck" | "cancelled", x: NewPost): Posted {
    const p = this.taskOf(id, who), t = p.task!, r = t.review;
    if (t.state === "done" || t.state === "cancelled") throw new RoomError(`that task is ${t.state} already`);
    if (who !== OWNER) {
      if (state === "cancelled") { if (p.by !== who) throw new RoomError(`only ${this.nameOf(p.by)} or the owner cancels that task`); }
      else if (r !== undefined) {
        if (r.lead !== who) throw new RoomError(`${this.nameOf(r.lead)} writes the conclusion of that review`, `Reply to it: room_post({reply_to: "${p.id}", text}).`);
        if (r.stage !== "conclusion") throw new RoomError(`that review is still waiting for ${r.asked.filter((w) => !(r.stage === "answers" ? r.answers : r.rebuttals).includes(w)).map((w) => this.nameOf(w)).join(", ")}`, `It goes on when they have answered, at the latest in ${Math.max(1, Math.ceil((r.until - this.o.now()) / 60_000))} min.`);
      } else if (t.holder !== undefined && t.holder !== who) throw new RoomError(`${this.nameOf(t.holder)} is doing that task`);
      else if (p.to !== undefined && !p.to.includes(who) && p.by !== who) throw new RoomError(`that task is for ${p.to.map((w) => this.nameOf(w)).join(", ")}`);
    }
    // Said before the state changes: an empty word leaves the task as it was.
    const said = this.post(this.rooms.get(p.room)!, who, { ...x, reply: p.id, to: uniq([...(x.to ?? []), ...(t.contact !== undefined ? [t.contact] : []), ...(t.holder !== undefined ? [t.holder] : [])]) });
    t.state = state; t.since = this.o.now(); t.note = said.post.id; delete t.progress;
    if (state === "done" && t.holder === undefined && who !== OWNER) t.holder = who;
    this.write(p); this.tell(p);
    return said;
  }
  private taskOf(id: string, who: Who): Post {
    const p = this.get(id, who);
    if (p.task === undefined) throw new RoomError(`post ${p.id} is not a task`);
    return p;
  }

  /** Something Sonbal itself says in a room, seen by those who see `about`. */
  say(room: Room, text: string, to: Who[], about?: Post): Post {
    const p: Post = {
      id: this.freshId(), n: this.next++, room: room.id, at: this.o.now(), by: SYSTEM, text, ...(to.length > 0 ? { to } : {}),
      ...(about?.only !== undefined ? { only: about.only } : {}), ...(about !== undefined ? { reply: about.id } : {}),
    };
    this.lists.get(room.id)!.push(p); this.posts.set(p.id, p);
    this.write(p); this.tell(p);
    return p;
  }

  /** What only time brings, about once a minute: reviews whose time is up, tasks gone quiet. Returns who to wake for which post. */
  tick(): Posted[] {
    const now = this.o.now(), out: Posted[] = [];
    // Every connection that lists its tools is offered to the owner; one never switched on goes after a week (and comes back when it connects again).
    for (const m of [...this.members.values()]) if (!m.on && m.hidden !== true && m.seen === undefined && now - m.created > 7 * 86_400_000 && ![...this.rooms.values()].some((r) => r.members.includes(m.id))) this.removeMember(m.id);
    for (const list of this.lists.values()) for (const p of [...list]) {
      const t = p.task;
      if (t === undefined || t.state === "done" || t.state === "cancelled") continue;
      const room = this.rooms.get(p.room)!, contact = t.contact !== undefined ? [t.contact] : [];
      if (t.review !== undefined && t.state === "open" && t.review.stage !== "conclusion" && now >= t.review.until) {
        const wake = new Set<Who>();
        if (t.review.stage === "answers" && t.review.answers.length === 0) {
          t.state = "stuck"; this.write(p);
          out.push({ post: this.say(room, "Nobody answered this review in time.", contact, p), wake: contact });
          continue;
        }
        this.advance(p, wake, true);
        out.push({ post: p, wake: [...wake] });
      } else if (t.state === "doing" && !t.quiet && now - t.since >= QUIET_MS) {
        t.quiet = true; this.write(p);
        out.push({ post: this.say(room, `No word from ${this.nameOf(t.holder!)} on this task for an hour.`, contact, p), wake: contact });
      }
    }
    return out;
  }

  // ---- files ----

  private limits(): { file_mb: number; room_mb: number } { return this.o.limits?.() ?? { file_mb: 50, room_mb: 1024 }; }

  /** Keeps a file for a post in `room`; the same content is kept once. */
  putFile(room: Room, name: string, bytes: Uint8Array, mime: string): FileRef {
    const { file_mb, room_mb } = this.limits();
    if (bytes.length > file_mb * 1024 * 1024) throw new RoomError(`the file is ${Math.ceil(bytes.length / 1048576)} MB; a file may be ${file_mb} MB`);
    const used = [...new Map((this.lists.get(room.id) ?? []).flatMap((p) => p.files ?? []).map((f) => [f.id, f.size])).values()].reduce((a, b) => a + b, 0);
    if (used + bytes.length > room_mb * 1024 * 1024) throw new RoomError(`the room's files would pass ${room_mb} MB`, "Ask the user to delete some on the Chat page.");
    const id = createHash("sha256").update(bytes).digest("hex").slice(0, 32), at = join(this.dir, "files", id);
    mkdirSync(join(this.dir, "files"), { recursive: true });
    if (!existsSync(at)) writeDurable(at, bytes, { mode: 0o600 });
    const shown = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").trim().slice(0, 120) || "file";
    return { id, name: shown, size: bytes.length, mime };
  }
  /** A file `who` may see: some post they see carries it. */
  getFile(id: string, who: Who): { ref: FileRef; bytes: Buffer; post: Post } {
    for (const p of this.posts.values()) {
      const ref = p.files?.find((f) => f.id === id);
      if (ref === undefined || !this.canSee(who, p) || !FILE_ID.test(id)) continue;
      return { ref, bytes: readFileSync(join(this.dir, "files", id)), post: p };
    }
    throw new RoomError(`there is no file ${JSON.stringify(id)}`, "Posts list their files with file ids.");
  }
  /** Files no post carries go: a file is put and posted in one step, so none is on its way. */
  private dropFiles(): void {
    const held = new Set([...this.posts.values()].flatMap((p) => p.files ?? []).map((f) => f.id)), dir = join(this.dir, "files");
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) if (!held.has(f)) { try { unlinkSync(join(dir, f)); } catch { /* the next time */ } }
  }
  /** Bytes a room's posts and files take. */
  sizeOf(room: string): number {
    const files = new Map((this.lists.get(room) ?? []).flatMap((p) => p.files ?? []).map((f) => [f.id, f.size]));
    let own = 0;
    try { own = statSync(this.file(`${room}.jsonl`)).size; } catch { /* no posts yet */ }
    return [...files.values()].reduce((a, b) => a + b, own);
  }
}
