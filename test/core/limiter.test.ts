import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import { stuck } from "../helpers/stuck-state.js";
import { LimiterChain, LimiterStore, RateLimited, RateLimiter, backoffSeconds, halve, parseWindows } from "../../src/core/limiter.js";
import { fakeClock } from "../helpers/clock.js";
import type { CallOptions } from "../../src/core/pipeline.js";
import { ECHO, ECHO2, GET, testCore } from "../helpers/test-core.js";
import { tmpHome } from "../helpers/tmp-home.js";

vi.mock("node:fs", async (l) => (await import("../helpers/stuck-state.js")).stuckFs(await l()));
vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
afterEach(() => { stuck.on = false; stuck.copyFails = true; stuck.writes.length = 0; });

describe("limiter", () => {
  it("parses windows", () => {
    const ws = parseWindows("10/s, 50/h, 1000/d, 5/10s, 10000/month");
    expect(ws.map((w) => [w.calls, w.seconds])).toEqual([[10, 1], [50, 3600], [1000, 86400], [5, 10], [10000, 2592000]]);
    expect(ws[1]!.label).toBe("50/hour"); expect(ws[3]!.label).toBe("5/10s");
    expect(() => parseWindows("10/x")).toThrow(/Invalid rate limit/);
  });
  it("a day of a time zone begins anew at midnight there, not 24 hours after each call", async () => {
    const clock = fakeClock(), H = 3_600_000;
    const sinceMidnight = (clock.now() + 9 * H) % (24 * H);
    await clock.sleep(24 * H - sinceMidnight + 23 * H);   // 23:00 in Korea
    const lim = new RateLimiter(parseWindows("2/d+9"), "portal", { clock });
    await lim.acquire(); await lim.acquire();
    expect(lim.usage()[0]).toMatchObject({ used: 2, remaining: 0, resets_in_s: 3600 });
    await expect(lim.acquire()).rejects.toThrow(/2\/day from 00:00 UTC\+9 used up/);
    await clock.sleep(H);
    expect(lim.usage()[0]).toMatchObject({ used: 0, remaining: 2 });
    await lim.acquire();
    expect(() => parseWindows("5/h+9")).toThrow(/only a day takes a time zone/);
    expect(halve("10/s, 9500/d+9")).toBe("5/s,4750/d+9");
  });
  it("a short window paces calls evenly; a long one only counts", async () => {
    const clock = fakeClock();
    const lim = new RateLimiter(parseWindows("8/s, 1000/d"), "demo", { clock });
    const at: number[] = [];
    for (let i = 0; i < 9; i++) { await lim.acquire(); at.push(clock.now()); }
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(125);
    const day = new RateLimiter(parseWindows("1000/d"), "day", { clock });
    const t0 = clock.now();
    for (let i = 0; i < 5; i++) await day.acquire();
    expect(clock.now()).toBe(t0);   // a day's budget is not spread over the day
  });
  it("a chain takes no slot anywhere when one of its limits refuses (no slot of a daily budget is wasted)", async () => {
    const clock = fakeClock();
    const main = new RateLimiter(parseWindows("100/d"), "main", { clock });
    const group = new RateLimiter(parseWindows("1/d"), "group", { clock });
    const chain = new LimiterChain([main, group]);
    await chain.acquire();
    await expect(chain.acquire()).rejects.toBeInstanceOf(RateLimited);
    await expect(chain.acquire()).rejects.toBeInstanceOf(RateLimited);
    expect(main.usage()[0]!.used).toBe(1);   // only the call that went out
    expect(group.usage()[0]!.used).toBe(1);
  });
  it("a chain waits for the slowest of its limits, then takes a slot in each", async () => {
    const clock = fakeClock();
    const a = new RateLimiter(parseWindows("10/s"), "a", { clock });
    const b = new RateLimiter(parseWindows("1/s"), "b", { clock });
    const chain = new LimiterChain([a, b]);
    const at: number[] = [];
    for (let i = 0; i < 3; i++) { await chain.acquire(); at.push(clock.now()); }
    expect([at[1]! - at[0]!, at[2]! - at[1]!]).toEqual([1000, 1000]);
    expect([a.usage()[0]!.used, b.usage()[0]!.used]).toEqual([1, 1]);
  });
  it("a fractional window spaces calls evenly (Upbit: 8/s, 1/0.12s)", async () => {
    const clock = fakeClock();
    const lim = new RateLimiter(parseWindows("8/s, 1/0.12s"), "upbit", { clock });
    const at: number[] = [];
    for (let i = 0; i < 9; i++) { await lim.acquire(); at.push(clock.now()); }   // the fake clock moves while it waits
    // Never two calls within 0.12 s, so a burst of 8 is no longer instant and no second holds more than 8.
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(120);
    for (let i = 8; i < at.length; i++) expect(at[i]! - at[i - 8]!).toBeGreaterThanOrEqual(1000);
  });
  it("long window fails fast and persists", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json");
    const lim = new RateLimiter(parseWindows("100/s, 3/h"), "demo", { file, clock });
    for (let i = 0; i < 3; i++) await lim.acquire();
    const err = await lim.acquire().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimited);
    expect(err.message).toContain("3/hour"); expect(err.retryInS).toBeGreaterThan(3000);
    expect(clock.slept).toEqual([10, 10]);   // only 100/s's even pacing; the used-up hour fails without waiting
    const again = new RateLimiter(parseWindows("100/s, 3/h"), "demo", { file, clock });
    await expect(again.acquire()).rejects.toBeInstanceOf(RateLimited);
    expect(again.usage()[1]!.used).toBe(3);
  });
  it("writes go through writeDurable", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json");
    await new RateLimiter(parseWindows("3/h"), "demo", { file, clock }).acquire();
    expect(stuck.writes).toContain(file);
  });
  it("damaged limits file → reset with a report; long-window stamps survive a restart from .bak", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json"); const spec = "100/s, 5/h";
    const lim = new RateLimiter(parseWindows(spec), "demo", { file, clock });
    for (let i = 0; i < 3; i++) await lim.acquire();   // the third save keeps the second version as .bak
    writeFileSync(file, Buffer.alloc(32));
    const repairs: StateRepair[] = [];
    const restored = new RateLimiter(parseWindows(spec), "demo", { file, clock, onRepair: (r) => repairs.push(r) });
    expect(restored.usage()[1]!.used).toBe(1);   // the .bak is refreshed at most once a minute: the second save's version
    expect(repairs).toHaveLength(1); expect(repairs[0]).toMatchObject({ file, kind: "restored" });
    // Nothing to restore from: reset, reported, the damaged copy kept.
    const lone = join(tmpHome().limits, "lone.json");
    writeFileSync(lone, "{ torn");
    const reps2: StateRepair[] = [];
    const reset = new RateLimiter(parseWindows(spec), "lone", { file: lone, clock, onRepair: (r) => reps2.push(r) });
    expect(reset.usage()[1]!.used).toBe(0);
    expect(reps2).toHaveLength(1); expect(reps2[0]).toMatchObject({ file: lone, kind: "reset" });
    expect(readdirSync(join(lone, "..")).some((n) => n.startsWith("lone.json.corrupt-"))).toBe(true);
  });
  it("the .bak is refreshed at most once every 60 s; the main file is written every time", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json");
    const lim = new RateLimiter(parseWindows("100/s, 9/h"), "demo", { file, clock });
    await lim.acquire(); await lim.acquire();   // first has no .bak to make; the second makes one (1 stamp)
    await lim.acquire(); await lim.acquire();
    expect(JSON.parse(readFileSync(file + ".bak", "utf8")).stamps).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).stamps).toHaveLength(4);
    clock.advance(61_000);
    await lim.acquire();
    expect(JSON.parse(readFileSync(file + ".bak", "utf8")).stamps).toHaveLength(4);
  });
  it("a damaged limits file that cannot be set aside is not written over; saving goes on once it can be", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json");
    writeFileSync(file, "garbage");
    stuck.on = true;
    const lim = new RateLimiter(parseWindows("5/h"), "demo", { file, clock });
    await lim.acquire();   // persistence is best effort: the call is granted
    expect(readFileSync(file, "utf8")).toBe("garbage");
    expect(stuck.writes).not.toContain(file);
    stuck.copyFails = false;
    await lim.acquire();
    expect(JSON.parse(readFileSync(file, "utf8")).stamps).toHaveLength(2);
  });
  it("waits on short windows using the clock", async () => {
    const clock = fakeClock(); const lim = new RateLimiter(parseWindows("2/s"), "demo", { clock });
    await lim.acquire(); await lim.acquire(); const waited = await lim.acquire();
    expect(waited).toBeGreaterThan(0); expect(clock.slept.length).toBeGreaterThan(0);
  });
  it("fails when a short-window wait exceeds maxWaitMs", async () => {
    const lim = new RateLimiter(parseWindows("1/20s"), "demo", { clock: fakeClock() });
    await lim.acquire();
    await expect(lim.acquire(5000)).rejects.toThrow(/needs/);
    await expect(lim.acquire()).resolves.toBeGreaterThanOrEqual(20_000);
  });
  describe("many calls at once", () => {
    /** A clock whose sleepers wake in the order of their time, as real timers do. */
    function lineClock() {
      let t = 0;
      const due: { at: number; go: () => void }[] = [];
      return {
        now: () => t,
        sleep: (ms: number) => new Promise<void>((go) => { due.push({ at: t + ms, go }); }),
        async run() {
          for (;;) {
            for (let i = 0; i < 50; i++) await Promise.resolve();
            if (due.length === 0) return;
            due.sort((a, b) => a.at - b.at);
            const d = due.shift()!;
            t = Math.max(t, d.at);
            d.go();
          }
        },
      };
    }
    it("go in the order they came, and one whose turn cannot come in time is told at once, with when", async () => {
      const clock = lineClock();
      const lim = new RateLimiter(parseWindows("2/s"), "demo", { clock });
      const went: number[] = [], refused: { i: number; at: number; retry: number }[] = [];
      const all = Array.from({ length: 80 }, (_, i) => lim.acquire().then(() => { went.push(i); }, (e: RateLimited) => { refused.push({ i, at: clock.now(), retry: e.retryInS }); }));
      await clock.run();
      await Promise.all(all);
      expect(went).toEqual(Array.from({ length: went.length }, (_, i) => i));
      expect(went.length).toBeGreaterThanOrEqual(60);
      expect(refused.length).toBe(80 - went.length);
      for (const x of refused) { expect(x.at).toBe(0); expect(x.retry).toBeGreaterThan(29); }
    });
    it("a call that comes later does not go before those already waiting", async () => {
      const clock = lineClock();
      const lim = new RateLimiter(parseWindows("1/s"), "demo", { clock });
      const went: string[] = [];
      const calls = ["a", "b", "c"].map((n) => lim.acquire().then(() => { went.push(n); if (n === "b") void lim.acquire().then(() => { went.push("late"); }); }));
      await clock.run();
      await Promise.all(calls);
      expect(went).toEqual(["a", "b", "c", "late"]);
    });
    it("calls waiting at their own group's limit do not hold up the others", async () => {
      const clock = lineClock();
      const all = new RateLimiter(parseWindows("10/s"), "demo", { clock }), slow = new RateLimiter(parseWindows("1/5s"), "slow", { clock });
      const at: Record<string, number> = {};
      const run = (n: string, l: { acquire(): Promise<number> }) => l.acquire().then(() => { at[n] = clock.now(); });
      const calls = [run("s1", new LimiterChain([all, slow])), run("s2", new LimiterChain([all, slow])), run("s3", new LimiterChain([all, slow])), run("free", new LimiterChain([all]))];
      await clock.run();
      await Promise.all(calls);
      expect(at.free).toBeLessThan(500);
      expect(at.s2).toBeGreaterThanOrEqual(5000);
      expect(at.s3).toBeGreaterThanOrEqual(10_000);
    });
  });
  it("fails fast while blocked and survives a restart", async () => {
    const clock = fakeClock(); const file = join(tmpHome().limits, "demo.json");
    new RateLimiter(parseWindows("10/s"), "demo", { file, clock }).blockUntil(120, "HTTP 429 from demo");
    const again = new RateLimiter(parseWindows("10/s"), "demo", { file, clock });
    await expect(again.acquire()).rejects.toThrow(/back off/);
    clock.advance(121_000);
    await expect(again.acquire()).resolves.toBe(0);
  });
  it("store separates profiles and keeps history when the spec changes", async () => {
    const clock = fakeClock(); const home = tmpHome(); const store = new LimiterStore(home.limits, clock);
    const a = store.for("demo", "default", "2/h"); await a.acquire(); await a.acquire();
    expect(store.for("demo", "other", "2/h")).not.toBe(a);
    const b = store.for("demo", "default", "3/h");
    expect(b).toBe(a); expect(b.windows[0]!.calls).toBe(3);
    await expect(b.acquire()).resolves.toBe(0);
    await expect(b.acquire()).rejects.toBeInstanceOf(RateLimited);
    store.flush();   // a restart: what was pending is on disk (close does this)
    const restarted = new LimiterStore(home.limits, clock).for("demo", "default", "3/h");
    expect(restarted.usage()[0]!.used).toBe(3);
  });
  it("a swept limiter file takes its .bak with it, so it cannot come back as a fake repair", () => {
    const clock = fakeClock(); const home = tmpHome();
    const put = (name: string, data: unknown) => writeFileSync(join(home.limits, name), JSON.stringify(data));
    put("demo.json", { stamps: [], blocked_until: 0, block_reason: "" });
    put("demo.json.bak", { stamps: [clock.now() - 1000], blocked_until: 0, block_reason: "" });
    writeFileSync(join(home.limits, "demo.json.123.abcd1234.tmp"), "{");
    const repairs: StateRepair[] = [];
    const store = new LimiterStore(home.limits, clock, (r) => repairs.push(r));
    expect(readdirSync(home.limits)).toEqual([]);
    expect(store.for("demo", "default", "3/h").usage()[0]!.used).toBe(0);
    expect(repairs).toEqual([]);
  });
  it("a new store removes limiter files that hold nothing (no stamps, no running block) and leftover .tmp files", () => {
    const clock = fakeClock(); const home = tmpHome();
    mkdirSync(home.limits, { recursive: true });
    const put = (name: string, data: unknown) => writeFileSync(join(home.limits, name), JSON.stringify(data));
    put("demo.old.json", { stamps: [], blocked_until: 0, block_reason: "" });
    put("demo.ended.json", { stamps: [], blocked_until: clock.now() - 1000, block_reason: "HTTP 429" });
    put("demo.json", { stamps: [clock.now() - 1000], blocked_until: 0, block_reason: "" });
    put("demo.blocked.json", { stamps: [], blocked_until: clock.now() + 60_000, block_reason: "HTTP 429" });
    writeFileSync(join(home.limits, "demo.json.tmp"), "{");
    writeFileSync(join(home.limits, "notes.txt"), "keep");
    new LimiterStore(home.limits, clock);
    expect(readdirSync(home.limits).sort()).toEqual(["demo.blocked.json", "demo.json", "notes.txt"]);
    expect(() => new LimiterStore(join(home.limits, "missing"), clock)).not.toThrow();
  });
});

