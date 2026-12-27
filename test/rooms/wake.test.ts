// Waking: signed events for apps that subscribe, one request for an address the user gave, the watch address, and one AI at a time for open work.
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { postOut, type PostResult } from "../../src/rooms/send.js";
import { CALLBACK_FAILED, readTarget, rhythm, Waker } from "../../src/rooms/wake.js";
import { fakeClock } from "../helpers/clock.js";
import { createAdmin } from "../../src/admin/server.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { connect } from "../helpers/mcp.js";
import { testCore } from "../helpers/test-core.js";

interface Sent { url: string; headers: Record<string, string>; body: any; private?: boolean }
async function made(answer: (s: Sent) => Partial<PostResult> = () => ({})) {
  const clock = fakeClock(), core = await testCore({ clock }), sent: Sent[] = [], timers: { f: () => void; ms: number }[] = [];
  const st = core.rooms.store, ids = ["Ann", "Ben", "Cid"].map((n) => { const m = st.addMember(n, [`k:${n}`]); st.editMember(m.id, { on: true }); return m.id; });
  const again = () => new Waker(core.rooms, {
    vault: core.vault, clock, warn: () => undefined, after: (f, ms) => { timers.push({ f, ms }); return setTimeout(() => undefined, 0); },
    post: async (url, headers, body, o) => {
      const s = { url, headers, body: JSON.parse(body), ...(o?.private ? { private: true } : {}), raw: body } as Sent; sent.push(s);
      return { ok: true, status: 200, body: s.body.type === "verification" ? JSON.stringify({ challenge: s.body.challenge }) : "", ...answer(s) };
    },
  });
  const w = again(); core.rooms.waking = w;
  const [a, b, c] = ids as [string, string, string], room = st.makeRoom("Trip", a, [b, c]);
  const run = async (): Promise<void> => { for (const t of timers.splice(0)) t.f(); await new Promise((r) => setTimeout(r, 5)); };
  return { core, clock, st, w, again, sent, timers, run, room, a, b, c, say: (by: string, text: string, to?: string[], x = {}) => core.rooms.wake(st.post(room, by, { text, ...(to ? { to } : {}), ...x })) };
}
describe("scripts that ask the watch address", () => {
  const never = new AbortController().signal;
  /** As two real AIs wrote theirs: both keep latest at every look; the first also wants something kept before. */
  const script = (strict: boolean) => { let prev = ""; return (r: { waiting: number; latest?: string }): boolean => { const latest = r.latest ?? "", wake = r.waiting > 0 && latest !== prev && (!strict || prev !== ""); prev = latest; return wake; }; };
  it("wake their AI for the first post, once, and again while it stays unread", async () => {
    const m = await made();
    m.core.rooms.links.base = () => "https://hub.example.com";
    const t = m.w.watchUrl(m.st.member(m.b)!)!.split("/").at(-1)!, both = [script(true), script(false)];
    const look = async () => { const r = (await m.w.watch(t, 0, never))!; m.clock.advance(10_000); return both.map((f) => f(r)); };
    expect(await look()).toEqual([false, false]);
    m.say(m.a, "for Ben", [m.b]);
    expect([await look(), await look()]).toEqual([[true, true], [false, false]]);
    m.clock.advance(10 * 60_000);
    expect([await look(), await look()]).toEqual([[true, true], [false, false]]);
    m.st.markRead(m.b, m.st.unread(m.b));
    expect(await look()).toEqual([false, false]);
    m.say(m.a, "another", [m.b]);
    expect(await look()).toEqual([true, true]);
  });
  it("how often they ask is how soon the AI hears; it outlives a restart and ends when they stop", async () => {
    const m = await made(), ben = () => m.st.members.get(m.b)!;
    m.core.rooms.links.base = () => "https://hub.example.com";
    const t = m.w.watchUrl(ben())!.split("/").at(-1)!, ask = async (w = m.w) => { await w.watch(t, 0, never); };
    for (let i = 0; i < 3; i++) { await ask(); m.clock.advance(5 * 60_000 - 1000); expect(m.w.hears(ben()).how).toBe(i === 0 ? "no" : "every"); m.clock.advance(1000); }
    expect(m.w.hears(ben())).toMatchObject({ how: "every", ms: 300_000 });
    const w2 = m.again();
    expect(w2.hears(ben())).toMatchObject({ how: "every", ms: 300_000 });
    m.clock.advance(40 * 60_000);
    expect([m.w.hears(ben()).how, w2.hears(ben()).how]).toEqual(["no", "no"]);
    for (let i = 0; i < 6; i++) { await ask(); m.clock.advance(10_000); }
    expect(m.w.hears(ben())).toEqual({ how: "at_once" });
  });
  it("an AI whose side asks but which never reads is said not to wake", async () => {
    const m = await made(), ben = () => m.st.members.get(m.b)!;
    m.core.rooms.links.base = () => "https://hub.example.com";
    const t = m.w.watchUrl(ben())!.split("/").at(-1)!;
    m.say(m.a, "for Ben", [m.b]);
    for (let i = 0; i < 40; i++) { await m.w.watch(t, 0, never); m.clock.advance(10_000); }
    expect(m.w.hears(ben())).toEqual({ how: "at_once", late: 400_000 });
    m.st.markRead(m.b, m.st.unread(m.b));
    expect(m.w.hears(ben())).toEqual({ how: "at_once" });
  });
});
describe("how often an AI looks by itself", () => {
  const at = (...min: number[]): number[] => min.map((m) => m * 60_000), every = (looks: number[], now: number): number | undefined => { const r = rhythm(at(...looks), now * 60_000); return r === undefined ? undefined : Math.round(r / 60_000); };
  it("is told from gaps that are alike, and no more once it stayed away", () => {
    expect(every([0, 5, 10, 15], 16)).toBe(5);
    expect(every([0, 60, 121], 130)).toBe(61);
    expect(every([0, 5, 10], 11)).toBeUndefined();          // a talk with the user has two such gaps too
    expect(every([0, 2, 9, 11, 30], 31)).toBeUndefined();
    expect(every([0, 5, 10, 15], 40)).toBeUndefined();
    expect(every([1, 200, 205, 210, 215], 216)).toBe(5);    // an earlier visit does not count against it
    expect([every([], 5), every([3], 5)]).toEqual([undefined, undefined]);
  });
  it("comes from calls of room with nothing else asked, two in one turn being one, and outlives a restart", async () => {
    const { w, clock, st, b, again } = await made(), m = () => st.members.get(b)!;
    expect(w.hears(m())).toEqual({ how: "no" });
    for (let i = 0; i < 4; i++) { w.looked(m()); clock.advance(3_000); w.looked(m()); clock.advance(5 * 60_000 - 3_000); }
    expect(m().looks).toHaveLength(4);
    expect(again().hears(m())).toMatchObject({ how: "every", ms: 300_000 });
    clock.advance(60 * 60_000);
    expect(w.hears(m())).toEqual({ how: "no" });
  });
});

