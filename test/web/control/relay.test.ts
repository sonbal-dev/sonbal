import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { SonbalError } from "../../../src/core/types.js";
import { CdpError } from "../../../src/web/control/cdp.js";
import type { BrowserScope, PermissionGrant } from "../../../src/web/control/emulate.js";
import {
  CBOR_STACK_ERROR, CLIENT_BUFFER_MAX, ClientConn, clampDepth, COMMAND_MAX_BYTES, DOM_DEPTH_MAX, endRelay, errorOf, relayOf, SEND_STAGES,
  SendPipeline, truncatedAt, type RelayHooks, type SendContext,
} from "../../../src/web/control/relay.js";
import type { BackendEvent } from "../../../src/web/control/types.js";
import type { TabInfo } from "../../../src/web/extension/protocol.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** A client's WebSocket as the relay sees it: `send` is synchronous; a client that stops reading lets bufferedAmount grow. */
class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  reading = true;
  /** Messages the relay sent, while the client reads. */
  sent: Msg[] = [];
  /** Messages sent in all (read or not). */
  count = 0;
  closed: { code: number; reason: string } | undefined;
  terminated = false;
  /** A reading client whose socket holds each message briefly (a small loopback buffer): it drains a turn later. */
  drainLater = false;
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void {
    this.count++;
    if (!this.reading) { this.bufferedAmount += Buffer.byteLength(data); return; }
    if (this.drainLater) {
      const n = Buffer.byteLength(data);
      this.bufferedAmount += n;
      queueMicrotask(() => { this.bufferedAmount -= n; });
    }
    const m = JSON.parse(data) as Msg;
    this.sent.push(m);
    this.onMessage(m);
  }
  close(code: number, reason: string): void { this.closed = { code, reason }; this.readyState = 2; }
  terminate(): void { this.terminated = true; this.readyState = 3; }
}

/** A CDP client on a FakeWs: `call` resolves with the whole answer message. */
class TestClient {
  readonly ws = new FakeWs();
  readonly conn: ClientConn;
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: BrowserScope & RelayHooks) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") return;
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    this.conn = new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  get events(): Msg[] { return this.ws.sent.filter((m) => m.id === undefined); }
  /** Sends a raw frame (as ws hands it over: a Buffer) and resolves with the answer to `id`. */
  raw(text: string, id: number): Promise<Msg> {
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(text), false);
    return p;
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    return this.raw(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }), id);
  }
  async ok(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const m = await this.call(method, params, sessionId);
    if (m.error) throw new Error(`${m.error.code}: ${m.error.message}`);
    return m.result as Record<string, unknown>;
  }
  /** Attaches tab `tabId` (its targetId is `T<tabId>`) and returns the root sessionId. */
  async attach(tabId: number): Promise<string> {
    return (await this.ok("Target.attachToTarget", { targetId: `T${tabId}`, flatten: true })).sessionId as string;
  }
}

let backend: FakeBackend;
let ownedTabs: TabInfo[];
let pipeline: SendPipeline;
let hookEvents: BackendEvent[];
let scope: BrowserScope & RelayHooks;

beforeEach(() => {
  backend = new FakeBackend();
  // 1 and 2 are the session's; 3 is the user's own tab.
  ownedTabs = [tabOf(1, { url: "https://a.test/" }), tabOf(2, { url: "https://b.test/" })];
  backend.tabList = [...ownedTabs, tabOf(3, { url: "https://user.test/" })];
  pipeline = new SendPipeline();
  hookEvents = [];
  const grants: PermissionGrant[] = [];
  scope = {
    backend,
    owned: () => ownedTabs.map((t) => ({ ...t })),
    owns: (id) => ownedTabs.some((t) => t.tabId === id),
    openTab: async (url) => { const t = await backend.createTab({ url }); ownedTabs.push(t); return t; },
    tabSession: (clientId, tabId) => `S-${clientId}-${tabId}`,
    unemulated: new Map(),
    grants: { record: (g) => { grants.push(g); }, list: () => [...grants], clear: () => { grants.length = 0; } },
    sessionWindows: () => [1],
    beforeSend: (c) => pipeline.run(c),
    onEvent: (e) => { hookEvents.push(e); },
  };
});

afterEach(() => { endRelay(scope); vi.restoreAllMocks(); vi.useRealTimers(); });

const cdp = (tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): BackendEvent =>
  ({ kind: "cdp", tabId, method, params, ...(sessionId !== undefined ? { sessionId } : {}) });
const ctx = (id: number) => ({ id, origin: "https://a.test", name: "", uniqueId: `u${id}`, auxData: { isDefault: id === 1, frameId: "F" } });
const childAttached = (sessionId: string, targetId = `F-${sessionId}`) =>
  ({ sessionId, targetInfo: { targetId, type: "iframe", title: "", url: "https://frame.test/", attached: true, canAccessOpener: false }, waitingForDebugger: true });
const sentOf = (method: string) => backend.sent.filter((s) => s.method === method);

describe("relay: sessions and events", () => {
  it("two clients on one tab get their own session ids; an event reaches both under their own ids", async () => {
    // Over real WebSockets: the relay is what the gate hands an accepted connection to.
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    wss.on("connection", (ws) => { new ClientConn(scope, ws); });
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
    const a = await CdpClient.connect(url);
    const b = await CdpClient.connect(url);
    try {
      const sa = ((await a.send("Target.attachToTarget", { targetId: "T1", flatten: true })) as { sessionId: string }).sessionId;
      const sb = ((await b.send("Target.attachToTarget", { targetId: "T1", flatten: true })) as { sessionId: string }).sessionId;
      expect(sa).not.toBe(sb);
      backend.emit(cdp(1, "Page.frameNavigated", { frame: { id: "F", url: "https://a.test/next" } }));
      const [ea, eb] = await Promise.all([a.waitFor("Page.frameNavigated"), b.waitFor("Page.frameNavigated")]);
      expect(ea.sessionId).toBe(sa);
      expect(eb.sessionId).toBe(sb);
      // A command on a client's own root id reaches the tab's root session.
      await a.send("Page.navigate", { url: "https://a.test/x" }, sa);
      expect(sentOf("Page.navigate")).toEqual([{ tabId: 1, sessionId: undefined, method: "Page.navigate", params: { url: "https://a.test/x" } }]);
    } finally {
      a.close(); b.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it("an answer to a session command carries its sessionId; the browser-target session routes to browser-level emulation", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const nav = await a.call("Page.navigate", { url: "https://a.test/" }, root);
    expect(nav.sessionId).toBe(root);
    const bt = (await a.ok("Target.attachToBrowserTarget")).sessionId as string;
    expect(bt).toBe(`browser-${a.conn.id}`);
    const r = await a.call("Target.getTargets", {}, bt);
    expect(r.sessionId).toBe(bt);
    expect((r.result as { targetInfos: { targetId: string }[] }).targetInfos.map((t) => t.targetId)).toEqual(["T1", "T2"]);
    expect(sentOf("Target.getTargets")).toEqual([]);
    // Another client's browser-target session is not this client's.
    const b = new TestClient(scope);
    expect((await b.call("Target.getTargets", {}, bt)).error).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
  });

  it("events of a user's tab, or of an owned tab no client attached, reach no client; hooks hear each owned event once", async () => {
    const a = new TestClient(scope);
    const b = new TestClient(scope);
    await a.attach(1);
    await b.attach(1);
    const before = [a.events.length, b.events.length];
    backend.emit(cdp(3, "Page.frameNavigated", { frame: { url: "https://user.test/private" } }));
    backend.emit(cdp(2, "Page.frameNavigated", { frame: { url: "https://b.test/" } }));
    expect([a.events.length, b.events.length]).toEqual(before);
    expect(hookEvents.flatMap((e) => (e.kind === "cdp" ? [e.tabId] : []))).toEqual([2]);
    backend.emit(cdp(1, "Page.loadEventFired", { timestamp: 1 }));
    expect(hookEvents.filter((e) => e.kind === "cdp")).toHaveLength(2);
    expect(a.events.at(-1)?.method).toBe("Page.loadEventFired");
    expect(b.events.at(-1)?.method).toBe("Page.loadEventFired");
  });

  it("a closed tab detaches the clients' root sessions and is destroyed for a discovering client", async () => {
    const a = new TestClient(scope);
    await a.ok("Target.setDiscoverTargets", { discover: true });
    const root = await a.attach(1);
    ownedTabs = ownedTabs.filter((t) => t.tabId !== 1);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(1) });
    const tail = a.events.slice(-2);
    expect(tail).toEqual([
      { method: "Target.detachedFromTarget", params: { sessionId: root, targetId: "T1" } },
      { method: "Target.targetDestroyed", params: { targetId: "T1" } },
    ]);
    const r = await a.call("Page.navigate", { url: "https://a.test/" }, root);
    expect(r.error?.code).toBe(-32001);
  });
});

