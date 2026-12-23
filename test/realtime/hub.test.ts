import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { BUFFER_MAX, RealtimeHub } from "../../src/realtime/hub.js";
import type { RealtimeAdapter, RtSocket } from "../../src/realtime/types.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

/** An in-memory socket the test drives: what the hub sent, and a way to deliver messages or drop the link. */
class FakeSocket implements RtSocket {
  sent: string[] = [];
  private h: Record<string, Array<(x: never) => void>> = {};
  constructor(public url: string, public headers: Record<string, string>) {}
  send(t: string) { this.sent.push(t); }
  close() { this.emit("close", "closed by client"); }
  on(e: string, f: (x: never) => void) { (this.h[e] ??= []).push(f); }
  emit(e: string, x?: unknown) { for (const f of [...(this.h[e] ?? [])]) f(x as never); }
}

const adapter = (over: Partial<RealtimeAdapter> = {}): RealtimeAdapter => ({
  channels: [{ name: "trade", description: "trades", keys: "market" }, { name: "myOrder", description: "own orders", keys: "", account: true, keyless: true }],
  limits: { sessions: 1, perSession: 3 },
  endpoint: async () => ({ url: "wss://fake.example/ws" }),
  subscribe: (add, all) => [JSON.stringify({ sub: all.map((p) => `${p.channel}:${p.key}`) })],
  unsubscribe: (remove) => [JSON.stringify({ unsub: remove.map((p) => p.key) })],
  parse: (t) => { const m = JSON.parse(t) as { c: string; k: string; p: number; err?: string }; return m.err ? { error: { message: m.err } } : { events: [{ channel: m.c, key: m.k, fields: { price: m.p } }] }; },
  ...over,
});

async function setup(over: Partial<RealtimeAdapter> = {}) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: { ...BUILTIN_MODULES, upbit: { ...BUILTIN_MODULES.upbit!, realtime: adapter(over) } } });
  const sockets: FakeSocket[] = [];
  const hub = new RealtimeHub(core, {
    backoffMs: 10,
    connect: (url, headers) => { const s = new FakeSocket(url, headers); sockets.push(s); queueMicrotask(() => s.emit("open")); return s; },
  });
  const sub = (keys: string[], channel = "trade", account?: string) => hub.subscribe({ connector: "upbit", channel, keys, session: TEST_SESSION, ...(account ? { account } : {}) });
  const deliver = (s: FakeSocket, c: string, k: string, p: number) => s.emit("message", JSON.stringify({ c, k, p }));
  return { core, hub, sockets, sub, deliver };
}

afterEach(() => vi.useRealTimers());