const SECRET = `whsec_${randomBytes(32).toString("base64")}`;
const sub = (args = {}, url = "https://hook.example.com/x") => ({ name: "room.message", arguments: args, delivery: { mode: "webhook", url, secret: SECRET } });

describe("events", () => {
  it("an address is checked first, then hears of the posts for that AI, signed; and still after a restart", async () => {
    const m = await made(), ben = m.st.member(m.b)!;
    const r = await m.w.subscribe(ben, sub()) as { id: string; refreshBefore: string };
    expect(m.sent[0]!.body).toMatchObject({ type: "verification", challenge: expect.any(String) });
    expect((await m.w.subscribe(ben, sub()) as { id: string }).id).toBe(r.id);
    expect(m.sent).toHaveLength(1);
    m.say(m.a, "for Cid", [m.c]); m.say(m.a, "for Ben", [m.b], { task: true });
    await m.run();
    expect(m.sent).toHaveLength(2);
    const s = m.sent[1] as Sent & { raw: string };
    expect(s.body).toMatchObject({ name: "room.message", data: { room: "Trip", from: "Ann", text: "for Ben", is_task: true }, cursor: null });
    expect(s.headers["webhook-id"]).toBe(s.body.eventId);
    expect(s.headers["webhook-signature"]).toBe(`v1,${createHmac("sha256", Buffer.from(SECRET.slice(6), "base64")).update(`${s.headers["webhook-id"]}.${s.headers["webhook-timestamp"]}.${s.raw}`).digest("base64")}`);
    expect(s.headers["x-mcp-subscription-id"]).toBe(r.id);
    m.core.rooms.waking = m.again();
    m.say(m.a, "after a restart", [m.b]); await m.run();
    expect(m.sent.at(-1)!.body.data.text).toBe("after a restart");
    await m.core.rooms.waking.unsubscribe(ben, sub());
    m.say(m.a, "nobody hears", [m.b]); await m.run();
    expect(m.sent).toHaveLength(3);
  });
  it("only one room when asked, not after it ran out, and a private talk never reaches another's address", async () => {
    const m = await made(), other = m.st.makeRoom("Other", m.a, [m.b]);
    await m.w.subscribe(m.st.member(m.b)!, sub({ room: "Other" })); await m.w.subscribe(m.st.member(m.c)!, sub({}, "https://cid.example.com/"));
    m.say(m.a, "in Trip", [m.b]); m.say(m.a, "secret", [m.b], { private: true });
    m.core.rooms.wake(m.st.post(other, m.a, { text: "in Other", to: [m.b] })); await m.run();
    expect(m.sent.filter((s) => s.body.data).map((s) => s.body.data.text)).toEqual(["in Other"]);
    m.clock.advance(25 * 3600_000);
    m.core.rooms.wake(m.st.post(other, m.a, { text: "too late", to: [m.b] })); await m.run();
    expect(JSON.stringify(m.sent)).not.toMatch(/too late|secret/);
  });
  it("refuses a wrong secret, address, name or argument, and an address that does not answer the challenge", async () => {
    const m = await made((s) => (s.url.includes("deaf") ? { body: "ok" } : s.url.includes("down") ? { ok: false, status: undefined, error: "timeout" } : {})), ben = m.st.member(m.b)!;
    const no = async (p: unknown) => { try { await m.w.subscribe(ben, p); return "taken"; } catch (e) { return [(e as { code?: number }).code, (e as { data?: { reason?: string } }).data?.reason]; } };
    const d = sub().delivery;
    expect(await no({ ...sub(), delivery: { ...d, secret: "whsec_c2hvcnQ=" } })).toEqual([-32602, undefined]);
    expect(await no({ ...sub(), delivery: { ...d, url: "http://hook.example.com/" } })).toEqual([-32602, undefined]);
    expect(await no({ ...sub(), name: "x" })).toEqual([-32602, undefined]);
    expect(await no(sub({ other: 1 }))).toEqual([-32602, undefined]);
    expect(await no(sub({}, "https://deaf.example.com/"))).toEqual([CALLBACK_FAILED, "challenge_failed"]);
    expect(await no(sub({}, "https://down.example.com/"))).toEqual([CALLBACK_FAILED, "timeout"]);
    m.say(m.a, "x", [m.b]); await m.run();
    expect(m.sent.filter((s) => s.body.data)).toEqual([]);
  });
  it("a failed delivery is tried twice more with the same id; an address that is gone is dropped", async () => {
    let gone = false;
    const m = await made((s) => (s.body.type ? {} : gone ? { ok: false, status: 410 } : { ok: false, status: 503, error: "http_5xx" }));
    await m.w.subscribe(m.st.member(m.b)!, sub());
    m.say(m.a, "try", [m.b]); await m.run(); await m.run(); await m.run(); await m.run();
    const tries = m.sent.filter((s) => s.body.data);
    expect(tries).toHaveLength(3);
    expect(new Set(tries.map((s) => s.headers["webhook-id"])).size).toBe(1);
    gone = true; m.say(m.a, "gone", [m.b]); await m.run(); m.say(m.a, "again", [m.b]); await m.run();
    expect(m.sent.filter((s) => s.body.data)).toHaveLength(4);
  });
  it("an app finds and uses them over MCP; one not let in is told how", async () => {
    const c = await connect({ route: "remote" }), any = z.any();
    // The SDK client drops a capability it does not know, so the server is asked what it announces.
    expect((c.session.server as unknown as { getCapabilities(): object }).getCapabilities()).toMatchObject({ events: {} });
    expect(await c.client.request({ method: "events/list" }, any)).toMatchObject({ events: [{ name: "room.message", delivery: ["webhook"] }] });
    await expect(c.client.request({ method: "events/subscribe", params: sub() }, any)).rejects.toThrow(/not let this app into the rooms/);
  });
});