describe("relay: kept arming", () => {
  it("Page.disable is answered {} and not sent; setAutoAttach off likewise", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    expect((await a.call("Page.disable", {}, root)).result).toEqual({});
    expect((await a.call("Page.disable", {}, "CHILD1")).result).toEqual({});
    expect((await a.call("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false }, root)).result).toEqual({});
    expect((await a.call("Target.setAutoAttach", { autoAttach: false }, "CHILD1")).result).toEqual({});
    expect(sentOf("Page.disable")).toEqual([]);
    expect(sentOf("Target.setAutoAttach")).toEqual([]);
    // Turning it on goes through, always waiting for the debugger.
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, root);
    expect(sentOf("Target.setAutoAttach")).toEqual([
      { tabId: 1, sessionId: undefined, method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } },
    ]);
    // A child's auto-attach is forced the same way and goes to the child's session.
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, "CHILD1");
    expect(sentOf("Target.setAutoAttach").at(-1)).toEqual(
      { tabId: 1, sessionId: "CHILD1", method: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } });
  });

  it("a client that turned auto-attach off still hears new children and can use them (the gate keeps it on)", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    await a.ok("Target.setAutoAttach", { autoAttach: false }, root);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD9")));
    expect(a.events.at(-1)).toMatchObject({ method: "Target.attachedToTarget", sessionId: root, params: { sessionId: "CHILD9" } });
    await a.ok("Runtime.evaluate", { expression: "1" }, "CHILD9");
    expect(sentOf("Runtime.evaluate")).toEqual([{ tabId: 1, sessionId: "CHILD9", method: "Runtime.evaluate", params: { expression: "1" } }]);
  });

  it("a tab session's auto-attach without flatten is refused, as at the browser level, and not sent", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const r = await a.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: false }, root);
    expect(r.error).toEqual({ code: -32602, message: "Only flatten sessions are supported" });
    expect(sentOf("Target.setAutoAttach")).toEqual([]);
  });
});

describe("relay: replay for a second client", () => {
  it("a second client's Runtime.enable gets the contexts the first one saw", async () => {
    let enabled = false;
    backend.answer("Runtime.enable", (tabId) => {
      // Chrome reports the contexts to the first Runtime.enable of the shared session only, before its answer.
      if (!enabled) { enabled = true; backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) })); backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(2) })); }
      return {};
    });
    const a = new TestClient(scope);
    const ra = await a.attach(1);
    await a.ok("Runtime.enable", {}, ra);
    expect(a.events.filter((e) => e.method === "Runtime.executionContextCreated").map((e) => (e.params!.context as { id: number }).id)).toEqual([1, 2]);
    backend.emit(cdp(1, "Runtime.executionContextDestroyed", { executionContextId: 2, executionContextUniqueId: "u2" }));
    backend.emit(cdp(1, "Runtime.executionContextCreated", { context: ctx(3) }));

    const b = new TestClient(scope);
    const rb = await b.attach(1);
    const start = b.ws.sent.length;
    await b.ok("Runtime.enable", {}, rb);
    const after = b.ws.sent.slice(start);
    // The replayed contexts come before the answer, as Chrome's own do, and under b's own root id.
    expect(after.map((m) => m.method ?? "answer")).toEqual(["Runtime.executionContextCreated", "Runtime.executionContextCreated", "answer"]);
    expect(after.slice(0, 2).map((m) => [(m.params!.context as { id: number }).id, m.sessionId])).toEqual([[1, rb], [3, rb]]);
    expect(sentOf("Runtime.enable")).toHaveLength(2);
    // The first client heard context 3 live: nothing is replayed to it.
    const n = a.events.length;
    await a.ok("Runtime.enable", {}, ra);
    expect(a.events.length).toBe(n);
  });

  it("a second client's auto-attach gets the existing OOPIF child", async () => {
    const a = new TestClient(scope);
    const ra = await a.attach(1);
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, ra);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    expect(a.events.at(-1)).toMatchObject({ method: "Target.attachedToTarget", sessionId: ra, params: { sessionId: "CHILD1" } });

    const b = new TestClient(scope);
    const rb = await b.attach(1);
    // Until b is told of the child, the child's events are not b's.
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log", args: [] }, "CHILD1"));
    expect(a.events.at(-1)).toMatchObject({ method: "Runtime.consoleAPICalled", sessionId: "CHILD1" });
    expect(b.events.filter((e) => e.sessionId === "CHILD1")).toEqual([]);
    const start = b.ws.sent.length;
    await b.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, rb);
    const after = b.ws.sent.slice(start);
    expect(after.map((m) => m.method ?? "answer")).toEqual(["Target.attachedToTarget", "answer"]);
    // The child already runs (the extension resumed it): b is not told to resume it.
    expect(after[0]).toMatchObject({ sessionId: rb, params: { sessionId: "CHILD1", targetInfo: { targetId: "F-CHILD1", type: "iframe" }, waitingForDebugger: false } });
    // Events of the child now reach both, under the child's own id.
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log", args: [] }, "CHILD1"));
    expect(a.events.at(-1)).toMatchObject({ method: "Runtime.consoleAPICalled", sessionId: "CHILD1" });
    expect(b.events.at(-1)).toMatchObject({ method: "Runtime.consoleAPICalled", sessionId: "CHILD1" });
    // a knew the child: its next auto-attach replays nothing.
    const n = a.events.length;
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, ra);
    expect(a.events.length).toBe(n);
  });

  it("announceChildren tells a client again of the tab's children, parents first under their own parent, as running ones", async () => {
    const a = new TestClient(scope);
    const ra = await a.attach(1);
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, ra);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("GRAND1"), "CHILD1"));
    // An engine that was not listening yet lost these (agent-browser turns auto-attach on before it listens).
    const start = a.ws.sent.length;
    expect(a.conn.announceChildren(1)).toBe(2);
    const again = a.ws.sent.slice(start);
    expect(again).toEqual([
      expect.objectContaining({ method: "Target.attachedToTarget", sessionId: ra, params: expect.objectContaining({ sessionId: "CHILD1", waitingForDebugger: false, targetInfo: expect.objectContaining({ targetId: "F-CHILD1" }) }) }),
      expect.objectContaining({ method: "Target.attachedToTarget", sessionId: "CHILD1", params: expect.objectContaining({ sessionId: "GRAND1", waitingForDebugger: false }) }),
    ]);
    // Nothing goes to Chrome, and a client without the tab's root hears nothing.
    expect(sentOf("Target.attachedToTarget")).toEqual([]);
    const b = new TestClient(scope);
    expect(b.conn.announceChildren(1)).toBe(0);
    expect(b.ws.sent).toEqual([]);
  });

  it("announceChildren makes the children known to a client that had not heard of them: their events reach it", async () => {
    const a = new TestClient(scope);
    const ra = await a.attach(1);
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, ra);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    const b = new TestClient(scope);
    const rb = await b.attach(1);
    expect(b.conn.announceChildren(1)).toBe(1);
    expect(b.ws.sent.at(-1)).toMatchObject({ method: "Target.attachedToTarget", sessionId: rb, params: { sessionId: "CHILD1" } });
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log", args: [] }, "CHILD1"));
    expect(b.events.at(-1)).toMatchObject({ method: "Runtime.consoleAPICalled", sessionId: "CHILD1" });
  });
});

