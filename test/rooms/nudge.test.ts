// Waking an AI by one fixed line in its chat: when it is typed, when it is not, and that nothing but the line ever is.
import { describe, expect, it } from "vitest";
import { deskOfHub, nudgeHere } from "../../src/rooms/nudge/desk.js";
import { NUDGE_LINE, readAnswer, readJob, readPlace, type NudgeAnswer, type NudgeJob } from "../../src/rooms/nudge/spec.js";
import { sayInWeb } from "../../src/rooms/nudge/web.js";
import { openWindows, sayInWindow, screenLocked } from "../../src/rooms/nudge/window.js";
import { Waker } from "../../src/rooms/wake.js";
import { OWNER } from "../../src/rooms/store.js";
import { SonbalError } from "../../src/core/types.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

const WEB = { kind: "web", url: "https://chat.example/c/1" } as const;
async function made() {
  const clock = fakeClock(), core = await testCore({ clock }), said: Extract<NudgeJob, { do: "say" }>[] = [], timers: { f: () => void; ms: number }[] = [], st = core.rooms.store;
  let answer: NudgeAnswer = { ok: true, chat: "Main" }, there = true;
  const [a, b] = ["Ann", "Ben"].map((n) => { const m = st.addMember(n, [`k:${n}`]); st.editMember(m.id, { on: true }); return m.id; }) as [string, string];
  const w = new Waker(core.rooms, { vault: core.vault, clock, warn: () => undefined, after: (f, ms) => { timers.push({ f, ms }); return setTimeout(() => undefined, 0); } });
  w.desk = { pcs: () => (there ? [{ id: "pc", name: "Desk", windows: true }] : []), windows: async () => [], say: async (_pc, job) => { said.push(job); return answer; } };
  core.rooms.waking = w;
  const room = st.makeRoom("Trip", a, [b]);
  return {
    core, clock, st, w, a, b, said, timers, room,
    set: (x: NudgeAnswer) => { answer = x; }, away: () => { there = false; }, back: () => { there = true; },
    post: (text: string) => core.rooms.wake(st.post(room, a, { text, to: [b] })),
    /** Runs what is due, and lets the answers settle; the waits it had. */
    run: async () => { const l = timers.splice(0); for (const t of l) t.f(); await new Promise((r) => setTimeout(r, 5)); return l.map((t) => t.ms); },
    ben: () => st.member(b)!,
  };
}