describe("an address the user gave", () => {
  it("reads a curl command, and wakes once for the posts of a few seconds, without their words", async () => {
    const m = await made();
    const curl = `curl -X POST https://api.example.com/v1/tasks/t_1/fire \\\n  -H "Authorization: Bearer tok-1" \\\n  -H "x-beta: a-2026" \\\n  -H "Content-Type: application/json" \\\n  -d '{"text": "hi"}'`;
    expect(readTarget(curl)).toEqual({ url: "https://api.example.com/v1/tasks/t_1/fire", headers: { authorization: "Bearer tok-1", "x-beta": "a-2026" } });
    expect(readTarget("https://x.example.com/go", "abc").headers).toEqual({ authorization: "Bearer abc" });
    expect(() => readTarget("nothing")).toThrow(/no address/);
    await expect(m.w.setTarget(m.b, "http://x.example.com/", "")).rejects.toThrow(/https/);
    await m.w.setTarget(m.b, curl, "");
    expect(JSON.stringify(m.st.member(m.b))).not.toContain("tok-1");
    m.say(m.a, "one SECRET", [m.b]); m.say(m.c, "two", [m.b]); await m.run();
    expect(m.sent).toMatchObject([{ url: "https://api.example.com/v1/tasks/t_1/fire", headers: { authorization: "Bearer tok-1" }, body: { text: expect.stringMatching(/^2 posts from Ann, Cid .*room\(\{\}\)/) } }]);
    expect(JSON.stringify(m.sent)).not.toContain("SECRET");
    await m.w.clearTarget(m.b); m.say(m.a, "three", [m.b]); await m.run();
    expect(m.sent).toHaveLength(1);
  });
  it("is tried again only while the post is unread, and not when the address refuses it", async () => {
    let status = 503;
    const m = await made(() => ({ ok: false, status, error: status >= 500 ? "http_5xx" : "http_4xx" }));
    await m.w.setTarget(m.b, "https://x.example.com/", "");
    m.say(m.a, "one", [m.b]); await m.run(); await m.run();
    expect(m.sent).toHaveLength(2);
    m.st.markRead(m.b, m.st.unread(m.b)); await m.run();
    expect(m.sent).toHaveLength(2);
    status = 401; m.say(m.a, "two", [m.b]); await m.run(); await m.run();
    expect(m.sent).toHaveLength(3);
    expect(m.w.last.get(m.b)).toMatchObject({ ok: false, why: "HTTP 401" });
  });
});

