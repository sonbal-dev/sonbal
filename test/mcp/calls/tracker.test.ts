import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CallTracker, clientKey, LATE_RESULTS_MAX, type Finished } from "../../../src/mcp/calls/tracker.js";
import type { CallHandle } from "../../../src/core/calls.js";
import { DEFAULT_CONFIG } from "../../../src/core/config.js";
import type { Logger } from "../../../src/core/log.js";
import type { ProgressUpdate } from "../../../src/core/pipeline.js";
import { Redactor } from "../../../src/core/redact.js";
import { Session } from "../../../src/mcp/session.js";

const BUDGET_MS = 50_000;   // the default client's answer budget (DEFAULT_CONFIG)
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));
const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse(textOf(r)) as Record<string, unknown>;
const done = (text: string): Finished => ({ result: { content: [{ type: "text", text }] }, env: { ok: true, data: text }, view: {} });

function setup() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const redactor = new Redactor();
  const mem = new Map<string, string>();
  const kv = { get: (_n: string, k: string) => mem.get(k), set: async (_n: string, k: string, v: string) => { mem.set(k, v); } };
  const tracker = new CallTracker({ config: () => DEFAULT_CONFIG, log: log as unknown as Logger, redactor, kv });
  const session = new Session({ id: "s1", client: "test-client", route: "local", capabilities: {} });
  return { log, redactor, tracker, session };
}

/** Starts a tracked call and records whether and how often run() settled. */
function start(tracker: CallTracker, session: Session, work: (h: CallHandle) => Promise<Finished>, o: { progress?: (p: ProgressUpdate) => void; readOnly?: boolean } = {}) {
  let handle!: CallHandle;
  const settled: CallToolResult[] = [];
  const p = tracker.run({ session, tool: "slow", args: { a: 1 }, readOnly: o.readOnly ?? false, ...(o.progress ? { progress: o.progress } : {}) },
    (h) => { handle = h; return work(h); });
  void p.then((r) => { settled.push(r); });
  return { p, settled, handle: () => handle };
}

