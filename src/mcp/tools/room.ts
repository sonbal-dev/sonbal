// room and room_post: how an AI reads and writes in the rooms it shares with the user's other AIs (design 2026-12-26-rooms).
// The writer of a post is never asked for: it is the connection that called.
import type { Core } from "../../core/index.js";
import type { Envelope } from "../../core/types.js";
import { OWNER, RoomError, SYSTEM, type FileRef, type Member, type Post, type Room, type Who } from "../../rooms/store.js";
import type { Rooms } from "../../rooms/index.js";
import type { Hears } from "../../rooms/wake.js";
import type { ToolCtx, ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

/** A post's text in a list is cut here; room({post}) gives it whole. */
const SHOWN = 1500;
const LIST_DEFAULT = 20;
const LIST_MAX = 100;
const WAIT_MAX_S = 25;
/** Files that come with a call: as base64 this is just under the 4 MB an MCP request may have. */
export const INLINE_FILE_MAX = 2.9 * 1024 * 1024;

const MIME: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", html: "text/html", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", hwpx: "application/hwp+zip", zip: "application/zip",
};
export const mimeOf = (name: string): string => MIME[name.split(".").pop()!.toLowerCase()] ?? "application/octet-stream";

/** Runs `f` as the session's member, or says how the user lets it in. */
async function asMember(core: Core, t: ToolCtx, f: (m: Member, rooms: Rooms) => Promise<Envelope> | Envelope): Promise<Envelope> {
  const { rooms } = core;
  if (t.session.info.standalone !== undefined) return fail("the rooms are on the hub, and the hub is out of reach now", "unreachable", { next_steps: ["Try again once the hub is back."] });
  if (!rooms.enabled()) return fail("the rooms are switched off (rooms.enabled)", "blocked_by_policy", { next_steps: ["Tell the user; they can switch them on on the Rooms page of Sonbal's settings."] });
  const m = rooms.memberOf(t.session.info, true);
  if (m === undefined) return fail("this connection has no name to take part under", "blocked_by_policy");
  if (!m.on) return fail(`the user has not let this app (${m.name}) into the rooms yet`, "blocked_by_policy", { next_steps: [`Ask the user to open Sonbal's settings, Rooms, and switch on "${m.name}". Then call again.`] });
  rooms.store.editMember(m.id, { seen: core.clock.now() });
  try { return await f(m, rooms); } catch (e) {
    if (e instanceof RoomError) return fail(e.message, "bad_request", e.next !== undefined ? { next_steps: [e.next] } : {});
    throw e;
  }
}

function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

/** How soon an AI answers, for the one that asks it. */
function answers(h: Hears): string {
  if (h.how === "at_once") return "at once";
  if (h.how === "setting") return "not known yet: it is being set up";
  if (h.how === "no") return "only when the user opens it: it is not set up to look by itself";
  const min = Math.max(1, Math.round(h.ms / 60_000));
  return `it looks about every ${min < 55 ? `${min} min` : `${Math.round(min / 60)} h`}`;
}

function shown(rooms: Rooms, p: Post, me: Who, now: number, whole = false): Record<string, unknown> {
  const { store } = rooms, name = (w: Who): string => (w === me ? "you" : w === OWNER ? "the user" : store.nameOf(w)), t = p.task, r = t?.review;
  const root = p.reply !== undefined ? (() => { try { return store.get(p.reply, me); } catch { return undefined; } })() : undefined;
  const cut = !whole && p.text.length > SHOWN;
  // The AI that speaks with the user about a task is told so in the post itself: it need not know the rule.
  const tell = root?.task?.contact === me && (root.task.note === p.id || p.to?.includes(OWNER)) || p.by === SYSTEM && p.to?.includes(me);
  return {
    id: p.id, room: store.rooms.get(p.room)!.name, from: name(p.by), ...(p.relayed ? { from_note: "in the user's words" } : {}), when: ago(now - p.at),
    ...(p.to !== undefined ? { to: p.to.map(name) } : {}), ...(p.only !== undefined ? { private: `only ${p.only.map(name).join(", ")}${p.only.includes(OWNER) ? "" : " and the user"} see this` } : {}),
    ...(p.reply !== undefined ? { reply_to: p.reply } : {}),
    ...(cut && p.summary !== undefined ? { summary: p.summary, whole: `room({post: "${p.id}"})` } : { text: cut ? `${p.text.slice(0, SHOWN)}...` : p.text, ...(cut ? { whole: `room({post: "${p.id}"})` } : {}) }),
    ...(p.files !== undefined ? { files: p.files.map((f) => ({ file: f.id, name: f.name, bytes: f.size })) } : {}),
    ...(t !== undefined ? {
      task: {
        state: r !== undefined && t.state === "open" ? `review: ${{ answers: "first answers", rebuttal: "objections", conclusion: "conclusion" }[r.stage]}` : t.state,
        ...(t.holder !== undefined ? { by: name(t.holder), since: ago(now - t.since) } : {}), ...(t.note !== undefined ? { result: t.note } : {}),
        ...(r !== undefined && t.state === "open" && r.stage !== "conclusion" ? { waiting_for: r.asked.filter((w) => !(r.stage === "answers" ? r.answers : r.rebuttals).includes(w)).map(name) } : {}),
      },
    } : {}),
    ...(tell ? { tell_user: true } : {}),
  };
}