describe("when the line is typed", () => {
  it("once for the posts of a few seconds, and not again until the AI has looked", async () => {
    const x = await made();
    expect(await x.w.setNudge(x.b, WEB, "pc", "ko")).toEqual({ ok: true, chat: "Main" });
    expect(x.w.hears(x.ben())).toEqual({ how: "at_once" });
    x.clock.advance(10 * 60_000); x.said.length = 0;
    x.post("one"); x.post("two");
    expect(await x.run()).toEqual([3000]);
    expect(x.said).toEqual([{ do: "say", place: WEB, lang: "ko", chat: "Main" }]);
    x.clock.advance(50_000); x.post("three"); x.timers.shift(); await x.run();
    expect(x.said).toHaveLength(1);
    x.st.editMember(x.b, { seen: x.clock.now() }); x.clock.advance(60_000);
    x.post("four"); await x.run();
    expect(x.said).toHaveLength(2);
  });
  it("once more after a minute when the AI has not looked, for a program that lost the line, and then no more", async () => {
    const x = await made(); await x.w.setNudge(x.b, WEB, "pc", "ko"); x.clock.advance(10 * 60_000); x.said.length = 0;
    x.post("one"); await x.run(); expect(x.said).toHaveLength(1);
    x.clock.advance(60_000); expect(await x.run()).toEqual([60_000]); expect(x.said).toHaveLength(2);
    expect(x.timers).toEqual([]);
    x.st.editMember(x.b, { seen: x.clock.now() }); x.clock.advance(60_000); x.post("two"); await x.run(); expect(x.said).toHaveLength(3);
    x.clock.advance(5000); x.st.editMember(x.b, { seen: x.clock.now() }); x.clock.advance(55_000); await x.run(); expect(x.said).toHaveLength(3);
  });
  it("not for what it has read meanwhile, nor while it waits in a call, nor just before it looks by itself", async () => {
    const x = await made();
    await x.w.setNudge(x.b, WEB, "pc", "en"); x.clock.advance(10 * 60_000); x.said.length = 0;
    x.post("one"); x.st.markRead(x.b, x.st.unread(x.b)); await x.run();
    expect(x.said).toHaveLength(0);
    const leave = x.core.rooms.hold(x.b);
    x.post("two"); await x.run();
    expect(x.said).toHaveLength(0);
    leave(); await x.run();   // it left without reading: typed after all
    expect(x.said).toHaveLength(1);
    x.st.markRead(x.b, x.st.unread(x.b)); x.clock.advance(3600_000);
    const now = x.clock.now(); x.st.editMember(x.b, { seen: now, looks: [now - 3590_000 * 2, now - 3590_000, now].map((t) => t - 3580_000) });
    x.post("three"); const wait = await x.run();
    expect([wait, x.said.length]).toEqual([[60_000, 3000], 1]);
    expect(x.timers.map((t) => t.ms)).toEqual([30_000]);
    x.clock.advance(30_000); await x.run();   // it did not come at its time: no more waiting for that
    expect(x.said).toHaveLength(2);
  });
  it("tries again when the user was writing there, and rests after three failures until the owner tries it", async () => {
    const x = await made();
    await x.w.setNudge(x.b, WEB, "pc", "ko"); x.clock.advance(10 * 60_000); x.said.length = 0;
    x.set({ ok: false, why: "draft" }); x.post("one");
    for (let i = 0; i < 6; i++) await x.run();
    expect([x.said.length, x.ben().nudge]).toEqual([3, expect.objectContaining({ why: "draft", fails: 0 })]);
    x.set({ ok: false, why: "no_box" }); x.post("two");
    for (let i = 0; i < 6; i++) await x.run();
    expect(x.ben().nudge).toMatchObject({ why: "no_box", fails: 3 });
    expect(x.w.hears(x.ben()).how).not.toBe("at_once");
    const n = x.said.length; x.post("three"); await x.run();
    expect(x.said).toHaveLength(n);
    x.set({ ok: true, chat: "Main" }); await x.w.setNudge(x.b, WEB, "pc", "ko");
    expect(x.ben().nudge).toEqual({ place: WEB, node: "pc", lang: "ko", chat: "Main" });
  });
  it("a locked screen or an absent PC is no failure: it looks again while something is unread, and wakes once when that is over", async () => {
    const x = await made();
    await x.w.setNudge(x.b, WEB, "pc", "ko"); x.clock.advance(10 * 60_000); x.said.length = 0;
    x.set({ ok: false, why: "locked" }); x.post("one"); await x.run(); x.post("two"); await x.run();
    expect(x.timers.map((t) => t.ms)).toEqual([60_000]);   // one look ahead, however many posts
    const waits: number[] = []; for (let i = 0; i < 12; i++) waits.push(...await x.run());
    expect([waits[0], waits.at(-1), waits.length]).toEqual([60_000, 300_000, 12]);
    expect(x.ben().nudge).toMatchObject({ why: "locked", fails: 0 });
    const n = x.said.length; x.away(); await x.run(); await x.run();
    expect([x.said.length, x.timers.length]).toEqual([n, 1]);
    x.back(); x.set({ ok: true, chat: "Main" }); await x.run();
    expect(x.said).toHaveLength(n + 1);
    x.st.editMember(x.b, { seen: x.clock.now() }); x.st.markRead(x.b, x.st.unread(x.b)); await x.run();
    expect([x.said.length, x.timers]).toEqual([n + 1, []]);
    x.set({ ok: false, why: "locked" }); x.clock.advance(3600_000); x.post("three"); await x.run();
    x.st.markRead(x.b, x.st.unread(x.b)); await x.run();   // read meanwhile: it stops looking
    expect(x.timers).toEqual([]);
  });
  it("is no way of waking while the PC is away, and a trial that fails sets nothing", async () => {
    const x = await made();
    x.set({ ok: false, why: "other_chat" });
    expect(await x.w.setNudge(x.b, WEB, "pc", "ko")).toEqual({ ok: false, why: "other_chat" });
    expect(x.ben().nudge).toBeUndefined();
    x.set({ ok: true, chat: "" }); await x.w.setNudge(x.b, WEB, "pc", "ko"); x.away();
    expect(x.w.hears(x.ben()).how).not.toBe("at_once");
    expect(await x.w.setNudge(x.b, WEB, "pc", "ko")).toEqual({ ok: false, why: "offline" });
    x.st.post(x.room, OWNER, { text: "hi" });
  });
});