describe("CallTracker", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("a call within budget returns its own result and is not kept as late", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(1_000, done("own result")));
    await tick(1_000);
    const r = await c.p;
    expect(textOf(r)).toBe("own result");
    const rec = tracker.get(c.handle().id)!;
    expect(rec.delivered).toBe(true);
    expect(rec.answered).toBe(false);
    expect(rec.endedAt).toBe(1_001_000);
    expect(tracker.unreceived(clientKey(session.info))).toEqual([]);
    expect(c.handle().id).toMatch(/^call_[0-9a-f]{12}$/);
    expect(c.handle().budget).toEqual({ waitMs: 20_000, answerMs: BUDGET_MS });
  });

  it("past the answer budget it answers still_running and keeps running", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(70_000, done("late result")));
    await tick(BUDGET_MS - 1);
    expect(c.settled).toEqual([]);
    await tick(1);
    expect(c.settled).toHaveLength(1);
    const env = parsed(c.settled[0]!);
    const id = c.handle().id;
    expect(env).toMatchObject({ ok: false, cause: "still_running", call_id: id, tool: "slow", started_at: new Date(1_000_000).toISOString() });
    expect(env.error).toBe("slow is still running after 50 s; its result is kept.");
    expect(env.next_steps).toEqual([
      "Do not send this call again.",
      `call_result {"call_id": "${id}"} returns it when it ends; it is also attached to your next call as late_results.`,
    ]);
    expect(c.handle().answered).toBe(true);
    expect(tracker.running(clientKey(session.info))).toEqual([{ call_id: id, tool: "slow", started_at: 1_000_000 }]);
    await tick(20_000);
    const rec = tracker.get(id)!;
    expect(textOf(rec.finished!.result)).toBe("late result");
    expect(rec.delivered).toBe(false);
    expect(rec.answered).toBe(true);
    expect(c.settled).toHaveLength(1);
    expect(tracker.running(clientKey(session.info))).toEqual([]);
    expect(tracker.unreceived(clientKey(session.info))).toEqual([{ call_id: id, tool: "slow", ended_at: 1_070_000 }]);
  });

  it("a result that lands just after the budget fires is returned once only", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(BUDGET_MS + 1, done("just late")));
    await tick(BUDGET_MS);
    expect(c.settled).toHaveLength(1);
    expect(parsed(c.settled[0]!).cause).toBe("still_running");
    await tick(1);
    await tick(60_000);
    expect(c.settled).toHaveLength(1);                         // run() never resolved a second time
    expect(await c.p).toBe(c.settled[0]);                      // and its value is the still_running answer
    const rec = tracker.get(c.handle().id)!;
    expect(textOf(rec.finished!.result)).toBe("just late");    // the result is kept for later delivery
    expect(rec.delivered).toBe(false);
    expect(rec.endedAt).toBe(1_000_000 + BUDGET_MS + 1);
  });

  it("a result that lands on the same tick as the budget is returned once only", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(BUDGET_MS, done("same tick")));
    await tick(BUDGET_MS + 10_000);
    expect(c.settled).toHaveLength(1);
    const rec = tracker.get(c.handle().id)!;
    // The answer timer is armed before the work starts, so on a tie it fires first: still_running wins, the result is kept.
    expect(parsed(c.settled[0]!).cause).toBe("still_running");
    expect(textOf(rec.finished!.result)).toBe("same tick");
    expect(rec.delivered).toBe(false);
    expect(tracker.unreceived(clientKey(session.info))).toHaveLength(1);
  });

  it("extras that cannot be rendered are left out, and still_running is still answered", async () => {
    const { tracker, session, log } = setup();
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    const c = start(tracker, session, async (h) => {
      h.step("busy");
      h.extras(() => ({ loop }));
      h.child("inner").extras(() => ({ big: 10n }));
      return later(90_000, done("x"));
    });
    await tick(BUDGET_MS);
    expect(c.settled).toHaveLength(1);
    const env = parsed(c.settled[0]!);
    expect(env).toMatchObject({ ok: false, cause: "still_running", call_id: c.handle().id, step: "busy" });
    expect(env).not.toHaveProperty("loop");
    expect(env).not.toHaveProperty("running_step");
    expect(env.next_steps).toHaveLength(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("extras are dropped when the call ends, and later extras() calls are ignored", async () => {
    const { tracker, session } = setup();
    let h!: CallHandle;
    const c = start(tracker, session, (x) => { h = x; x.extras(() => ({ a: 1 })); return later(1_000, done("x")); });
    await tick(1_000);
    await c.p;
    h.extras(() => ({ b: 2 }));
    h.child("late").extras(() => ({ c: 3 }));
    expect(tracker.get(h.id)!.extras).toBeUndefined();
  });

  it("a throw after the budget is kept as a plugin_error result", async () => {
    const { tracker, session, log } = setup();
    const c = start(tracker, session, async () => { await later(60_000, 0); throw new Error("engine broke"); });
    await tick(BUDGET_MS);
    expect(parsed(c.settled[0]!).cause).toBe("still_running");
    await tick(10_000);
    const rec = tracker.get(c.handle().id)!;
    expect(rec.finished!.env).toMatchObject({ ok: false, cause: "plugin_error", error: "Tool slow failed: engine broke" });
    expect(parsed(rec.finished!.result)).toMatchObject({ ok: false, cause: "plugin_error" });
    expect(rec.delivered).toBe(false);
    expect(c.settled).toHaveLength(1);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it("a throw within the budget is answered as a plugin_error result", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, async () => { throw new Error("bad"); });
    await tick(0);
    expect(parsed(await c.p)).toMatchObject({ ok: false, cause: "plugin_error", error: "Tool slow failed: bad" });
    expect(tracker.get(c.handle().id)!.delivered).toBe(true);
  });

  it("still_running carries the last step and the extras; extras that throw are left out", async () => {
    const { tracker, session, log } = setup();
    const c = start(tracker, session, async (h) => {
      h.step("page 1/50");
      h.step("page 12/50");
      h.extras(() => ({ steps: ["direct"], ok: true, call_id: "forged" }));
      return later(90_000, done("x"));
    });
    await tick(BUDGET_MS);
    const env = parsed(c.settled[0]!);
    expect(env.step).toBe("page 12/50");
    expect(env.steps).toEqual(["direct"]);
    expect(env.ok).toBe(false);                    // extras never replace the state's own fields
    expect(env.call_id).toBe(c.handle().id);
    expect(tracker.running(clientKey(session.info))[0]!.step).toBe("page 12/50");

    const d = start(tracker, session, async (h) => {
      h.extras(() => { throw new Error("no list"); });
      return later(90_000, done("y"));
    }, { readOnly: true });
    await tick(BUDGET_MS);
    const env2 = parsed(d.settled[0]!);
    expect(env2.cause).toBe("still_running");
    expect(env2).not.toHaveProperty("step");
    expect(Object.keys(env2).sort()).toEqual(["call_id", "cause", "error", "next_steps", "ok", "started_at", "tool"]);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("the still_running answer is redacted", async () => {
    const { tracker, session, redactor } = setup();
    redactor.register("sk-very-secret-value");
    const c = start(tracker, session, async (h) => {
      h.step("using sk-very-secret-value");
      h.extras(() => ({ url: "https://x.test/?k=sk-very-secret-value" }));
      return later(90_000, done("x"));
    });
    await tick(BUDGET_MS);
    expect(textOf(c.settled[0]!)).not.toContain("sk-very-secret-value");
  });

  it("a child handle's step reads '<label>: <text>' and its extras go under running_step", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, async (h) => {
      h.extras(() => ({ done_steps: 2 }));
      const inner = h.child("step 3/7 send");
      expect(inner.id).toBe(h.id);
      expect(inner.signal).toBe(h.signal);
      inner.step("waiting for the provider");
      inner.extras(() => ({ steps_started: 4 }));
      return later(90_000, done("x"));
    });
    await tick(BUDGET_MS);
    const env = parsed(c.settled[0]!);
    expect(env.step).toBe("step 3/7 send: waiting for the provider");
    expect(env.done_steps).toBe(2);
    expect(env.running_step).toEqual({ steps_started: 4 });
    expect(c.handle().child("x").answered).toBe(true);
  });

  it("progress: a new step at once, then every 5 s the last one; 'running, 5 s' when the tool is quiet", async () => {
    const { tracker, session } = setup();
    const sent: ProgressUpdate[] = [];
    let h!: CallHandle;
    const c = start(tracker, session, (x) => { h = x; return later(16_000, done("x")); }, { progress: (p) => sent.push(p) });
    await tick(5_000);
    expect(sent).toEqual([{ progress: 1, message: "running, 5 s" }]);
    h.step("page 2/9");
    expect(sent.at(-1)).toEqual({ progress: 2, message: "page 2/9" });
    h.step("page 2/9");                               // the same text is not sent again at once
    expect(sent).toHaveLength(2);
    await tick(5_000);
    expect(sent.at(-1)).toEqual({ progress: 3, message: "page 2/9" });
    await tick(5_000);
    expect(sent.at(-1)).toEqual({ progress: 4, message: "page 2/9" });
    await tick(1_000);                                // the call ends at 16 s
    expect(textOf(await c.p)).toBe("x");
    await tick(20_000);
    h.step("after the end");
    expect(sent).toHaveLength(4);
  });

  it("no progress after still_running, and none without a progress sender", async () => {
    const { tracker, session } = setup();
    const sent: ProgressUpdate[] = [];
    let h!: CallHandle;
    start(tracker, session, (x) => { h = x; return later(90_000, done("x")); }, { progress: (p) => sent.push(p) });
    await tick(BUDGET_MS);
    const before = sent.length;
    expect(before).toBe(9);                           // 5, 10, ... 45 s; at 50 s the answer comes first
    h.step("new step after the answer");
    await tick(30_000);
    expect(sent).toHaveLength(before);
    expect(tracker.get(h.id)!.step).toBe("new step after the answer");   // still kept for call_result

    const spy = vi.spyOn(globalThis, "setInterval");
    const quiet = start(tracker, session, async (x) => { x.step("s"); return done("q"); });
    await tick(0);
    expect(textOf(await quiet.p)).toBe("q");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("a progress sender that throws does not break the call", async () => {
    const { tracker, session, log } = setup();
    let h!: CallHandle;
    const c = start(tracker, session, (x) => { h = x; return later(12_000, done("fine")); }, {
      progress: () => { throw new Error("stream closed"); },
    });
    h.step("one");
    await tick(12_000);
    expect(textOf(await c.p)).toBe("fine");
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("timers are cleared when the work ends", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(1_000, done("x")), { progress: () => {} });
    await tick(1_000);
    await c.p;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("close() aborts the handles' signals", async () => {
    const { tracker, session } = setup();
    const a = start(tracker, session, (h) => new Promise((_, no) => { h.signal.addEventListener("abort", () => no(new Error("stopped"))); }));
    const b = start(tracker, session, () => later(90_000, done("b")));
    await tick(1_000);
    expect(a.handle().signal.aborted).toBe(false);
    tracker.close();
    expect(a.handle().signal.aborted).toBe(true);
    expect(b.handle().signal.aborted).toBe(true);
    await tick(0);
    expect(parsed(await a.p)).toMatchObject({ ok: false, cause: "plugin_error" });
  });

  it("the budget never aborts the signal", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(90_000, done("x")));
    await tick(BUDGET_MS + 1);
    expect(c.handle().signal.aborted).toBe(false);
  });

  it("records carry the client key, session, read-only flag and a canonical args hash", async () => {
    const { tracker, session } = setup();
    const ids: string[] = [];
    for (const args of [{ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }, { a: 2 }]) {
      await tracker.run({ session, tool: "t", args, readOnly: true }, async (h) => { ids.push(h.id); return done("x"); });
    }
    const [r1, r2, r3] = ids.map((id) => tracker.get(id)!);
    expect(r1).toMatchObject({ tool: "t", clientKey: "local|test-client", sessionId: "s1", readOnly: true });
    expect(r1!.argsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r2!.argsHash).toBe(r1!.argsHash);
    expect(r3!.argsHash).not.toBe(r1!.argsHash);
    expect(new Set(ids).size).toBe(3);
  });

  it("lists only the given client's calls", async () => {
    const { tracker, session } = setup();
    const other = new Session({ id: "s2", client: "other", route: "remote", capabilities: {} });
    start(tracker, session, () => later(90_000, done("x")));
    start(tracker, other, () => later(90_000, done("y")));
    await tick(0);
    expect(tracker.running("local|test-client")).toHaveLength(1);
    expect(tracker.running("remote|other")).toHaveLength(1);
    expect(tracker.running("local|nobody")).toEqual([]);
  });

  it("finished records are kept 30 minutes, and at most 200 (delivered ones go first)", async () => {
    const { tracker, session } = setup();
    const late = start(tracker, session, () => later(BUDGET_MS + 1, done("late")));
    await tick(BUDGET_MS + 1);
    const lateId = late.handle().id;
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) await tracker.run({ session, tool: "t", args: { i }, readOnly: true }, async (h) => { ids.push(h.id); return done("x"); });
    expect(tracker.get(lateId)).toBeDefined();          // undelivered: kept while delivered ones can go
    expect(tracker.get(ids[0]!)).toBeUndefined();       // the oldest delivered went first
    expect(tracker.get(ids[199]!)).toBeDefined();
    await tick(30 * 60_000 + 1);
    await tracker.run({ session, tool: "t", args: {}, readOnly: true }, async () => done("x"));
    expect(tracker.get(lateId)).toBeUndefined();
    expect(tracker.get(ids[199]!)).toBeUndefined();
  });

  it("a call answered within budget never pushes out an undelivered late result", async () => {
    const { tracker, session } = setup();
    const lates = Array.from({ length: 200 }, () => start(tracker, session, () => later(BUDGET_MS + 1, done("late"))));
    await tick(BUDGET_MS + 1);
    expect(tracker.unreceived(clientKey(session.info))).toHaveLength(200);
    const quick = await tracker.run({ session, tool: "t", args: {}, readOnly: true }, async () => done("quick"));
    expect(textOf(quick)).toBe("quick");
    expect(tracker.unreceived(clientKey(session.info))).toHaveLength(200);
    for (const l of lates) expect(tracker.get(l.handle().id)).toBeDefined();
  });

  it("a result that ends into a dead (resent) answer does not take the client's other late results with it", async () => {
    const { tracker, session } = setup();
    const a = start(tracker, session, () => later(BUDGET_MS + 1, done("late a")));
    const b = start(tracker, session, () => later(BUDGET_MS + 2, done("late b")));
    await tick(BUDGET_MS + 3);
    // A resend answered still_running for this call; then the first try ends inside its own budget.
    let id = "";
    const p = tracker.run({ session, tool: "t", args: { x: 1 }, requestId: 7, readOnly: false }, (h) => { id = h.id; return later(5_000, done("dead")); });
    expect(parsed(tracker.resentFirstTry(session, "t", { x: 1 }, 7)!).cause).toBe("still_running");
    await tick(5_000);
    const dead = await p;
    expect(tracker.lateFor(session, dead)).toEqual({ late: [], more: 0 });
    expect(tracker.get(a.handle().id)!.delivered).toBe(false);
    expect(tracker.get(b.handle().id)!.delivered).toBe(false);
    // The next live call still gets both, and the dead call's own result as well.
    expect(tracker.lateFor(session).late.map((x) => x.call_id).sort()).toEqual([a.handle().id, b.handle().id, id].sort());
  });

  it("an answer carries at most LATE_RESULTS_MAX late results, oldest first; the rest wait for the next answer", async () => {
    const { tracker, session } = setup();
    expect(LATE_RESULTS_MAX).toBe(10);
    // 12 calls answer still_running and end one after another, 1 ms apart.
    const lates = Array.from({ length: 12 }, (_, i) => start(tracker, session, () => later(BUDGET_MS + 1 + i, done(`late ${i}`))));
    await tick(BUDGET_MS + 12);
    const ids = lates.map((l) => l.handle().id);
    const first = tracker.lateFor(session);
    expect(first.late.map((x) => x.call_id)).toEqual(ids.slice(0, 10));
    expect(first.more).toBe(2);
    expect(tracker.unreceived(clientKey(session.info)).map((x) => x.call_id).sort()).toEqual(ids.slice(10).sort());
    const second = tracker.lateFor(session);
    expect(second.late.map((x) => x.call_id)).toEqual(ids.slice(10));
    expect(second.more).toBe(0);
    expect(tracker.lateFor(session)).toEqual({ late: [], more: 0 });
  });

  it("a running call is never dropped", async () => {
    const { tracker, session } = setup();
    const c = start(tracker, session, () => later(40 * 60_000, done("long")));
    await tick(31 * 60_000);
    await tracker.run({ session, tool: "t", args: {}, readOnly: true }, async () => done("x"));
    expect(tracker.get(c.handle().id)).toBeDefined();
  });
});

describe("CallTracker: answerWith (answer now, keep working)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });
  const early = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

  it("answerWith answers the client at once; the work's result becomes a late result of the next call and call_result's answer", async () => {
    const { tracker, session } = setup();
    let answered: boolean | undefined;
    const c = start(tracker, session, async (h) => {
      await later(1_000, undefined);
      answered = h.answerWith(early('{"ok":false,"cause":"needs_decision"}'));
      return later(10_000, done("whole result"));
    });
    await tick(1_000);
    expect(answered).toBe(true);
    expect(c.settled).toHaveLength(1);
    expect(textOf(c.settled[0]!)).toBe('{"ok":false,"cause":"needs_decision"}');
    const id = c.handle().id;
    expect(c.handle().answered).toBe(true);
    expect(tracker.running(clientKey(session.info))).toEqual([{ call_id: id, tool: "slow", started_at: 1_000_000 }]);
    expect(tracker.lateFor(session)).toEqual({ late: [], more: 0 });       // nothing has ended yet
    await tick(10_000);
    const rec = tracker.get(id)!;
    expect(textOf(rec.finished!.result)).toBe("whole result");            // what call_result answers with
    expect(rec.delivered).toBe(false);
    await tick(60_000);
    expect(c.settled).toHaveLength(1);                                      // the budget never answers a second time
    expect(tracker.lateFor(session).late).toEqual([{ call_id: id, tool: "slow", ok: true, summary: "whole result", size: 12 }]);
  });

  it("a second answerWith returns false", async () => {
    const { tracker, session } = setup();
    const got: boolean[] = [];
    const c = start(tracker, session, async (h) => {
      got.push(h.answerWith(early("first")));
      got.push(h.answerWith(early("second")));
      await later(BUDGET_MS + 1_000, undefined);
      got.push(h.answerWith(early("after the budget")));
      return done("x");
    });
    await tick(BUDGET_MS + 1_000);
    expect(got).toEqual([true, false, false]);
    expect(c.settled.map(textOf)).toEqual(["first"]);
    // A call that answered still_running cannot answer again either.
    const d = start(tracker, session, async (h) => { await later(BUDGET_MS + 1, undefined); got.push(h.answerWith(early("late"))); return done("y"); });
    await tick(BUDGET_MS + 1);
    expect(got.at(-1)).toBe(false);
    expect(parsed(d.settled[0]!).cause).toBe("still_running");
    // Nor a call that already returned its own result.
    let kept: CallHandle | undefined;
    await tracker.run({ session, tool: "t", args: {}, readOnly: true }, async (h) => { kept = h; return done("z"); });
    expect(kept!.answerWith(early("too late"))).toBe(false);
  });

  it("progress messages are redacted before they are sent", async () => {
    const { tracker, session, redactor } = setup();
    redactor.register("vault-value-24680");
    const sent: ProgressUpdate[] = [];
    let h!: CallHandle;
    start(tracker, session, (x) => { h = x; return later(30_000, done("x")); }, { progress: (p) => sent.push(p) });
    h.step("step 1/2: open https://x.example/?token=vault-value-24680");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).not.toContain("vault-value-24680");
    expect(sent[0]!.message).toContain("step 1/2: open https://x.example/?token=");
    await tick(30_000);
  });

  it("after answerWith no progress is sent", async () => {
    const { tracker, session } = setup();
    const sent: ProgressUpdate[] = [];
    let h!: CallHandle;
    start(tracker, session, (x) => { h = x; return later(30_000, done("x")); }, { progress: (p) => sent.push(p) });
    h.step("before");
    expect(sent).toEqual([{ progress: 1, message: "before" }]);
    expect(h.answerWith(early("now"))).toBe(true);
    h.step("after");
    h.child("inner").step("deeper");
    await tick(30_000);
    expect(sent).toEqual([{ progress: 1, message: "before" }]);
  });

  it("answerWith on a child handle answers the top-level call", async () => {
    const { tracker, session } = setup();
    let h!: CallHandle;
    const c = start(tracker, session, (x) => { h = x; return later(10_000, done("whole")); });
    const inner = h.child("step 2/3: ask").child("item 1/2: rask");
    expect(inner.answered).toBe(false);
    expect(inner.answerWith(early("from the step"))).toBe(true);
    await tick(0);
    expect(c.settled.map(textOf)).toEqual(["from the step"]);
    expect(h.answered).toBe(true);
    expect(inner.answered).toBe(true);
    expect(h.answerWith(early("again"))).toBe(false);
    await tick(10_000);
    expect(textOf(tracker.get(h.id)!.finished!.result)).toBe("whole");
  });
});

describe("clientKey", () => {
  it("is route|client", () => expect(clientKey({ id: "x", client: "claude-code", route: "local", capabilities: {} })).toBe("local|claude-code"));
});
