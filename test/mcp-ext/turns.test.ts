// One session at a time on a screen (design 2026-12-24-phone-turns).
import { describe, expect, it } from "vitest";
import { Turns, type TurnsDecl } from "../../src/mcp-ext/turns.js";
import { fakeClock } from "../helpers/clock.js";

const decl: TurnsDecl = { idle_s: 60, look: ["*_screen"], start: ["*_open"], press: ["*_tap"] };
const A = { key: "a", client: "claude-code" }, B = { key: "b", client: "codex" };
function setup() {
  const clock = fakeClock();
  const turns = new Turns(clock);
  const enter = (who: typeof A, tool: string, signal?: AbortSignal) => turns.enter("android", decl, tool, who, signal ? { signal } : {});
  const run = async (who: typeof A, tool: string): Promise<string | undefined> => { const t = await enter(who, tool); t.leave(); return t.note; };
  return { clock, turns, enter, run };
}

describe("turns on one screen", () => {
  it("one session alone is never held, however it mixes looks and presses", async () => {
    const { run, clock } = setup();
    for (const t of ["p_tap", "p_screen", "p_tap", "p_open", "p_tap"]) expect(await run(A, t)).toBeUndefined();
    clock.advance(3_600_000);
    expect(await run(A, "p_tap")).toBeUndefined();
    expect(clock.slept).toEqual([]);
  });

  it("another session's press waits, then says who has the screen and when to call again; nothing is done", async () => {
    const { run, enter, clock } = setup();
    await run(A, "p_open");
    const e = await enter(B, "p_open").catch((x: unknown) => x) as { cause: string; message: string; extra: { retry_in_s: number; next_steps: string[] } };
    expect(e.cause).toBe("not_executed");
    expect(e.message).toContain("claude-code");
    expect(e.extra.retry_in_s).toBe(20);
    expect(e.extra.next_steps.join(" ")).toContain("same call again");
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(40_000);
  });

  it("a waiting start goes through once the first session has been quiet long enough", async () => {
    const { run, clock } = setup();
    await run(A, "p_open");
    clock.advance(30_000);
    expect(await run(B, "p_open")).toBeUndefined();
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(30_000);
  });

  it("a session that ended gives its turn up at once; the next one waits for nothing", async () => {
    const { run, turns, clock } = setup();
    await run(A, "p_open");
    turns.end(A.key);
    expect(await run(B, "p_open")).toBeUndefined();
    expect(clock.slept).toEqual([]);
  });

  it("a session that ends while its call still runs keeps the turn until that call is done", async () => {
    const { enter, run, turns, clock } = setup();
    const t = await enter(A, "p_open");
    turns.end(A.key);
    const e = await enter(B, "p_open").catch((x: unknown) => x) as { cause: string };
    expect(e.cause).toBe("not_executed");
    t.leave();
    const slept = clock.slept.length;
    expect(await run(B, "p_open")).toBeUndefined();
    expect(clock.slept.length).toBe(slept);
  });

  it("the end of a session without the turn takes it from nobody", async () => {
    const { run, enter, turns } = setup();
    await run(A, "p_open");
    turns.end(B.key);
    expect((await enter(B, "p_open").catch((x: unknown) => x) as { cause: string }).cause).toBe("not_executed");
  });

  it("a press on a screen another session changed since is not done until the screen is read again", async () => {
    const { run, enter, clock } = setup();
    await run(B, "p_screen");
    await run(A, "p_open");
    clock.advance(61_000);
    const e = await enter(B, "p_tap").catch((x: unknown) => x) as { cause: string; extra: { next_steps: string[] } };
    expect(e.cause).toBe("not_executed");
    expect(e.extra.next_steps[0]).toContain("p_screen");
    await run(B, "p_screen");
    expect(await run(B, "p_tap")).toBeUndefined();
  });

  describe("an app that opens a new session in the middle of its work", () => {
    const at = (clock: { now(): number }, key: string, app = "g1") => ({ key, client: "Pickle", app, since: clock.now() });

    it("its next session goes on: it neither waits for the one before nor reads the screen again", async () => {
      const { run, clock } = setup();
      await run(at(clock, "s1"), "p_open");
      clock.advance(5_000);
      await run(at(clock, "s2"), "p_screen");
      clock.advance(5_000);
      const from = clock.now();
      expect(await run(at(clock, "s3"), "p_tap")).toBeUndefined();
      expect(clock.now()).toBe(from);
    });

    it("also when the session before has ended", async () => {
      const { run, clock, turns } = setup();
      await run(at(clock, "s1"), "p_open");
      turns.end("s1");
      clock.advance(1_000);
      expect(await run(at(clock, "s2"), "p_tap")).toBeUndefined();
    });

    it("what another app changed since still has to be looked at", async () => {
      const { run, enter, clock } = setup();
      await run(at(clock, "s1"), "p_screen");
      await run(A, "p_open");
      clock.advance(61_000);
      await expect(enter(at(clock, "s2"), "p_tap")).rejects.toMatchObject({ cause: "not_executed" });
    });

    it("two chats of one app at the same time stay two", async () => {
      const { run, enter, clock } = setup();
      const one = at(clock, "s1"), two = at(clock, "s2");
      clock.advance(1_000);
      await run(two, "p_screen");
      await run(one, "p_open");
      clock.advance(61_000);
      await expect(enter(two, "p_tap")).rejects.toMatchObject({ cause: "not_executed" });
    });

    it("a session does not take over while a call of the one before still runs, and another app's never does", async () => {
      const { run, enter, clock } = setup();
      const open = await enter(at(clock, "s1"), "p_open");
      clock.advance(1_000);
      expect(await run(at(clock, "s2"), "p_screen")).toContain("Pickle");
      open.leave();
      expect(await run(at(clock, "x1", "g2"), "p_screen")).toContain("Pickle");
    });
  });

  it("a look is always done, and says another session is using the screen; it does not take the turn", async () => {
    const { run } = setup();
    await run(A, "p_open");
    expect(await run(B, "p_screen")).toContain("claude-code");
    expect(await run(A, "p_tap")).toBeUndefined();
  });

  it("a screen read that began before the other session's press does not count as having seen what came after", async () => {
    const { run, enter, clock } = setup();
    const look = await enter(B, "p_screen");
    await run(A, "p_open");
    look.leave();
    clock.advance(61_000);
    await expect(enter(B, "p_tap")).rejects.toMatchObject({ cause: "not_executed" });
  });

  it("a failed screen read does not count as seeing it", async () => {
    const { run, enter, clock } = setup();
    await run(A, "p_open");
    clock.advance(61_000);
    (await enter(B, "p_screen")).leave({ ok: false });
    await expect(enter(B, "p_tap")).rejects.toMatchObject({ cause: "not_executed" });
  });

  it("a call still running keeps the turn past the quiet time", async () => {
    const { enter, clock } = setup();
    const long = await enter(A, "p_open");
    clock.advance(300_000);
    await expect(enter(B, "p_open")).rejects.toMatchObject({ cause: "not_executed" });
    long.leave();
  });

  it("a call that never reached the phone gives a turn it just took back", async () => {
    const { run, enter, clock } = setup();
    (await enter(A, "p_open")).leave({ ok: false, reached: false });
    expect(await run(B, "p_open")).toBeUndefined();
    expect(clock.slept).toEqual([]);
  });

  it("tools that use no screen need no turn, and another phone has turns of its own", async () => {
    const { run, turns } = setup();
    await run(A, "p_open");
    expect(await run(B, "p_read_file")).toBeUndefined();
    (await turns.enter("android2", decl, "p_open", B, {})).leave();
  });

  it("the one who came first goes first", async () => {
    const { run, enter, clock } = setup();
    await run(A, "p_open");
    clock.advance(30_000);
    const order: string[] = [];
    const C = { key: "c", client: "muse" };
    const b = enter(B, "p_open").then((t) => { order.push("b"); t.leave(); });
    const c = enter(C, "p_open").then(() => order.push("c"), () => order.push("c held"));
    await Promise.all([b, c]);
    expect(order[0]).toBe("b");
  });

  it("a cancelled wait ends and leaves the line", async () => {
    const { run, enter, clock } = setup();
    await run(A, "p_open");
    const stop = new AbortController(); stop.abort();
    await expect(enter(B, "p_open", stop.signal)).rejects.toMatchObject({ cause: "not_executed" });
    clock.advance(61_000);
    expect(await run({ key: "c", client: "muse" }, "p_open")).toBeUndefined();
  });
});
