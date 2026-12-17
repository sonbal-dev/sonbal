// The same-site line (ruling R1): one request in flight per host, each starting at least WEB_HOST_GAP_MS after the last
// one to that host started; first come first served; a waiter leaves when its signal aborts or its time runs out.
import { describe, expect, it } from "vitest";
import { SonbalError, type FetchLike } from "../../src/core/types.js";
import { HostLine, WEB_HOST_GAP_MS } from "../../src/web/host-line.js";
import { readUrl, type ReadArgs } from "../../src/web/read.js";
import { fakeClock } from "../helpers/clock.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const PARA = "This paragraph is part of a plain article served by the fake site, long enough to read as real content. ";
const ARTICLE = `<!doctype html><html><head><title>Plain article</title></head><body><article><h1>Plain article</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url, render: "never", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });

/** A deferred promise. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const ticks = async (n = 20): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe("HostLine", () => {
  it("lets one request per host run at a time, the next starting WEB_HOST_GAP_MS after the previous one started", async () => {
    expect(WEB_HOST_GAP_MS).toBe(1000);
    const clock = fakeClock();
    const line = new HostLine(clock);
    const t0 = clock.now();
    const started: Array<[string, number]> = [];
    const gate = deferred();
    const a1 = line.run("shop.example.com", async () => { started.push(["a1", clock.now()]); await gate.promise; });
    const a2 = line.run("SHOP.example.com.", async () => { started.push(["a2", clock.now()]); });   // the same host, however written
    const b1 = line.run("news.example.org", async () => { started.push(["b1", clock.now()]); });
    await ticks();
    // a2 waits for a1 (still in flight); another host goes at once.
    expect(started).toEqual([["a1", t0], ["b1", t0]]);
    gate.resolve();
    await Promise.all([a1, a2, b1]);
    expect(started[2]![0]).toBe("a2");
    expect(started[2]![1]).toBeGreaterThanOrEqual(t0 + WEB_HOST_GAP_MS);
  });

  it("serves the waiters first come first served", async () => {
    const clock = fakeClock();
    const line = new HostLine(clock);
    const order: number[] = [];
    const gate = deferred();
    const first = line.run("shop.example.com", async () => { order.push(0); await gate.promise; });
    const rest = [1, 2, 3].map((n) => line.run("shop.example.com", async () => { order.push(n); }));
    await ticks();
    gate.resolve();
    await Promise.all([first, ...rest]);
    expect(order).toEqual([0, 1, 2, 3]);
  });

  it("a waiter whose signal aborts leaves the line, and the next one goes", async () => {
    const clock = fakeClock();
    const line = new HostLine(clock);
    const gate = deferred();
    const ran: string[] = [];
    const first = line.run("shop.example.com", async () => { ran.push("first"); await gate.promise; });
    const ctl = new AbortController();
    const second = line.run("shop.example.com", async () => { ran.push("second"); }, { signal: ctl.signal });
    const third = line.run("shop.example.com", async () => { ran.push("third"); });
    await ticks();
    ctl.abort();
    const e = await second.then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).cause).toBe("unreachable");   // never rate_limited for waiting in line
    gate.resolve();
    await Promise.all([first, third]);
    expect(ran).toEqual(["first", "third"]);
  });

  it("a waiter whose time runs out leaves the line as unreachable, never rate_limited", async () => {
    const clock = fakeClock();
    const line = new HostLine(clock);
    const gate = deferred();
    const first = line.run("shop.example.com", async () => { await gate.promise; });
    const late = line.run("shop.example.com", async () => "ran", { deadline: clock.now() + 30 });
    const e = await late.then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).cause).toBe("unreachable");
    expect((e as SonbalError).message).toMatch(/turn/);
    gate.resolve();
    await first;
    // The line is free again.
    expect(await line.run("shop.example.com", async () => "next")).toBe("next");
  });

  it("a request that throws frees the line for the next one", async () => {
    const clock = fakeClock();
    const line = new HostLine(clock);
    await expect(line.run("shop.example.com", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await line.run("shop.example.com", async () => "after")).toBe("after");
  });
});

/** A fake site: records when each request started (on the core's clock) and how many were in flight at once. */
function site(clock: ReturnType<typeof fakeClock>, pages: Record<string, string>) {
  const seen: Array<{ url: string; at: number }> = [];
  let inFlight = 0;
  let most = 0;
  const fetch: FetchLike = async (url) => {
    seen.push({ url, at: clock.now() });
    inFlight++;
    most = Math.max(most, inFlight);
    await ticks(5);
    inFlight--;
    const body = new TextEncoder().encode(pages[new URL(url).pathname] ?? ARTICLE);
    return {
      status: 200, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : null) },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    };
  };
  return { fetch, seen, most: () => most };
}

describe("read_url's direct fetch waits its turn per site", () => {
  it("two reads of one host started together: the second request starts 1000 ms after the first; two hosts go in parallel", async () => {
    const clock = fakeClock();
    const s = site(clock, {});
    const core = await testCore({ fetch: s.fetch, clock });
    const t0 = clock.now();
    await Promise.all([
      readUrl(core, args("https://shop.example.com/a"), TEST_SESSION),
      readUrl(core, args("https://shop.example.com/b"), TEST_SESSION),
    ]);
    const [first, second] = s.seen;
    expect(first!.at).toBe(t0);
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(WEB_HOST_GAP_MS);

    const s2 = site(clock, {});
    const other = await testCore({ fetch: s2.fetch, clock });
    await Promise.all([
      readUrl(other, args("https://shop.example.com/a"), TEST_SESSION),
      readUrl(other, args("https://news.example.org/a"), TEST_SESSION),
    ]);
    expect(s2.most()).toBe(2);   // both in flight at once
    expect(s2.seen[0]!.at).toBe(s2.seen[1]!.at);
    await core.close();
    await other.close();
  });

  it("addresses on this machine or its own network skip the line: two reads of a localhost server start together", async () => {
    const clock = fakeClock();
    const s = site(clock, {});
    const core = await testCore({ fetch: s.fetch, clock });
    const t0 = clock.now();
    await Promise.all([
      readUrl(core, args("http://localhost:8080/a"), TEST_SESSION),
      readUrl(core, args("http://localhost:8080/b"), TEST_SESSION),
      readUrl(core, args("http://192.168.0.9/a"), TEST_SESSION),
      readUrl(core, args("http://192.168.0.9/b"), TEST_SESSION),
    ]);
    expect(s.seen.map((x) => x.at)).toEqual([t0, t0, t0, t0]);
    expect(s.most()).toBe(4);
    await core.close();
  });

  it("the frames of one page are fetched one after another and do not deadlock on the read itself", async () => {
    const clock = fakeClock();
    const frame = (n: string): string => `<html><body><h1>${n}</h1><p>${n} ${PARA.repeat(4)}</p></body></html>`;
    const s = site(clock, {
      "/fs": '<html><head><title>Frames</title></head><frameset cols="*,*"><frame src="/one"><frame src="/two"></frameset></html>',
      "/one": frame("FIRST"), "/two": frame("SECOND"),
    });
    const core = await testCore({ fetch: s.fetch, clock });
    const res = await readUrl(core, args("https://shop.example.com/fs", { mode: "full" }), TEST_SESSION);
    expect(res.markdown).toContain("FIRST");
    expect(res.markdown).toContain("SECOND");
    expect(s.seen.map((x) => new URL(x.url).pathname)).toEqual(["/fs", "/one", "/two"]);
    for (let i = 1; i < s.seen.length; i++) expect(s.seen[i]!.at - s.seen[i - 1]!.at).toBeGreaterThanOrEqual(WEB_HOST_GAP_MS);
    expect(s.most()).toBe(1);
    await core.close();
  });
});