describe("relay: child sessions and ownership", () => {
  it("a child session command goes to the backend with that sessionId", async () => {
    const a = new TestClient(scope);
    await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    await a.ok("Runtime.evaluate", { expression: "1" }, "CHILD1");
    expect(sentOf("Runtime.evaluate")).toEqual([{ tabId: 1, sessionId: "CHILD1", method: "Runtime.evaluate", params: { expression: "1" } }]);
  });

  it("another client's root id, a child of a tab the client did not attach and an unknown id are refused before the backend", async () => {
    const a = new TestClient(scope);
    const b = new TestClient(scope);
    const ra = await a.attach(1);
    await a.attach(2);
    backend.emit(cdp(2, "Target.attachedToTarget", childAttached("CHILD2")));
    await b.attach(1);
    const sent = backend.sent.length;
    for (const sid of [ra, "CHILD2", "NOPE"]) {
      const r = await b.call("Page.handleJavaScriptDialog", { accept: true }, sid);
      expect(r.error).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    }
    expect(backend.sent.length).toBe(sent);
  });

  it("a child the client was not told of is refused until it is (route follows the event filter)", async () => {
    const a = new TestClient(scope);
    await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    const b = new TestClient(scope);
    const rb = await b.attach(1);
    const r = await b.call("Runtime.evaluate", { expression: "1" }, "CHILD1");
    expect(r.error).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(sentOf("Runtime.evaluate")).toEqual([]);
    await b.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, rb);
    await b.ok("Runtime.evaluate", { expression: "1" }, "CHILD1");
    expect(sentOf("Runtime.evaluate")).toHaveLength(1);
  });

  it("Target.detachFromTarget on a tab session detaches the child for that client only and is not sent", async () => {
    const a = new TestClient(scope);
    const b = new TestClient(scope);
    const ra = await a.attach(1);
    const rb = await b.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD2")));
    // A grandchild under CHILD1 goes with it.
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("GRAND1"), "CHILD1"));
    const nb = b.events.length;
    const r = await a.call("Target.detachFromTarget", { sessionId: "CHILD1" }, ra);
    expect(r.result).toEqual({});
    expect(a.events.slice(-2)).toEqual([
      { method: "Target.detachedFromTarget", params: { sessionId: "GRAND1", targetId: "F-GRAND1" }, sessionId: "CHILD1" },
      { method: "Target.detachedFromTarget", params: { sessionId: "CHILD1", targetId: "F-CHILD1" }, sessionId: ra },
    ]);
    // By targetId too.
    expect((await a.call("Target.detachFromTarget", { targetId: "F-CHILD2" }, ra)).result).toEqual({});
    expect(a.events.at(-1)).toEqual({ method: "Target.detachedFromTarget", params: { sessionId: "CHILD2", targetId: "F-CHILD2" }, sessionId: ra });
    expect(sentOf("Target.detachFromTarget")).toEqual([]);
    expect(b.events.length).toBe(nb);
    // The child is gone for a only: its events reach b, and a's commands on it are refused.
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log", args: [] }, "CHILD1"));
    expect(b.events.at(-1)).toMatchObject({ method: "Runtime.consoleAPICalled", sessionId: "CHILD1" });
    expect(a.events.at(-1)?.method).toBe("Target.detachedFromTarget");
    for (const sid of ["CHILD1", "GRAND1"]) expect((await a.call("Runtime.evaluate", { expression: "1" }, sid)).error?.code).toBe(-32001);
    await b.ok("Runtime.evaluate", { expression: "1" }, "CHILD1");
    // When Chrome itself detaches the child later, b hears it; a, which let go of it, does not hear it again.
    const na = a.events.length;
    backend.emit(cdp(1, "Target.detachedFromTarget", { sessionId: "CHILD1", targetId: "F-CHILD1" }));
    expect(b.events.at(-1)).toEqual({ method: "Target.detachedFromTarget", params: { sessionId: "CHILD1", targetId: "F-CHILD1" }, sessionId: rb });
    expect(a.events.length).toBe(na);
    // One a does not know (any more) is "No session with given id"; b's root session is untouched.
    expect((await a.call("Target.detachFromTarget", { sessionId: "CHILD1" }, ra)).error).toEqual({ code: -32001, message: "No session with given id" });
    expect((await b.call("Target.detachFromTarget", { sessionId: rb }, rb)).error).toEqual({ code: -32001, message: "No session with given id" });
  });

  it("a child that detached is refused like an unknown id", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    backend.emit(cdp(1, "Target.detachedFromTarget", { sessionId: "CHILD1", targetId: "F-CHILD1" }));
    expect(a.events.at(-1)).toMatchObject({ method: "Target.detachedFromTarget", sessionId: root, params: { sessionId: "CHILD1" } });
    const r = await a.call("Runtime.evaluate", { expression: "1" }, "CHILD1");
    expect(r.error).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(sentOf("Runtime.evaluate")).toEqual([]);
    // A later client's auto-attach does not bring it back.
    const b = new TestClient(scope);
    const rb = await b.attach(1);
    const start = b.ws.sent.length;
    await b.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, rb);
    expect(b.ws.sent.slice(start).map((m) => m.method ?? "answer")).toEqual(["answer"]);
  });

  it("a tab that left the session (released or taken) hears nothing more and takes no command, though the client kept its root", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    ownedTabs = ownedTabs.filter((t) => t.tabId !== 1);
    const n = a.events.length;
    backend.emit(cdp(1, "Page.frameNavigated", { frame: { url: "https://user.test/after" } }));
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log", args: [] }, "CHILD1"));
    expect(a.events.length).toBe(n);
    expect(hookEvents.filter((e) => e.kind === "cdp" && e.method !== "Target.attachedToTarget")).toEqual([]);
    for (const sid of [root, "CHILD1"]) {
      expect((await a.call("Runtime.evaluate", { expression: "1" }, sid)).error).toMatchObject({ code: -32001, data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    }
    expect(sentOf("Runtime.evaluate")).toEqual([]);
  });
});

describe("relay: DOM depth", () => {
  /** A chain of single-child elements `levels` deep below the root; the last one has `leafCount` children not sent. */
  const chain = (levels: number, leafCount: number): Record<string, unknown> => {
    let node: Record<string, unknown> = { nodeId: levels + 1, nodeName: "DIV", childNodeCount: leafCount };
    for (let i = levels; i >= 1; i--) node = { nodeId: i, nodeName: "DIV", childNodeCount: 1, children: [node] };
    return { nodeId: 0, nodeName: "#document", childNodeCount: 1, children: [node] };
  };

  it("DOM.getDocument depth -1 is sent with depth 90; an answer cut at 90 gives the CBOR error; one that is not cut passes through", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.answer("DOM.getDocument", () => ({ root: chain(DOM_DEPTH_MAX - 1, 3) }));
    const cut = await a.call("DOM.getDocument", { depth: -1, pierce: true }, root);
    expect(sentOf("DOM.getDocument").at(-1)?.params).toEqual({ depth: DOM_DEPTH_MAX, pierce: true });
    expect(cut.error).toEqual({ code: -32000, message: CBOR_STACK_ERROR });
    backend.answer("DOM.getDocument", () => ({ root: chain(DOM_DEPTH_MAX - 1, 0) }));
    const whole = await a.call("DOM.getDocument", { depth: -1 }, root);
    expect(whole.result).toEqual({ root: chain(DOM_DEPTH_MAX - 1, 0) });
    // A depth within the limit goes as it is, and its answer is not inspected.
    backend.answer("DOM.getDocument", () => ({ root: chain(2, 5) }));
    expect((await a.call("DOM.getDocument", { depth: 3 }, root)).result).toEqual({ root: chain(2, 5) });
    expect(sentOf("DOM.getDocument").at(-1)?.params).toEqual({ depth: 3 });
    // A client that asked for 90 itself gets what it asked for, cut or not.
    backend.answer("DOM.getDocument", () => ({ root: chain(DOM_DEPTH_MAX - 1, 3) }));
    expect((await a.call("DOM.getDocument", { depth: DOM_DEPTH_MAX }, root)).result).toEqual({ root: chain(DOM_DEPTH_MAX - 1, 3) });
  });

  it("describeNode and requestChildNodes over 90 are sent with 90", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.answer("DOM.describeNode", () => ({ node: chain(DOM_DEPTH_MAX - 1, 2) }));
    expect((await a.call("DOM.describeNode", { nodeId: 5, depth: 200 }, root)).error?.message).toBe(CBOR_STACK_ERROR);
    expect(sentOf("DOM.describeNode")[0]?.params).toEqual({ nodeId: 5, depth: DOM_DEPTH_MAX });
    expect((await a.call("DOM.requestChildNodes", { nodeId: 5, depth: -1 }, root)).result).toEqual({});
    expect(sentOf("DOM.requestChildNodes")[0]?.params).toEqual({ nodeId: 5, depth: DOM_DEPTH_MAX });
  });

  it("DOM.requestChildNodes over 90: a DOM.setChildNodes cut at 90 before the answer gives the CBOR error", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    // A node of setChildNodes sits one level below the requested node: cut at 90 means 89 levels below it.
    let nodes: unknown[] = [];
    backend.answer("DOM.requestChildNodes", (tabId, sessionId) => {
      backend.emit(cdp(tabId, "DOM.setChildNodes", { parentId: 5, nodes }, sessionId));
      return {};
    });
    nodes = [{ nodeId: 6, childNodeCount: 0 }, chain(DOM_DEPTH_MAX - 2, 3)];
    const cut = await a.call("DOM.requestChildNodes", { nodeId: 5, depth: -1 }, root);
    expect(cut.error).toEqual({ code: -32000, message: CBOR_STACK_ERROR });
    // The nodes still reached the client, as Chrome sent them.
    expect(a.events.at(-1)).toMatchObject({ method: "DOM.setChildNodes", sessionId: root });
    nodes = [chain(DOM_DEPTH_MAX - 2, 0)];
    expect((await a.call("DOM.requestChildNodes", { nodeId: 5, depth: 500 }, root)).result).toEqual({});
    // On a child session, its own events count.
    nodes = [chain(DOM_DEPTH_MAX - 2, 3)];
    expect((await a.call("DOM.requestChildNodes", { nodeId: 5, depth: -1 }, "CHILD1")).error?.message).toBe(CBOR_STACK_ERROR);
    // Another session's cut events do not count for this one.
    backend.answer("DOM.requestChildNodes", (tabId) => {
      backend.emit(cdp(tabId, "DOM.setChildNodes", { parentId: 5, nodes: [chain(DOM_DEPTH_MAX - 2, 3)] }, "CHILD1"));
      return {};
    });
    expect((await a.call("DOM.requestChildNodes", { nodeId: 5, depth: -1 }, root)).result).toEqual({});
    // A depth the client chose within the limit is not inspected.
    expect((await a.call("DOM.requestChildNodes", { nodeId: 5, depth: 3 }, "CHILD1")).result).toEqual({});
  });

  it("clampDepth and truncatedAt", () => {
    expect(clampDepth("DOM.getDocument", { depth: -1 })).toEqual({ params: { depth: 90 }, clamped: true });
    expect(clampDepth("DOM.getDocument", { depth: 91 })).toEqual({ params: { depth: 90 }, clamped: true });
    expect(clampDepth("DOM.getDocument", { depth: 90 })).toEqual({ params: { depth: 90 }, clamped: false });
    expect(clampDepth("DOM.getDocument", {})).toEqual({ params: {}, clamped: false });
    expect(clampDepth("Runtime.evaluate", { depth: -1 })).toEqual({ params: { depth: -1 }, clamped: false });
    expect(truncatedAt(chain(1, 4), 2)).toBe(true);
    expect(truncatedAt(chain(1, 0), 2)).toBe(false);
    expect(truncatedAt(chain(1, 4), 3)).toBe(false);
    // Chrome sends a container's only text child even where children were not asked for.
    expect(truncatedAt({ childNodeCount: 1, children: [{ nodeType: 3, childNodeCount: 0 }] }, 0)).toBe(false);
    // A pierced frame document and a shadow root sit at their host's depth.
    expect(truncatedAt({ childNodeCount: 0, contentDocument: { childNodeCount: 1 } }, 0)).toBe(true);
    expect(truncatedAt({ childNodeCount: 1, children: [{ childNodeCount: 0, shadowRoots: [{ childNodeCount: 2 }] }] }, 1)).toBe(true);
    expect(truncatedAt(undefined, 0)).toBe(false);
  });
});