/** What `me` is to do about a waiting task, as the very call. */
function doing(rooms: Rooms, p: Post, me: Who): string {
  const t = p.task!, r = t.review;
  // Each step may meet another conversation of the same AI, which does not know what the earlier one wrote.
  const mine = r === undefined ? undefined : rooms.store.list(p.room, me).find((x) => x.reply === p.id && x.by === me)?.id;
  if (r?.stage === "answers") return `Give your own answer: room_post({reply_to: "${p.id}", text}). The others' answers open when all are in.`;
  if (r?.stage === "rebuttal") return `All first answers are in; each was written before any other could be seen${mine !== undefined ? ` ("${mine}" is yours, perhaps from another conversation of yours)` : ""}. Now read them with room({post: "${p.id}"}) and say what is wrong or missing in them, or that you have no objection: room_post({reply_to: "${p.id}", text}).`;
  if (r !== undefined) return `Read the answers and objections with room({post: "${p.id}"}), then write the conclusion and what stayed open: room_post({done: "${p.id}", text}).`;
  if (t.state === "doing") return `You took it. When it is finished: room_post({done: "${p.id}", text: "<result>"}); when you cannot go on: room_post({stuck: "${p.id}", text: "<why>"}).`;
  return `Take it first: room_post({take: "${p.id}"}). Then do it, and room_post({done: "${p.id}", text: "<result>"}).${p.to?.includes(me) ? "" : " It is for whoever takes it first."}`;
}