describe("backoffSeconds", () => {
  const hdr = (o: Record<string, string>) => ({ get: (n: string) => o[n] ?? null });
  it("prefers headers", () => {
    expect(backoffSeconds(429, hdr({ "retry-after": "17" }), undefined, 0)).toBe(17);
    expect(backoffSeconds(429, hdr({}), { msg: "daily limit reached" }, 0)).toBe(3600);
    expect(backoffSeconds(429, hdr({}), "hourly quota", 0)).toBe(600);
    expect(backoffSeconds(429, hdr({}), undefined, 0)).toBe(60);
  });
  it("reads epoch-ms reset headers", () => {
    const h = { get: (n: string) => (n === "x-bapi-limit-reset-timestamp" ? String(1_700_000_030_000) : null) };
    expect(backoffSeconds(429, h, undefined, 1_700_000_000_000)).toBe(30);
  });
  it("store file names stay inside the limits folder whatever the connector or profile name", async () => {
    const home = tmpHome(); const store = new LimiterStore(home.limits, fakeClock());
    writeFileSync(join(home.vault, "vault.json"), "keep");
    for (const profile of ["x/../../../vault/vault", "..\\..\\..\\vault\\vault", "a.b", "*:?"]) await store.for("c", profile, "5/h").acquire();
    await store.for("../../vault/vault", "default", "5/h").acquire();
    store.flush();
    expect(readFileSync(join(home.vault, "vault.json"), "utf8")).toBe("keep");
    const names = readdirSync(home.limits);
    expect(names).toHaveLength(5);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9_%.-]+\.json$/);
    // plain names keep their readable file names
    await store.for("binance", "default", "5/h").acquire(); await store.for("kis", "paper", "5/h").acquire(); store.flush();
    expect(readdirSync(home.limits)).toEqual(expect.arrayContaining(["binance.json", "kis.paper.json"]));
  });
});