describe("relay: backpressure", () => {
  it("a client that stops reading is closed at 64 MB, and another client on the same tab keeps getting events", async () => {
    const slow = new TestClient(scope);
    const fast = new TestClient(scope);
    await slow.attach(1);
    await fast.attach(1);
    slow.ws.reading = false;
    const big = "x".repeat(1024 * 1024);
    const events = Math.ceil(CLIENT_BUFFER_MAX / big.length) + 3;
    const fastBefore = fast.events.length;
    for (let i = 0; i < events; i++) backend.emit(cdp(1, "Page.screencastFrame", { data: big, sessionId: i }));
    expect(slow.ws.closed).toEqual({ code: 1013, reason: "client too slow" });
    expect(slow.ws.bufferedAmount).toBeGreaterThan(CLIENT_BUFFER_MAX);
    // Closed at the first message past the limit: nothing more was written to it.
    expect(slow.ws.bufferedAmount).toBeLessThan(CLIENT_BUFFER_MAX + 2 * big.length);
    const slowCount = slow.ws.count;
    backend.emit(cdp(1, "Page.loadEventFired", { timestamp: 2 }));
    expect(slow.ws.count).toBe(slowCount);
    expect(fast.events.length - fastBefore).toBe(events + 1);
    expect(relayOf(scope).clients()).toEqual([fast.conn]);
  });

  it("a slow client is terminated 1 s after its close, so its buffer is freed", async () => {
    const slow = new TestClient(scope);
    await slow.attach(1);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    slow.ws.reading = false;
    const big = "x".repeat(1024 * 1024);
    for (let i = 0; i < 70; i++) backend.emit(cdp(1, "Page.screencastFrame", { data: big, sessionId: i }));
    expect(slow.ws.closed).toEqual({ code: 1013, reason: "client too slow" });
    vi.advanceTimersByTime(999);
    expect(slow.ws.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(slow.ws.terminated).toBe(true);
  });

  it("one answer larger than 64 MB to a client that reads keeps the client", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    a.ws.drainLater = true;
    const value = "z".repeat(100 * 1024 * 1024);
    backend.answer("Runtime.evaluate", () => ({ result: { type: "string", value } }));
    const r = await a.call("Runtime.evaluate", { expression: "big" }, root);
    expect((r.result as { result: { value: string } }).result.value.length).toBe(value.length);
    expect(a.ws.closed).toBeUndefined();
    backend.answer("Runtime.evaluate", () => ({}));
    expect((await a.call("Runtime.evaluate", { expression: "1" }, root)).result).toEqual({});
  });
});

describe("relay: failures and limits", () => {
  it("a SonbalError is a CDP error with its cause; another error is Internal error with no text; the connection stays", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.answer("Page.navigate", () => { throw new SonbalError("paused_by_user", "the user paused this session"); });
    expect((await a.call("Page.navigate", { url: "https://a.test/" }, root)).error)
      .toEqual({ code: -32000, message: "the user paused this session", data: "paused_by_user", sonbal: { cause: "paused_by_user" } });
    backend.answer("Page.reload", () => { throw new TypeError("private detail"); });
    expect((await a.call("Page.reload", {}, root)).error).toEqual({ code: -32603, message: "Internal error" });
    expect((await a.call("Runtime.evaluate", { expression: "1" }, root)).result).toEqual({});
    expect(a.ws.closed).toBeUndefined();
  });

  it("a refusal's cause is a string in data (CDP's type, so a strict client can read it) and structured in sonbal (Task 17)", () => {
    expect(errorOf(new SonbalError("blocked_by_policy", "refused"))).toEqual({ code: -32000, message: "refused", data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    expect(errorOf(new CdpError(-32001, "Session with given id not found", { cause: "tab_not_owned" }))).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(errorOf(new CdpError(-32602, "bad params"))).toEqual({ code: -32602, message: "bad params" });
  });

  it("a command over 4 MiB is refused and not forwarded", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const r = await a.call("Input.insertText", { text: "y".repeat(4 * 1024 * 1024) }, root);
    expect(r.error).toEqual({ code: -32000, message: "the command is too large (over 4 MiB)" });
    expect(sentOf("Input.insertText")).toEqual([]);
    expect((await a.call("Input.insertText", { text: "small" }, root)).result).toEqual({});
  });

  it("a command of exactly 4 MiB is forwarded; one byte more is refused", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const frame = (id: number, n: number): string => JSON.stringify({ id, method: "Input.insertText", params: { text: "y".repeat(n) }, sessionId: root });
    const fill = COMMAND_MAX_BYTES - Buffer.byteLength(frame(100, 0));
    expect(Buffer.byteLength(frame(100, fill))).toBe(4 * 1024 * 1024);
    expect((await a.raw(frame(100, fill), 100)).result).toEqual({});
    expect((await a.raw(frame(101, fill + 1), 101)).error).toEqual({ code: -32000, message: "the command is too large (over 4 MiB)" });
    expect(sentOf("Input.insertText")).toHaveLength(1);
  });

  it("a hook's SonbalError is a CDP error with its cause; a backend that throws at once, or an answer that cannot be sent, is Internal error", async () => {
    pipeline.add("guards", ({ method: m }) => { if (m === "Page.reload") throw new SonbalError("interstitial", "the tab shows a warning page"); });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    expect((await a.call("Page.reload", {}, root)).error).toEqual({ code: -32000, message: "the tab shows a warning page", data: "interstitial", sonbal: { cause: "interstitial" } });
    expect(sentOf("Page.reload")).toEqual([]);
    const send = backend.send.bind(backend);
    vi.spyOn(backend, "send").mockImplementation((tabId, sessionId, method, params) => {
      if (method === "Page.stopLoading") throw new Error("thrown before any promise");
      return send(tabId, sessionId, method, params);
    });
    expect((await a.call("Page.stopLoading", {}, root)).error).toEqual({ code: -32603, message: "Internal error" });
    backend.answer("Runtime.evaluate", () => ({ result: { value: 1n } }));
    const r = await a.call("Runtime.evaluate", { expression: "1n" }, root);
    expect(r).toEqual({ id: r.id, error: { code: -32603, message: "Internal error" }, sessionId: root });
    expect((await a.call("Page.navigate", { url: "https://a.test/" }, root)).result).toEqual({});
    expect(a.ws.closed).toBeUndefined();
  });

  it("a session hook that fails on an event does not keep the event from the clients", async () => {
    scope.onEvent = () => { throw new Error("hook failed"); };
    const a = new TestClient(scope);
    await a.attach(1);
    backend.emit(cdp(1, "Page.loadEventFired", { timestamp: 3 }));
    expect(a.events.at(-1)?.method).toBe("Page.loadEventFired");
  });

  it("a frame that is not JSON, or has no id, is answered with an error and the connection stays", async () => {
    const a = new TestClient(scope);
    a.ws.emit("message", Buffer.from("{not json"), false);
    expect(a.ws.sent.at(-1)).toEqual({ error: { code: -32700, message: "Message must be a valid JSON" } });
    for (const bad of [{ method: "Target.getTargets" }, { id: "1", method: "Target.getTargets" }, { id: 1.5, method: "Target.getTargets" }, [1], null]) {
      const n = a.ws.sent.length;
      a.ws.emit("message", Buffer.from(JSON.stringify(bad)), false);
      // Only the refusal comes back, now and later: the command is not run.
      await new Promise<void>((r) => setImmediate(r));
      expect(a.ws.sent.slice(n)).toEqual([{ error: { code: -32600, message: "Invalid Request" } }]);
    }
    expect((await a.ok("Target.getTargets")).targetInfos).toHaveLength(2);
  });

  it("a non-string sessionId or method is Invalid Request; nothing in a frame throws out of the listener", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const frames: [number, Record<string, unknown>][] = [
      [50, { id: 50, method: "Runtime.evaluate", params: {}, sessionId: { toString: 1, valueOf: 1 } }],
      [51, { id: 51, method: "Runtime.evaluate", params: {}, sessionId: 7 }],
      [52, { id: 52, method: { toString: 1 }, params: {}, sessionId: root }],
      [53, { id: 53, method: 5 }],
    ];
    for (const [id, f] of frames) {
      let answer!: Promise<Msg>;
      expect(() => { answer = a.raw(JSON.stringify(f), id); }).not.toThrow();
      expect(await answer).toEqual({ id, error: { code: -32600, message: "Invalid Request" } });
    }
    expect(backend.sent).toEqual([]);
    expect((await a.call("Runtime.evaluate", { expression: "1" }, root)).result).toEqual({});
  });

  it("over a real WebSocket, a hostile sessionId leaves no uncaught error and the connection usable", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown): void => { uncaught.push(e); };
    process.on("uncaughtException", onUncaught);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    wss.on("connection", (ws) => { new ClientConn(scope, ws); });
    const c = await CdpClient.connect(`ws://127.0.0.1:${(wss.address() as { port: number }).port}`);
    try {
      const answer = new Promise<unknown>((resolve) => c.ws.on("message", (d) => { const m = JSON.parse(String(d)) as { id?: number }; if (m.id === 900) resolve(m); }));
      c.ws.send('{"id":900,"method":"Runtime.evaluate","sessionId":{"toString":1,"valueOf":1}}');
      expect(await answer).toEqual({ id: 900, error: { code: -32600, message: "Invalid Request" } });
      expect(((await c.send("Target.getTargets")) as { targetInfos: unknown[] }).targetInfos).toHaveLength(2);
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      c.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it("an oversized frame is refused before it is parsed, answered under its id and sessionId wherever the client put them", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const parse = vi.spyOn(JSON, "parse");
    const text = "y".repeat(COMMAND_MAX_BYTES);
    // Playwright's order (id first, sessionId last) and Puppeteer's (sessionId before a trailing id).
    const pw = await a.raw(JSON.stringify({ id: 70, method: "Input.insertText", params: { text }, sessionId: root }), 70);
    const pp = await a.raw(JSON.stringify({ method: "Input.insertText", params: { text }, sessionId: root, id: 71 }), 71);
    for (const [m, id] of [[pw, 70], [pp, 71]] as const) {
      expect(m).toEqual({ id, error: { code: -32000, message: "the command is too large (over 4 MiB)" }, sessionId: root });
    }
    expect(parse.mock.calls.some(([s]) => typeof s === "string" && s.length > COMMAND_MAX_BYTES)).toBe(false);
    // Neither found where a client puts them: the error has no id (an id nested in params is not taken for it).
    a.ws.emit("message", Buffer.from(JSON.stringify({ method: "X", params: { text, inner: { id: 9 } } })), false);
    expect(a.ws.sent.at(-1)).toEqual({ error: { code: -32000, message: "the command is too large (over 4 MiB)" } });
    expect(sentOf("Input.insertText")).toEqual([]);
  });
});

