// Waking an AI for a post that is for it (design 2026-12-26-rooms). No app is named here, only ways:
// - MCP Events: the app asked for `room.message` and gave an address; each post goes there signed (Standard Webhooks).
// - A request to an address the app gave the user (a "start this task" address): one for the posts of a few seconds.
// - One fixed line typed into the AI's own chat, in the browser or a program's window (nudge/), for an app that gives no address.
// - The watch address: the AI's own side asks "anything for me?" and is answered as soon as there is. It opens without a
//   sign-in, since scripts beside an AI often cannot use its connector, and tells a number, never a word of the talk.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Vault } from "../core/vault.js";
import type { Clock } from "../core/types.js";
import { errorText, isRecord } from "../core/util.js";
import type { Rooms } from "./index.js";
import type { Desk } from "./nudge/desk.js";
import { PASSING, type Nudge, type NudgeAnswer, type NudgePlace } from "./nudge/spec.js";
import { postOut, type Post as PostOut, type PostResult } from "./send.js";
import { OWNER, RoomError, SYSTEM, type Member, type Post, type Posted, type Who } from "./store.js";

export const WATCH_PATH = "/room-watch/";
export const EVENT_NAME = "room.message";
/** The code of an events call that is refused because its address did not answer the challenge. */
export const CALLBACK_FAILED = -32015;
const NS = "_internal.rooms";
const TTL_MS = 24 * 3600_000;
const SUBS_MAX = 200;
/** Posts of this long after the first go in one request. */
const GATHER_MS = 3_000;
const RETRY_MS = [5_000, 30_000];
/** A task nobody took: the next AI is woken after this long. */
const NEXT_MS = 10 * 60_000;
export const WATCH_WAIT_MAX_S = 55;

/** Its own side asks the watch address at least this often: that is at once. */
const AT_ONCE_MS = 120_000;
const POLLS_KEPT = 6;
/** What the watch address calls the newest post while none waits. A value and not nothing: scripts compare it with the last one. */
export const NOTHING = "none";
/** A post still unread after these times is told again to who watches: `latest` changes once more. */
const REMIND_MS = [10 * 60_000, 3600_000, 6 * 3600_000];
/** An AI that hears at once and has not read a post for it after this long did not wake. */
const ASLEEP_MS = 5 * 60_000;

/** A line was typed and the AI has not looked since: no second one for this long. */
const TYPED_MS = 5 * 60_000;
/** The user was writing there or had another conversation open: tried again after this, so often. */
const NUDGE_AGAIN_MS = 60_000, NUDGE_TRIES = 3;
/** Sent, and the AI has not looked after this long: once more, for a program that lost the line. */
const UNSEEN_MS = 60_000;
/** An AI that waits in a call gets its posts there; one still unread after this is typed for after all. */
const IN_CALL_MS = 30_000;
/** When it looks by itself this soon, nothing is typed. */
const OWN_LOOK_MS = 20_000;
/** The PC is locked or away: looked at again this often, soon at first, while something is unread. */
const AWAY_MS = 60_000, AWAY_LONG_MS = 5 * 60_000, AWAY_SOON = 10;
/** After so many failures in a row nothing is typed until the owner tries it again. */
export const NUDGE_FAILS = 3;

/** Two looks closer than this are one: an AI often calls twice in a turn. */
const SAME_LOOK_MS = 45_000;
const LOOKS_KEPT = 6;
/** An AI that asked how it can be woken is taken to be setting it up for this long. */
const SETTING_MS = 24 * 3600_000;

/**
 * How often an AI looks by itself, from the times it did: nothing until the last gaps are alike, and nothing any more
 * once it stayed away much longer than that. Short gaps need one more look, since a talk with the user has them too.
 */
export function rhythm(looks: readonly number[], now: number): number | undefined {
  const gaps = looks.slice(1).map((t, i) => t - looks[i]!), alike = (l: number[]): number | undefined => {
    const mid = [...l].sort((a, b) => a - b)[l.length >> 1]!;
    return l.every((g) => Math.abs(g - mid) <= Math.max(60_000, mid / 4)) ? mid : undefined;
  };
  const long = gaps.length >= 2 ? alike(gaps.slice(-2)) : undefined, every = long !== undefined && long < 15 * 60_000 ? (gaps.length >= 3 ? alike(gaps.slice(-3)) : undefined) : long;
  return every !== undefined && now - looks.at(-1)! <= every * 2.5 + 120_000 ? every : undefined;
}

