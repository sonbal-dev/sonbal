// The rooms as the rest of Sonbal sees them: which connection is which member, the line other answers carry when
// something waits, and waking. The rules themselves are in store.ts.
import { FACE_MAX, FaceFiles, pictureType, siteIcon, sitesOf, type FaceNet } from "./faces.js";
import { join } from "node:path";
import type { Clock, SessionInfo } from "../core/types.js";
import { BRAND } from "../brand.js";
import { errorText } from "../core/util.js";
import type { Waker } from "./wake.js";
import { FileLinks } from "./links.js";
import { RoomError, RoomStore, type FileRef, type Member, type Post, type Posted, type Who } from "./store.js";

export interface RoomsOptions {
  clock: Clock; warn: (m: string) => void;
  config: () => { enabled: boolean; wake_limit: number; file_mb: number; room_mb: number };
  /** The tool lists change when a member is switched on or off. */
  changed: () => void;
}

/** How soon the same waiting line may be said again. */
const SAY_AGAIN_MS = 10 * 60_000;
const TICK_MS = 60_000;
/** An AI that waits calls again within this long, or it has left. */
const BETWEEN_CALLS_MS = 30_000;

/** A program's own name as a person reads it: "claude-code" is "Claude Code". A name with capitals or spaces stays. */
export function readable(client: string): string {
  if (!/^[a-z0-9]+([-_][a-z0-9]+)*$/.test(client)) return client;
  const words = client.split(/[-_]/);
  if (words.length > 1 && words.at(-1) === BRAND.serverName) words.pop();   // some programs add the name of the server they connect to
  return words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
}
/** "<client> via <PC>" (mcp/server.ts) in its parts; undefined when it names no client: the PC's own connection is no AI. */
function onPc(name: string): { client: string; pc: string } | undefined {
  const at = name.lastIndexOf(" via ");
  return at > 0 ? { client: name.slice(0, at).trim(), pc: name.slice(at + 5).trim() } : undefined;
}
const pcName = (x: { client: string; pc: string }): string => `${readable(x.client)} (${x.pc})`;

/** What tells a connection apart: one member for each app that signed in, each token, and each app on a PC. */
export function identityOf(s: SessionInfo): { name: string; keys: string[] } | undefined {
  if (s.app !== undefined) {
    const { grant, client_id, name, personal } = s.app, shown = name ?? "unnamed app";
    // Signing in again makes a new connection, often under a new client id: the name the owner approved carries over.
    return { name: shown, keys: personal ? [`grant:${grant}`, `token:${shown}`] : [`grant:${grant}`, `client:${client_id}`, `app:${shown}`] };
  }
  const client = (s.client ?? "").trim();
  if (client === "" || s.route === "admin" || s.route === "cli" || s.via !== undefined) return undefined;
  if (s.route !== "attached") return { name: readable(client), keys: [`local:${client}`] };
  const x = onPc(client);
  return x === undefined ? undefined : { name: pcName(x), keys: [`pc:${s.node ?? ""}:${x.client}`] };
}

/** A picture is asked for again after so long; a site that gave none is asked sooner. */
const FACE_MS = 30 * 86_400_000, NO_FACE_MS = 86_400_000;

export class Rooms {
  readonly store: RoomStore;
  readonly faces: FaceFiles;
  /** How the sites are asked for a picture; undefined (as in the tests): they are not. */
  faceNet: FaceNet | undefined = {};
  private asking = false;
  private readonly said = new Map<Who, { line: string; at: number }>();
  private timer?: NodeJS.Timeout;
  /** A document (PDF, DOCX, XLSX, HWPX) as text; undefined when it is none. Set by the core. */
  readDocument?: (f: FileRef, bytes: Uint8Array) => Promise<string | undefined>;
  /** Who waits in a call of its own right now, and when the last such call ended. */
  private readonly held = new Map<Who, { calls: number; ended: number }>();
  readonly links = new FileLinks(() => this.o.clock.now());
  /** The ways of waking (wake.ts); set by the core. */
  waking?: Waker;
  /** Sends one wake-up. */
  waker: (who: Who, posted: Posted) => void = (who, posted) => this.waking?.wake(who, posted);

  constructor(home: string, private readonly o: RoomsOptions) {
    this.faces = new FaceFiles(join(home, "rooms", "faces"));
    this.store = new RoomStore(join(home, "rooms"), { now: () => o.clock.now(), warn: o.warn, limits: o.config });
  }