describe("relay: hook order (F29)", () => {
  it("stages run in their fixed order; a command refused by a stage reaches no later stage and no backend", async () => {
    const order: string[] = [];
    pipeline.add("steps", ({ method: m }) => { order.push(`steps:${m}`); });
    pipeline.add("dialogs", ({ method: m }) => { order.push(`dialogs:${m}`); });
    pipeline.add("guards", ({ method: m }) => {
      order.push(`guards:${m}`);
      if (m === "Input.dispatchMouseEvent") throw new CdpError(-32000, "the tab shows a warning page", { cause: "interstitial" });
    });
    pipeline.add("ownership", ({ method: m }) => { order.push(`ownership:${m}`); });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    await a.ok("Page.navigate", { url: "https://a.test/" }, root);
    expect(order).toEqual(["ownership:Page.navigate", "guards:Page.navigate", "dialogs:Page.navigate", "steps:Page.navigate"]);
    order.length = 0;
    const r = await a.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, root);
    expect(r.error).toEqual({ code: -32000, message: "the tab shows a warning page", data: "interstitial", sonbal: { cause: "interstitial" } });
    expect(order).toEqual(["ownership:Input.dispatchMouseEvent", "guards:Input.dispatchMouseEvent"]);
    expect(sentOf("Input.dispatchMouseEvent")).toEqual([]);
    // A session the client does not hold is refused before every hook.
    order.length = 0;
    await a.call("Page.navigate", { url: "https://a.test/" }, "NOPE");
    expect(order).toEqual([]);
  });

  it("a stage that refuses after waiting stops the later stages too; hooks of one stage run in the order they were added", async () => {
    const order: string[] = [];
    pipeline.add("steps", ({ method: m }) => { order.push(`steps:${m}`); });
    pipeline.add("guards", async ({ method: m }) => { order.push(`guards1:${m}`); });
    const off = pipeline.add("guards", ({ method: m }) => { order.push(`guards2:${m}`); });
    pipeline.add("ownership", async ({ method: m }) => {
      order.push(`ownership:${m}`);
      await Promise.resolve();
      if (m === "Input.dispatchKeyEvent") throw new CdpError(-32000, "a dialog is open in this tab", { cause: "blocked_by_dialog" });
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const r = await a.call("Input.dispatchKeyEvent", { type: "keyDown" }, root);
    expect(r.error).toEqual({ code: -32000, message: "a dialog is open in this tab", data: "blocked_by_dialog", sonbal: { cause: "blocked_by_dialog" } });
    expect(order).toEqual(["ownership:Input.dispatchKeyEvent"]);
    expect(sentOf("Input.dispatchKeyEvent")).toEqual([]);
    order.length = 0;
    await a.ok("Page.navigate", { url: "https://a.test/" }, root);
    expect(order).toEqual(["ownership:Page.navigate", "guards1:Page.navigate", "guards2:Page.navigate", "steps:Page.navigate"]);
    off();
    order.length = 0;
    await a.ok("Page.navigate", { url: "https://a.test/" }, root);
    expect(order).toEqual(["ownership:Page.navigate", "guards1:Page.navigate", "steps:Page.navigate"]);
    expect(SEND_STAGES).toEqual(["ownership", "guards", "dialogs", "steps"]);
  });

  it("a stage hears one context: tab, child, client, method and the params as sent", async () => {
    const seen: SendContext[] = [];
    pipeline.add("steps", (c) => { seen.push(c); });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    await a.ok("Page.navigate", { url: "https://a.test/" }, root);
    await a.ok("DOM.getDocument", { depth: -1 }, "CHILD1");
    expect(seen).toEqual([
      { tabId: 1, clientId: a.conn.id, method: "Page.navigate", params: { url: "https://a.test/" } },
      { tabId: 1, child: "CHILD1", clientId: a.conn.id, method: "DOM.getDocument", params: { depth: DOM_DEPTH_MAX } },
    ]);
  });

  it("createTarget, closeTarget and activateTarget pass the stages; a refused one does nothing and is not recorded", async () => {
    const steps: SendContext[] = [];
    let refuse = "";
    pipeline.add("guards", (c) => { if (c.method === refuse) throw new SonbalError("paused_by_user", "the user paused this session"); });
    pipeline.add("steps", (c) => { steps.push(c); });
    const a = new TestClient(scope);
    const id = a.conn.id;
    for (const m of ["Target.createTarget", "Target.closeTarget", "Target.activateTarget"]) {
      refuse = m;
      const r = await a.call(m, m === "Target.createTarget" ? { url: "https://c.test/" } : { targetId: "T2" });
      expect(r.error).toEqual({ code: -32000, message: "the user paused this session", data: "paused_by_user", sonbal: { cause: "paused_by_user" } });
    }
    expect(steps).toEqual([]);
    expect(backend.calls.filter((c) => /^(createTab|closeTab)/.test(c))).toEqual([]);
    refuse = "";
    const created = await a.ok("Target.createTarget", { url: "https://c.test/" });
    await a.ok("Target.activateTarget", { targetId: "T2" });
    await a.ok("Target.closeTarget", { targetId: "T2" });
    expect(steps).toEqual([
      { tabId: undefined, clientId: id, method: "Target.createTarget", params: { url: "https://c.test/" } },
      { tabId: 2, clientId: id, method: "Target.activateTarget", params: { targetId: "T2" } },
      { tabId: 2, clientId: id, method: "Target.closeTarget", params: { targetId: "T2" } },
    ]);
    expect(created.targetId).toBe("T100");
    expect(backend.calls.filter((c) => c.startsWith("closeTab"))).toEqual(["closeTab(2)"]);
    // A tab the session does not own is refused before the stages, as any other not-owned target.
    steps.length = 0;
    expect((await a.call("Target.closeTarget", { targetId: "T3" })).error).toMatchObject({ code: -32602, data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(steps).toEqual([]);
    // Other browser-level commands pass no stage.
    await a.ok("Target.getTargets");
    expect(steps).toEqual([]);
  });

  it("a hook that waits keeps the session's commands in their order", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    pipeline.add("guards", ({ method: m, params: p }) => (m === "Page.navigate" && (p as { url?: string }).url === "https://a.test/held" ? held : undefined));
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const first = a.call("Page.navigate", { url: "https://a.test/held" }, root);
    const second = a.call("Runtime.evaluate", { expression: "2" }, root);
    await Promise.resolve();
    expect(sentOf("Runtime.evaluate")).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(backend.sent.slice(-2).map((s) => s.method)).toEqual(["Page.navigate", "Runtime.evaluate"]);
  });

  it("300 commands give exactly 300 backend sends and start no timer (F31)", async () => {
    pipeline.add("steps", () => {});
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const timers = [vi.spyOn(globalThis, "setTimeout"), vi.spyOn(globalThis, "setInterval"), vi.spyOn(globalThis, "setImmediate")];
    const answers = await Promise.all(Array.from({ length: 300 }, (_, i) => a.call("Runtime.evaluate", { expression: String(i) }, root)));
    const started = timers.reduce((n, t) => n + t.mock.calls.length, 0);
    for (const t of timers) t.mockRestore();
    expect(started).toBe(0);
    expect(answers.every((m) => m.error === undefined)).toBe(true);
    expect(sentOf("Runtime.evaluate")).toHaveLength(300);
    expect(sentOf("Runtime.evaluate").map((s) => (s.params as { expression: string }).expression)).toEqual(Array.from({ length: 300 }, (_, i) => String(i)));
  });
});

describe("page-session rules (final review C1, C2): what a tab or child session may send past its own page", () => {
  let refused: Map<string, number>;
  beforeEach(() => {
    refused = new Map();
    scope.refused = refused;
    backend.answer("Network.getAllCookies", () => ({ cookies: [
      { name: "a", domain: "a.test", path: "/" }, { name: "s", domain: ".sub.b.test", path: "/" }, { name: "u", domain: ".user.test", path: "/" },
    ] }));
  });

  /** A client holding tab 1's root and its OOPIF child CHILD1. */
  async function holder(): Promise<{ a: TestClient; root: string }> {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CHILD1")));
    return { a, root };
  }

  it("Network.clearBrowserCookies on a tab or child session deletes only the owned sites' cookies and is never sent", async () => {
    const { a, root } = await holder();
    for (const sid of [root, "CHILD1"]) {
      backend.sent.length = 0;
      expect(await a.ok("Network.clearBrowserCookies", {}, sid)).toEqual({});
      expect(sentOf("Network.clearBrowserCookies")).toEqual([]);
      expect(sentOf("Network.deleteCookies").map((s) => (s.params as { name: string }).name)).toEqual(["a", "s"]);
    }
  });

  it("Storage.clearCookies on a tab session goes to the browser-level emulation: the owned sites' cookies only", async () => {
    const { a, root } = await holder();
    expect(await a.ok("Storage.clearCookies", {}, root)).toEqual({});
    expect(sentOf("Storage.clearCookies")).toEqual([]);
    expect(sentOf("Network.deleteCookies").map((s) => (s.params as { name: string }).name)).toEqual(["a", "s"]);
  });

  it("a storage wipe of another site (clearDataForOrigin, clearDataForStorageKey, IndexedDB, DOMStorage, CacheStorage) is refused, counted, and not sent; an owned site's passes", async () => {
    const { a, root } = await holder();
    const others: [string, Record<string, unknown>][] = [
      ["Storage.clearDataForOrigin", { origin: "https://user.test", storageTypes: "all" }],
      ["Storage.clearDataForStorageKey", { storageKey: "https://user.test/", storageTypes: "all" }],
      ["IndexedDB.deleteDatabase", { securityOrigin: "https://user.test", databaseName: "db" }],
      ["DOMStorage.clear", { storageId: { securityOrigin: "https://user.test", isLocalStorage: true } }],
      ["CacheStorage.deleteCache", { cacheId: "https://user.test/|cache" }],
      ["Storage.clearDataForOrigin", { origin: "*", storageTypes: "all" }],
      ["Storage.clearDataForOrigin", { storageTypes: "all" }],
    ];
    for (const [method, params] of others) {
      for (const sid of [root, "CHILD1"]) {
        const r = await a.call(method, params, sid);
        expect(r.error, method).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
        expect(r.error!.message).toContain(method);
      }
    }
    expect(backend.sent.filter((s) => others.some(([m]) => m === s.method))).toEqual([]);
    expect(refused.get("Storage.clearDataForOrigin")).toBe(6);
    expect(refused.get("CacheStorage.deleteCache")).toBe(2);
    // The session's own sites (a sub-domain of an owned tab's site too) go to the browser as they are.
    await a.ok("Storage.clearDataForOrigin", { origin: "https://a.test", storageTypes: "all" }, root);
    await a.ok("Storage.clearDataForStorageKey", { storageKey: "https://x.b.test/", storageTypes: "all" }, root);
    await a.ok("IndexedDB.deleteDatabase", { storageKey: "https://a.test/", databaseName: "db" }, "CHILD1");
    await a.ok("DOMStorage.clear", { storageId: { storageKey: "https://a.test/", isLocalStorage: true } }, root);
    await a.ok("CacheStorage.deleteCache", { cacheId: "https://a.test/|cache" }, root);
    expect(backend.sent.map((s) => s.method)).toEqual(["Storage.clearDataForOrigin", "Storage.clearDataForStorageKey", "IndexedDB.deleteDatabase", "DOMStorage.clear", "CacheStorage.deleteCache"]);
  });

  it("browser-wide wipes with no site (the HTTP cache, bounce tracking, trust tokens) are refused; storage reads and tracking pass", async () => {
    const { a, root } = await holder();
    for (const m of ["Network.clearBrowserCache", "Storage.runBounceTrackingMitigations", "Storage.clearTrustTokens"]) {
      expect((await a.call(m, {}, root)).error, m).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    }
    await a.ok("Storage.getUsageAndQuota", { origin: "https://user.test" }, root);
    await a.ok("Storage.getStorageKeyForFrame", { frameId: "F" }, root);
    await a.ok("Storage.trackIndexedDBForStorageKey", { storageKey: "https://a.test/" }, root);
    expect(backend.sent.map((s) => s.method)).toEqual(["Storage.getUsageAndQuota", "Storage.getStorageKeyForFrame", "Storage.trackIndexedDBForStorageKey"]);
  });

  it("Target methods that reach other targets or the whole browser are refused on tab and child sessions, counted, and never sent", async () => {
    const { a, root } = await holder();
    const methods: [string, Record<string, unknown>][] = [
      ["Target.getTargets", {}], ["Target.attachToTarget", { targetId: "T3", flatten: true }], ["Target.attachToBrowserTarget", {}],
      ["Target.closeTarget", { targetId: "T3" }], ["Target.createTarget", { url: "about:blank" }], ["Target.activateTarget", { targetId: "T3" }],
      ["Target.exposeDevToolsProtocol", { targetId: "T3" }], ["Target.setDiscoverTargets", { discover: true }], ["Target.sendMessageToTarget", { message: "{}" }],
      ["Target.createBrowserContext", {}], ["Target.disposeBrowserContext", { browserContextId: "x" }], ["Target.autoAttachRelated", { targetId: "T3", waitForDebuggerOnStart: false }],
    ];
    for (const [method, params] of methods) {
      for (const sid of [root, "CHILD1"]) {
        const r = await a.call(method, params, sid);
        expect(r.error, method).toMatchObject({ code: -32000, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
      }
    }
    expect(backend.sent).toEqual([]);
    expect(backend.calls.filter((c) => c.startsWith("closeTab") || c.startsWith("createTab"))).toEqual([]);
    expect(refused.get("Target.getTargets")).toBe(2);
    expect(refused.get("Target.attachToTarget")).toBe(2);
  });

  it("what engines send on page sessions keeps working: setAutoAttach, getTargetInfo of the session's own target, runIfWaitingForDebugger, detaching their own children", async () => {
    const { a, root } = await holder();
    await a.ok("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, root);
    await a.ok("Target.getTargetInfo", {}, root);
    await a.ok("Target.getTargetInfo", { targetId: "T1" }, root);
    await a.ok("Target.getTargetInfo", { targetId: "F-CHILD1" }, "CHILD1");
    await a.ok("Runtime.runIfWaitingForDebugger", {}, "CHILD1");
    expect(sentOf("Target.getTargetInfo").map((s) => s.sessionId)).toEqual([undefined, undefined, "CHILD1"]);
    expect(sentOf("Runtime.runIfWaitingForDebugger")).toHaveLength(1);
    // Another target's info is not this session's to read.
    for (const t of ["T2", "T3"]) expect((await a.call("Target.getTargetInfo", { targetId: t }, root)).error).toMatchObject({ data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    expect(await a.ok("Target.detachFromTarget", { sessionId: "CHILD1" }, root)).toEqual({});
    expect(refused).toEqual(new Map([["Target.getTargetInfo", 2]]));
  });

  it("Browser methods on a page session are the browser level's: Browser.close is a no-op, the window is the tab's own, an unemulated one is not sent", async () => {
    const { a, root } = await holder();
    backend.windows.set(1, { windowId: 1, left: 0, top: 0, width: 800, height: 600, state: "normal", focused: false });
    expect(await a.ok("Browser.close", {}, root)).toEqual({});
    expect(await a.ok("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/x" }, "CHILD1")).toEqual({});
    expect((await a.ok("Browser.getWindowForTarget", {}, root)).windowId).toBe(1);
    expect((await a.call("Browser.setPermission", { permission: { name: "geolocation" }, setting: "granted", origin: "https://user.test" }, root)).error).toMatchObject({ code: -32601 });
    expect(backend.sent).toEqual([]);
  });

  it("refused methods show in the scope's count only by name: at most UNEMULATED_MAX names, the rest under 'other'", async () => {
    const { a, root } = await holder();
    for (let i = 0; i < 205; i++) await a.call(`Target.made${i}`, {}, root);
    expect(refused.size).toBe(201);
    expect(refused.get("other")).toBe(5);
  });
});

describe("relay: answers and events keep the browser's order (Task 27, ruling F9)", () => {
  /** A macrotask: every answer that arrived has been told by then. */
  const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
  /** The order the client heard: "answer <id>" or the event's method. */
  const heard = (c: TestClient, from = 0): string[] => c.ws.sent.slice(from).map((m) => (m.id !== undefined ? `answer ${m.id}` : m.method!));

  it("an event the browser sent after an answer reaches the client after that answer (Playwright drops a pop-up's context it hears before its frame tree)", async () => {
    // The field case: a slow pop-up answered Page.enable and Page.getFrameTree, then reported
    // its main frame's context, all in one read. The answers arrive first; the event comes in the same turn.
    backend.answer("Page.enable", () => ({}));
    backend.answer("Page.getFrameTree", (tabId) => {
      queueMicrotask(() => {
        backend.emit(cdp(tabId, "Page.lifecycleEvent", { frameId: "F", name: "load" }));
        backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) }));
      });
      return { frameTree: { frame: { id: "F", url: "https://a.test/" } } };
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const from = a.ws.sent.length;
    const enable = a.call("Page.enable", {}, root);
    const tree = a.call("Page.getFrameTree", {}, root);
    await Promise.all([enable, tree]);
    await turn();
    // Ids 2 and 3: the attach was 1.
    expect(heard(a, from)).toEqual(["answer 2", "answer 3", "Page.lifecycleEvent", "Runtime.executionContextCreated"]);
  });

  it("an event the browser sent before an answer still reaches the client before it", async () => {
    backend.answer("Runtime.enable", (tabId) => {
      backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) }));
      return {};
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const from = a.ws.sent.length;
    await a.ok("Runtime.enable", {}, root);
    await turn();
    expect(heard(a, from)).toEqual(["Runtime.executionContextCreated", "answer 2"]);
  });

  it("answers and events interleave as they arrived, across a client's sessions and with the second client's replays before its answer", async () => {
    let first = true;
    backend.answer("Runtime.enable", (tabId) => {
      if (first) { first = false; backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) })); }
      queueMicrotask(() => backend.emit(cdp(tabId, "Page.frameStoppedLoading", { frameId: "F" })));
      return {};
    });
    backend.answer("DOM.enable", (tabId) => {
      queueMicrotask(() => backend.emit(cdp(tabId, "Page.lifecycleEvent", { frameId: "F", name: "idle" })));
      return {};
    });
    const a = new TestClient(scope);
    const ra = await a.attach(1);
    await a.ok("Runtime.enable", {}, ra);
    await turn();
    const b = new TestClient(scope);
    const rb1 = await b.attach(1);
    const rb2 = await b.attach(2);
    const from = b.ws.sent.length;
    // Both commands are answered at once; tab 1's event follows its answer, tab 2's follows its own.
    const one = b.call("Runtime.enable", {}, rb1);
    const two = b.call("DOM.enable", {}, rb2);
    await Promise.all([one, two]);
    await turn();
    // b was never told of context 1: the relay replays it before b's Runtime.enable answer, as Chrome tells its own.
    expect(heard(b, from)).toEqual(["Runtime.executionContextCreated", "answer 3", "answer 4", "Page.frameStoppedLoading", "Page.lifecycleEvent"]);
    expect(b.ws.sent.slice(from).filter((m) => m.method !== undefined).map((m) => m.sessionId)).toEqual([rb1, rb1, rb2]);
  });

  it("a client that attaches after the contexts were made: the replayed contexts come after its earlier answers and before its Runtime.enable answer (the field's \"pre\" case)", async () => {
    // The field case: a pop-up opened on a first connection, a second Playwright connects. Chrome answers Page.enable,
    // Page.getFrameTree and Runtime.enable at once (the shared session's Runtime was on), and the relay replays the contexts.
    let first = true;
    backend.answer("Runtime.enable", (tabId) => {
      if (first) { first = false; backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) })); }
      return {};
    });
    const a = new TestClient(scope);
    await a.ok("Runtime.enable", {}, await a.attach(1));
    const b = new TestClient(scope);
    const rb = await b.attach(1);
    const from = b.ws.sent.length;
    await Promise.all([b.call("Page.enable", {}, rb), b.call("Page.getFrameTree", {}, rb), b.call("Runtime.enable", {}, rb)]);
    await turn();
    expect(heard(b, from)).toEqual(["answer 2", "answer 3", "Runtime.executionContextCreated", "answer 4"]);
  });

  it("an answer whose reply waits (a guard's slow onSendError) holds the client's events one turn at most", async () => {
    let release!: () => void;
    scope.onSendError = (_c, e) => new Promise((r) => { release = () => r(e); });
    backend.answer("Page.navigate", (tabId) => {
      queueMicrotask(() => backend.emit(cdp(tabId, "Page.frameStartedLoading", { frameId: "F" })));
      throw new CdpError(-32000, "Cannot attach to this target");
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const from = a.ws.sent.length;
    const nav = a.call("Page.navigate", { url: "https://a.test/x" }, root);
    await turn();
    await turn();
    expect(heard(a, from)).toEqual(["Page.frameStartedLoading"]);
    release();
    expect((await nav).error?.message).toBe("Cannot attach to this target");
    expect(heard(a, from)).toEqual(["Page.frameStartedLoading", "answer 2"]);
  });

  it("a client that closes while an answer waits drops what was held, and nothing more is sent", async () => {
    backend.answer("Page.getFrameTree", (tabId) => {
      queueMicrotask(() => backend.emit(cdp(tabId, "Page.lifecycleEvent", { frameId: "F", name: "load" })));
      return { frameTree: { frame: { id: "F" } } };
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const from = a.ws.sent.length;
    void a.call("Page.getFrameTree", {}, root);
    a.conn.close(1000, "bye");
    await turn();
    expect(heard(a, from)).toEqual([]);
  });
});

describe("relay: a second attachToTarget of a held tab is a separate session (gate fix G1)", () => {
  const attachOn = async (c: TestClient, via?: string): Promise<string> =>
    (await c.ok("Target.attachToTarget", { targetId: "T1", flatten: true }, via)).sessionId as string;

  it("the client gets a new session id, its own attachedToTarget, and its answers under it; the page's session keeps working", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const before = a.events.length;
    const sep = await attachOn(a);
    expect(sep).not.toBe(root);
    expect(a.events.slice(before)).toEqual([
      { method: "Target.attachedToTarget", params: { sessionId: sep, targetInfo: expect.objectContaining({ targetId: "T1", attached: true, browserContextId: expect.any(String) }), waitingForDebugger: false } },
    ]);
    const r = await a.call("Runtime.evaluate", { expression: "1" }, sep);
    expect(r.sessionId).toBe(sep);
    // It goes to the tab's root session in the browser, as the backend holds one session per tab.
    expect(sentOf("Runtime.evaluate")).toEqual([{ tabId: 1, sessionId: undefined, method: "Runtime.evaluate", params: { expression: "1" } }]);
    expect((await a.call("Page.navigate", { url: "https://a.test/n" }, root)).sessionId).toBe(root);
    // Each attach is a session of its own.
    expect(await attachOn(a)).not.toBe(sep);
  });

  it("Playwright's newCDPSession(page): attached and detached on the browser-target session it came on; detach leaves the page's session", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const bt = (await a.ok("Target.attachToBrowserTarget")).sessionId as string;
    const before = a.events.length;
    const sep = await attachOn(a, bt);
    expect(a.events.slice(before).map((m) => [m.method, m.sessionId, m.params?.sessionId])).toEqual([["Target.attachedToTarget", bt, sep]]);
    const mid = a.events.length;
    await a.ok("Target.detachFromTarget", { sessionId: sep }, bt);
    // Playwright reads a root-level detachedFromTarget with the page's targetId as "the page closed": it must come on bt.
    expect(a.events.slice(mid)).toEqual([{ method: "Target.detachedFromTarget", params: { sessionId: sep, targetId: "T1" }, sessionId: bt }]);
    expect(a.conn.roots.get(1)).toBe(root);
    expect((await a.call("Runtime.evaluate", {}, sep)).error?.code).toBe(-32001);
    const ok = await a.call("Runtime.evaluate", { expression: "2" }, root);
    expect(ok.error).toBeUndefined();
    expect(ok.sessionId).toBe(root);
    backend.emit(cdp(1, "Page.loadEventFired", { timestamp: 1 }));
    expect(a.events.at(-1)).toMatchObject({ method: "Page.loadEventFired", sessionId: root });
  });

  it("a separate session hears the tab's events of the domains it enabled only; its disable is its own and never sent", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const sep = await attachOn(a);
    const heardBy = (method: string): (string | undefined)[] => a.events.filter((m) => m.method === method).map((m) => m.sessionId);
    backend.emit(cdp(1, "Network.requestWillBeSent", { requestId: "1" }));
    expect(heardBy("Network.requestWillBeSent")).toEqual([root]);
    await a.ok("Network.enable", {}, sep);
    backend.emit(cdp(1, "Network.requestWillBeSent", { requestId: "2" }));
    expect(heardBy("Network.requestWillBeSent")).toEqual([root, root, sep]);
    await a.ok("Network.disable", {}, sep);
    expect(sentOf("Network.disable")).toEqual([]);
    backend.emit(cdp(1, "Network.requestWillBeSent", { requestId: "3" }));
    expect(heardBy("Network.requestWillBeSent")).toEqual([root, root, sep, root]);
    // A child session's events stay the child's: the separate session does not hear them.
    backend.emit(cdp(1, "Target.attachedToTarget", childAttached("CH1")));
    await a.ok("Runtime.enable", {}, sep);
    backend.emit(cdp(1, "Runtime.consoleAPICalled", { type: "log" }, "CH1"));
    expect(heardBy("Runtime.consoleAPICalled")).toEqual(["CH1"]);
  });

  it("an enable the browser refuses leaves the domain off for the separate session", async () => {
    backend.answer("Animation.enable", () => { throw new CdpError(-32601, "'Animation.enable' wasn't found"); });
    const a = new TestClient(scope);
    await a.attach(1);
    const sep = await attachOn(a);
    expect((await a.call("Animation.enable", {}, sep)).error?.code).toBe(-32601);
    backend.emit(cdp(1, "Animation.animationCreated", { id: "x" }));
    expect(a.events.filter((m) => m.method === "Animation.animationCreated").map((m) => m.sessionId)).toEqual([a.conn.roots.get(1)]);
  });

  it("Runtime.enable on a separate session is told of the tab's existing contexts under its own id, before its answer", async () => {
    let first = true;
    backend.answer("Runtime.enable", (tabId) => {
      if (first) { first = false; backend.emit(cdp(tabId, "Runtime.executionContextCreated", { context: ctx(1) })); }
      return {};
    });
    const a = new TestClient(scope);
    const root = await a.attach(1);
    await a.ok("Runtime.enable", {}, root);
    const sep = await attachOn(a);
    const from = a.ws.sent.length;
    await a.ok("Runtime.enable", {}, sep);
    expect(a.ws.sent.slice(from).map((m) => (m.id !== undefined ? `answer ${m.sessionId}` : `${m.method} ${m.sessionId}`))).toEqual([
      `Runtime.executionContextCreated ${sep}`, `answer ${sep}`,
    ]);
    // A context made later reaches both, once each.
    backend.emit(cdp(1, "Runtime.executionContextCreated", { context: ctx(2) }));
    expect(a.events.filter((m) => m.method === "Runtime.executionContextCreated" && (m.params?.context as { id: number }).id === 2).map((m) => m.sessionId)).toEqual([root, sep]);
  });

  it("the tab closing detaches the separate session on the session it came on, and the root", async () => {
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const bt = (await a.ok("Target.attachToBrowserTarget")).sessionId as string;
    const sep = await attachOn(a, bt);
    const from = a.events.length;
    ownedTabs = ownedTabs.filter((t) => t.tabId !== 1);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(1) });
    expect(a.events.slice(from)).toEqual([
      { method: "Target.detachedFromTarget", params: { sessionId: sep, targetId: "T1" }, sessionId: bt },
      { method: "Target.detachedFromTarget", params: { sessionId: root, targetId: "T1" } },
    ]);
    expect((await a.call("Runtime.evaluate", {}, sep)).error?.code).toBe(-32001);
  });

  it("another client cannot use a client's separate session", async () => {
    const a = new TestClient(scope);
    await a.attach(1);
    const sep = await attachOn(a);
    const b = new TestClient(scope);
    await b.attach(1);
    expect((await b.call("Runtime.evaluate", {}, sep)).error?.code).toBe(-32001);
    expect((await b.call("Target.detachFromTarget", { sessionId: sep })).error?.code).toBe(-32001);
  });

  it("a separate session's Fetch is its own owner: its patterns and paused requests are not the page session's, and go with it", async () => {
    const fetchCalls: string[] = [];
    const held = new Map<string, string>();
    const gone: string[] = [];
    scope.fetchCommand = async (_tabId, owner, method) => { fetchCalls.push(`${method} ${owner}`); return {}; };
    scope.deliverTo = (owner, _tabId, _sid, method, p) => method !== "Fetch.requestPaused" || held.get(p.requestId as string) === owner;
    scope.onClientGone = (id) => { gone.push(id); };
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const sep = await attachOn(a);
    await a.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sep);
    const owner = `${a.conn.id}#${sep}`;
    expect(fetchCalls).toEqual([`Fetch.enable ${owner}`]);
    held.set("R1", owner);
    held.set("R2", a.conn.id);
    backend.emit(cdp(1, "Fetch.requestPaused", { requestId: "R1" }));
    backend.emit(cdp(1, "Fetch.requestPaused", { requestId: "R2" }));
    expect(a.events.filter((m) => m.method === "Fetch.requestPaused").map((m) => [m.params?.requestId, m.sessionId])).toEqual([["R1", sep], ["R2", root]]);
    await a.ok("Fetch.disable", {}, sep);
    expect(fetchCalls).toEqual([`Fetch.enable ${owner}`, `Fetch.disable ${owner}`]);
    await a.ok("Target.detachFromTarget", { sessionId: sep });
    expect(gone).toEqual([owner]);
  });
});