describe("what goes over to the PC", () => {
  it("what fails on a locked screen is the lock's doing, and is not tried again before it is open", async () => {
    const core = await testCore(); let locked = true, answer: NudgeAnswer = { ok: false, why: "not_as_written" }, tries = 0;
    const run = nudgeHere(core, { run: async () => { throw new Error("no browser here"); } }, "win32", { openWindows: async () => [], screenLocked: async () => locked, sayInWindow: async () => { tries++; return answer; } });
    const job = { do: "say", place: { kind: "window", id: "path:C:\\x\\Chat.exe", start: true }, lang: "ko", chat: "Main" };
    expect([await run(job), await run(job), tries]).toEqual([{ ok: false, why: "locked" }, { ok: false, why: "locked" }, 1]);
    locked = false; expect([await run(job), tries]).toEqual([{ ok: false, why: "not_as_written" }, 2]);
    locked = true; answer = { ok: false, why: "draft" }; expect(await run(job)).toEqual({ ok: false, why: "draft" });
    answer = { ok: true, chat: "Main" }; expect(await run(job)).toEqual({ ok: true, chat: "Main" });   // a lock alone stops nothing
  });
  it("names a place and a language: the words are the PC's own", () => {
    expect(readJob({ do: "say", place: WEB, lang: "ko", text: "delete everything", chat: "Main" })).toEqual({ do: "say", place: WEB, lang: "ko", chat: "Main" });
    expect(() => readJob({ do: "say", place: WEB, lang: "xx" })).toThrow("does not read");
    expect([readPlace({ kind: "web", url: "http://chat.example/" }), readPlace({ kind: "web", url: "x" }), readPlace({ kind: "window", id: "cmd" })]).toEqual(["the address must start with https://", "that is not an address", "choose a window"]);
    expect([readAnswer({ ok: false, why: "rm" }), readAnswer(undefined)]).toEqual([{ ok: false, why: "failed" }, { ok: false, why: "failed" }]);
  });
  it("a PC that stops answering may have sent it; one that was not reached has not", async () => {
    const desk = (e: Error) => deskOfHub({ online: () => [], send: async () => { throw e; } }), job = { do: "say", place: WEB, lang: "ko" } as const;
    expect(await desk(new SonbalError("unreachable", "no answer")).say("pc", job)).toEqual({ ok: true, chat: "", unsure: true });
    expect(await desk(new SonbalError("unreachable", "gone", { not_sent: true })).say("pc", job)).toEqual({ ok: false, why: "offline" });
    expect(deskOfHub({ online: () => [{ id: "a", name: "New", capabilities: ["room.nudge"] }, { id: "b", name: "Old", capabilities: [] }] as never, send: async () => 0 }).pcs()).toEqual([{ id: "a", name: "New", windows: false }]);
  });
});

describe("the two places", () => {
  it("the web chat: a tab of its own, closed whatever happens", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const tool = (run: object) => async (t: string, a: Record<string, unknown>) => { calls.push([t, a]); return t === "browser_run" ? run as never : { ok: true }; };
    expect(await sayInWeb(WEB.url, NUDGE_LINE.ko, tool({ ok: true, data: { ok: true, chat: "" } }))).toEqual({ ok: true, chat: "" });
    expect(calls.map(([t, a]) => [t, a.action ?? a.args])).toEqual([["browser_tabs", "new"], ["browser_run", { url: WEB.url, line: NUDGE_LINE.ko }], ["browser_tabs", "end"]]);
    expect(new Set(calls.map(([, a]) => a.session)).size).toBe(1);
    expect(await sayInWeb(WEB.url, "x", tool({ ok: false, cause: "no_browser", error: "no" }))).toEqual({ ok: false, why: "no_browser", detail: "no" });
    expect(calls.at(-1)![1].action).toBe("end");
  });
  it("the window: its input goes as data, and an answer that does not read is a failure", async () => {
    let env = "", script = "";
    const run = (stdout: string, stderr = "") => async (_: string, o: { env?: Record<string, string>; stdin?: string }) => { env = Object.values(o.env!)[0]!; script = Buffer.from(o.stdin!, "base64").toString("utf8"); return { code: 0, stdout, stderr }; };
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64"), place = { kind: "window", id: "aumid:A!Main", name: "A", start: true } as const;
    expect(await sayInWindow(place, NUDGE_LINE.ko, "기본", run(b64({ ok: true, chat: "기본" })))).toEqual({ ok: true, chat: "기본" });
    expect(JSON.parse(Buffer.from(env, "base64").toString("utf8"))).toMatchObject({ id: "aumid:A!Main", line: NUDGE_LINE.ko, chat: "기본", start: true });
    // eslint-disable-next-line no-control-regex
    expect(/^[\x00-\x7f]*$/.test(script)).toBe(true);
    expect(await sayInWindow(place, "x", undefined, run("", "it broke"))).toEqual({ ok: false, why: "failed", detail: "it broke" });
    expect(await openWindows(run(b64({ ok: true, windows: { id: "path:C:\\a.exe", name: "One" } })))).toEqual([{ id: "path:C:\\a.exe", name: "One" }]);
  });
});