  /** `id` waits in a call until the returned function is run: a post reaches it in that call, so nothing need wake it. */
  hold(id: Who): () => void {
    const h = this.held.get(id) ?? { calls: 0, ended: 0 };
    this.held.set(id, h); h.calls++;
    return () => { h.calls--; h.ended = this.o.clock.now(); };
  }
  /** Whether it stands waiting in a call. */
  waitsNow(id: Who): boolean { return (this.held.get(id)?.calls ?? 0) > 0; }
  /** ...or did a moment ago: between two waiting calls an AI is still in the talk. */
  inTalk(id: Who): boolean { const h = this.held.get(id); return h !== undefined && (h.calls > 0 || this.o.clock.now() - h.ended < BETWEEN_CALLS_MS); }

  enabled(): boolean { return this.o.config().enabled; }
  /** Members written down before names were made readable, and the PCs' own connections that were taken for AIs. */
  private tidy(): void {
    const { members, rooms } = this.store;
    for (const m of [...members.values()]) {
      const local = m.keys.find((k) => k.startsWith("local:"))?.slice(6), pc = m.keys.some((k) => k.startsWith("pc:")), x = onPc(m.name);
      if (pc && x === undefined && !m.on && m.keys.some((k) => k.startsWith("pc:") && k.endsWith(`:${m.name}`)) && ![...rooms.values()].some((r) => r.members.includes(m.id))) { this.store.removeMember(m.id); continue; }
      const name = pc && x !== undefined ? pcName(x) : local === m.name ? readable(local) : m.name;
      if (name !== m.name) try { this.store.renameMember(m.id, name); } catch { /* another one has it: this one keeps its own */ }
    }
  }
  start(): void {
    this.tidy();
    this.timer ??= setInterval(() => { try { for (const p of this.store.tick()) this.wake(p); this.waking?.tick(); void this.getFaces(); } catch (e) { this.o.warn(`rooms: ${errorText(e)}`); } }, TICK_MS);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  /** The member this session is, or undefined. `make`: an unknown connection becomes one (switched off). */
  memberOf(s: SessionInfo, make = false): Member | undefined {
    const who = identityOf(s);
    if (who === undefined) return undefined;
    const all = [...this.store.members.values()];
    for (const k of who.keys) {
      const m = all.find((x) => x.keys.includes(k));
      if (m === undefined) continue;
      if (s.app?.site !== undefined && m.site !== s.app.site) this.store.editMember(m.id, { site: s.app.site, ...(m.face?.none ? { face: undefined } : {}) });
      if (who.keys.some((x) => !m.keys.includes(x))) this.store.editMember(m.id, { keys: [...new Set([...m.keys, ...who.keys])].slice(-20) });
      return m;
    }
    if (!make) return undefined;
    const m = this.store.addMember(who.name, who.keys);
    if (s.app?.site !== undefined) this.store.editMember(m.id, { site: s.app.site });
    void this.getFaces();
    return this.store.member(m.id) ?? m;
  }
  /** Whether this session may use the rooms now. */
  uses(s: SessionInfo): boolean {
    // A client that lists its tools is known from then on, so the owner finds it on the Chat page and can switch it on.
    return this.enabled() && s.standalone === undefined && this.memberOf(s, true)?.on === true;
  }

  /** Gets the icon of each AI from its app's own site, one after another: also of one that takes no part, for the list of connected apps. */
  async getFaces(): Promise<void> {
    if (this.asking || this.faceNet === undefined || !this.enabled()) return;
    this.asking = true;
    try {
      const now = this.o.clock.now();
      for (const m of [...this.store.members.values()]) {
        if (m.hidden || !m.on && sitesOf(m.name, m.site).length === 0 || m.face?.own || m.face !== undefined && now - m.face.at < (m.face.none ? NO_FACE_MS : FACE_MS)) continue;
        let got: Uint8Array | undefined;
        for (const site of sitesOf(m.name, m.site)) if ((got = await siteIcon(site, this.faceNet)) !== undefined) break;
        const at = this.store.member(m.id);
        if (at === undefined || at.face?.own) continue;   // left, or got a picture from the owner, meanwhile
        if (got !== undefined) this.faces.write(m.id, got);
        // A picture it has stays when its site gives none this time.
        this.store.editMember(m.id, { face: { at: now, ...(got === undefined && (m.face === undefined || m.face.none) ? { none: true as const } : {}) } });
      }
    } catch (e) { this.o.warn(`rooms: an icon could not be kept: ${errorText(e)}`); } finally { this.asking = false; }
  }
  /** The owner's own picture for an AI; without one its site is asked again. */
  setFace(id: string, bytes?: Uint8Array): void {
    if (this.store.member(id) === undefined) throw new RoomError("there is no such member");
    if (bytes === undefined) { this.faces.remove(id); this.store.editMember(id, { face: undefined }); void this.getFaces(); return; }
    if (bytes.length > FACE_MAX || !["image/png", "image/jpeg", "image/webp"].includes(pictureType(bytes) ?? "")) throw new RoomError("that is no picture this page can show", "Choose a PNG, JPEG or WebP file.");
    this.faces.write(id, bytes); this.store.editMember(id, { face: { at: this.o.clock.now(), own: true } });
  }

  switchMember(id: string, on: boolean): Member { const m = this.store.editMember(id, { on, ...(on ? { hidden: undefined } : {}) }); this.o.changed(); void this.getFaces(); return m; }

  /** Wakes who a post is for, unless the AIs have talked among themselves long enough. */
  wake(posted: Posted): void {
    const room = this.store.rooms.get(posted.post.room), limit = this.o.config().wake_limit;
    if (room === undefined || room.paused) return;
    // Work for whoever takes it: one AI is asked at a time.
    if (posted.wake.length === 0) { if (posted.post.task?.state === "open" && posted.post.to === undefined && !posted.again) this.waking?.offer(posted.post); return; }
    if (room.wakes >= limit) {
      this.store.editRoom(room.id, { paused: true });
      const contacts = [...new Set(this.store.list(room.id, "owner").filter((p) => p.task?.state === "open" || p.task?.state === "doing").flatMap((p) => p.task!.contact ?? []))];
      const said = this.store.say(room, `Paused: the AIs woke each other ${limit} times since the owner last spoke. Posts still arrive, but nobody is woken. Ask the user whether to go on; when they say so: room_post({room: ${JSON.stringify(room.name)}, go_on: true}).`, contacts);
      for (const w of contacts) this.waker(w, { post: said, wake: contacts });
      return;
    }
    this.store.editRoom(room.id, { wakes: room.wakes + 1 });
    for (const w of posted.wake) this.waker(w, posted);
  }

  /** New posts that are for this member, not only in its rooms: it is called, or may take the task. */
  forMember(id: Who): Post[] { return this.store.unread(id).filter((p) => p.to?.includes(id) || p.to === undefined && p.task?.state === "open"); }

  /** Who this session can talk to through the rooms: their names, so that "ask Ben" is not looked for elsewhere. */
  others(s: SessionInfo): string[] {
    const m = this.enabled() && s.standalone === undefined ? this.memberOf(s) : undefined;
    return m?.on === true ? [...this.store.members.values()].filter((x) => x.on && x.id !== m.id).map((x) => x.name.replace(/\s+/g, " ")) : [];
  }
  /** What a session is told of them. The user may write a name in another script than the app does. */
  othersLine(s: SessionInfo): string | undefined {
    const names = this.others(s);
    if (names.length === 0) return undefined;
    const list = names.join(", ");
    return `The user's other AIs you can talk to: ${list.length > 200 ? `${list.slice(0, 200)}...` : list} (the user may spell a name in their own language). "Ask / tell / have <name> ..." means room_post({to: ["<name>"], text}), with task: true for work; room({}) shows their answers and what waits for you.`;
  }

  /** The line an answer of another tool carries when posts or tasks wait for this session's member; the same one at most every ten minutes. */
  waitingLine(s: SessionInfo): string | undefined {
    if (!this.enabled()) return undefined;
    const m = this.memberOf(s);
    if (m?.on !== true) return undefined;
    const tasks = this.store.waiting(m.id).filter((p) => p.task!.state === "open").length;
    const posts = this.forMember(m.id).filter((p) => p.task?.state !== "open").length;
    if (posts + tasks === 0) { this.said.delete(m.id); return undefined; }
    const what = [posts > 0 ? `${posts} new post${posts > 1 ? "s" : ""} for you` : "", tasks > 0 ? `${tasks} open task${tasks > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
    const line = `${what} in the user's AI rooms: call room({}) (use("room", {}) when it is not in your list)`, now = this.o.clock.now(), last = this.said.get(m.id);
    if (last?.line === line && now - last.at < SAY_AGAIN_MS) return undefined;
    this.said.set(m.id, { line, at: now });
    return line;
  }
}