describe("relay: separate sessions go with their root (GF round 1)", () => {
  it("a root detach detaches the tab's separate sessions too, on the session each came on; their Fetch owner goes; a re-attach does not bring them back", async () => {
    const gone: string[] = [];
    scope.fetchCommand = async () => ({});
    scope.onClientGone = (id) => { gone.push(id); };
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const bt = (await a.ok("Target.attachToBrowserTarget")).sessionId as string;
    const sep = (await a.ok("Target.attachToTarget", { targetId: "T1", flatten: true }, bt)).sessionId as string;
    await a.ok("Fetch.enable", {}, sep);
    const from = a.events.length;
    await a.ok("Target.detachFromTarget", { sessionId: root });
    expect(a.events.slice(from)).toEqual([
      { method: "Target.detachedFromTarget", params: { sessionId: sep, targetId: "T1" }, sessionId: bt },
      { method: "Target.detachedFromTarget", params: { sessionId: root, targetId: "T1" } },
    ]);
    expect(gone).toEqual([`${a.conn.id}#${sep}`]);
    expect(a.conn.separate.size).toBe(0);
    // Attached again: only a root, the old separate session is gone for good.
    const again = await a.attach(1);
    expect(again).toBe(root);
    expect((await a.call("Runtime.evaluate", {}, sep)).error?.code).toBe(-32001);
    backend.emit(cdp(1, "Fetch.requestPaused", { requestId: "R1" }));
    expect(a.events.filter((m) => m.method === "Fetch.requestPaused").map((m) => m.sessionId)).toEqual([again]);
  });

  it("a client that disconnects with a separate session holding Fetch patterns: that owner goes too", async () => {
    const gone: string[] = [];
    scope.fetchCommand = async () => ({});
    scope.onClientGone = (id) => { gone.push(id); };
    const a = new TestClient(scope);
    await a.attach(1);
    const sep = (await a.ok("Target.attachToTarget", { targetId: "T1", flatten: true })).sessionId as string;
    await a.ok("Fetch.enable", {}, sep);
    a.ws.emit("close");
    expect(gone).toEqual([`${a.conn.id}#${sep}`, a.conn.id]);
  });
});

