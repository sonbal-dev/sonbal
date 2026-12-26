// The rooms' rules (design 2026-12-26-rooms): who sees what, who holds a task, reviews, and what a restart keeps.
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER, QUIET_MS, RoomError, RoomStore, SYSTEM, type Post, type Room } from "../../src/rooms/store.js";
import { tmpDir } from "../helpers/tmp-dir.js";

function made() {
  const s = { t: Date.parse("2026-12-26T00:00:00Z"), warned: [] as string[] }, dir = join(tmpDir("rooms-"), "rooms");
  const again = (): RoomStore => new RoomStore(dir, { now: () => s.t, warn: (m) => s.warned.push(m) });
  const st = again();
  const [a, b, c] = ["Ann", "Ben", "Cid"].map((n) => { const m = st.addMember(n, [`k:${n}`]); st.editMember(m.id, { on: true }); return m.id; }) as [string, string, string];
  return { st, s, dir, again, a, b, c, room: st.makeRoom("Trip", a, [b, c]) };
}
const texts = (l: Post[]): string[] => l.map((p) => p.text);
const all = (st: RoomStore, r: Room, who: string): string => JSON.stringify([st.list(r.id, who), st.unread(who), st.waiting(who), st.tasks(r.id, who)]);

describe("RoomStore", () => {
  it("a connection nobody let in goes after a week; one that takes part, or did, stays", () => {
    const { st, s, a, c } = made(), stray = st.addMember("Script", ["k:x"]);
    st.editMember(c, { on: false });
    s.t += 6 * 86_400_000; st.tick(); expect(st.member(stray.id)).toBeDefined();
    s.t += 2 * 86_400_000; st.tick(); expect(st.member(stray.id)).toBeUndefined();
    expect([st.member(a)?.name, st.member(c)?.name]).toEqual(["Ann", "Cid"]);
  });
  it("a private post, its replies, files and tasks are not there for anyone else; the owner sees all", () => {
    const { st, a, b, c, room } = made();
    const f = st.putFile(room, "a/b.txt", Buffer.from("hidden words"), "text/plain");
    const p = st.post(room, a, { text: "secret plan", to: [b], private: true, task: true, files: [f] }).post;
    st.post(room, b, { text: "secret reply", reply: p.id });
    expect(all(st, room, c)).not.toMatch(/secret|b\.txt/);
    expect(() => st.get(p.id, c)).toThrow(`there is no post "${p.id}"`);
    expect(() => st.getFile(f.id, c)).toThrow(/there is no file/);
    expect(() => st.post(room, c, { text: "x", reply: p.id })).toThrow(/there is no post/);
    expect(() => st.take(p.id, c)).toThrow(/there is no post/);
    expect(texts(st.list(room.id, OWNER))).toEqual(["secret plan", "secret reply"]);
    expect(st.getFile(f.id, b).bytes.toString()).toBe("hidden words");
    expect(f.name).toBe("a_b.txt");
  });
  it("a reply to a private post cannot let anyone in, and an outsider is not brought into the room by a private word", () => {
    const { st, a, b, c, room } = made();
    const p = st.post(room, a, { text: "between us", to: [b], private: true }).post;
    expect(() => st.post(room, b, { text: "look", reply: p.id, to: [c] })).toThrow(/Cid is not in that private talk/);
    const two = st.makeRoom("Two", a, [b]);
    st.post(two, a, { text: "earlier" });
    expect(() => st.post(two, a, { text: "psst", to: [c], private: true })).toThrow(/Cid is not in this room/);
    expect(two.members).toEqual([a, b]);
    expect(st.post(two, a, { text: "come in", to: [c] }).wake).toEqual([c]);
    expect(two.members).toEqual([a, b, c]);
  });
  it("wakes only who is called or answered, and the same post sent again is one post", () => {
    const { st, s, a, b, c, room } = made();
    const p = st.post(room, a, { text: "hello all" });
    expect(p.wake).toEqual([]);
    expect(st.post(room, a, { text: "hello all" })).toMatchObject({ post: { id: p.post.id }, wake: [], again: true });
    s.t += 200_000;
    expect(st.post(room, a, { text: "hello all" }).again).toBeUndefined();
    expect(st.post(room, b, { text: "hi", reply: p.post.id }).wake).toEqual([a]);
    expect(st.post(room, a, { text: "you two", to: [b, c] }).wake).toEqual([b, c]);
    expect(st.post(room, a, { text: "owner?", to: [OWNER] }).wake).toEqual([]);
  });
  it("one task has one holder; its end reaches the one who posted it", () => {
    const { st, s, a, b, c, room } = made();
    const t = st.post(room, a, { text: "book it", task: true }).post;
    expect([a, b, c].map((w) => st.waiting(w).length)).toEqual([0, 1, 1]);
    st.take(t.id, b);
    s.t += 12 * 60_000;
    expect(() => st.take(t.id, c)).toThrow("Ben took that task 12 min ago");
    expect(() => st.take(t.id, b)).toThrow("you took that task 12 min ago");
    expect(st.take(t.id, b, true).task?.holder).toBe(b);
    expect(() => st.finish(t.id, c, "done", { text: "me!" })).toThrow(/Ben is doing/);
    expect(() => st.finish(t.id, b, "done", { text: "" })).toThrow(/empty/);
    expect(st.waiting(b)).toHaveLength(1);
    expect(st.finish(t.id, b, "done", { text: "booked" }).wake).toEqual([a]);
    expect(st.waiting(b)).toHaveLength(0);
    expect(() => st.finish(t.id, b, "done", { text: "again" })).toThrow(/done already/);
    const only = st.post(room, a, { text: "for Cid", to: [c], task: true }).post;
    expect(() => st.take(only.id, b)).toThrow("that task is for Cid");
    st.take(only.id, c);
    expect(st.finish(only.id, a, "cancelled", { text: "no longer needed" }).wake).toEqual([c]);
  });
  it("a review: answers stay sealed until all are in, then one round of objections, then the lead concludes", () => {
    const { st, a, b, c, room } = made();
    const r = st.post(room, a, { text: "is it right?", to: [b, c], review: {} }).post;
    const first = st.post(room, b, { text: "ANSWER-B", reply: r.id });
    expect(first.wake).toEqual([]);
    st.markRead(c, st.unread(c));
    st.markRead(a, st.unread(a));
    for (const w of [a, c]) expect(all(st, room, w)).not.toContain("ANSWER-B");
    expect(st.waiting(b)).toHaveLength(0);
    expect(() => st.finish(r.id, a, "done", { text: "early" })).toThrow(/still waiting for Cid/);
    expect(st.post(room, c, { text: "ANSWER-C", reply: r.id }).wake.sort()).toEqual([b].sort());
    expect(texts(st.unread(c))).toEqual(["ANSWER-B"]);
    expect(texts(st.unread(a))).toEqual(["ANSWER-B", "ANSWER-C"]);
    expect(st.waiting(c)).toHaveLength(1);
    st.post(room, b, { text: "no objection", reply: r.id });
    expect(st.post(room, c, { text: "I object", reply: r.id }).wake).toEqual([a]);
    expect(st.waiting(a)).toHaveLength(1);
    expect(() => st.finish(r.id, b, "done", { text: "mine" })).toThrow(/Ann writes the conclusion/);
    st.finish(r.id, a, "done", { text: "so it is" });
    expect(st.get(r.id, a).task?.state).toBe("done");
  });
  it("time moves a review on with what is there, and tells of a task gone quiet once", () => {
    const { st, s, a, b, c, room } = made();
    const r = st.post(room, a, { text: "?", to: [b, c], review: { minutes: 10 } }).post, none = st.post(room, a, { text: "??", to: [b], review: { minutes: 10 } }).post;
    st.post(room, b, { text: "one answer", reply: r.id });
    expect(st.tick()).toEqual([]);
    s.t += 10 * 60_000;
    const out = st.tick();
    expect(out.map((x) => x.wake)).toEqual([[a], [a]]);
    expect(st.get(r.id, a).task?.review?.stage).toBe("conclusion");
    expect(st.get(none.id, a).task?.state).toBe("stuck");
    const t = st.post(room, a, { text: "long one", to: [b], task: true }).post;
    st.take(t.id, b);
    s.t += QUIET_MS;
    expect(st.tick()).toMatchObject([{ wake: [a], post: { by: SYSTEM, text: expect.stringMatching(/No word from Ben/) } }]);
    expect(st.tick()).toEqual([]);
    st.post(room, b, { text: "still at it", reply: t.id });
    s.t += QUIET_MS;
    expect(st.tick()).toHaveLength(1);
  });
  it("a restart keeps everything, a cut last line costs only itself, and what is deleted is off the disk", () => {
    const { st, s, dir, again, a, b, room } = made();
    const f = st.putFile(room, "n.txt", Buffer.from("file words"), "text/plain");
    const p = st.post(room, a, { text: "keep me", to: [b], task: true }).post, q = st.post(room, a, { text: "drop me", files: [f] }).post;
    st.take(p.id, b); st.markRead(b, st.unread(b));
    appendFileSync(join(dir, `${room.id}.jsonl`), '{"id":"cut');
    const two = again();
    expect(s.warned).toEqual([expect.stringMatching(/1 damaged line/)]);
    expect(two.get(p.id, b).task).toMatchObject({ state: "doing", holder: b });
    expect(two.unread(b)).toEqual([]);
    two.post(two.room("trip", a), a, { text: "after the cut", to: [b] });
    expect(texts(again().unread(b))).toEqual(["after the cut"]);
    two.removePost(q.id);
    expect(readFileSync(join(dir, `${room.id}.jsonl`), "utf8")).not.toMatch(/drop me|"cut/);
    expect(readdirSync(join(dir, "files"))).toEqual([]);
    two.removeRoom(room.id);
    expect(readdirSync(dir).filter((x) => x.endsWith(".jsonl"))).toEqual([]);
    expect(again().roomsOf(a)).toEqual([]);
  });
  it("names: found by part, never by a guess between two, and not taken twice", () => {
    const { st, a, b, room } = made();
    expect(st.find("@ann")).toBe(a);
    expect(st.find("be")).toBe(b);
    expect(st.find("주인")).toBe(OWNER);
    expect(() => st.find("n")).toThrow(RoomError);
    expect(st.addMember("Ann", []).name).toBe("Ann 2");
    expect(st.addMember("Owner", []).name).toBe("Owner 2");
    expect(() => st.makeRoom("TRIP", a, [])).toThrow(/there already/);
    st.editMember(b, { name: "Benny" });
    st.removeMember(b);
    expect(room.members).not.toContain(b);
  });
});
