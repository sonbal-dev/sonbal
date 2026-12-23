import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { SessionInfo } from "../../src/core/types.js";
import { pickBackend, HubBrowsers } from "../../src/server/browser-route.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { fakeClock } from "../helpers/clock.js";

class FakeRes extends EventEmitter {
  destroyed = false; writableEnded = false;
  writeHead(): this { return this; }
  write(): boolean { return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const res = (): ServerResponse => new FakeRes() as never;

const CONTROL = "browser.control";
const node = (id: string, caps: string[], o: Partial<NodeRecord> = {}): NodeRecord => ({
  id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: caps, version: "0.1.0", ...o,
});
const remote: SessionInfo = { id: "s1", client: "claude-ai", route: "remote", capabilities: {} };
const attachedTo = (nodeId: string): SessionInfo => ({ id: "s2", client: "claude-code via pc", route: "attached", node: nodeId, capabilities: {} });
const key = { client: "remote|claude-ai", name: "default" };

function setup(nodes: NodeRecord[], hubBrowser = false) {
  const clock = fakeClock();
  const jobs = new JobHub({ clock });
  const streams = new Map<string, ServerResponse>();
  for (const n of nodes) { const r = res(); streams.set(n.id, r); jobs.connect(n, r); }
  const browsers = new HubBrowsers(jobs, { hubBrowser: () => hubBrowser, clock });
  return { clock, jobs, browsers, streams };
}

describe("pickBackend", () => {
  it("order: extension PC, then browser-only PC, then the hub", () => {
    const ext = node("e", [CONTROL, "browser.own"]);
    const win = node("w", [CONTROL]);
    const a = setup([win, ext], true);
    expect(pickBackend(remote, a.jobs, true)).toEqual({ kind: "node", nodeId: "e", name: "pc-e" });
    const b = setup([win], true);
    expect(pickBackend(remote, b.jobs, true)).toEqual({ kind: "node", nodeId: "w", name: "pc-w" });
    const c = setup([node("n", ["notify"])], true);
    expect(pickBackend(remote, c.jobs, true)).toEqual({ kind: "hub" });
    expect(pickBackend(remote, c.jobs, false)).toBeUndefined();
  });

  it("a client on the hub's own machine uses the browser in front of it", () => {
    const s = setup([node("e", [CONTROL, "browser.own"])], true);
    for (const route of ["local", "cli"] as const) expect(pickBackend({ id: "s3", client: "claude-code", route, capabilities: {} }, s.jobs, true)).toEqual({ kind: "hub" });
  });

  it("two extension PCs: the one used last", () => {
    const one = node("a", [CONTROL, "browser.own"], { last_request: "2026-12-10T10:00:00.000Z" });
    const two = node("b", [CONTROL, "browser.own"], { last_request: "2026-12-10T11:00:00.000Z" });
    const s = setup([one, two]);
    expect(pickBackend(remote, s.jobs, false)).toMatchObject({ nodeId: "b" });
  });

  it("attached session uses its own PC only", () => {
    const mine = node("m", [CONTROL]);
    const other = node("o", [CONTROL, "browser.own"]);
    const s = setup([mine, other], true);
    expect(pickBackend(attachedTo("m"), s.jobs, true)).toEqual({ kind: "node", nodeId: "m", name: "pc-m" });
    const bare = setup([node("m", ["notify"]), other], true);
    expect(pickBackend(attachedTo("m"), bare.jobs, true)).toBeUndefined();
  });
});

describe("HubBrowsers", () => {
  it("a session bound to this machine's browser loses it when the user switches that off", () => {
    let on = true;
    const jobs = new JobHub({ clock: fakeClock() });
    const b = new HubBrowsers(jobs, { hubBrowser: () => on, clock: fakeClock() });
    expect(b.bind(key, remote)).toEqual({ kind: "hub" });
    on = false;
    expect(() => b.bind(key, remote)).toThrow();
    expect(b.bound(key)).toBeUndefined();
  });

  it("binding is pinned while the PC is offline", () => {
    const s = setup([node("a", [CONTROL])]);
    const first = s.browsers.bind(key, remote);
    expect(first).toMatchObject({ kind: "node", nodeId: "a" });
    s.streams.get("a")!.end();
    expect(s.jobs.connected("a")).toBe(false);
    expect(s.browsers.bound(key)).toEqual(first);
    expect(s.browsers.bind(key, remote)).toEqual(first);
  });

  it("binding expires after 30 min idle", () => {
    const s = setup([node("a", [CONTROL]), node("b", [CONTROL], { last_request: "2026-12-10T10:00:00.000Z" })]);
    expect(s.browsers.bind(key, remote)).toMatchObject({ nodeId: "b" });
    s.streams.get("b")!.end();
    s.clock.advance(29 * 60_000);
    expect(s.browsers.bind(key, remote)).toMatchObject({ nodeId: "b" });
    s.clock.advance(31 * 60_000);
    expect(s.browsers.bound(key)).toBeUndefined();
    s.jobs.touch("a");
    expect(s.browsers.bind(key, remote)).toMatchObject({ nodeId: "a" });
  });

  it("release drops the binding", () => {
    const s = setup([node("a", [CONTROL])]);
    s.browsers.bind(key, remote);
    s.browsers.release(key);
    expect(s.browsers.bound(key)).toBeUndefined();
  });

  it("useNode to another PC and to server", () => {
    const s = setup([node("a", [CONTROL]), node("b", [CONTROL])], true);
    s.browsers.bind(key, remote);
    expect(s.browsers.useNode(key, remote, "pc-b")).toEqual({ kind: "node", nodeId: "b", name: "pc-b" });
    expect(s.browsers.bound(key)).toMatchObject({ nodeId: "b" });
    expect(s.browsers.useNode(key, remote, "server")).toEqual({ kind: "hub" });
    expect(s.browsers.bound(key)).toEqual({ kind: "hub" });
  });

  it("useNode refuses an unknown name and lists usable ones", () => {
    const s = setup([node("a", [CONTROL]), node("n", ["notify"])], true);
    let err: unknown;
    try { s.browsers.useNode(key, remote, "pc-n"); } catch (e) { err = e; }
    expect(err).toMatchObject({ cause: "bad_request" });
    expect(String((err as Error).message)).toContain("pc-a");
    expect(String((err as Error).message)).toContain("server");
    expect(String((err as Error).message)).not.toContain("pc-n,");
    const none = setup([node("a", [CONTROL])], false);
    expect(() => none.browsers.useNode(key, remote, "server")).toThrow(/pc-a/);
    expect(() => none.browsers.useNode(key, attachedTo("a"), "pc-a")).toThrow(/own PC/);
  });

  it("listed follows capability pushes (a push emits changed)", () => {
    const n = node("a", ["notify"]);
    const s = setup([n]);
    let changes = 0;
    s.browsers.on("changed", () => { changes++; });
    expect(s.browsers.listed(remote)).toBe(false);
    n.capabilities = ["notify", CONTROL];
    s.jobs.announceChange();
    expect(changes).toBe(1);
    expect(s.browsers.listed(remote)).toBe(true);
    expect(s.browsers.listed(attachedTo("a"))).toBe(true);
    expect(s.browsers.listed(attachedTo("zz"))).toBe(false);
    s.streams.get("a")!.end();   // a disconnect emits too
    expect(changes).toBe(2);
    expect(s.browsers.listed(remote)).toBe(false);
    const hubOwn = setup([], true);
    expect(hubOwn.browsers.listed(remote)).toBe(true);
    expect(hubOwn.browsers.listed(attachedTo("a"))).toBe(false);
  });

  it("no backend gives no_browser with next steps", () => {
    const s = setup([]);
    let err: unknown;
    try { s.browsers.bind(key, remote); } catch (e) { err = e; }
    expect(err).toMatchObject({ cause: "no_browser" });
    expect((err as { extra: { next_steps: string[] } }).extra.next_steps.join(" ")).toMatch(/extension/i);
    expect((err as Error).message).toMatch(/no attached PC with a browser is online, and this hub has no browser/);
    const a = setup([node("m", ["notify"])]);
    expect(() => a.browsers.bind({ client: "attached|x", name: "default" }, attachedTo("m"))).toThrow(/your PC has no browser/);
  });
});

describe("HubBrowsers: bindings kept across a hub restart", () => {
  /** An in-memory stand-in for core.kv (one namespace is enough here). */
  function memStore() {
    const m = new Map<string, string>();
    const k = (ns: string, key: string): string => `${ns}\u0000${key}`;
    return {
      m,
      get: (ns: string, key: string) => m.get(k(ns, key)),
      keys: (ns: string) => [...m.keys()].filter((x) => x.startsWith(`${ns}\u0000`)).map((x) => x.slice(ns.length + 1)),
      set: async (ns: string, key: string, v: string) => { m.set(k(ns, key), v); },
      delete: async (ns: string, key: string) => { m.delete(k(ns, key)); },
    };
  }
  const a = node("a", [CONTROL, "browser.own"], { last_request: "2026-12-10T10:00:00.000Z" });
  const b = node("b", [CONTROL, "browser.own"], { last_request: "2026-12-10T11:00:00.000Z" });

  it("a restarted hub keeps the session on the PC it was bound to, even when another PC would be picked now", async () => {
    const store = memStore();
    const s = setup([a, b]);
    const first = new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store });
    expect(first.useNode(key, remote, "pc-a")).toMatchObject({ nodeId: "a" });
    await Promise.resolve();
    const again = new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store });
    expect(again.bound(key)).toMatchObject({ nodeId: "a" });
    expect(again.bind(key, remote)).toMatchObject({ nodeId: "a" });
  });

  it("a released binding is not restored", async () => {
    const store = memStore();
    const s = setup([a]);
    const first = new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store });
    first.bind(key, remote);
    first.release(key);
    await Promise.resolve();
    expect(new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store }).bound(key)).toBeUndefined();
    expect(store.m.size).toBe(0);
  });

  it("a binding idle past the idle time is not restored", async () => {
    const store = memStore();
    const s = setup([a]);
    const first = new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store, idleMs: 60_000 });
    first.bind(key, remote);
    await Promise.resolve();
    s.clock.advance(61_000);
    expect(new HubBrowsers(s.jobs, { hubBrowser: () => false, clock: s.clock, store, idleMs: 60_000 }).bound(key)).toBeUndefined();
  });
});