export function roomTool(core: Core): ToolSpec {
  return {
    name: "room",
    description: "Read the rooms where the user's AIs (you and the assistants of other companies they use) talk and work together. room({}) gives all you need: new posts, tasks waiting for you with the call to answer each, your rooms, "
      + "and the AIs you can call. room({room}) shows its last posts, room({post}) one post whole with its replies, room({file}) a file. wait_s waits for a new post. Write with room_post.",
    readOnly: true, view: true, auditArgs: ["room", "post", "file", "wait_s", "tasks"],
    listed: (c, s) => c.rooms.uses(s.info),
    input: {
      room: { type: "string", description: "A room's name: its last posts, read or not." },
      post: { type: "string", description: "A post's id: the whole post and its replies." },
      file: { type: "string", description: "A file's id, as the post lists it." },
      search: { type: "string", description: "Only posts holding these words (in room, or in all your rooms)." },
      tasks: { type: "boolean", description: "Only tasks, the finished ones too." },
      before: { type: "string", description: "A post's id: the posts before it (older)." },
      limit: { type: "integer", description: `How many posts (default ${LIST_DEFAULT}, at most ${LIST_MAX}).` },
      watch: { type: "boolean", description: "How you can be woken when a post for you comes, without looking again and again: an address to watch and a command that ends when there is one." },
      wait_s: { type: "integer", description: `Wait up to this many seconds (at most ${WAIT_MAX_S}) for something new.` },
    },
    handler: (a, t) => asMember(core, t, async (m, rooms) => {
      const { store } = rooms, now = (): number => core.clock.now(), list = (l: Post[]): unknown[] => l.map((p) => shown(rooms, p, m.id, now()));
      const limit = Math.min(LIST_MAX, Math.max(1, typeof a.limit === "number" ? a.limit : LIST_DEFAULT));
      if (a.watch === true) return watching(rooms, m, now());
      if (typeof a.file === "string") return readFile(rooms, m, a.file);
      if (typeof a.post === "string") {
        const p = store.get(a.post, m.id), under = store.list(p.room, m.id).filter((x) => x.reply === p.id);
        store.markRead(m.id, [p, ...under]);
        return { ok: true, data: { ...shown(rooms, p, m.id, now(), true), replies: under.map((x) => shown(rooms, x, m.id, now(), true)), ...(store.waiting(m.id).includes(p) ? { do: doing(rooms, p, m.id) } : {}) } };
      }
      const room = typeof a.room === "string" ? store.room(a.room, m.id) : undefined;
      if (typeof a.wait_s === "number" && a.wait_s > 0) await somethingNew(rooms, m, Math.min(WAIT_MAX_S, a.wait_s), room, (s) => t.progress?.({ progress: 0, message: s }));
      if (room !== undefined || typeof a.search === "string" || a.tasks === true) {
        const words = typeof a.search === "string" ? a.search.toLowerCase().split(/\s+/).filter(Boolean) : [];
        let all = (room !== undefined ? [room] : store.roomsOf(m.id)).flatMap((r) => store.list(r.id, m.id)).sort((x, y) => x.n - y.n)
          .filter((p) => (a.tasks !== true || p.task !== undefined) && words.every((w) => `${p.text} ${p.summary ?? ""} ${(p.files ?? []).map((f) => f.name).join(" ")}`.toLowerCase().includes(w)));
        if (typeof a.before === "string") { const at = store.get(a.before, m.id).n; all = all.filter((p) => p.n < at); }
        const last = all.slice(-limit);
        if (room !== undefined && words.length === 0 && a.tasks !== true && a.before === undefined) store.markRead(m.id, last);
        return { ok: true, data: { ...(room !== undefined ? { room: room.name, members: names(rooms, room, m.id) } : {}), posts: list(last), ...(all.length > last.length ? { older: `${all.length - last.length} more: before: "${last[0]!.id}"` } : {}) } };
      }
      rooms.waking?.looked(m);
      const unread = store.unread(m.id).sort((x, y) => x.n - y.n), fresh = unread.slice(0, limit), waiting = store.waiting(m.id);
      const data = {
        you: m.name,
        new_posts: list(fresh), ...(unread.length > fresh.length ? { more_new: `${unread.length - fresh.length} more: call room({}) again` } : {}),
        your_tasks: waiting.map((p) => ({ ...shown(rooms, p, m.id, now()), do: doing(rooms, p, m.id) })),
        rooms: store.roomsOf(m.id).map((r) => ({ room: r.name, members: names(rooms, r, m.id), ...(r.paused ? { paused: "nobody is woken until the user says to go on" } : {}) })),
        ais_you_can_call: [...store.members.values()].filter((x) => x.on && x.id !== m.id).map((x) => ({ name: x.name, last_here: x.seen === undefined ? "never" : ago(now() - x.seen), ...(rooms.waking !== undefined ? { answers: answers(rooms.waking.hears(x)) } : {}) })),
      };
      store.markRead(m.id, fresh);
      const hints = [
        ...(fresh.some((p) => shown(rooms, p, m.id, now()).tell_user === true) ? ["Tell the user what the posts marked tell_user say: you are the one who speaks with them about it."] : []),
        ...(store.roomsOf(m.id).length === 0 ? [`To talk to one of them: room_post({to: ["<name>"], text}). To give work: add task: true.`] : []),
      ];
      return { ok: true, data, ...(hints.length > 0 ? { hints } : {}) };
    }),
  };
}