describe("standalone halving (design 6.5)", () => {
  it("halve() halves every window, at least 1 call each, keeping the units", () => {
    expect(halve("110/min,1000/day")).toBe("55/min,500/day");
    expect(halve("10/s, 50/h; 3/d")).toBe("5/s,25/h,1/d");
    expect(halve("1/s,5/10s")).toBe("1/s,2/10s");
    expect(halve("")).toBe("");
  });

  it("for a session answered standalone, only connectors with secret keys get half their limit", async () => {
    const core = await testCore({
      user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, secrets: { "echo.default.token": "fakeEchoToken123" },
      config: ["limits:", "  echo: 2/day", "  echo2: 2/day", ""].join("\n"),
    });
    let n = 0;   // a new path each time: echo caches its reads
    const alone = { ...GET, session: { ...GET.session, standalone: "ECONNREFUSED" } };
    const call = (connector: string, o: CallOptions = alone) => core.pipeline.call({ connector, method: "GET", path: `/v1/items/${n++}` }, o);
    expect(await call("echo")).toMatchObject({ ok: true });
    expect(await call("echo")).toMatchObject({ ok: false, cause: "rate_limited" });   // 1/day for a standalone session
    expect(await call("echo2")).toMatchObject({ ok: true });
    expect(await call("echo2")).toMatchObject({ ok: true });                          // keyless: 2/day as configured
    expect(await call("echo2")).toMatchObject({ ok: false, cause: "rate_limited" });
    // A session not marked standalone has the whole window (the call history is kept).
    expect(await call("echo", GET)).toMatchObject({ ok: true });
    expect(await call("echo", GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    await core.close();
  });
});

describe("limiter file writes from the store", () => {
  it("a granted call is written within a second (once for a burst), an upstream block at once, and flush writes what is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const clock = fakeClock(); const dir = tmpHome().limits;
      const store = new LimiterStore(dir, clock);
      const l = store.for("demo", "default", "5/h");
      const file = join(dir, "demo.json");
      await l.acquire(); await l.acquire();
      expect(() => readFileSync(file, "utf8")).toThrow();
      await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 5000 && !existsSync(file); i++) await new Promise((r) => setImmediate(r));   // the disk is waited for beside everything else
      expect(JSON.parse(readFileSync(file, "utf8")).stamps).toHaveLength(2);
      await l.acquire();
      store.flush();
      expect(JSON.parse(readFileSync(file, "utf8")).stamps).toHaveLength(3);
      l.blockUntil(60, "429");
      expect(JSON.parse(readFileSync(file, "utf8")).blocked_until).toBeGreaterThan(0);
      // A write that still waits for the disk does not go over a later one: the block stays on file.
      const m = store.for("other", "default", "5/h"), other = join(dir, "other.json");
      await m.acquire(); vi.advanceTimersByTime(1000); m.blockUntil(60, "429");
      for (let i = 0; i < 300; i++) await new Promise((r) => setImmediate(r));
      expect(JSON.parse(readFileSync(other, "utf8")).blocked_until).toBeGreaterThan(0);
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
