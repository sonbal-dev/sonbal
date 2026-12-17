import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue, notExecuted, type CallHandle } from "../../src/core/calls.js";
import { SonbalError } from "../../src/core/types.js";

const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const gate = (): { p: Promise<void>; open: () => void } => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const caught = (p: Promise<unknown>): Promise<SonbalError | Error> => p.then(() => { throw new Error("did not reject"); }, (e: unknown) => e as Error);

describe("CallQueue", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("one key runs one at a time in arrival order; another key runs alongside", async () => {
    const q = new CallQueue();
    const log: string[] = [];
    const g1 = gate(), g2 = gate();
    const a = q.run("k", {}, async () => { log.push("a+"); await g1.p; log.push("a-"); return 1; });
    const b = q.run("k", {}, async () => { log.push("b+"); await g2.p; log.push("b-"); return 2; });
    const c = q.run("other", {}, async () => { log.push("c"); return 3; });
    await tick(0);
    expect(log).toEqual(["a+", "c"]);
    g1.open(); await tick(0);
    expect(log).toEqual(["a+", "c", "a-", "b+"]);
    g2.open();
    expect(await Promise.all([a, b, c])).toEqual([1, 2, 3]);
    expect(q.busy()).toEqual([]);
  });

  it("a free key runs at once even when leaveAt has passed", async () => {
    const q = new CallQueue();
    await expect(q.run("k", { leaveAt: Date.now() - 5, onLeave: () => new Error("left") }, async () => "ran")).resolves.toBe("ran");
  });

  it("a taken key with leaveAt past rejects at once with onLeave's error", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    const err = await caught(q.run("k", { leaveAt: Date.now() - 1, onLeave: () => new Error("busy") }, async () => 1));
    expect(err.message).toBe("busy");
    expect(q.pending("k").waiting).toBe(0);
    g.open();
  });

  it("a waiter leaves at leaveAt with onLeave's error and the next one moves up", async () => {
    const q = new CallQueue();
    const g = gate();
    const ran: string[] = [];
    void q.run("k", {}, () => g.p);
    const early = caught(q.run("k", { leaveAt: Date.now() + 1000, onLeave: () => new Error("early") }, async () => { ran.push("early"); }));
    const late = q.run("k", {}, async () => { ran.push("late"); return "late"; });
    await tick(1000);
    expect((await early).message).toBe("early");
    expect(q.pending("k").waiting).toBe(1);
    g.open();
    expect(await late).toBe("late");
    expect(ran).toEqual(["late"]);
  });

  it("leaveAt without onLeave leaves with not_executed", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    const w = caught(q.run("k", { leaveAt: Date.now() + 500, label: "w" }, async () => 1));
    await tick(500);
    expect(((await w) as SonbalError).cause).toBe("not_executed");
    g.open();
  });

  it("a waiter whose call passes its wait budget leaves with not_executed naming the key's label", async () => {
    const q = new CallQueue();
    const g = gate();
    const call = { startedAt: Date.now(), budget: { waitMs: 20_000, answerMs: 50_000 } } as unknown as CallHandle;
    void q.run("local|example.com", { label: "call_holder" }, () => g.p);
    const w = caught(q.run("local|example.com", { call, label: "call_waiter" }, async () => 1));
    await tick(19_999);
    expect(q.pending("local|example.com").waiting).toBe(1);
    await tick(1);
    const err = (await w) as SonbalError;
    expect(err.cause).toBe("not_executed");
    expect(err.message).toContain("local|example.com");
    expect(err.message).toContain("nothing was done");
    expect(err.extra.next_steps?.[0]).toBe("It is safe to send this call again.");
    g.open();
  });

  it("a call already past its wait rejects at once on a taken key", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    const call = { startedAt: Date.now() - 25_000, budget: { waitMs: 20_000, answerMs: 50_000 } } as unknown as CallHandle;
    expect(((await caught(q.run("k", { call }, async () => 1))) as SonbalError).cause).toBe("not_executed");
    g.open();
  });

  it("an aborted waiter leaves at once with the signal's reason; the turn is not given to it", async () => {
    const q = new CallQueue();
    const g = gate();
    const ac = new AbortController();
    const ran: string[] = [];
    void q.run("k", {}, () => g.p);
    const w = caught(q.run("k", { signal: ac.signal }, async () => { ran.push("aborted"); }));
    const reason = new SonbalError("unreachable", "daemon stopping");
    ac.abort(reason);
    expect(await w).toBe(reason);
    g.open(); await tick(0);
    expect(ran).toEqual([]);
    expect(q.busy()).toEqual([]);
  });

  it("an already aborted signal on a taken key rejects with a plain cancelled error", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    const ac = new AbortController(); ac.abort();
    const err = (await caught(q.run("k", { signal: ac.signal }, async () => 1))) as SonbalError;
    expect(err.cause).toBe("unreachable");
    g.open();
  });

  it("a throwing worker releases the line", async () => {
    const q = new CallQueue();
    const bad = caught(q.run("k", {}, async () => { throw new Error("boom"); }));
    const next = q.run("k", {}, async () => "ok");
    expect((await bad).message).toBe("boom");
    expect(await next).toBe("ok");
    expect(q.busy()).toEqual([]);
  });

  it("pending and busy show the holder's label and since, and the number waiting", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("local|a", { label: "call_1" }, () => g.p);
    void q.run("local|a", { label: "call_2" }, async () => 1);
    void q.run("extension|p|b", { label: "call_3" }, () => g.p);
    expect(q.pending("local|a")).toEqual({ running: { label: "call_1", since: 1_000_000 }, waiting: 1, waiters: [{ label: "call_2", since: 1_000_000 }] });
    expect(q.pending("nothing")).toEqual({ waiting: 0, waiters: [] });
    expect(q.busy("local|")).toEqual([{ key: "local|a", running: { label: "call_1", since: 1_000_000 }, waiting: 1 }]);
    expect(q.busy().map((b) => b.key).sort()).toEqual(["extension|p|b", "local|a"]);
    g.open(); await tick(0);
    expect(q.busy()).toEqual([]);
  });

  it("pending lists the waiters in line order, each with its label and when it came", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("control|s1", { label: "call_a" }, () => g.p);
    await tick(1_000);
    void q.run("control|s1", { label: "call_b" }, async () => 1);
    await tick(2_000);
    void q.run("control|s1", {}, async () => 2);
    expect(q.pending("control|s1").waiters).toEqual([{ label: "call_b", since: 1_001_000 }, { since: 1_003_000 }]);
    // A copy: changing it changes nothing in the line.
    q.pending("control|s1").waiters[0]!.label = "changed";
    expect(q.pending("control|s1").waiters[0]!.label).toBe("call_b");
    g.open(); await tick(0);
  });

  it("`what` names the line in the not_executed text, for the call's wait and for leaveAt", async () => {
    const q = new CallQueue();
    const g = gate();
    const call = { startedAt: Date.now(), budget: { waitMs: 1_000, answerMs: 50_000 } } as unknown as CallHandle;
    void q.run("control|0123456789ab", {}, () => g.p);
    const byCall = caught(q.run("control|0123456789ab", { call, what: "browser session default" }, async () => 1));
    const byLeave = caught(q.run("control|0123456789ab", { leaveAt: Date.now() + 2_000, what: "browser session default" }, async () => 1));
    await tick(2_000);
    expect((await byCall).message).toBe("browser session default was busy for 1 s; nothing was done.");
    expect((await byLeave).message).toBe("browser session default was busy for 2 s; nothing was done.");
    g.open();
  });

  it("both bounds already past: the one that ended first decides, as the timer does", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    // The call's wait ended 10 s ago, leaveAt 1 s ago: the call's wait decides.
    const callFirst = { startedAt: Date.now() - 30_000, budget: { waitMs: 20_000, answerMs: 50_000 } } as unknown as CallHandle;
    const a = await caught(q.run("k", { call: callFirst, leaveAt: Date.now() - 1_000, onLeave: () => new Error("left") }, async () => 1));
    expect((a as SonbalError).cause).toBe("not_executed");
    // leaveAt ended 10 s ago, the call's wait 1 s ago: leaveAt decides.
    const leaveFirst = { startedAt: Date.now() - 21_000, budget: { waitMs: 20_000, answerMs: 50_000 } } as unknown as CallHandle;
    const b = await caught(q.run("k", { call: leaveFirst, leaveAt: Date.now() - 10_000, onLeave: () => new Error("left") }, async () => 1));
    expect(b.message).toBe("left");
    expect(q.pending("k").waiting).toBe(0);
    g.open();
  });

  it("an onLeave that throws leaves with not_executed, in the timer and at once, and never throws out of the timer", async () => {
    const q = new CallQueue();
    const g = gate();
    void q.run("k", {}, () => g.p);
    const boom = (): Error => { throw new Error("onLeave broke"); };
    const timed = caught(q.run("k", { leaveAt: Date.now() + 500, onLeave: boom, label: "w" }, async () => 1));
    await tick(500);
    const e1 = (await timed) as SonbalError;
    expect(e1.cause).toBe("not_executed");
    expect(e1.message).toContain("nothing was done");
    // What onLeave threw is kept with the answer, not dropped.
    expect((e1.extra as { leave_error?: string }).leave_error).toBe("onLeave broke");
    const now = (await caught(q.run("k", { leaveAt: Date.now() - 1, onLeave: boom }, async () => 1))) as SonbalError;
    expect(now.cause).toBe("not_executed");
    expect(q.pending("k").waiting).toBe(0);
    g.open();
  });

  it("notExecuted words the state", () => {
    const e = notExecuted("local|x", 20_400);
    expect(e.cause).toBe("not_executed");
    expect(e.message).toBe("local|x was busy for 20 s; nothing was done.");
    expect(e.extra.next_steps).toEqual(["It is safe to send this call again.", "status shows what is running."]);
  });
});
