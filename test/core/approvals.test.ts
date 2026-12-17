import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { APPROVAL_KEEP_DAYS, ApprovalStore, requestHash, type Approval } from "../../src/core/approvals.js";
import type { Paths } from "../../src/core/paths.js";
import { Redactor } from "../../src/core/redact.js";
import type { TradeDescription } from "../../src/core/trade-describe.js";
import type { Clock, Envelope, PreparedRequest } from "../../src/core/types.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const T0 = Date.UTC(2026, 10, 18, 12, 0, 0);
const EXPIRY_MS = 300_000;

/** A clock whose sleep waits until the test advances time, so a decision can land while waitFor is waiting. */
function manualClock(start = T0): Clock & { advance(ms: number): void; sleepers(): number } {
  let t = start;
  let waiting: Array<{ at: number; resolve: () => void }> = [];
  return {
    now: () => t,
    sleep: (ms) => new Promise<void>((resolve) => { waiting.push({ at: t + ms, resolve }); }),
    advance(ms) {
      t += ms;
      const due = waiting.filter((w) => w.at <= t);
      waiting = waiting.filter((w) => w.at > t);
      for (const w of due) w.resolve();
    },
    sleepers: () => waiting.length,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const desc = (summary = "BTCUSDT buy 0.01 limit 50000"): TradeDescription =>
  ({ kind: "order", summary, amount: { currency: "USDT", value: 500 } });

function prepared(o: Partial<PreparedRequest> = {}): PreparedRequest {
  return {
    method: "POST", origin: "https://api.example.test", path: "/v1/order",
    query: [["symbol", "BTCUSDT"], ["side", "BUY"]],
    headers: { "x-api-key": "placeholder-1" },
    body: "quantity=0.01&price=50000",
    shown: { symbol: "BTCUSDT" }, meta: {},
    ...o,
  };
}

function input(clock: Clock, p: PreparedRequest = prepared(), summary?: string) {
  return {
    expires: clock.now() + EXPIRY_MS,
    connector: "exampleex", tool: "exampleex_order",
    session: { client: "test", route: "local" },
    description: desc(summary), hash: requestHash(p),
  };
}

const okEnv = (): Envelope => ({ ok: true, data: { orderId: 42 }, audit_id: "a_fake1" });

function setup(clock: Clock = fakeClock(T0), p: Paths = tmpHome(), r = new Redactor()) {
  return { store: new ApprovalStore(p, clock, r), p, r, clock };
}

const lines = (p: Paths) =>
  readFileSync(join(p.state, "approvals.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Approval & { ts: string });

describe("approval store", () => {
  it("approve runs the request once and stores its result", async () => {
    const { store, clock } = setup();
    const run = vi.fn(async () => okEnv());
    const seen: string[] = [];
    store.on("pending", (a) => seen.push(`pending:${a.status}`));
    store.on("changed", (a) => seen.push(`changed:${a.status}`));
    const a = store.create(input(clock), run);
    expect(a).toMatchObject({ status: "pending", created: T0, expires: T0 + EXPIRY_MS, connector: "exampleex" });
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{1,30}$/);
    expect(store.pending().map((x) => x.id)).toEqual([a.id]);
    expect(run).not.toHaveBeenCalled();

    const done = await store.decide(a.id, "approve", "admin");
    expect(run).toHaveBeenCalledTimes(1);
    expect(done.status).toBe("executed");
    expect(done.decided).toMatchObject({ by: "admin", decision: "approve", at: T0 });
    expect(done.result).toEqual(okEnv());
    expect(store.get(a.id)).toMatchObject({ status: "executed", result: okEnv() });
    expect(store.pending()).toEqual([]);
    expect(seen).toEqual(["pending:pending", "changed:approved", "changed:executed"]);
  });

  it("on() returns a function that stops the listener", async () => {
    const { store, clock } = setup();
    const seen: string[] = [];
    const stop = store.on("pending", (a) => seen.push(a.id));
    const first = store.create(input(clock), vi.fn(async () => okEnv()));
    stop();
    store.create(input(clock), vi.fn(async () => okEnv()));
    expect(seen).toEqual([first.id]);
  });

  it("a failed or throwing run leaves the approval failed and is not retried", async () => {
    const { store, clock } = setup();
    const refused = vi.fn(async (): Promise<Envelope> => ({ ok: false, cause: "upstream_error", error: "insufficient balance" }));
    const a = store.create(input(clock), refused);
    expect(await store.decide(a.id, "approve", "chat")).toMatchObject({ status: "failed", result: { ok: false, cause: "upstream_error" } });

    const thrower = vi.fn(async (): Promise<Envelope> => { throw new Error("socket closed"); });
    const b = store.create(input(clock), thrower);
    const failed = await store.decide(b.id, "approve", "chat");
    expect(failed.status).toBe("failed");
    expect(failed.result).toMatchObject({ ok: false, cause: "plugin_error" });
    expect(String(failed.result!.error)).toContain("socket closed");
    await expect(store.decide(b.id, "approve", "chat")).rejects.toMatchObject({ cause: "bad_request" });
    expect(refused).toHaveBeenCalledTimes(1);
    expect(thrower).toHaveBeenCalledTimes(1);
  });

  it("two concurrent approvals run the request once; the second decision is refused", async () => {
    const { store, clock } = setup();
    const gate = deferred<Envelope>();
    const run = vi.fn(() => gate.promise);
    const a = store.create(input(clock), run);

    const first = store.decide(a.id, "approve", "admin");
    const second = store.decide(a.id, "approve", "chat");
    const third = store.decide(a.id, "reject", "admin");
    await expect(second).rejects.toMatchObject({
      cause: "bad_request", message: expect.stringMatching(/not pending\. This decision sent nothing; the approval is approved\./),
    });
    await expect(third).rejects.toMatchObject({ cause: "bad_request" });
    expect(store.get(a.id)!.status).toBe("approved");
    expect(store.pending()).toEqual([]);

    gate.resolve(okEnv());
    expect(await first).toMatchObject({ status: "executed", decided: { by: "admin" } });
    await expect(store.decide(a.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reject, expire and double decisions never run the request", async () => {
    const clock = fakeClock(T0);
    const { store } = setup(clock);

    const runR = vi.fn(async () => okEnv());
    const r = store.create(input(clock), runR);
    expect(await store.decide(r.id, "reject", "chat", "price moved")).toMatchObject({
      status: "rejected", decided: { by: "chat", decision: "reject", note: "price moved" },
    });
    await expect(store.decide(r.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/not pending/) });
    await expect(store.decide(r.id, "reject", "admin")).rejects.toMatchObject({ cause: "bad_request" });

    const runE = vi.fn(async () => okEnv());
    const e = store.create(input(clock), runE);
    clock.advance(EXPIRY_MS - 1);
    expect(store.get(e.id)!.status).toBe("pending");
    clock.advance(1);
    expect(store.pending()).toEqual([]);
    expect(store.get(e.id)).toMatchObject({ status: "expired" });
    await expect(store.decide(e.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/expired/) });

    const runL = vi.fn(async () => okEnv());
    const late = store.create(input(clock), runL);
    clock.advance(EXPIRY_MS + 5_000);
    // Expiry is decided at the decision itself, with no read in between.
    await expect(store.decide(late.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/expired/) });

    const runD = vi.fn(async () => okEnv());
    const d = store.create(input(clock), runD);
    await store.decide(d.id, "approve", "admin");
    await expect(store.decide(d.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request" });

    await expect(store.decide("nope", "approve", "admin")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/unknown/i) });
    expect(runR).not.toHaveBeenCalled();
    expect(runE).not.toHaveBeenCalled();
    expect(runL).not.toHaveBeenCalled();
    expect(runD).toHaveBeenCalledTimes(1);
  });

  it("a decision never covers a different request: the same tool call with another body makes a new approval with another hash", async () => {
    const base = prepared();
    const h = requestHash(base);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(requestHash(prepared())).toBe(h);
    // Header values count by their non-secret form (the `view`); query order is not part of the hash either.
    const placeholder = (v: string): string => v.replace(/^placeholder-\d+$/, "<secret x:*:key>");
    expect(requestHash(prepared({ headers: { "x-api-key": "placeholder-2" } }), placeholder)).toBe(requestHash(base, placeholder));
    expect(requestHash(prepared({ headers: { "x-api-key": "placeholder-2" } }))).not.toBe(h);
    expect(requestHash(prepared({ query: [["side", "BUY"], ["symbol", "BTCUSDT"]] }))).toBe(h);
    for (const changed of [
      prepared({ body: "quantity=0.01&price=50001" }),
      prepared({ body: undefined }),
      prepared({ method: "DELETE" }),
      prepared({ origin: "https://api2.example.test" }),
      prepared({ path: "/v1/order/test" }),
      prepared({ query: [["symbol", "BTCUSDT"], ["side", "SELL"]] }),
      prepared({ query: [["symbol", "BTCUSDT"]] }),
      prepared({ rawQuery: "symbol=BTCUSDT&side=BUY" }),
    ]) expect(requestHash(changed)).not.toBe(h);
    // Pair boundaries are kept: moving a character between key and value changes the hash.
    expect(requestHash(prepared({ query: [["ab", "c"]] }))).not.toBe(requestHash(prepared({ query: [["a", "bc"]] })));
    // Sorted by key only: a repeated key keeps its value order, which the provider may read as different.
    expect(requestHash(prepared({ query: [["a", "1"], ["a", "2"]] }))).not.toBe(requestHash(prepared({ query: [["a", "2"], ["a", "1"]] })));
    expect(requestHash(prepared({ query: [["b", "x"], ["a", "1"], ["a", "2"]] }))).toBe(requestHash(prepared({ query: [["a", "1"], ["b", "x"], ["a", "2"]] })));

    const { store, clock } = setup();
    const run1 = vi.fn(async () => okEnv());
    const run2 = vi.fn(async () => okEnv());
    const p2 = prepared({ body: "quantity=0.01&price=49000" });
    const a1 = store.create(input(clock, base), run1);
    const a2 = store.create(input(clock, p2), run2);
    expect(a2.id).not.toBe(a1.id);
    expect(a1.hash).toBe(h);
    expect(a2.hash).toBe(requestHash(p2));
    expect(a2.hash).not.toBe(a1.hash);

    await store.decide(a1.id, "approve", "admin");
    expect(run1).toHaveBeenCalledTimes(1);
    expect(run2).not.toHaveBeenCalled();
    expect(store.get(a2.id)).toMatchObject({ status: "pending", hash: requestHash(p2) });
  });

  it("a restart drops finished approvals older than 90 days and compacts the file to one line per approval kept", async () => {
    const p = tmpHome();
    const clock = fakeClock(T0);
    const first = new ApprovalStore(p, clock, new Redactor());
    const old = first.create(input(clock), vi.fn(async () => okEnv()));
    await first.decide(old.id, "reject", "admin");
    clock.advance(APPROVAL_KEEP_DAYS * 86_400_000 + 1000);
    const recent = first.create(input(clock), vi.fn(async () => okEnv()));
    await first.decide(recent.id, "reject", "admin");
    expect(lines(p).length).toBe(4);   // created and rejected, twice

    const second = new ApprovalStore(p, clock, new Redactor());
    expect(second.get(old.id)).toBeUndefined();
    expect(second.get(recent.id)).toMatchObject({ status: "rejected" });
    expect(lines(p).map((l) => l.id)).toEqual([recent.id]);
  });

  it("pending approvals do not survive a restart: they become expired and never run", async () => {
    const p = tmpHome();
    const clock = fakeClock(T0);
    const first = new ApprovalStore(p, clock, new Redactor());
    const runP = vi.fn(async () => okEnv());
    const runA = vi.fn(() => new Promise<Envelope>(() => {})); // in flight when the daemon stops
    const runR = vi.fn(async () => okEnv());
    const runX = vi.fn(async () => okEnv());
    const pend = first.create(input(clock), runP);
    const appr = first.create(input(clock), runA);
    const rej = first.create(input(clock), runR);
    const exe = first.create(input(clock), runX);
    void first.decide(appr.id, "approve", "admin");
    await first.decide(rej.id, "reject", "admin");
    await first.decide(exe.id, "approve", "chat");
    expect(first.get(appr.id)!.status).toBe("approved");

    const second = new ApprovalStore(p, clock, new Redactor());
    // Pending: nothing was sent.
    expect(second.get(pend.id)).toMatchObject({ status: "expired", note: "daemon restarted; nothing was sent" });
    expect(second.get(pend.id)!.result).toBeUndefined();
    // Approved and in flight: it may have reached the provider, so the outcome is unknown, never "not sent".
    const sending = {
      ok: false, cause: "outcome_unknown",
      error: "The daemon restarted while this approved request was being sent; it may have reached the provider.",
      next_steps: ["Check open orders and recent fills in the exchange or broker before sending it again."],
    };
    expect(second.get(appr.id)).toMatchObject({
      status: "failed", note: "daemon restarted while sending; outcome unknown", decided: { decision: "approve", by: "admin" }, result: sending,
    });
    expect(second.get(rej.id)).toMatchObject({ status: "rejected" });
    expect(second.get(exe.id)).toMatchObject({ status: "executed", result: { ok: true, audit_id: "a_fake1" } });
    expect(second.pending()).toEqual([]);
    expect(second.recent(10).map((a) => a.id).sort()).toEqual([pend.id, appr.id, rej.id, exe.id].sort());
    expect(second.recent(2)).toHaveLength(2);
    // Refusals speak of this decision only, with the real status; never "nothing was sent" about the approval.
    const refusedP = second.decide(pend.id, "approve", "admin");
    await expect(refusedP).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("This decision sent nothing; the approval is expired.") });
    const refusedA = second.decide(appr.id, "approve", "admin");
    await expect(refusedA).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("This decision sent nothing; the approval is failed.") });
    await expect(refusedA).rejects.toMatchObject({ message: expect.not.stringContaining("nothing was sent") });

    const restarted = lines(p).filter((l) => String(l.note ?? "").startsWith("daemon restarted"));
    expect(restarted.map((l) => `${l.id}:${l.status}`).sort()).toEqual([`${pend.id}:expired`, `${appr.id}:failed`].sort());
    expect(restarted.find((l) => l.id === appr.id)!.result).toEqual(sending);

    // A third start finds nothing left to settle, writes nothing more, and still reports the unknown outcome.
    const count = lines(p).length;
    const third = new ApprovalStore(p, clock, new Redactor());
    expect(third.get(pend.id)!.status).toBe("expired");
    expect(third.get(appr.id)).toMatchObject({ status: "failed", result: sending });
    expect(lines(p)).toHaveLength(count);
    expect(runP).not.toHaveBeenCalled();
    expect(runA).toHaveBeenCalledTimes(1);
    expect(runR).not.toHaveBeenCalled();
  });

  it("waitFor resolves at the decision or at the timeout", async () => {
    // At the decision: the clock never moves, so only the decision can end the wait.
    const mc = manualClock();
    const { store } = setup(mc);
    const a = store.create(input(mc), async () => okEnv());
    const waiting = store.waitFor(a.id, 90_000);
    let settled = false;
    void waiting.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await store.decide(a.id, "approve", "chat");
    expect(await waiting).toMatchObject({ status: "executed" });

    // A rejection is final too.
    const r = store.create(input(mc), async () => okEnv());
    const waitingR = store.waitFor(r.id, 90_000);
    await store.decide(r.id, "reject", "admin");
    expect(await waitingR).toMatchObject({ status: "rejected" });

    // On abort: still pending.
    const b = store.create(input(mc), async () => okEnv());
    const ac = new AbortController();
    const waitingB = store.waitFor(b.id, 90_000, ac.signal);
    ac.abort();
    expect(await waitingB).toMatchObject({ status: "pending" });
    expect(mc.now()).toBe(T0);

    // At the timeout: pending, after exactly ms of clock time.
    const fc = fakeClock(T0);
    const s2 = setup(fc).store;
    const c = s2.create(input(fc), async () => okEnv());
    expect(await s2.waitFor(c.id, 5_000)).toMatchObject({ status: "pending" });
    expect(fc.now()).toBe(T0 + 5_000);
    expect(fc.slept.reduce((x, y) => x + y, 0)).toBe(5_000);

    // At expiry, when it comes before the timeout.
    const e = s2.create(input(fc), async () => okEnv());
    expect(await s2.waitFor(e.id, 10 * EXPIRY_MS)).toMatchObject({ status: "expired" });
    expect(fc.now()).toBe(T0 + 5_000 + EXPIRY_MS);

    // Already final: at once, without sleeping.
    const slept = fc.slept.length;
    expect(await s2.waitFor(e.id, 90_000)).toMatchObject({ status: "expired" });
    expect(fc.slept.length).toBe(slept);
    await expect(s2.waitFor("nope", 1_000)).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("the history file has no keys and no request bodies", async () => {
    const r = new Redactor();
    r.register("fakeSecretKey123456");
    const { store, p, clock } = setup(fakeClock(T0), tmpHome(), r);
    const pr = prepared({ body: "quantity=0.01&price=50000&marker=fakeBodyMarker987", headers: { "x-api-key": "fakeSecretKey123456" } });
    const run = async (): Promise<Envelope> =>
      ({ ok: true, data: { echo: "fakeBodyMarker987", key: "fakeSecretKey123456" }, audit_id: "a_fake2", http_status: 200 });
    const a = store.create(input(clock, pr, "buy 0.01 with key fakeSecretKey123456"), run);
    expect(a.description.summary).not.toContain("fakeSecretKey123456");
    await store.decide(a.id, "approve", "admin", "note fakeSecretKey123456");
    const b = store.create(input(clock, pr), async () => { throw new Error("failed near fakeSecretKey123456"); });
    const failed = await store.decide(b.id, "approve", "admin");
    expect(String(failed.result!.error)).not.toContain("fakeSecretKey123456");

    const text = readFileSync(join(p.state, "approvals.jsonl"), "utf8");
    expect(text).not.toContain("fakeSecretKey123456");
    expect(text).not.toContain("fakeBodyMarker987");
    expect(text).not.toContain("quantity=0.01");
    // the hash is kept only as an HMAC under a key of this process: the raw request hash is never written
    expect(text).not.toContain(a.hash);
    expect(lines(p).find((l) => l.id === a.id)!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(text).toContain("buy 0.01 with key ***");
    const recs = lines(p);
    expect(recs.map((l) => `${l.id}:${l.status}`)).toEqual([
      `${a.id}:pending`, `${a.id}:approved`, `${a.id}:executed`, `${b.id}:pending`, `${b.id}:approved`, `${b.id}:failed`,
    ]);
    expect(recs[2]!.result).toEqual({ ok: true, audit_id: "a_fake2", http_status: 200 });
    expect(recs[2]!.ts).toBe(new Date(T0).toISOString());
  });

  it("an unknown decision or decider is refused before anything changes and never runs the request", async () => {
    const { store, clock, p } = setup();
    const run = vi.fn(async () => okEnv());
    const a = store.create(input(clock), run);
    for (const bogus of ["bogus", "Approve", "yes", "", undefined, null]) {
      await expect(store.decide(a.id, bogus as never, "admin")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("This decision sent nothing") });
    }
    for (const bogus of ["human", "Admin", "", undefined]) {
      await expect(store.decide(a.id, "approve", bogus as never)).rejects.toMatchObject({ cause: "bad_request" });
    }
    expect(run).not.toHaveBeenCalled();
    expect(store.get(a.id)).toMatchObject({ status: "pending" });
    expect(store.get(a.id)!.decided).toBeUndefined();
    expect(lines(p).map((l) => l.status)).toEqual(["pending"]);
    // The approval is still usable by a real decision.
    expect(await store.decide(a.id, "approve", "admin")).toMatchObject({ status: "executed" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("create checks the id format and refuses a duplicate id", () => {
    const { store, clock, p } = setup();
    const id = store.newId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,30}$/);
    expect(store.newId()).not.toBe(id);
    expect(store.create({ ...input(clock), id }, async () => okEnv()).id).toBe(id);
    expect(() => store.create({ ...input(clock), id }, async () => okEnv())).toThrow(expect.objectContaining({ cause: "bad_request" }));
    for (const badId of ["", "has space", "dot.ted", "slash/x", "x".repeat(31)]) {
      expect(() => store.create({ ...input(clock), id: badId }, async () => okEnv())).toThrow(expect.objectContaining({ cause: "bad_request" }));
    }
    expect(store.recent(10).map((a) => a.id)).toEqual([id]);
    // An id read back from the history after a restart is used too.
    const again = new ApprovalStore(p, clock, new Redactor());
    expect(() => again.create({ ...input(clock), id }, async () => okEnv())).toThrow(expect.objectContaining({ cause: "bad_request" }));
  });

  it("a run that decides its own approval again is refused and the request runs once", async () => {
    const { store, clock } = setup();
    let id = "";
    const inner: unknown[] = [];
    const run = vi.fn(async (): Promise<Envelope> => {
      for (const d of ["approve", "reject"] as const) {
        try { await store.decide(id, d, "auto"); inner.push("accepted"); } catch (e) { inner.push(e); }
      }
      return okEnv();
    });
    id = store.create(input(clock), run).id;
    expect(await store.decide(id, "approve", "auto")).toMatchObject({ status: "executed" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(inner).toHaveLength(2);
    for (const e of inner) expect(e).toMatchObject({ cause: "bad_request", message: expect.stringContaining("the approval is approved") });
  });

  it("a torn last line is skipped and the next record starts on its own line", () => {
    const p = tmpHome();
    const clock = fakeClock(T0);
    const s1 = new ApprovalStore(p, clock, new Redactor());
    const a = s1.create(input(clock), async () => okEnv());
    const file = join(p.state, "approvals.jsonl");
    writeFileSync(file, `${readFileSync(file, "utf8")}{"id":"torn1","created":1,"sta`, "utf8");

    const warned: string[] = [];
    const s2 = new ApprovalStore(p, clock, new Redactor(), (m) => warned.push(m));
    expect(s2.get(a.id)).toMatchObject({ status: "expired", note: "daemon restarted; nothing was sent" });
    expect(s2.get("torn1")).toBeUndefined();
    expect(warned.join("\n")).toMatch(/skipped 1 unreadable line/);
    const raw = readFileSync(file, "utf8").split("\n");
    expect(raw).toHaveLength(4); // pending, torn, expired, trailing ""
    expect(raw[1]).toBe('{"id":"torn1","created":1,"sta');
    expect(JSON.parse(raw[2]!)).toMatchObject({ id: a.id, status: "expired" });

    // The next start reads the repaired record and has nothing more to settle.
    const s3 = new ApprovalStore(p, clock, new Redactor());
    expect(s3.get(a.id)!.status).toBe("expired");
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(4);
  });

  it("requestHash binds plain header values (a KIS-style buy or sell tr_id) and secret ones by their non-secret form", () => {
    // what the pipeline passes: placeholders become their reference, registered secrets are masked
    const hidden = (v: string): string => v.replace(/<tok:([a-z]+)>/g, "<secret $1>").replace(/SECRET-\d/g, "***");
    const kis = (trId: string, auth = "Bearer SECRET-1") => prepared({ headers: { tr_id: trId, authorization: auth, "content-type": "application/json" } });
    expect(requestHash(kis("TTTC0012U"), hidden)).not.toBe(requestHash(kis("TTTC0011U"), hidden));     // buy vs sell
    expect(requestHash(kis("TTTC0012U", "Bearer SECRET-2"), hidden)).toBe(requestHash(kis("TTTC0012U"), hidden));
    // header names are case-insensitive; adding a header changes the hash, even one whose value is hidden
    expect(requestHash(prepared({ headers: { TR_ID: "TTTC0012U", authorization: "Bearer SECRET-1", "content-type": "application/json" } }), hidden))
      .toBe(requestHash(kis("TTTC0012U"), hidden));
    expect(requestHash(prepared({ headers: { ...kis("TTTC0012U").headers, "x-extra": "SECRET-3" } }), hidden)).not.toBe(requestHash(kis("TTTC0012U"), hidden));
    // the parts around a secret count, and so does which key a placeholder refers to
    expect(requestHash(kis("TTTC0012U", "Basic SECRET-1"), hidden)).not.toBe(requestHash(kis("TTTC0012U"), hidden));
    expect(requestHash(kis("TTTC0012U", "Bearer <tok:live>"), hidden)).toBe(requestHash(kis("TTTC0012U", "Bearer <tok:live>"), hidden));
    expect(requestHash(kis("TTTC0012U", "Bearer <tok:paper>"), hidden)).not.toBe(requestHash(kis("TTTC0012U", "Bearer <tok:live>"), hidden));
  });

  it("requestHash leaves out volatile params (query and raw query) but not the list of them", () => {
    const base = prepared({ query: [["symbol", "BTCUSDT"], ["timestamp", "1"]], rawQuery: "qty=1&timestamp=1&signature=aa", volatileParams: ["timestamp", "signature"] });
    const later = prepared({ query: [["symbol", "BTCUSDT"], ["timestamp", "2"]], rawQuery: "qty=1&timestamp=2&signature=bb", volatileParams: ["timestamp", "signature"] });
    expect(requestHash(later)).toBe(requestHash(base));
    expect(requestHash(prepared({ ...later, rawQuery: "qty=2&timestamp=2&signature=bb" }))).not.toBe(requestHash(base));
    expect(requestHash(prepared({ ...later, volatileParams: ["timestamp", "signature", "qty"] }))).not.toBe(requestHash(base));
    // without volatile params the hash is what it was before they existed
    expect(requestHash(prepared({ volatileParams: [] }))).toBe(requestHash(prepared()));
  });

  it("a throwing warn never escapes loading or a status change", async () => {
    const clock = fakeClock(T0);
    let calls = 0;
    const boom = (): void => { calls++; throw new Error("log is gone"); };
    // load: an unreadable history (a directory) warns
    const p = tmpHome();
    mkdirSync(join(p.state, "approvals.jsonl"));
    expect(() => new ApprovalStore(p, clock, new Redactor(), boom)).not.toThrow();
    expect(calls).toBe(1);
    // change: the history becomes unwritable after create, so each later append warns
    const p2 = tmpHome();
    const store = new ApprovalStore(p2, clock, new Redactor(), boom);
    const run = vi.fn(async () => okEnv());
    const a = store.create(input(clock), run);
    rmSync(join(p2.state, "approvals.jsonl"));
    mkdirSync(join(p2.state, "approvals.jsonl"));
    // the approved line cannot be written, so nothing runs (see the next test); the failure is only warned about
    await expect(store.decide(a.id, "approve", "admin")).resolves.toMatchObject({ status: "failed" });
    expect(run).not.toHaveBeenCalled();
    expect(calls).toBe(3);                                       // the first store's load warning, then approved and failed
  });

  it("an approval whose approved line cannot be written is never run: it ends failed and says nothing was sent", async () => {
    const p = tmpHome();
    const clock = fakeClock(T0);
    const warnings: string[] = [];
    const store = new ApprovalStore(p, clock, new Redactor(), (m) => warnings.push(m));
    const run = vi.fn(async () => okEnv());
    const a = store.create(input(clock), run);
    rmSync(join(p.state, "approvals.jsonl"));
    mkdirSync(join(p.state, "approvals.jsonl"));                  // appends now fail
    const done = await store.decide(a.id, "approve", "chat");
    expect(run).not.toHaveBeenCalled();
    expect(done).toMatchObject({
      status: "failed", note: "could not record the approval; nothing was sent", decided: { by: "chat", decision: "approve" },
      result: { ok: false, cause: "plugin_error", error: expect.stringContaining("nothing was sent") },
    });
    expect(store.get(a.id)!.status).toBe("failed");
    expect(warnings.join("\n")).toMatch(/could not record .* as approved, so it was not run/);
    await expect(store.decide(a.id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request" });
    expect(run).not.toHaveBeenCalled();
  });

  it("a note that cannot become a string is refused before anything changes", async () => {
    const { store, clock, p } = setup();
    const run = vi.fn(async () => okEnv());
    const a = store.create(input(clock), run);
    const bad = { toString(): string { throw new Error("no text"); } };
    await expect(store.decide(a.id, "approve", "admin", bad as never)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(store.get(a.id)).toMatchObject({ status: "pending" });
    expect(lines(p).map((l) => l.status)).toEqual(["pending"]);
    expect(await store.decide(a.id, "approve", "admin", 42 as never)).toMatchObject({ status: "executed", decided: { note: "42" } });
  });

  it("an unreadable history file is reported through warn, a missing one is not", () => {
    const p = tmpHome();
    const warned: string[] = [];
    new ApprovalStore(p, fakeClock(T0), new Redactor(), (m) => warned.push(m));
    expect(warned).toEqual([]);
    mkdirSync(join(p.state, "approvals.jsonl")); // reading a directory fails with something other than ENOENT
    new ApprovalStore(p, fakeClock(T0), new Redactor(), (m) => warned.push(m));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/could not read the history file/);
  });

  it("waitFor refuses a non-finite wait and keeps the cause when the clock fails", async () => {
    const { store, clock } = setup();
    const a = store.create(input(clock), async () => okEnv());
    for (const ms of [Infinity, -Infinity, NaN, "90" as never]) {
      await expect(store.waitFor(a.id, ms)).rejects.toMatchObject({ cause: "bad_request" });
    }
    expect(await store.waitFor(a.id, -5)).toMatchObject({ status: "pending" }); // negative is no wait

    const boom = new Error("clock broke");
    const broken: Clock = { now: () => T0, sleep: async () => { throw boom; } };
    const s2 = new ApprovalStore(tmpHome(), broken, new Redactor());
    const b = s2.create(input(broken), async () => okEnv());
    await expect(s2.waitFor(b.id, 5_000)).rejects.toBe(boom);
  });

  it("a result that cannot be cloned is stored as plain JSON and the decision still resolves", async () => {
    const { store, clock } = setup();
    const cyclic: Record<string, unknown> = { ok: true, audit_id: "a_fake3" };
    cyclic.self = cyclic;
    const withFn = { ok: true, data: { n: 1, f: () => 1 }, audit_id: "a_fake4" } as unknown as Envelope;

    const a = store.create(input(clock), async () => cyclic as Envelope);
    const ra = await store.decide(a.id, "approve", "admin");
    expect(ra.status).toBe("executed");
    expect(ra.result).toMatchObject({ ok: true, audit_id: "a_fake3", error: expect.stringContaining("could not be stored") });

    const b = store.create(input(clock), async () => withFn);
    const rb = await store.decide(b.id, "approve", "admin");
    expect(rb).toMatchObject({ status: "executed", result: { ok: true, data: { n: 1 }, audit_id: "a_fake4" } });
    expect(rb.result!.data).toEqual({ n: 1 });
  });
});