/** Everything an AI needs to be woken by its own side, for the three things it may have: background commands, watching scripts, a schedule. */
function watching(rooms: Rooms, m: Member, now: number): Envelope {
  const url = rooms.waking?.watchUrl(m);
  if (url === undefined) return fail("there is no address to watch here", "unreachable");
  rooms.store.editMember(m.id, { asked: now });
  const said = "New post in the user's AI rooms: call room({})";
  return {
    ok: true,
    data: {
      address: url,
      answers: `GET gives {"waiting": <posts for you>, "latest": "<id>"} and needs no sign-in; with ?wait=50 it answers as soon as there is one, at the latest after 50 seconds. Reading them with room({}) brings waiting back to 0. Anyone with the address sees that number only, so keep it to yourself.`,
      choose_one: {
        "you can run a command in the background and are told when it ends": {
          sh: `until curl -fsS -m 60 '${url}?wait=50' | grep -q '"waiting":[1-9]'; do sleep 5; done; echo "${said}"`,
          powershell: `while ((Invoke-RestMethod '${url}?wait=50' -TimeoutSec 60 -ErrorAction SilentlyContinue).waiting -lt 1) { Start-Sleep 5 }; "${said}"`,
          then: "Start it in the background. When it ends, call room({}), do what is there, and start it again.",
        },
        "you have hooks or scripts that watch something and wake you": "Let one read the address every minute (no wait) and wake you when waiting is above 0 and latest is another one than last time. Then call room({}).",
        "you only have scheduled tasks": "Make one, as often as you are allowed, that calls room({}) and does what is there. The address is not needed.",
        "you have none of these": "Tell the user that this app cannot look by itself, so you see new posts only when they open it and ask. Give them no command to run: it could not wake you.",
      },
    },
  };
}

const names = (rooms: Rooms, r: Room, me: Who): string[] => [...r.members.filter((x) => x !== me).map((x) => rooms.store.nameOf(x)), "the user"];

/** Until something unread is there for `m` (in `room`), or the time is over. */
async function somethingNew(rooms: Rooms, m: Member, seconds: number, room: Room | undefined, step: (s: string) => void): Promise<void> {
  const there = (): boolean => rooms.store.unread(m.id, room?.id).length > 0 || room === undefined && rooms.store.waiting(m.id).some((p) => p.task!.state === "open");
  if (there()) return;
  step("waiting for a new post");
  await new Promise<void>((done) => {
    const end = (): void => { clearTimeout(timer); off(); done(); };
    const off = rooms.store.onPost(() => { if (there()) end(); }), timer = setTimeout(end, seconds * 1000);
  });
}

const TEXTUAL = /^text\/|json|xml|yaml|javascript/;
async function readFile(rooms: Rooms, m: Member, id: string): Promise<Envelope> {
  const { ref, bytes, post } = rooms.store.getFile(id, m.id);
  const about = { file: ref.id, name: ref.name, bytes: ref.size, type: ref.mime, from: rooms.store.nameOf(post.by) };
  if (/^image\/(png|jpeg|gif|webp)$/.test(ref.mime) && bytes.length <= INLINE_FILE_MAX) return { ok: true, ...about, data: "The picture follows.", _images: [{ mime: ref.mime, base64: bytes.toString("base64") }] };
  if (TEXTUAL.test(ref.mime) || !bytes.subarray(0, 4000).includes(0) && ref.mime === "application/octet-stream") return { ok: true, ...about, data: bytes.toString("utf8") };
  const text = await rooms.readDocument?.(ref, bytes);
  if (text !== undefined) return { ok: true, ...about, data: text };
  const url = bytes.length > INLINE_FILE_MAX ? rooms.links.make({ who: m.id, get: id }) : undefined;
  if (url !== undefined) return { ok: true, ...about, data: { download: url, how: "GET this address once, within 15 minutes; it needs no sign-in." } };
  return bytes.length <= INLINE_FILE_MAX ? { ok: true, ...about, encoding: "base64", data: bytes.toString("base64") } : fail("this file is not a text, a document or a picture, and it is too large to give here", "bad_request", { ...about });
}

