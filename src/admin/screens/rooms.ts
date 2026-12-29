// The Chat page's addresses: /rooms, /api/rooms and its parts, and the one-time file addresses AIs are given (/room-file/).
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { editConfigText } from "../../core/config.js";
import { writeDurable } from "../../core/durable.js";
import { errorText, isRecord } from "../../core/util.js";
import { FILE_LINK_PATH } from "../../rooms/links.js";
import { NUDGE_FAILS, WATCH_PATH } from "../../rooms/wake.js";
import { readPlace } from "../../rooms/nudge/spec.js";
import { OWNER, RoomError, type FileRef, type NewPost, type Room } from "../../rooms/store.js";
import { mimeOf } from "../../mcp/tools/room.js";
import { mayTalk } from "../../server/oauth/scope.js";
import { ADMIN_SESSION, HttpError, needJson, PASS, type AdminContext, type Screen } from "../context.js";
import { roomsPage } from "../ui/rooms.js";

const PAGE = 60;
const JSON_MAX = 1024 * 1024;

/** The request's body, refused past `max`. */
function readBytes(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0, over = false;
    req.on("data", (c: Buffer) => { if (over) return; size += c.length; if (size > max) { over = true; chunks.length = 0; reject(new HttpError(413, `At most ${Math.floor(max / 1048576)} MB at once.`)); return; } chunks.push(c); });
    req.on("end", () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}

/** A file always goes out as a download: what an AI wrote must never run as a page of this address. */
function sendFile(res: ServerResponse, f: { ref: FileRef; bytes: Buffer }): void {
  res.writeHead(200, {
    "content-type": "application/octet-stream", "content-length": f.bytes.length, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.ref.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "cache-control": "no-store", "referrer-policy": "no-referrer",
  });
  res.end(f.bytes);
}

const wrong = (e: unknown): never => { throw e instanceof RoomError ? new HttpError(400, [e.message, e.next].filter(Boolean).join(". ")) : e; };

/** /room-watch/<token>?wait=<s>: how many posts wait for one AI, a number only (rooms/wake.ts). */
export function roomWatchRoute(cx: AdminContext): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void {
  const { core, json } = cx;
  return async (req, res, url) => {
    const gone = new AbortController();
    res.once("close", () => gone.abort());
    const wait = Number(url.searchParams.get("wait") ?? 0);
    const r = req.method === "GET" ? await core.rooms.waking?.watch(url.pathname.slice(WATCH_PATH.length), Number.isFinite(wait) ? wait : 0, gone.signal) : undefined;
    if (!res.destroyed) json(res, r === undefined ? 404 : 200, r ?? { ok: false, error: "There is no such address (any more). Ask for it with room({watch: true})." });
  };
}

/** /room-file/<token>: before the owner's sign-in, the token in the address is the permission. */
export function roomFileRoute(cx: AdminContext): (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void> | void {
  const { core, json } = cx, { rooms } = core;
  return (req, res, path) => {
    const token = path.slice(FILE_LINK_PATH.length), put = req.method === "PUT" || req.method === "POST";
    const link = rooms.enabled() && (put || req.method === "GET") ? rooms.links.use(token, put ? "put" : "get") : undefined;
    if (link === undefined) return json(res, 404, { ok: false, error: "This address was used already, is older than 15 minutes, or takes another method. Ask for a new one with room_post or room." });
    try {
      if ("get" in link) return sendFile(res, rooms.store.getFile(link.get, link.who));
      return readBytes(req, core.config.get().rooms.file_mb * 1048576).then((bytes) => {
        const { room: id, name, post } = link.put, room = rooms.store.rooms.get(id);
        if (room === undefined || !rooms.store.member(link.who)?.on) throw new HttpError(404, "That room is gone.");
        const out = rooms.store.post(room, link.who, { ...post, files: [rooms.store.putFile(room, name, bytes, mimeOf(name))] });
        rooms.wake(out);
        json(res, 200, { ok: true, posted: out.post.id, bytes: bytes.length });
      }).catch(wrong);
    } catch (e) { return wrong(e); }
  };
}

export function roomsScreen(cx: AdminContext): Screen {
  const { core, o, json, html } = cx, { rooms } = core, { store } = rooms;

  function view(): { rooms: { id: string }[]; [k: string]: unknown } {
    // An app that signed in before the rooms were there is not a member yet: the owner sees every connection to choose from.
    const mute = new Set<string>(), grants = o.server?.oauth?.store?.grants() ?? [];
    for (const g of grants) {
      const m = rooms.memberOf({ id: "", client: "", route: "remote", capabilities: {}, app: { grant: g.id, client_id: g.client_id, ...(g.client_name !== undefined ? { name: g.client_name } : {}), ...(g.personal ? { personal: true as const } : {}) } }, true);
      if (m !== undefined) { if (mayTalk(g.limits)) mute.delete(m.id); else mute.add(m.id); }
    }
    const last = (r: Room): number => store.list(r.id, OWNER).at(-1)?.at ?? r.created;
    const lastPost = (r: Room): object => { const p = store.list(r.id, OWNER).at(-1); return p === undefined ? {} : { last: { at: p.at, by: p.by, text: p.text.slice(0, 200) } }; };
    return {
      enabled: rooms.enabled(), rev: rev(), pcs: rooms.waking?.desk?.pcs() ?? [],
      rooms: store.roomsOf(OWNER).sort((a, b) => last(b) - last(a)).map((r) => ({
        id: r.id, name: r.name, members: r.members, ...(r.paused ? { paused: true } : {}), ...(r.note !== undefined ? { note: r.note } : {}), unread: store.unread(OWNER, r.id).length, ...lastPost(r),
        open_tasks: store.tasks(r.id, OWNER).filter((p) => p.task!.state === "open" || p.task!.state === "doing" || p.task!.state === "stuck").length,
      })),
      members: [...store.members.values()].sort((a, b) => Number(b.on) - Number(a.on) || (b.seen ?? 0) - (a.seen ?? 0)).map((m) => ({ id: m.id, name: m.name, on: m.on, ...(mute.has(m.id) ? { mute: true } : {}), ...(m.hidden ? { hidden: true } : {}), ...(m.face !== undefined && !m.face.none ? { face: m.face.at, ...(m.face.own ? { own_face: true } : {}) } : {}), ...(m.seen !== undefined ? { seen: m.seen } : {}), hears: rooms.waking!.hears(m), ...(m.wake ? { wake: m.wake.host } : {}), ...(m.nudge ? { nudge: { place: m.nudge.place, node: m.nudge.node, chat: m.nudge.chat ?? "", ...(m.nudge.why !== undefined ? { why: m.nudge.why } : {}), ...((m.nudge.fails ?? 0) >= NUDGE_FAILS ? { off: true } : {}) } } : {}), ...(rooms.waking!.last.has(m.id) ? { last: rooms.waking!.last.get(m.id) } : {}) })),
    };
  }
  /** The latest posts of a room, or those before one of them, as the page draws them. */
  function postsOf(id: string, before: string | null): { posts: object[]; more: boolean } {
    let list = store.list(id, OWNER);
    if (before !== null) list = list.slice(0, Math.max(0, list.findIndex((p) => p.id === before)));
    const posts = list.slice(-PAGE);
    return { posts: posts.map(({ n: _, ...p }) => ({ ...p, ...(p.to !== undefined || p.by === OWNER ? { read: store.readBy(store.get(p.id, OWNER)) } : {}) })), more: list.length > posts.length };
  }
  const rev = (): string => `${core.started}.${store.rev}`;

  function newPost(b: Record<string, unknown>): { room: Room; x: NewPost } {
    const room = store.rooms.get(String(b.room));
    if (room === undefined) throw new RoomError("that room is gone");
    const to = Array.isArray(b.to) ? b.to.filter((w): w is string => typeof w === "string" && store.member(w) !== undefined) : [];
    return { room, x: { text: core.redactor.redact(typeof b.text === "string" ? b.text : ""), to, ...(b.private === true ? { private: true } : {}), ...(b.task === true ? { task: true } : {}), ...(b.all === true ? { all: true } : {}), ...(typeof b.reply === "string" ? { reply: b.reply } : {}) } };
  }
  const send = ({ room, x }: { room: Room; x: NewPost }): { ok: true; id: string } => { const out = store.post(room, OWNER, x); rooms.wake(out); return { ok: true, id: out.post.id }; };

  function enable(): void {
    const file = core.paths.config; let text = "";
    try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    const r = editConfigText(text, ["rooms", "enabled"], true);
    if ("errors" in r) throw new HttpError(400, r.errors.map((e) => e.message).join("; "));
    mkdirSync(dirname(file), { recursive: true }); writeDurable(file, r.text); core.config.reload();
  }

  const DO: Record<string, (b: Record<string, unknown>) => unknown> = {
    post: (b) => send(newPost(b)),
    make: (b) => ({ ok: true, id: store.makeRoom(String(b.name ?? ""), OWNER, on(b.members)).id }),
    change: (b) => {
      const name = String(b.name ?? "").trim().slice(0, 80), same = [...store.rooms.values()].find((r) => r.id !== b.room && r.name.toLowerCase() === name.toLowerCase());
      if (name === "" || same !== undefined) throw new RoomError(name === "" ? "a room needs a name" : `a room called ${JSON.stringify(name)} is there already`);
      store.editRoom(String(b.room), { name, members: on(b.members) });
      if (typeof b.note === "string") store.setNote(String(b.room), OWNER, core.redactor.redact(b.note));
      return { ok: true };
    },
    pause: (b) => { store.editRoom(String(b.room), { paused: true }); return { ok: true }; },
    go_on: (b) => { store.editRoom(String(b.room), { paused: false, wakes: 0 }); return { ok: true }; },
    delete_room: (b) => { store.removeRoom(String(b.room)); return { ok: true }; },
    ack: (b) => { store.ack(String(b.post), OWNER); return { ok: true }; },
    edit_post: (b) => { store.editPost(String(b.post), OWNER, core.redactor.redact(String(b.text ?? ""))); return { ok: true }; },
    delete_post: (b) => { store.removePost(String(b.post)); return { ok: true }; },
    cancel: (b) => { rooms.wake(store.finish(String(b.post), OWNER, "cancelled", { text: String(b.text ?? "") || "Cancelled." })); return { ok: true }; },
    let_in: (b) => { rooms.switchMember(String(b.member), b.on === true); return { ok: true }; },
    name_ai: (b) => { store.renameMember(String(b.member), String(b.name ?? "")); return { ok: true }; },
    hide_ai: (b) => { rooms.switchMember(String(b.member), false); store.editMember(String(b.member), { hidden: true }); return { ok: true }; },
    face: (b) => { rooms.setFace(String(b.member), typeof b.picture === "string" ? Buffer.from(b.picture, "base64") : undefined); return { ok: true }; },
    wake_set: async (b) => { await rooms.waking!.setTarget(String(b.member), String(b.address ?? ""), String(b.token ?? "")); return { ok: true }; },
    wake_clear: async (b) => { await rooms.waking!.clearTarget(String(b.member)); return { ok: true }; },
    nudge_windows: async (b) => ({ ok: true, windows: (await rooms.waking?.desk?.windows(String(b.node ?? ""))) ?? [] }),
    nudge_set: async (b) => {
      const m = store.member(String(b.member)), place = readPlace(b.place);
      if (m === undefined) throw new RoomError("there is no such member");
      if (typeof place === "string") throw new RoomError(place);
      const r = await rooms.waking!.setNudge(m.id, place, String(b.node ?? ""), b.lang === "en" ? "en" : "ko");
      return { ...r, ok: true, sent: r.ok };
    },
    nudge_clear: (b) => { rooms.waking!.clearNudge(String(b.member)); return { ok: true }; },
    wake_try: async (b) => {
      const m = store.member(String(b.member));
      if (m === undefined) throw new RoomError("there is no such member");
      const r = await rooms.waking!.tryTarget(m);
      return { ok: true, woken: r.ok, ...(r.ok ? {} : { why: r.status !== undefined ? `HTTP ${r.status}` : r.error }) };
    },
    enable: () => { enable(); return { ok: true }; },
  };
  const on = (l: unknown): string[] => (Array.isArray(l) ? l.map(String).filter((w) => store.member(w)?.on) : []);
  const audited = (what: string, note: string): void => { void core.audit.write({ session: ADMIN_SESSION, tool: "admin_rooms", effect: "admin", note: `${what} ${note}`.trim() }).catch((e: unknown) => core.log.error(`audit write for admin_rooms failed: ${errorText(e)}`)); };

  return (v) => {
    const { req, res, url, path, method, lang, needFull } = v;
    if (path !== "/rooms" && !path.startsWith("/api/rooms")) return PASS;
    if (method === "GET" && path === "/rooms") {
      // The page brings the rooms and the open room's posts along, so nothing empty is drawn while they are fetched. Not for a link that opens the keys alone.
      let now: object | undefined;
      if (v.full) {
        const all = view(), r = url.searchParams.get("r"), id = (all.rooms.find((x) => x.id === r) ?? all.rooms[0])?.id;
        now = { all, ...(id !== undefined ? { id, posts: postsOf(id, null) } : {}) };
      }
      return html(res, 200, (n) => roomsPage(cx.frame(v, n, "rooms"), now));
    }
    // What the AIs said is the owner's alone: a link handed to a client for a key does not open it.
    needFull();
    if (method === "GET" && path === "/api/rooms") return json(res, 200, view());
    if (method === "GET" && path === "/api/rooms/rev") return json(res, 200, { rev: rev() });
    if (method === "GET" && path === "/api/rooms/posts") {
      const id = url.searchParams.get("room") ?? "", before = url.searchParams.get("before");
      if (before === null) store.markRead(OWNER, store.unread(OWNER, id));
      return json(res, 200, postsOf(id, before));
    }
    if (method === "GET" && path === "/api/rooms/face") {
      const f = /^m_[a-z0-9]+$/.test(url.searchParams.get("id") ?? "") ? rooms.faces.read(url.searchParams.get("id")!) : undefined;
      if (f === undefined) throw new HttpError(404, "It has no picture.");
      res.writeHead(200, { "content-type": f.type, "content-length": f.bytes.length, "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'", "cache-control": "private, max-age=604800, immutable" });
      return void res.end(f.bytes);
    }
    if (method === "GET" && path === "/api/rooms/search") {
      const q = (url.searchParams.get("q") ?? "").trim().slice(0, 200);
      return json(res, 200, { posts: q === "" ? [] : store.search(q, OWNER).slice(-40).reverse().map(({ id, room, by, at, text, files }) => ({ id, room, by, at, text: text.slice(0, 300), ...(files !== undefined ? { files: files.map((f) => ({ name: f.name })) } : {}) })) });
    }
    if (method === "GET" && path === "/api/rooms/file") {
      try { return sendFile(res, store.getFile(url.searchParams.get("id") ?? "", OWNER)); } catch (e) { return wrong(e); }
    }
    if (method === "POST" && path === "/api/rooms") {
      needJson(req);
      return readBytes(req, JSON_MAX).then(async (bytes) => {
        let b: unknown;
        try { b = JSON.parse(bytes.toString("utf8")); } catch { throw new HttpError(400, "The body must be JSON."); }
        const f = isRecord(b) && typeof b.do === "string" && Object.hasOwn(DO, b.do) ? DO[b.do] : undefined;
        if (f === undefined) throw new HttpError(400, `The body must be {"do": one of ${Object.keys(DO).join(", ")}}.`);
        const body = b as Record<string, unknown>, out = await f(body);
        if (body.do !== "post") audited(String(body.do), [body.room, body.member, body.post, body.on].filter((x) => x !== undefined).join(" "));
        json(res, 200, out);
      }).catch(wrong);
    }
    // The files of one post in one request: a line of JSON (the post, and each file's name and size), then their bytes.
    if (method === "POST" && path === "/api/rooms/files") {
      const { file_mb } = core.config.get().rooms;
      return readBytes(req, file_mb * 1048576 * 4).then((bytes) => {
        const end = bytes.indexOf(10);
        let head: { x: Record<string, unknown>; names: [string, number][] };
        try { head = JSON.parse(bytes.subarray(0, end).toString("utf8")) as typeof head; } catch { throw new HttpError(400, "The files did not arrive whole."); }
        const { room, x } = newPost(head.x);
        let at = end + 1;
        const files = head.names.map(([name, size]) => { const part = bytes.subarray(at, at += size); if (part.length !== size) throw new HttpError(400, "The files did not arrive whole."); return store.putFile(room, name, part, mimeOf(name)); });
        json(res, 200, send({ room, x: { ...x, files } }));
      }).catch(wrong);
    }
    return PASS;
  };
}