/**
 * How a member hears of a post: at once, by looking every so often, not known yet (it is setting that up), or only when
 * its user opens it. `next`: when it should look the next time. `late`: a post for it has waited this long although it should have been read by now.
 */
export type Hears = ({ how: "at_once" } | { how: "every"; ms: number; next: number } | { how: "setting" } | { how: "no" }) & { late?: number };

interface Sub { id: string; member: string; url: string; secret: string; args: { room?: string }; until: number; failed?: string }
interface Target { url: string; headers: Record<string, string> }
export class EventsError extends Error { constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); } }

/** `value` with keys sorted, so equal arguments are one subscription. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** What an app shows for starting a task: a bare address, or the whole curl command. */
export function readTarget(text: string, token = ""): Target {
  const url = /https?:\/\/[^\s"'\\<>]+/.exec(text)?.[0];
  if (url === undefined) throw new RoomError("there is no address in it", "Paste the address the app gave, or its whole curl command.");
  const headers: Record<string, string> = {};
  for (const m of text.matchAll(/(?:-H|--header)[\s=]+(["'])(.*?)\1/gs)) {
    const at = m[2]!.indexOf(":"), name = m[2]!.slice(0, at).trim().toLowerCase();
    if (at > 0 && /^[a-z0-9-]+$/.test(name) && !["content-type", "content-length", "host"].includes(name)) headers[name] = m[2]!.slice(at + 1).trim();
  }
  if (token.trim() !== "") headers.authorization = /^bearer\s/i.test(token.trim()) ? token.trim() : `Bearer ${token.trim()}`;
  if (Object.values(headers).some((v) => /[\r\n]/.test(v))) throw new RoomError("a header holds a line break");
  return { url, headers };
}

export class Waker {
  private subs = new Map<string, Sub>();
  private readonly verified = new Map<string, number>();
  private readonly gathering = new Map<Who, { posts: Post[]; timer: NodeJS.Timeout }>();
  /** When the watch address was asked last, by member. */
  private readonly watched = new Map<Who, number[]>();
  private readonly started: number;
  private readonly offered = new Map<string, { asked: Who[]; at: number }>();
  /** What the last wake request of a member came to, for the page. */
  readonly last = new Map<Who, { at: number; ok: boolean; why?: string }>();
  private loaded = false;
  /** Who types lines into chats; none on an attached PC (its hub's rooms count). */
  desk?: Desk;
  /** When a line was typed for a member last. */
  private readonly typed = new Map<Who, number>();
  private readonly away = new Map<Who, { looks: number; due: boolean }>();

  constructor(private readonly rooms: Rooms, private readonly o: { vault: Vault; clock: Clock; warn: (m: string) => void; post?: PostOut; after?: (f: () => void, ms: number) => NodeJS.Timeout }) { this.started = o.clock.now(); }

  private get out(): PostOut { return this.o.post ?? postOut; }
  private after(f: () => void, ms: number): NodeJS.Timeout { const t = this.o.after?.(f, ms) ?? setTimeout(f, ms); t.unref?.(); return t; }
  private load(): void {
    if (this.loaded) return;
    try { this.subs = new Map((JSON.parse(this.o.vault.kvGet(NS, "subs")?.value ?? "[]") as Sub[]).map((s) => [s.id, s])); this.loaded = true; } catch (e) { this.o.warn(`rooms: the event subscriptions could not be read: ${errorText(e)}`); }
  }
  private save(): Promise<void> { return this.o.vault.kvSet(NS, "subs", JSON.stringify([...this.subs.values()])); }
  private target(id: Who): Target | undefined { try { const t = this.o.vault.kvGet(NS, `wake:${id}`); return t === undefined ? undefined : JSON.parse(t.value) as Target; } catch { return undefined; } }

  // ---- who is woken how ----

  private subsOf(who: Who): Sub[] { this.load(); return [...this.subs.values()].filter((s) => s.member === who && s.until > this.o.clock.now()); }
  /** Whether a post reaches this member at once, or only when it looks by itself. */
  atOnce(m: Member): boolean { return this.way(m).how === "at_once"; }

  /** How often its own side asks the watch address, and when it last did; nothing once it stopped. */
  private polling(m: Member): { ms: number; at: number } | undefined {
    const now = this.o.clock.now(), l = this.watched.get(m.id) ?? [], gaps = l.slice(1).map((t, i) => t - l[i]!).sort((a, b) => a - b), ends = (p: { ms: number; at: number }): number => p.at + p.ms * 2.5 + AT_ONCE_MS;
    if (gaps.length > 0) { const p = { ms: gaps[gaps.length >> 1]!, at: l.at(-1)! }; return now <= ends(p) ? p : undefined; }
    // After a restart what was known before holds until it had the time to ask again.
    if (m.polls !== undefined && now <= Math.max(ends(m.polls), this.started + m.polls.ms * 2.5 + AT_ONCE_MS) && now - m.polls.at < SETTING_MS) return { ms: m.polls.ms, at: Math.max(m.polls.at, l.at(-1) ?? 0) };
    return undefined;   // asked once: how often is not known yet
  }
  private polled(id: Who): void {
    const now = this.o.clock.now(), l = this.watched.get(id) ?? [];
    if (l.length > 0 && now - l.at(-1)! < 2_000) return;
    this.watched.set(id, [...l, now].slice(-POLLS_KEPT));
    const m = this.rooms.store.member(id), p = m && this.polling(m);
    if (p === undefined || l.length === 0) return;
    // Written down when it changed, and now and then: not at every question.
    if (m!.polls === undefined || Math.abs(m!.polls.ms - p.ms) > Math.max(30_000, m!.polls.ms / 2) || now - m!.polls.at > 3600_000) this.rooms.store.editMember(id, { polls: { ms: p.ms, at: now } });
  }
  private way(m: Member): Hears {
    if (this.subsOf(m.id).length > 0 || m.wake !== undefined || this.types(m)) return { how: "at_once" };
    return this.byItself(m);
  }
  /** Whether a line can be typed for it now. */
  private types(m: Member): boolean { const n = m.nudge; return n !== undefined && n.chat !== undefined && (n.fails ?? 0) < NUDGE_FAILS && this.desk?.pcs().some((p) => p.id === n.node) === true; }
  /** How it hears of posts without being woken. */
  private byItself(m: Member): Hears {
    const now = this.o.clock.now(), p = this.polling(m), every = (ms: number, at: number): Hears => ({ how: "every", ms, next: Math.max(now, at + ms) });
    if (p !== undefined) return p.ms <= AT_ONCE_MS ? { how: "at_once" } : every(p.ms, p.at);
    const ms = rhythm(m.looks ?? [], now);
    return ms !== undefined ? every(ms, m.looks!.at(-1)!) : Math.max(m.asked ?? -Infinity, this.watched.get(m.id)?.at(-1) ?? -Infinity) > now - (m.asked !== undefined && now - m.asked < SETTING_MS ? SETTING_MS : AT_ONCE_MS) ? { how: "setting" } : { how: "no" };
  }
  hears(m: Member): Hears {
    const h = this.way(m), first = m.on ? this.rooms.forMember(m.id)[0] : undefined;
    if (first === undefined || h.how !== "at_once" && h.how !== "every") return h;
    const waited = this.o.clock.now() - (first.edited?.at ?? first.at);
    return waited > (h.how === "at_once" ? 0 : h.ms * 1.5) + ASLEEP_MS ? { ...h, late: waited } : h;
  }
  /** It asked what is new. */
  looked(m: Member): void {
    const now = this.o.clock.now(), l = m.looks ?? [];
    if (l.length === 0 || now - l.at(-1)! >= SAME_LOOK_MS) this.rooms.store.editMember(m.id, { looks: [...l, now].slice(-LOOKS_KEPT) });
  }

  wake(who: Who, posted: Posted): void {
    const m = this.rooms.store.member(who), p = posted.post;
    if (m?.on !== true || !this.rooms.store.canSee(who, p)) return;
    const room = this.rooms.store.rooms.get(p.room)!;
    const subs = this.subsOf(who).filter((s) => s.args.room === undefined || [room.id, room.name.toLowerCase()].includes(s.args.room.trim().toLowerCase()));
    if (subs.length > 0) { for (const s of subs) void this.sendEvent(s, p); return; }
    if (m.wake === undefined && m.nudge?.chat === undefined) return;   // it hears through the watch address, or when it looks
    const g = this.gathering.get(who);
    if (g !== undefined) { g.posts.push(p); return; }
    this.gathering.set(who, { posts: [p], timer: this.after(() => { const { posts } = this.gathering.get(who)!; this.gathering.delete(who); if (m.wake !== undefined) void this.sendTask(m, posts); else void this.type(who); }, GATHER_MS) });
  }

  /** A task for whoever takes it wakes one AI at a time: the next only when nobody took it. */
  offer(p: Post): void {
    const room = this.rooms.store.rooms.get(p.room);
    if (room === undefined || p.task?.state !== "open" || p.to !== undefined || p.task.review !== undefined) { this.offered.delete(p.id); return; }
    const o = this.offered.get(p.id) ?? { asked: [], at: 0 };
    if (this.o.clock.now() - o.at < NEXT_MS) return;
    const next = room.members.map((w) => this.rooms.store.member(w)).filter((m): m is Member => m?.on === true && m.id !== p.by && !o.asked.includes(m.id) && (p.only === undefined || p.only.includes(m.id)))
      .sort((a, b) => Number(this.atOnce(b)) - Number(this.atOnce(a)) || (b.seen ?? 0) - (a.seen ?? 0))[0];
    if (next === undefined) { this.offered.delete(p.id); return; }
    this.offered.set(p.id, { asked: [...o.asked, next.id], at: this.o.clock.now() });
    this.rooms.wake({ post: p, wake: [next.id] });
  }
  /** Once a minute: open offers move on, ended subscriptions go. */
  tick(): void {
    for (const id of [...this.offered.keys()]) { try { this.offer(this.rooms.store.get(id, OWNER)); } catch { this.offered.delete(id); } }
    this.load();
    const old = [...this.subs.values()].filter((s) => s.until <= this.o.clock.now());
    if (old.length > 0) { for (const s of old) this.subs.delete(s.id); void this.save().catch(() => undefined); }
  }

  // ---- a request to an address the user pasted ----

  async setTarget(id: Who, text: string, token: string): Promise<void> {
    const t = readTarget(text, token), u = new URL(t.url);
    if (u.protocol !== "https:" && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/.test(u.hostname)) throw new RoomError("the address must start with https://");
    await this.o.vault.kvSet(NS, `wake:${id}`, JSON.stringify(t));
    this.rooms.store.editMember(id, { wake: { host: u.host } });
  }
  async clearTarget(id: Who): Promise<void> { await this.o.vault.kvDelete(NS, `wake:${id}`); this.rooms.store.editMember(id, { wake: undefined }); }
  /** A trial from the page: the request as it would go, and what came back. */
  async tryTarget(m: Member): Promise<PostResult> { return this.request(m, "A trial from Sonbal: the user is checking that you can be woken. Call the Sonbal tool room({}) once, then stop."); }

  private async request(m: Member, text: string): Promise<PostResult> {
    const t = this.target(m.id);
    if (t === undefined) return { ok: false, body: "", error: "connection_refused" };
    // The address is the owner's own choice: one inside their network is allowed.
    const r = await this.out(t.url, { ...t.headers, "content-type": "application/json" }, JSON.stringify({ text }), { private: true });
    this.last.set(m.id, { at: this.o.clock.now(), ok: r.ok, ...(r.ok ? {} : { why: r.status !== undefined ? `HTTP ${r.status}` : r.error ?? "failed" }) });
    return r;
  }
  private async sendTask(m: Member, posts: Post[], tries = 0): Promise<void> {
    const { store } = this.rooms, left = posts.filter((p) => tries === 0 || store.unread(m.id).includes(p));
    if (left.length === 0) return;
    const from = [...new Set(left.map((p) => (p.by === OWNER ? "the user" : p.by === SYSTEM ? "Sonbal" : store.nameOf(p.by))))].join(", ");
    const r = await this.request(m, `${left.length === 1 ? "A post" : `${left.length} posts`} from ${from} for you in the rooms the user's AIs share. Call the Sonbal tool room({}): it shows them and what to do. Do it, and answer with room_post.`);
    if (!r.ok && tries < RETRY_MS.length && r.error !== "http_4xx") this.after(() => void this.sendTask(m, left, tries + 1), RETRY_MS[tries]!);
  }

  // ---- a line in its chat ----

  /** Types the line for a member that has something unread, unless it is about to see it anyway. */
  private async type(id: Who, tries = 0, again = false, waited = false): Promise<void> {
    const m = this.rooms.store.member(id), n = m?.nudge, now = this.o.clock.now();
    if (m?.on !== true || n?.chat === undefined || (n.fails ?? 0) >= NUDGE_FAILS || this.rooms.forMember(id).length === 0) { this.away.delete(id); return; }
    if (!this.types(m)) { this.whenBack(id); return; }
    if (this.rooms.waitsNow(id)) { this.after(() => void this.type(id, tries), IN_CALL_MS); return; }
    const last = this.typed.get(id), self = this.byItself(m);
    if (!again && last !== undefined && now - last < TYPED_MS && (m.seen ?? 0) < last) return;
    if (self.how === "at_once") return;
    // Waited for once: an app whose schedule has stopped looks due for ever.
    if (!waited && self.how === "every" && self.next - now < OWN_LOOK_MS) { this.after(() => void this.type(id, tries, again, true), self.next - now + OWN_LOOK_MS); return; }
    this.typed.set(id, now);
    const r = await this.say(n);
    const at = this.rooms.store.member(id)?.nudge;
    if (at === undefined || at.place !== n.place) return;   // changed meanwhile
    if (r.ok) {
      this.away.delete(id);
      if (!again) this.after(() => { if ((this.rooms.store.member(id)?.seen ?? 0) < now) void this.type(id, tries, true); }, UNSEEN_MS);
      this.note(id, true); if (at.fails !== undefined || at.why !== undefined) this.keep(id, { ...at, fails: undefined, why: undefined }); return; }
    this.typed.delete(id);
    this.note(id, false, r.why);
    this.keep(id, { ...at, why: r.why, fails: (at.fails ?? 0) + (PASSING.has(r.why) ? 0 : 1) });
    if (r.why === "locked" || r.why === "offline") { this.whenBack(id); return; }
    this.away.delete(id);
    if (tries + 1 < NUDGE_TRIES) this.after(() => void this.type(id, tries + 1), NUDGE_AGAIN_MS);
  }
  /** One look ahead for each member, however many posts come meanwhile. */
  private whenBack(id: Who): void {
    const a = this.away.get(id) ?? { looks: 0, due: false };
    if (a.due) return;
    this.away.set(id, { looks: a.looks + 1, due: true });
    this.after(() => { const x = this.away.get(id); if (x !== undefined) x.due = false; void this.type(id); }, a.looks < AWAY_SOON ? AWAY_MS : AWAY_LONG_MS);
  }
  private async say(n: Nudge): Promise<NudgeAnswer> {
    if (this.desk === undefined) return { ok: false, why: "offline" };
    try { return await this.desk.say(n.node, { do: "say", place: n.place, lang: n.lang, ...(n.chat !== undefined ? { chat: n.chat } : {}) }); } catch (e) { return { ok: false, why: "failed", detail: errorText(e).slice(0, 200) }; }
  }
  private note(id: Who, ok: boolean, why?: string): void { this.last.set(id, { at: this.o.clock.now(), ok, ...(why !== undefined ? { why } : {}) }); }
  private keep(id: Who, nudge: Nudge | undefined): void { this.rooms.store.editMember(id, { nudge }); }

  /** The owner's choice, tried at once: the line really goes there, and the conversation it went to is the one from now on. */
  async setNudge(id: Who, place: NudgePlace, node: string, lang: Nudge["lang"]): Promise<NudgeAnswer> {
    if (this.desk?.pcs().some((p) => p.id === node) !== true) return { ok: false, why: "offline" };
    const r = await this.say({ place, node, lang });
    this.note(id, r.ok, r.ok ? undefined : r.why);
    if (r.ok) { this.typed.set(id, this.o.clock.now()); this.keep(id, { place, node, lang, chat: r.chat }); }
    return r;
  }
  clearNudge(id: Who): void { this.keep(id, undefined); this.typed.delete(id); }

  // ---- MCP Events ----

  listEvents(): unknown {
    return { events: [{
      name: EVENT_NAME, delivery: ["webhook"],
      description: "A post for this AI arrived in the rooms the user's AIs share: it was called by name, given a task, or its own task was answered. Read it whole with the room tool and answer with room_post.",
      inputSchema: { type: "object", properties: { room: { type: "string", description: "Only this room, by name. Without it: every room." } }, additionalProperties: false },
      payloadSchema: {
        type: "object", additionalProperties: false, required: ["room", "post_id", "from", "text"],
        properties: { room: { type: "string" }, post_id: { type: "string" }, from: { type: "string" }, text: { type: "string", description: "The post, or its beginning when it is long." }, is_task: { type: "boolean" }, reply_to: { type: "string" } },
      },
    }] };
  }

  private idOf(member: string, url: string, args: unknown): string { return `sub_${createHash("sha256").update(canonical([member, url, EVENT_NAME, args])).digest("hex").slice(0, 24)}`; }
  private read(params: unknown): { url: string; args: Sub["args"]; secret?: unknown; ttl?: unknown } {
    const p = isRecord(params) ? params : {}, d = isRecord(p.delivery) ? p.delivery : {}, args = p.arguments ?? {};
    if (p.name !== EVENT_NAME) throw new EventsError(-32602, `there is no event ${JSON.stringify(p.name)}; events/list names them`);
    if (!isRecord(args) || Object.keys(args).some((k) => k !== "room") || (args.room !== undefined && typeof args.room !== "string")) throw new EventsError(-32602, "arguments takes room (a room's name) only");
    if (d.mode !== undefined && d.mode !== "webhook") throw new EventsError(-32602, "delivery.mode must be webhook");
    let u: URL;
    try { u = new URL(String(d.url)); } catch { throw new EventsError(-32602, "delivery.url is not an address"); }
    if (u.protocol !== "https:" || u.username !== "" || u.password !== "") throw new EventsError(-32602, "delivery.url must be a plain https address");
    return { url: u.href, args: args as Sub["args"], secret: d.secret, ttl: p.ttlMs };
  }
  async subscribe(m: Member, params: unknown): Promise<unknown> {
    const { url, args, secret, ttl } = this.read(params), key = typeof secret === "string" && /^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) ? Buffer.from(secret.slice(6), "base64") : undefined;
    if (key === undefined || key.length < 24 || key.length > 64) throw new EventsError(-32602, "delivery.secret must be whsec_ and the base64 of 24 to 64 bytes");
    if (args.room !== undefined) this.rooms.store.room(args.room, m.id);
    this.load();
    const now = this.o.clock.now(), id = this.idOf(m.id, url, args), old = this.subs.get(id);
    if (old === undefined && this.subs.size >= SUBS_MAX) throw new EventsError(-32603, "there are too many subscriptions");
    const s: Sub = { id, member: m.id, url, secret: secret as string, args, until: now + (typeof ttl === "number" && ttl > 0 ? Math.min(TTL_MS, Math.max(60_000, ttl)) : TTL_MS) };
    const proof = canonical([m.id, url, s.secret]);
    if ((this.verified.get(proof) ?? 0) <= now) {
      const challenge = randomBytes(24).toString("base64url"), r = await this.signed(s, `msg_verification_${randomBytes(9).toString("hex")}`, { type: "verification", challenge });
      let back = "";
      try { const j = JSON.parse(r.body) as { challenge?: unknown }; if (typeof j.challenge === "string") back = j.challenge; } catch { /* no challenge in it */ }
      if (!r.ok || back.length !== challenge.length || !timingSafeEqual(Buffer.from(back), Buffer.from(challenge))) throw new EventsError(CALLBACK_FAILED, "the callback address did not answer the challenge", { reason: r.ok ? "challenge_failed" : r.error });
      if (this.verified.size > 1000) this.verified.clear();
      this.verified.set(proof, now + TTL_MS);
    }
    this.subs.set(id, s);
    await this.save();
    return { id, refreshBefore: new Date(s.until).toISOString(), cursor: null, truncated: false, ...(old !== undefined ? { deliveryStatus: { active: true, lastError: old.failed ?? null } } : {}) };
  }
  async unsubscribe(m: Member, params: unknown): Promise<unknown> {
    const { url, args } = this.read(params);
    this.load();
    if (this.subs.delete(this.idOf(m.id, url, args))) await this.save();
    return {};
  }

  private signed(s: Sub, id: string, body: unknown): Promise<PostResult> {
    const text = JSON.stringify(body), at = String(Math.floor(this.o.clock.now() / 1000)), mac = createHmac("sha256", Buffer.from(s.secret.slice(6), "base64")).update(`${id}.${at}.${text}`).digest("base64");
    return this.out(s.url, { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": at, "webhook-signature": `v1,${mac}`, "x-mcp-subscription-id": s.id }, text);
  }
  private async sendEvent(s: Sub, p: Post, tries = 0): Promise<void> {
    const { store } = this.rooms, text = p.summary ?? p.text;
    const r = await this.signed(s, `evt_${p.id}`, {
      eventId: `evt_${p.id}`, name: EVENT_NAME, timestamp: new Date(p.at).toISOString(), cursor: null,
      data: { room: store.rooms.get(p.room)?.name ?? "", post_id: p.id, from: p.by === OWNER ? "the user" : store.nameOf(p.by), text: text.length > 2000 ? `${text.slice(0, 2000)}...` : text, ...(p.task !== undefined ? { is_task: true } : {}), ...(p.reply !== undefined ? { reply_to: p.reply } : {}) },
    });
    if (r.ok) delete s.failed; else s.failed = r.error ?? "http_other";
    this.last.set(s.member, { at: this.o.clock.now(), ok: r.ok, ...(r.ok ? {} : { why: r.status !== undefined ? `HTTP ${r.status}` : r.error ?? "failed" }) });
    // Gone for good: the app ended the subscription without a word.
    if (r.status === 410 || r.status === 404) { this.subs.delete(s.id); await this.save().catch(() => undefined); return; }
    if (!r.ok && tries < RETRY_MS.length && this.subs.has(s.id)) this.after(() => void this.sendEvent(s, p, tries + 1), RETRY_MS[tries]!);
  }

  // ---- the watch address ----

  /** The member's watch address, made the first time; `fresh` makes a new one and ends the old. */
  watchUrl(m: Member, fresh = false): string | undefined {
    const base = this.rooms.links.base;
    if (base === undefined) return undefined;
    if (m.watch === undefined || fresh) this.rooms.store.editMember(m.id, { watch: randomBytes(24).toString("base64url") });
    return `${base()}${WATCH_PATH}${m.watch}`;
  }
  /** What waits for the member a watch token belongs to, at once or as soon as something does; undefined for no such token. */
  async watch(token: string, seconds: number, gone: AbortSignal): Promise<{ waiting: number; latest: string } | undefined> {
    const { store } = this.rooms, given = Buffer.from(token);
    const m = [...store.members.values()].find((x) => x.watch !== undefined && x.watch.length === given.length && timingSafeEqual(Buffer.from(x.watch), given));
    if (m === undefined || !this.rooms.enabled()) return undefined;
    const now = (): { waiting: number; latest: string } => {
      const l = m.on ? this.rooms.forMember(m.id) : [], last = l.at(-1);
      if (last === undefined) return { waiting: 0, latest: NOTHING };
      // A script wakes its AI when latest changed. One wake can fail: the name changes again while the post stays unread.
      const told = REMIND_MS.filter((ms) => this.o.clock.now() - last.at >= ms).length;
      return { waiting: l.length, latest: told === 0 ? last.id : `${last.id}.${told + 1}` };
    };
    this.polled(m.id);
    if (seconds > 0 && now().waiting === 0) {
      await new Promise<void>((done) => {
        const end = (): void => { clearTimeout(timer); off(); gone.removeEventListener("abort", end); done(); };
        const off = store.onPost(() => { if (now().waiting > 0) end(); }), timer = setTimeout(end, Math.min(seconds, WATCH_WAIT_MAX_S) * 1000);
        gone.addEventListener("abort", end, { once: true });
      });
      this.polled(m.id);
    }
    return now();
  }
}