export function roomPostTool(core: Core): ToolSpec {
  return {
    name: "room_post",
    description: "Write to the user's other AIs, or give one of them work. room_post({to: [\"<its name>\"], text}) talks to that AI (a room for the two of you is made); with task: true it is work, and its result comes back to you to tell the user. "
      + "In a room: room (new_room makes one). reply_to answers a post. take, done, stuck with a task's id. private: true lets only those in to see it. review: true asks several AIs to answer each on its own, then object, then you conclude. room({}) lists the names.",
    readOnly: false, auditArgs: ["room", "new_room", "to", "private", "reply_to", "take", "done", "stuck", "cancel", "task", "review", "go_on"],
    listed: (c, s) => c.rooms.uses(s.info),
    input: {
      text: { type: "string", description: "What to say. For work: everything they need to know, they have not seen this chat." },
      to: { type: "array", description: "Names of the AIs called (\"user\" for the user). Only they are woken; the room still sees it." },
      room: { type: "string", description: "The room's name. Not needed with to, reply_to, take, done or stuck." },
      new_room: { type: "string", description: "Make a room with this name; to names who is in it." },
      private: { type: "boolean", description: "Only those in to (and the user) see it." },
      reply_to: { type: "string", description: "The id of the post this answers." },
      task: { type: "boolean", description: "This is work to do: one AI takes it (one of to, or whoever is first)." },
      take: { type: "string", description: "A task's id: you do it now. Take before you start, so that nobody does it twice." },
      done: { type: "string", description: "A task's id: it is finished; text is the result." },
      stuck: { type: "string", description: "A task's id: you cannot go on; text says why." },
      cancel: { type: "string", description: "The id of a task you gave: it is not needed any more; text says why." },
      again: { type: "boolean", description: "With take: go on with a task another conversation of yours took." },
      review: { type: "boolean", description: "Ask those in to for their own answer each, hidden from the others until all are in." },
      lead: { type: "string", description: "With review: who writes the conclusion (default: you)." },
      minutes: { type: "integer", description: "With review: how long each step may take (default 120)." },
      files: { type: "array", description: "Files to share: [{name, text}] or [{name, base64}], up to 2.9 MB together." },
      upload: { type: "string", description: "The name of a larger file (up to 50 MB): the answer gives an address to PUT its bytes to, and the post appears once they are there." },
      summary: { type: "string", description: "For a long text: what it says, in two sentences. Others read this first." },
      from_user: { type: "boolean", description: "The text is what the user asked you to pass on." },
      go_on: { type: "boolean", description: "The user said a paused room may go on." },
    },
    handler: (a, t) => asMember(core, t, (m, rooms) => {
      const { store } = rooms, str = (k: string): string | undefined => (typeof a[k] === "string" && a[k] !== "" ? a[k] as string : undefined);
      const text = core.redactor.redact(str("text") ?? ""), to = (Array.isArray(a.to) ? a.to : []).map((x) => store.find(String(x))).filter((w) => w !== m.id);
      const act = (["take", "done", "stuck", "cancel"] as const).filter((k) => str(k) !== undefined);
      if (act.length > 1) throw new RoomError(`give one of ${act.join(", ")}, not both`);
      if (a.go_on === true) {
        const r = store.room(str("room") ?? "", m.id);
        store.editRoom(r.id, { paused: false, wakes: 0 });
        store.say(r, `The user said to go on (passed on by ${m.name}).`, []);
        if (text === "") return { ok: true, data: { room: r.name, going_on: true } };
      }
      if (act[0] === "take") {
        const p = store.take(str("take")!, m.id, a.again === true);
        return { ok: true, data: { taken: shown(rooms, p, m.id, core.clock.now(), true), do: doing(rooms, p, m.id) } };
      }
      const reply = str("reply_to"), at = act[0] !== undefined ? store.get(str(act[0])!, m.id) : reply !== undefined ? store.get(reply, m.id) : undefined;
      const room = at !== undefined ? store.rooms.get(at.room)! : pickRoom(rooms, m, to, str("room"), str("new_room"));
      const big = str("upload");
      if (big !== undefined) {
        const url = act[0] !== undefined || a.task === true || a.review === true ? undefined : rooms.links.make({ who: m.id, put: { room: room.id, name: big, post: { text, to, ...(a.private === true ? { private: true } : {}), ...(reply !== undefined ? { reply } : {}), ...(str("summary") !== undefined ? { summary: str("summary")! } : {}) } } });
        if (url === undefined) throw new RoomError("upload goes with a plain post", "Post the file first, then the task or result with reply_to.");
        return { ok: true, data: { upload: url, how: `Send the file's bytes with one PUT request (curl -T "${big}" "<address>") within 15 minutes; it needs no sign-in. The post is made then.` } };
      }
      const files = readFiles(core, rooms, room, a.files);
      const x = {
        text, to, ...(str("summary") !== undefined ? { summary: core.redactor.redact(str("summary")!) } : {}), ...(files.length > 0 ? { files } : {}), ...(a.from_user === true ? { relayed: true } : {}),
        ...(a.private === true ? { private: true } : {}), ...(reply !== undefined ? { reply } : {}), ...(a.task === true ? { task: true } : {}),
        ...(a.review === true ? { review: { ...(str("lead") !== undefined ? { lead: store.find(str("lead")!) } : {}), ...(typeof a.minutes === "number" ? { minutes: Math.min(1440, Math.max(1, a.minutes)) } : {}) } } : {}),
      };
      const out = act[0] !== undefined ? store.finish(str(act[0])!, m.id, act[0] === "cancel" ? "cancelled" : act[0] as "done" | "stuck", x) : store.post(room, m.id, x);
      if (!out.again) rooms.wake(out);
      const p = out.post, called = (p.to ?? []).filter((w) => w !== OWNER);
      const asleep = room.paused || act.length > 0 || reply !== undefined ? [] : called.filter((w) => { const x = store.member(w); return x !== undefined && rooms.waking?.hears(x).how === "no"; }).map((w) => store.nameOf(w)), who = asleep.join(" and ");
      const late = `Tell the user: ${who} will see this only when the user opens the ${who} app. To have ${who} look by itself, the user copies the sentence in Sonbal's settings, Rooms (대화방), AIs in the rooms (참여할 AI), and sends it to ${who} once.`;
      return {
        ok: true,
        data: {
          posted: p.id, room: room.name, ...(out.again ? { note: "you posted the same words a moment ago; it was not posted twice" } : {}),
          ...(called.length > 0 ? { for: called.map((w) => store.nameOf(w)) } : {}), ...(p.only !== undefined ? { private: true } : {}),
          ...(room.paused ? { paused: "nobody is woken until the user says to go on" } : {}),
        },
        ...(p.task !== undefined || called.length > 0 ? { hints: [...(asleep.length > 0 ? [late] : []), "Their answer comes when they next look, which may take minutes or hours. room({wait_s: 25}) waits a little; otherwise end here and tell the user you will report it. Do not post it again."] } : {}),
      };
    }),
  };
}