describe("realtime hub", () => {
  it("keeps the last BUFFER_MAX events and says how many a reader missed", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC"]);
    for (let i = 1; i <= BUFFER_MAX + 700; i++) deliver(sockets[0]!, "trade", "KRW-BTC", i);
    const r = await hub.read(a.id, { cursor: 0, max: 3 });
    expect((r.events as Array<Record<string, unknown>>).map((e) => e.price)).toEqual([701, 702, 703]);
    expect(r.dropped).toBe(700);
    const tail = await hub.read(a.id, { cursor: BUFFER_MAX + 698 });
    expect((tail.events as Array<Record<string, unknown>>).map((e) => e.price)).toEqual([BUFFER_MAX + 699, BUFFER_MAX + 700]);
    expect(tail.more).toBeUndefined();
  });

  it("shares one connection, sends only new pairs, and reads events after the cursor", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC"]);
    const b = await sub(["KRW-BTC", "KRW-ETH"]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ sub: ["trade:KRW-BTC"] }), expect.stringContaining("KRW-ETH")]);
    deliver(sockets[0]!, "trade", "KRW-BTC", 1);
    deliver(sockets[0]!, "trade", "KRW-ETH", 2);
    const ra = await hub.read(a.id);
    expect((ra.events as Array<Record<string, unknown>>).map((e) => e.price)).toEqual([1]);
    expect(((await hub.read(b.id)).events as unknown[]).length).toBe(2);
    expect(((await hub.read(a.id)).events as unknown[]).length).toBe(0);
    deliver(sockets[0]!, "trade", "KRW-BTC", 3);
    expect(((await hub.read(a.id)).events as Array<Record<string, unknown>>)[0]).toMatchObject({ seq: 2, key: "KRW-BTC", price: 3 });
    expect(((await hub.read(a.id, { cursor: 0 })).events as unknown[]).length).toBe(2);
  });

  it("names the keys nothing came for, when a read waited or a collection ended", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC", "BTC"]);
    deliver(sockets[0]!, "trade", "KRW-BTC", 1);
    expect(await hub.read(a.id)).not.toHaveProperty("no_events_for");
    const r = await hub.collect(a, 0);
    expect(r).toMatchObject({ no_events_for: ["BTC"], note: expect.stringContaining("market") });
    const b = await sub(["KRW-BTC"]);
    deliver(sockets.at(-1)!, "trade", "KRW-BTC", 2);
    expect(await hub.read(b.id, { waitS: 1 })).not.toHaveProperty("no_events_for");
  });

  it("a connector without channels is told which ones stream", async () => {
    const { hub } = await setup();
    await expect(hub.subscribe({ connector: "fred", channel: "x", keys: ["A"], session: TEST_SESSION })).rejects.toThrow(/connectors that stream: .*upbit/);
  });

  it("waits for the first event when wait_s is given", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC"]);
    setTimeout(() => deliver(sockets[0]!, "trade", "KRW-BTC", 7), 30);
    const t0 = Date.now();
    const r = await hub.read(a.id, { waitS: 5 });
    expect((r.events as unknown[]).length).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("reconnects after the link drops, registers again and marks the gap", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC"]);
    sockets[0]!.emit("close", "closed 1006");
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await vi.waitFor(() => expect(sockets[1]!.sent).toEqual([JSON.stringify({ sub: ["trade:KRW-BTC"] })]));
    deliver(sockets[1]!, "trade", "KRW-BTC", 9);
    const evs = (await hub.read(a.id)).events as Array<Record<string, unknown>>;
    expect(evs[0]).toMatchObject({ kind: "gap", reason: "closed 1006" });
    expect(evs[1]).toMatchObject({ price: 9 });
  });

  it("counts events pushed out of the buffer as dropped", async () => {
    const { hub, sockets, sub, deliver } = await setup();
    const a = await sub(["KRW-BTC"]);
    for (let i = 0; i < 5_010; i++) deliver(sockets[0]!, "trade", "KRW-BTC", i);
    const r = await hub.read(a.id, { max: 5_000 });
    expect(r.dropped).toBe(10);
    expect((r.events as Array<Record<string, unknown>>)[0]).toMatchObject({ seq: 11 });
  });

  it("refuses past the provider's limits, and needs account for account channels", async () => {
    const { sub } = await setup();
    await sub(["A-1", "A-2", "A-3"]);
    await expect(sub(["A-4"])).rejects.toThrow(/3 registrations per connection/);
    await expect(sub([], "myOrder")).rejects.toThrow(/account=<profile>/);
  });

  it("ends an unread subscription after idle_s, unsubscribes, and closes the last connection", async () => {
    const { hub, sockets, sub } = await setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const a = await sub(["KRW-BTC"]);
    const b = await hub.subscribe({ connector: "upbit", channel: "trade", keys: ["KRW-ETH"], idleS: 30, session: TEST_SESSION });
    vi.advanceTimersByTime(31_000);
    vi.useRealTimers();
    expect((await hub.read(b.id)).ended).toBe("idle");
    await vi.waitFor(() => expect(sockets[0]!.sent.at(-1)).toBe(JSON.stringify({ unsub: ["KRW-ETH"] })));
    expect(hub.stop(a.id)).toBe(1);
    expect((await hub.read(a.id)).state).toBe("ended");
  });

  it("says a subscription from before a restart ended", async () => {
    const { hub } = await setup();
    await expect(hub.read("rt_000000_1")).rejects.toMatchObject({ extra: { ended: "daemon_restarted" } });
  });

  it("keeps upstream errors on the subscription and masks registered secrets in events", async () => {
    const { core, hub, sockets, sub } = await setup();
    core.redactor.register("SECRET-TOKEN-123456");
    const a = await sub(["KRW-BTC"]);
    sockets[0]!.emit("message", JSON.stringify({ err: "bad key SECRET-TOKEN-123456" }));
    sockets[0]!.emit("message", JSON.stringify({ c: "trade", k: "KRW-BTC", p: "SECRET-TOKEN-123456" }));
    const r = await hub.read(a.id);
    expect(JSON.stringify(r)).not.toContain("SECRET-TOKEN-123456");
    expect((r.errors as string[])[0]).toMatch(/bad key/);
  });
});