describe("relay: the one-turn release of held messages (Task 27 review minor)", () => {
  it("an answer that arrived but whose reply never comes holds the client's later messages one turn, not for ever", async () => {
    // A backend that reads the answer (onAnswer) and then never settles: the slot it took must not stall the client.
    const send = backend.send.bind(backend);
    backend.send = ((tabId: number, sessionId: string | undefined, method: string, params?: object, o?: { onAnswer?: () => void }) => {
      if (method !== "Page.getFrameTree") return send(tabId, sessionId, method, params, o as never);
      o?.onAnswer?.();
      return new Promise(() => {});
    }) as typeof backend.send;
    const a = new TestClient(scope);
    const root = await a.attach(1);
    const from = a.ws.sent.length;
    void a.call("Page.getFrameTree", {}, root);
    await Promise.resolve();
    backend.emit(cdp(1, "Page.lifecycleEvent", { frameId: "F", name: "load" }));
    // Held behind the slot in this turn ...
    expect(a.ws.sent.slice(from).map((m) => m.method)).toEqual([]);
    // ... and let go after it.
    await new Promise((r) => setImmediate(r));
    expect(a.ws.sent.slice(from).map((m) => m.method)).toEqual(["Page.lifecycleEvent"]);
    // Later messages are not held at all any more.
    backend.emit(cdp(1, "Page.loadEventFired", { timestamp: 1 }));
    expect(a.ws.sent.slice(from).map((m) => m.method)).toEqual(["Page.lifecycleEvent", "Page.loadEventFired"]);
  });
});