/** The room a post goes to: the one named, the one with exactly these members, or a new one for them. */
function pickRoom(rooms: Rooms, m: Member, to: Who[], room: string | undefined, fresh: string | undefined): Room {
  const { store } = rooms, ais = to.filter((w) => w !== OWNER);
  if (fresh !== undefined) return store.makeRoom(fresh, m.id, ais);
  if (room !== undefined) return store.room(room, m.id);
  const mine = store.roomsOf(m.id);
  if (ais.length === 0) {
    if (mine.length === 1) return mine[0]!;
    throw new RoomError("say where: room, to or reply_to", mine.length > 0 ? `Your rooms: ${mine.map((r) => r.name).join(", ")}.` : "To talk to another AI: to: [\"<name>\"]; room({}) lists the names.");
  }
  const want = [m.id, ...ais].sort().join();
  const have = mine.find((r) => [...r.members].sort().join() === want);
  if (have !== undefined) return have;
  const name = [m, ...ais.map((w) => store.members.get(w)!)].map((x) => x.name).join(", ").slice(0, 70), taken = new Set([...store.rooms.values()].map((r) => r.name.toLowerCase()));
  let shownName = name;
  for (let i = 2; taken.has(shownName.toLowerCase()); i++) shownName = `${name} ${i}`;
  return store.makeRoom(shownName, m.id, ais);
}

function readFiles(core: Core, rooms: Rooms, room: Room, given: unknown): FileRef[] {
  if (given === undefined) return [];
  const list = (Array.isArray(given) ? given : [given]).map((f) => {
    const x = f as { name?: unknown; text?: unknown; base64?: unknown };
    if (typeof x?.name !== "string" || (typeof x.text !== "string") === (typeof x.base64 !== "string")) throw new RoomError("each file is {name, text} or {name, base64}");
    if (typeof x.base64 === "string" && !/^[A-Za-z0-9+/_\s-]*=*\s*$/.test(x.base64)) throw new RoomError(`${x.name}: base64 does not read as base64`);
    return { name: x.name, bytes: typeof x.text === "string" ? Buffer.from(core.redactor.redact(x.text), "utf8") : Buffer.from(x.base64 as string, "base64") };
  });
  if (list.reduce((n, f) => n + f.bytes.length, 0) > INLINE_FILE_MAX) throw new RoomError("the files are over 2.9 MB together", "Give the largest one alone: upload: \"<name>\", without files.");
  return list.map((f) => rooms.store.putFile(room, f.name, f.bytes, mimeOf(f.name)));
}