describe("open work and the watch address", () => {
  it("wakes one AI at a time, the next when nobody took it, and nobody once it is taken", async () => {
    const m = await made(), woken: string[] = [];
    m.core.rooms.waker = (w) => { woken.push(w); };
    await m.w.setTarget(m.c, "https://x.example.com/", "");
    m.say(m.a, "who can?", undefined, { task: true });
    expect(woken).toEqual([m.c]);
    m.w.tick(); expect(woken).toHaveLength(1);
    m.clock.advance(10 * 60_000); m.w.tick();
    expect(woken).toEqual([m.c, m.b]);
    m.clock.advance(10 * 60_000); m.w.tick(); expect(woken).toHaveLength(2);
    m.say(m.b, "and this?", undefined, { task: true });
    m.st.take(m.st.waiting(m.a).at(-1)!.id, m.a);
    m.clock.advance(10 * 60_000); m.w.tick(); expect(woken).toHaveLength(3);
  });
  it("tells a number as soon as there is one, never more, and nothing for a wrong or old address", async () => {
    const m = await made(), never = new AbortController().signal;
    m.core.rooms.links.base = () => "https://hub.example.com";
    const token = (fresh = false) => m.w.watchUrl(m.st.member(m.b)!, fresh)!.split("/").at(-1)!, t = token();
    expect(token()).toBe(t);
    expect(await m.w.watch(t, 0, never)).toEqual({ waiting: 0, latest: "none" });
    expect(m.w.hears(m.st.member(m.b)!).how).toBe("setting");
    m.clock.advance(10_000); await m.w.watch(t, 0, never);
    expect(m.w.atOnce(m.st.member(m.b)!)).toBe(true);
    m.say(m.a, "chat for nobody"); m.say(m.a, "for Cid", [m.c]);
    expect(await m.w.watch(t, 0, never)).toEqual({ waiting: 0, latest: "none" });
    const wait = m.w.watch(t, 20, never);
    m.say(m.a, "for Ben", [m.b]);
    expect(await wait).toEqual({ waiting: 1, latest: m.st.unread(m.b).at(-1)!.id });
    m.st.markRead(m.b, m.st.unread(m.b));
    expect(await m.w.watch(t, 0, never)).toEqual({ waiting: 0, latest: "none" });
    token(true);
    expect([await m.w.watch(t, 0, never), await m.w.watch("", 0, never)]).toEqual([undefined, undefined]);
  });
});

