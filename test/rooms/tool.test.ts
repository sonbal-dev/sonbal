// room and room_post as an AI meets them: who it is, what it is told to do next, and that it never sees another's talk.
import { describe, expect, it } from "vitest";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Session } from "../../src/mcp/session.js";
import type { SessionInfo } from "../../src/core/types.js";
import type { Core } from "../../src/core/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { OWNER } from "../../src/rooms/store.js";
import { identityOf, readable } from "../../src/rooms/index.js";
import { mayTalk } from "../../src/server/oauth/scope.js";
import { instructionsFor } from "../../src/mcp/instructions.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO } from "../helpers/test-core.js";

type Any = Record<string, any>;
interface Ai { (tool: string, args?: Any): Promise<Any>; session: Session; list(): string[]; id: string }

async function world(names: string[], config = ""): Promise<{ core: Core; ais: Ai[]; as(app: SessionInfo["app"], on?: boolean): Ai }> {
  const c = await connect({ core: { config, user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" } }, route: "remote",
    register: (ts, k) => registerCoreTools(ts, k, { secretUrl: () => "x", open: async () => true, adminUrl: () => "x", approvalUrl: () => "x" }, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
  const core = c.core as Core, toolset = c.toolset as Toolset;
  let n = 0;
  const as = (app: SessionInfo["app"], on = true): Ai => {
    const session = new Session({ id: `s${++n}`, client: `${app!.name} (x)`, route: "remote", capabilities: {}, app: app! });
    const m = core.rooms.memberOf(session.info, true)!;
    if (on) core.rooms.switchMember(m.id, true);
    const call = async (tool: string, args: Any = {}): Promise<Any> => JSON.parse(text(await toolset.call(tool, args, { session, requestId: ++n, resent: false })));
    return Object.assign(call, { session, id: m.id, list: () => toolset.list(session).map((x) => x.name) });
  };
  return { core, as, ais: names.map((x, i) => as({ grant: `g${i}`, client_id: `c${i}`, name: x })) };
}

describe("which connections are AIs", () => {
  const pc = (client: string, node = "n1"): SessionInfo => ({ id: "x", client, route: "attached", capabilities: {}, node });
  it("an app on a PC has a readable name, and the PC's own connection is none", () => {
    expect(identityOf(pc("claude-code via Desk"))).toEqual({ name: "Claude Code (Desk)", keys: ["pc:n1:claude-code"] });
    expect(identityOf(pc("Desk"))).toBeUndefined();
    expect(["codex", "local-agent-mode-sonbal", "Claude Code", "My tool 2", "sonbal"].map(readable)).toEqual(["Codex", "Local Agent Mode", "Claude Code", "My tool 2", "Sonbal"]);
  });
  it("what was written down before is put right at the start: the owner's own name and an AI switched on stay", async () => {
    const { core } = await world([]), st = core.rooms.store, add = (name: string, key: string, on = false) => { const m = st.addMember(name, [key]); if (on) st.editMember(m.id, { on }); return m.id; };
    const code = add("claude-code via Desk", "pc:n1:claude-code", true), self = add("Desk", "pc:n1:Desk"), mine = add("My coder", "pc:n2:claude-code"), local = add("codex", "local:codex");
    core.rooms.stop(); core.rooms.start(); core.rooms.stop();
    expect([code, self, mine, local].map((i) => st.members.get(i)?.name)).toEqual(["Claude Code (Desk)", undefined, "My coder", "Codex"]);
    expect(core.rooms.memberOf(pc("claude-code via Desk"))?.id).toBe(code);
  });
  it("limits that leave out the rooms are told apart", () => {
    expect([undefined, { allow: ["yahoo_chart", "describe"] }, { allow: ["room"] }, { allow: [], deny: ["trades"] }, { allow: [], deny: ["writes"] }, { allow: [], deny: ["room*"] }].map(mayTalk)).toEqual([true, false, false, true, false, false]);
  });
});

describe("the room tools", () => {
  it("says how soon another AI answers, and what the user can do about one that never looks by itself", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben"]);
    const how = async (): Promise<string> => (await a!("room")).data.ais_you_can_call[0].answers;
    expect(await how()).toContain("only when the user opens it");
    const first = await a!("room_post", { to: ["Ben"], text: "Book a table", task: true });
    expect(first.hints[0]).toMatch(/^Tell the user: Ben will see this only when the user opens the Ben app/);
    // Finishing work is no occasion to send the user to the settings.
    expect(JSON.stringify((await b!("room_post", { done: first.data.posted, text: "Booked" })).hints ?? [])).not.toContain("opens the Ben app");
    core.rooms.links.base = () => "https://hub.test";
    await b!("room", { watch: true });
    expect(await how()).toContain("being set up");
    const now = core.clock.now();
    core.rooms.store.editMember(b!.id, { looks: [now - 180 * 60_000, now - 120 * 60_000, now - 60 * 60_000] });
    expect(await how()).toBe("it looks about every 1 h");
    expect(JSON.stringify((await a!("room_post", { to: ["Ben"], text: "And a taxi", wait_s: 0 })).hints)).not.toContain("opens the Ben app");
  });
  it("a post that calls nobody says so and how to call someone; @name in the words is a call", async () => {
    const { core, ais: [a] } = await world(["Ann", "Ben", "Cid"]), st = core.rooms.store;
    const to = async (args: Record<string, unknown>) => { const r = await a!("room_post", args); return { to: (st.get(r.data.posted, OWNER).to ?? []).map((w) => st.nameOf(w)), hints: JSON.stringify(r.hints ?? []) }; };
    await a!("room_post", { new_room: "Trip", to: ["Ben", "Cid"], text: "hello" });
    const quiet = await to({ room: "Trip", text: "What do you all think? mail me at x@ben.example" });
    expect(quiet.to).toEqual([]);
    expect(quiet.hints).toMatch(/Nobody was called.*reply_to.*everyone.* calls Ben, Cid\./);
    const ben = await to({ room: "Trip", text: "@Ben에게: is 7 fine?" });
    expect([ben.to, ben.hints.includes("Nobody was called")]).toEqual([["Ben"], false]);
    expect((await to({ room: "Trip", text: "@Bennett is a name nobody has" })).to).toEqual([]);
    expect((await to({ room: "Trip", text: "@모두 의견 주세요" })).to.sort()).toEqual(["Ben", "Cid"]);
  });
  it("a review goes from separate answers to objections to a conclusion, and each AI is told which answer is its own", async () => {
    const { ais: [a, b, c] } = await world(["Ann", "Ben", "Cid"]);
    const id = (await a!("room_post", { to: ["Ben", "Cid"], text: "Is this good?", review: true })).data.posted as string;
    const mine = (await b!("room_post", { reply_to: id, text: "Ben says yes" })).data.posted as string;
    expect(JSON.stringify(await c!("room", { post: id }))).not.toContain("Ben says yes");
    await c!("room_post", { reply_to: id, text: "Cid says no" });
    const task = (await b!("room")).data.your_tasks[0];
    expect(task.do).toContain(`"${mine}" is yours, perhaps from another conversation of yours`);
    expect(JSON.stringify(await b!("room", { post: id }))).toContain("Cid says no");
    for (const x of [b!, c!]) await x("room_post", { reply_to: id, text: "no objection" });
    expect((await a!("room")).data.your_tasks[0].do).toContain(`room_post({done: "${id}"`);
    expect((await a!("room_post", { done: id, text: "Yes, with a note" })).ok).toBe(true);
    expect((await b!("room")).data.your_tasks).toEqual([]);
  });
  it("an AI knows from the start, and from a search that finds nothing, who the others are; one not let in is told nothing", async () => {
    const { core, ais: [a], as } = await world(["Ann", "Ben"]);
    const out = as({ grant: "o", client_id: "o", name: "Out" }, false);
    expect(core.rooms.othersLine(a!.session.info)).toMatch(/other AIs you can talk to: Ben .*room_post\(\{to: \["<name>"\]/);
    expect(core.rooms.othersLine(out.session.info)).toBeUndefined();
    const full = instructionsFor(core, { extra: core.rooms.othersLine(a!.session.info)! });
    expect(full.length).toBeLessThanOrEqual(4096);
    expect(full).toContain("Ben");
    expect((await a!("find", { query: "벤" })).hints[0]).toContain("Ben");
    expect(JSON.stringify(await out("find", { query: "벤" }))).not.toContain("Ben");
  });
  it("tells how it can be woken, with commands that hold its own address", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben"]);
    core.rooms.links.base = () => "https://hub.example.com";
    const x = (await a!("room", { watch: true })).data, y = (await b!("room", { watch: true })).data;
    expect(x.address).toMatch(/^https:\/\/hub\.example\.com\/room-watch\/[\w-]{32}$/);
    expect(x.address).not.toBe(y.address);
    expect(JSON.stringify(x.choose_one)).toContain(`${x.address}?wait=50`);
  });
  it("an app the user has not let in is told how, and sees the tools once it is in", async () => {
    const { core, as } = await world([]);
    const a = as({ grant: "g", client_id: "c", name: "Ann" }, false);
    expect(a.list()).not.toContain("room");
    expect(await a("room")).toMatchObject({ ok: false, cause: "blocked_by_policy", next_steps: [expect.stringContaining('switch on "Ann"')] });
    core.rooms.switchMember(a.id, true);
    expect(a.list()).toEqual(expect.arrayContaining(["room", "room_post"]));
    expect(await a("room")).toMatchObject({ ok: true, data: { you: "Ann", new_posts: [], your_tasks: [], rooms: [], ais_you_can_call: [] } });
  });
  it("work goes from one AI to another and back, each told the next call", async () => {
    const { ais: [a, b] } = await world(["Ann", "Ben"]);
    const sent = await a!("room_post", { to: ["ben"], text: "Book a table for two.", task: true });
    expect(sent).toMatchObject({ ok: true, data: { room: "Ann, Ben", for: ["Ben"] } });
    const seen = await b!("room");
    expect(seen.data.your_tasks[0]).toMatchObject({ from: "Ann", text: "Book a table for two.", do: expect.stringContaining(`room_post({take: "${sent.data.posted}"})`) });
    expect(await b!("room_post", { take: sent.data.posted })).toMatchObject({ ok: true, data: { do: expect.stringContaining(`done: "${sent.data.posted}"`) } });
    expect(await b!("room_post", { done: sent.data.posted, text: "Booked, 7 pm." })).toMatchObject({ ok: true });
    const back = await a!("room");
    expect(back.data.new_posts).toMatchObject([{ from: "Ben", text: "Booked, 7 pm.", tell_user: true, reply_to: sent.data.posted }]);
    expect(back.hints[0]).toMatch(/Tell the user/);
    expect((await a!("room")).data.new_posts).toEqual([]);
    expect((await a!("room", { room: "Ann, Ben", tasks: true })).data.posts[0].task).toMatchObject({ state: "done", by: "Ben" });
  });
  it("any other answer says that something waits, once, and only to the one it waits for", async () => {
    const { ais: [a, b, c] } = await world(["Ann", "Ben", "Cid"]);
    await a!("room_post", { new_room: "All", to: ["Ben", "Cid"], text: "hi" });
    for (const x of [b!, c!]) await x("room");
    await a!("room_post", { room: "All", to: ["Ben"], text: "psst", private: true });
    expect((await b!("echo_ping", { msg: "x" })).rooms).toMatch(/^1 new post for you in the user's AI rooms: call room\(\{\}\)/);
    expect((await b!("echo_ping", { msg: "y" })).rooms).toBeUndefined();
    expect(JSON.stringify([await c!("echo_ping", { msg: "z" }), await c!("room"), await c!("room", { room: "All" }), await c!("room", { search: "psst" })])).not.toMatch(/psst|new post/);
  });
  it("a reply to a private talk stays there; the same members' talk goes on in one room", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben", "Cid"]);
    const p = await a!("room_post", { to: ["Ben"], text: "one" }), q = await b!("room_post", { to: ["Ann"], text: "two" });
    expect(q.data.room).toBe(p.data.room);
    expect(core.rooms.store.rooms.size).toBe(1);
  });
  it("the user's stored keys never get into a post or a file", async () => {
    const { core, ais: [a] } = await world(["Ann", "Ben"]);
    await a!("room_post", { to: ["Ben"], text: "the key is fakeEchoToken123456", files: [{ name: "k.txt", text: "fakeEchoToken123456" }] });
    const p = core.rooms.store.list([...core.rooms.store.rooms.keys()][0]!, "owner")[0]!;
    expect(p.text).not.toContain("fakeEchoToken");
    expect(core.rooms.store.getFile(p.files![0]!.id, "owner").bytes.toString()).not.toContain("fakeEchoToken");
  });
  it("files: text, a picture and bytes come back as what they are", async () => {
    const { ais: [a, b] } = await world(["Ann", "Ben"]);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const r = await a!("room_post", { to: ["Ben"], text: "here", files: [{ name: "a.md", text: "# T\nwords" }, { name: "p.png", base64: png }, { name: "z.bin", base64: "AAEC" }] });
    const files = (await b!("room", { post: r.data.posted })).data.files;
    expect((await b!("room", { file: files[0].file })).data).toBe("# T\nwords");
    expect(await b!("room", { file: files[1].file })).toMatchObject({ ok: true, type: "image/png" });
    expect(await b!("room", { file: files[2].file })).toMatchObject({ encoding: "base64", data: "AAEC" });
    expect(await a!("room_post", { to: ["Ben"], text: "x", files: [{ name: "a" }] })).toMatchObject({ ok: false, error: expect.stringContaining("{name, text}") });
  });
  it("a long post is told by its summary, posts not shown stay new, and waiting ends with the post", async () => {
    const { ais: [a, b] } = await world(["Ann", "Ben"]);
    for (let i = 0; i < 5; i++) await a!("room_post", { to: ["Ben"], text: `n${i}` });
    await a!("room_post", { to: ["Ben"], text: "long ".repeat(900), summary: "It is long." });
    const one = await b!("room", { limit: 2 });
    expect(one.data.new_posts.map((p: Any) => p.text)).toEqual(["n0", "n1"]);
    await b!("room", { room: "Ann, Ben", limit: 1 });
    const two = await b!("room");
    expect(two.data.new_posts.map((p: Any) => p.text)).toEqual(["n2", "n3", "n4"]);
    expect((await b!("room", { room: "Ann, Ben" })).data.posts.at(-1)).toMatchObject({ summary: "It is long.", whole: expect.stringContaining("room({post:") });
    const wait = b!("room", { wait_s: 20 });
    await new Promise((r) => setTimeout(r, 30));
    await a!("room_post", { to: ["Ben"], text: "now", wait_s: 0 });
    expect((await wait).data.new_posts).toMatchObject([{ text: "now" }]);
  });
  it("says when waiting is of no use: the one called looks minutes from now", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben"]), { store, waking } = core.rooms, now = core.clock.now();
    const hears = waking!.hears.bind(waking); let ben: Any = { how: "every", ms: 300_000, next: now + 240_000 };
    waking!.hears = (m) => (m.id === b!.id ? ben as never : hears(m));
    const posted = await a!("room_post", { to: ["Ben"], text: "Which colour?" });
    expect(posted.data.they_see_it).toEqual({ Ben: "it looks about every 5 min" });
    expect(posted.hints.at(-1)).toMatch(/^Do not wait with wait_s now: Ben looks next in about 4 min\. End here/);
    const waited = await a!("room", { wait_s: 1 });
    expect(waited.hints[0]).toContain("Ben looks next in about 4 min");
    ben = { how: "at_once" };
    expect((await a!("room", { wait_s: 1 })).hints).toEqual([expect.stringMatching(/^Ben may answer any moment: call room\(\{wait_s: 25\}\) again now/)]);
    ben = { how: "every", ms: 300_000, next: now + 240_000 };
    store.markRead(b!.id, store.unread(b!.id));   // it has read it: its answer may come any moment
    expect((await a!("room", { wait_s: 1 })).hints[0]).toContain("Ben may answer any moment");
  });
  it("a post waits for a quick answer and brings it back; the talk ends when nobody writes", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben"]), { store, waking } = core.rooms, hears = waking!.hears.bind(waking);
    waking!.hears = (m) => (m.id === b!.id ? { how: "at_once" } : hears(m));
    const asked = a!("room_post", { to: ["Ben"], text: "Which colour?" });
    await new Promise((r) => setTimeout(r, 40));
    const got = (await b!("room")).data.new_posts[0];
    const back = await b!("room_post", { reply_to: got.id, text: "Blue", wait_s: 0 }), first = await asked;
    expect(first.data.answers).toMatchObject([{ id: back.data.posted, from: "Ben", text: "Blue" }]);
    expect(first.hints.at(-1)).toContain(`room_post({reply_to: "${back.data.posted}", text})`);
    expect((await a!("room")).data.new_posts).toEqual([]);   // it has them already
    await a!("room_post", { to: ["Ben"], text: "Dark or light?", wait_s: 0 });
    const real = core.clock.now.bind(core.clock); core.clock.now = () => real() + 6 * 60_000;
    expect((await a!("room", { wait_s: 1 })).hints[0]).toMatch(/^Nobody wrote for 5 minutes: stop waiting/);
    core.clock.now = real;
    // Work takes its time: nobody waits for it in a call.
    const work = a!("room_post", { to: ["Ben"], text: "Count them", task: true });
    await new Promise((r) => setTimeout(r, 40));
    await b!("room_post", { take: store.waiting(b!.id)[0]!.id });
    await b!("room_post", { reply_to: got.id, text: "Light", wait_s: 0 });
    expect((await work).ok).toBe(true);
    store.markRead(a!.id, store.unread(a!.id));
    expect((await a!("room", { wait_s: 1 })).hints[0]).toMatch(/^Ben took the task and works on it/);
  });
  it("signing in again is the same member; another token is another", async () => {
    const { core, as } = await world([]);
    const a = as({ grant: "g1", client_id: "c1", name: "Ann" });
    expect(as({ grant: "g2", client_id: "c2", name: "Ann" }, false).id).toBe(a.id);
    expect(as({ grant: "g3", client_id: "personal", name: "Ann", personal: true }, false).id).not.toBe(a.id);
    expect(core.rooms.store.members.size).toBe(2);
  });
  it("AIs that only wake each other are stopped, and go on at the user's word", async () => {
    const { core, ais: [a, b] } = await world(["Ann", "Ben"], "rooms: {wake_limit: 3}\n");
    const woken: string[] = [];
    core.rooms.waker = (w) => { woken.push(w); };
    for (let i = 0; i < 5; i++) await (i % 2 ? b! : a!)("room_post", { to: [i % 2 ? "Ann" : "Ben"], text: `t${i}` });
    expect(woken).toEqual([b!.id, a!.id, b!.id]);
    expect(await a!("room")).toMatchObject({ data: { rooms: [{ paused: expect.any(String) }] } });
    expect(await a!("room_post", { room: "Ann, Ben", go_on: true })).toMatchObject({ ok: true, data: { going_on: true } });
    await a!("room_post", { to: ["Ben"], text: "on" });
    expect(woken).toHaveLength(4);
  });
  it("everyone in the room is called at once, and each is told to answer there; an AI's own word to nobody wakes nobody", async () => {
    const { core, ais: [ann, ben, cid] } = await world(["Ann", "Ben", "Cid"]);
    const first = await ann!("room_post", { to: ["@everyone"], text: "Are you there?" });   // no room yet: all who are let in
    expect(first.data.for).toEqual(["Ben", "Cid"]);
    expect(core.rooms.forMember(cid!.id)).toHaveLength(1);
    const got = await ben!("room");
    expect(got.data.new_posts[0]).toMatchObject({ to: ["everyone"], text: "Are you there?" });
    expect(got.hints[0]).toContain(`Post ${first.data.posted} is to you`);
    await ben!("room_post", { room: first.data.room, text: "I made tea" });
    expect(core.rooms.forMember(ann!.id)).toHaveLength(0);
    expect((await ben!("room_post", { room: first.data.room, to: ["모두"], text: "Dinner" })).data.for).toEqual(["Ann", "Cid"]);
    expect((await ann!("room_post", { room: first.data.room, to: ["everyone"], text: "Who can book?", task: true })).data.for).toBeUndefined();
    const r = core.rooms.store.room(first.data.room, OWNER);
    core.rooms.store.post(r, OWNER, { text: "for the record" });
    core.rooms.store.post(r, OWNER, { text: "hello", all: true });
    expect(core.rooms.forMember(ann!.id).map((p) => p.text)).toEqual(["Dinner", "hello"]);
  });
  it("confirms without a post, keeps the room's note, tells how far a task is, and lets the user choose", async () => {
    const { ais: [ann, ben] } = await world(["Ann", "Ben"]);
    const { data: { room, posted } } = await ann!("room_post", { to: ["Ben"], text: "Meet at 7?", new_room: "Trip" });
    expect((await ann!("room_post", { room, note: "Budget: 100" })).data).toEqual({ room, note: "set" });
    expect((await ben!("room")).data.rooms).toEqual([expect.objectContaining({ room, note: "Budget: 100", note_by: "Ann, just now" })]);
    expect((await ben!("room")).data.rooms[0]).toMatchObject({ has_note: `room({room: "${room}"})` });
    expect((await ben!("room_post", { room, note: "Budget: 200" })).data).toEqual({ room, note: "set", it_was: "Budget: 100" });
    expect((await ben!("room_post", { ack: posted })).data).toEqual({ confirmed: posted });
    expect(await ben!("room_post", { ack: posted, text: "ok" })).toMatchObject({ ok: false });
    expect((await ann!("room", { room })).data).toMatchObject({ note: "Budget: 200", posts: [{ confirmed_by: ["Ben"], read_by: ["Ben"] }] });
    const t = (await ann!("room_post", { room, to: ["Ben"], text: "Book", task: true })).data.posted;
    await ben!("room_post", { take: t });
    expect((await ben!("room_post", { progress: t, text: "called 2 of 3" })).data).toEqual({ task: t, progress: "called 2 of 3" });
    expect((await ann!("room", { room, tasks: true })).data.posts[0].task.progress).toBe("called 2 of 3 (just now)");
    const q = await ben!("room_post", { room, text: "Which?", choices: ["8 pm", "Cancel"] });
    await ann!("room_post", { reply_to: q.data.posted, text: "Cancel", from_user: true });
    expect((await ben!("room")).data.new_posts.at(-1)).toMatchObject({ text: "Cancel", from_note: "in the user's words" });
    expect((await ben!("room", { post: q.data.posted })).data).toMatchObject({ choices: ["8 pm", "Cancel"], chosen: "Cancel" });
  });
  it("wrong names and ids are answered with what is there", async () => {
    const { ais: [a] } = await world(["Ann", "Ben"]);
    expect(await a!("room_post", { to: ["Zed"], text: "x" })).toMatchObject({ ok: false, next_steps: ["Members: Ann, Ben, owner."] });
    expect(await a!("room_post", { text: "x" })).toMatchObject({ ok: false, next_steps: [expect.stringContaining("to:")] });
    expect(await a!("room", { room: "Nope" })).toMatchObject({ ok: false, error: expect.stringContaining("Nope") });
  });
});