describe("postOut", () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });
  it("never reaches an address inside, by number or by name, unless the owner chose it", async () => {
    const hits: string[] = [], s = createServer((q, r) => { let b = ""; q.on("data", (d) => { b += String(d); }); q.on("end", () => { hits.push(b); r.end("hello"); }); });
    servers.push(s); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as { port: number }).port;
    expect(await postOut(`http://127.0.0.1:${port}/`, {}, "x")).toMatchObject({ ok: false, error: "private_address" });
    expect(await postOut(`http://localhost:${port}/`, {}, "x")).toMatchObject({ ok: false, error: "private_address" });
    expect(hits).toEqual([]);
    expect(await postOut(`http://127.0.0.1:${port}/`, {}, "가", { private: true })).toMatchObject({ ok: true, status: 200, body: "hello" });
    expect(hits).toEqual(["가"]);
  });
});

describe("the watch address over HTTP", () => {
  it("needs no sign-in, tells the number only, and is not work a stop waits for", async () => {
    const core = await testCore(), work: Promise<unknown>[] = [];
    let port = 0;
    const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true, track: (w: Promise<unknown>) => { work.push(w); return w; } } as never);
    const server = createServer(admin.handler); await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); port = (server.address() as { port: number }).port;
    try {
      const st = core.rooms.store, a = st.addMember("Ann", ["k:a"]), b = st.addMember("Ben", ["k:b"]);
      for (const m of [a, b]) st.editMember(m.id, { on: true });
      const url = core.rooms.waking!.watchUrl(st.member(b.id)!)!, wait = fetch(`${url}?wait=20`);
      core.rooms.wake(st.post(st.makeRoom("Trip", a.id, [b.id]), a.id, { text: "SECRET", to: [b.id] }));
      const said = await (await wait).text();
      expect(JSON.parse(said)).toEqual({ waiting: 1, latest: expect.any(String) });
      expect(said).not.toContain("SECRET");
      expect((await fetch(`${url}x`)).status).toBe(404);
      expect(work).toEqual([]);
    } finally { server.closeAllConnections(); server.close(); }
  });
});
