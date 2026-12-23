// One Fetch owner per tab (B2 Task 9a, P8): Sonbal's patterns and every client's Fetch.enable on a tab root are merged
// into one pattern list in the browser, and a paused request goes only to the owner whose pattern matched. The browser is
// a FakeBackend; clients are ClientConns on a fake socket (no network).
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { patternMatches, urlPatternMatches, type FetchPattern } from "../../../src/web/control/fetch-mux.js";
import { ClientConn } from "../../../src/web/control/relay.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import type { TabInfo } from "../../../src/web/extension/protocol.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string } };

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Msg[] = [];
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void { const m = JSON.parse(data) as Msg; this.sent.push(m); this.onMessage(m); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

/** A raw CDP client of a session (as Playwright or agent-browser would be on the gate). */
class TestClient {
  readonly ws = new FakeWs();
  readonly conn: ClientConn;
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: ControlSession) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") return;
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    this.conn = new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })), false);
    return p;
  }
  async ok(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const m = await this.call(method, params, sessionId);
    if (m.error) throw new Error(m.error.message);
    return m.result;
  }
  async attach(t: TabInfo): Promise<string> {
    return ((await this.ok("Target.attachToTarget", { targetId: t.targetId, flatten: true })) as { sessionId: string }).sessionId;
  }
  /** The Fetch.requestPaused (or authRequired) events this client heard. */
  paused(method = "Fetch.requestPaused"): string[] {
    return this.ws.sent.filter((m) => m.id === undefined && m.method === method).map((m) => String(m.params?.requestId));
  }
  gone(): void { this.ws.emit("close"); }
}

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let s: ControlSession;
let tab: TabInfo;

/** The Fetch commands that reached the browser for a tab's root, as [method, params]. */
const fetchSent = (tabId = tab.tabId): [string, unknown][] =>
  backend.sent.filter((c) => c.tabId === tabId && c.sessionId === undefined && c.method.startsWith("Fetch.")).map((c) => [c.method, c.params]);
const lastEnable = (tabId = tab.tabId): unknown => fetchSent(tabId).filter(([m]) => m === "Fetch.enable" || m === "Fetch.disable").at(-1);

function paused(requestId: string, o: { url?: string; resourceType?: string; frameId?: string; status?: number; headers?: { name: string; value: string }[] } = {}): void {
  backend.emit({
    kind: "cdp", tabId: tab.tabId, method: "Fetch.requestPaused",
    params: {
      requestId, request: { url: o.url ?? "https://work.example/", method: "GET", headers: {} }, frameId: o.frameId ?? tab.targetId,
      resourceType: o.resourceType ?? "Document",
      ...(o.status !== undefined ? { responseStatusCode: o.status, responseHeaders: o.headers ?? [] } : {}),
    },
  });
}

const DOC_RESPONSE: FetchPattern = { urlPattern: "*", resourceType: "Document", requestStage: "Response" };
const ADMIN: FetchPattern = { urlPattern: "https://admin.test/*", requestStage: "Request" };

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({});
  sessions = new ControlSessions(core, () => backend);
  s = await sessions.open(KEY_A);
  tab = await s.openTab("https://work.example/");
  backend.sent.length = 0;
});
afterEach(async () => {
  await sessions.close();
  await core.close();
});

describe("Fetch patterns", () => {
  it("urlPattern: * is any run, ? one character, a backslash escapes", () => {
    expect(urlPatternMatches("*", "https://a.test/x")).toBe(true);
    expect(urlPatternMatches("https://a.test/*", "https://a.test/x/y?z")).toBe(true);
    expect(urlPatternMatches("https://a.test/*", "https://b.test/x")).toBe(false);
    expect(urlPatternMatches("*.pdf", "https://a.test/f.pdf")).toBe(true);
    expect(urlPatternMatches("*.pdf", "https://a.test/f.pdfx")).toBe(false);
    expect(urlPatternMatches("https://a.test/?", "https://a.test/x")).toBe(true);
    expect(urlPatternMatches("https://a.test/?", "https://a.test/xy")).toBe(false);
    expect(urlPatternMatches("https://a.test/\\*", "https://a.test/*")).toBe(true);
    expect(urlPatternMatches("https://a.test/\\*", "https://a.test/x")).toBe(false);
    expect(urlPatternMatches("https://a.test/(x)+[y]", "https://a.test/(x)+[y]")).toBe(true);
  });

  it("a pattern names its resource type and stage (Request when it names none)", () => {
    const req = { url: "https://a.test/", resourceType: "Document", stage: "Request" as const };
    expect(patternMatches({}, req)).toBe(true);
    expect(patternMatches({ resourceType: "Document" }, req)).toBe(true);
    expect(patternMatches({ resourceType: "Image" }, req)).toBe(false);
    expect(patternMatches({ requestStage: "Response" }, req)).toBe(false);
    expect(patternMatches(DOC_RESPONSE, { ...req, stage: "Response" })).toBe(true);
  });
});

describe("FetchMux: the union in the browser", () => {
  it("Sonbal's pattern turns Fetch on; its removal, with nothing else on, turns it off", async () => {
    const remove = await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    expect(fetchSent()).toEqual([["Fetch.enable", { patterns: [DOC_RESPONSE] }]]);
    await remove();
    expect(fetchSent()).toEqual([["Fetch.enable", { patterns: [DOC_RESPONSE] }], ["Fetch.disable", {}]]);
  });

  it("a client's Fetch.enable is merged with Sonbal's pattern instead of replacing it", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    expect(await c.ok("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] }, root)).toEqual({});
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [DOC_RESPONSE, { urlPattern: "*", requestStage: "Request" }], handleAuthRequests: true }]);
  });

  it("a client's Fetch.disable leaves Sonbal's pattern on", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    await c.ok("Fetch.disable", {}, root);
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [DOC_RESPONSE] }]);
  });

  it("Sonbal's removal after a navigation leaves the client's patterns on (X11)", async () => {
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", {}, root);
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }]);
    const remove = await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    await remove();
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }]);
    expect(fetchSent().some(([m]) => m === "Fetch.disable")).toBe(false);
  });

  it("two Sonbal owners (the PDF stop and a request-stage block) share the tab: removing one keeps the other", async () => {
    const offPdf = await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    await s.fetch.register(tab.tabId, "admin-block", { patterns: [ADMIN], onPaused: () => ({ method: "Fetch.failRequest", params: { errorReason: "BlockedByClient" } }) });
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [DOC_RESPONSE, ADMIN] }]);
    await offPdf();
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [ADMIN] }]);
  });

  it("a client's Fetch.enable on a child session passes through as it is", async () => {
    const c = new TestClient(s);
    const root = await c.attach(tab);
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Target.attachedToTarget", params: { sessionId: "CHILD1", targetInfo: { targetId: "F1", type: "iframe" }, waitingForDebugger: false } });
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, "CHILD1");
    expect(root).not.toBe("CHILD1");
    expect(backend.sent.filter((x) => x.method === "Fetch.enable").map((x) => [x.sessionId, x.params])).toEqual([["CHILD1", { patterns: [{ urlPattern: "*" }] }]]);
  });

  it("a Fetch.enable the browser refuses leaves the client's earlier patterns as they were", async () => {
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "https://a.test/*" }] }, root);
    backend.answer("Fetch.enable", () => { throw new Error("Invalid pattern"); });
    const m = await c.call("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Nope" }] }, root);
    expect(m.error).toBeDefined();
    backend.answer("Fetch.enable", () => ({}));
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [DOC_RESPONSE, { urlPattern: "https://a.test/*", requestStage: "Request" }] }]);
  });
});

describe("the filter's padlock in a tab browser control holds", () => {
  it("only the request that opens it is answered with a refusal, once the tab shows the Filter page", async () => {
    expect(fetchSent()).toEqual([]);
    const page = "https://hub.example.test/filter";
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: tab.targetId, url: page } } });
    await vi.waitFor(() => expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [{ urlPattern: "*/api/filter/unlock*", requestStage: "Request" }] }]));
    paused("U1", { url: "https://hub.example.test/api/filter/unlock", resourceType: "Fetch" });
    await vi.waitFor(() => expect(fetchSent().at(-1)).toMatchObject(["Fetch.fulfillRequest", { requestId: "U1", responseCode: 403 }]));
  });
  it("a tab taken over while it shows the page is guarded as well", async () => {
    const t = await s.openTab("https://hub.example.test/filter");
    await vi.waitFor(() => expect(lastEnable(t.tabId)).toMatchObject(["Fetch.enable", { patterns: [{ urlPattern: "*/api/filter/unlock*" }] }]));
  });
});

describe("FetchMux: who gets a paused request", () => {
  it("Sonbal's own pause reaches no client; the client's request-stage pause reaches only it", async () => {
    await s.fetch.register(tab.tabId, "admin-block", { patterns: [ADMIN], onPaused: () => ({ method: "Fetch.failRequest", params: { errorReason: "BlockedByClient" } }) });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    backend.sent.length = 0;
    paused("r1", { url: "https://admin.test/settings" });
    paused("r2", { url: "https://work.example/app.js", resourceType: "Script" });
    await vi.waitFor(() => expect(fetchSent()).toEqual([["Fetch.failRequest", { requestId: "r1", errorReason: "BlockedByClient" }]]));
    expect(c.paused()).toEqual(["r2"]);
  });

  it("a response Sonbal passes on, with no client's pattern for it, is continued by Sonbal", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    backend.sent.length = 0;
    paused("r1", { status: 200, headers: [{ name: "Content-Type", value: "text/html" }] });
    await vi.waitFor(() => expect(fetchSent()).toEqual([["Fetch.continueRequest", { requestId: "r1" }]]));
    expect(c.paused()).toEqual([]);
  });

  it("a response Sonbal passes on goes to the client whose response-stage pattern matched", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] }, root);
    backend.sent.length = 0;
    paused("r1", { status: 200, headers: [] });
    expect(c.paused()).toEqual(["r1"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchSent()).toEqual([]);
  });

  it("a client that continued with interceptResponse gets that request's response pause", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    paused("r1");
    expect(c.paused()).toEqual(["r1"]);
    await c.ok("Fetch.continueRequest", { requestId: "r1", interceptResponse: true }, root);
    paused("r1", { status: 200, headers: [] });
    expect(c.paused()).toEqual(["r1", "r1"]);
  });

  it("two clients each hear only their own patterns' requests", async () => {
    const a = new TestClient(s);
    const b = new TestClient(s);
    await a.ok("Fetch.enable", { patterns: [{ urlPattern: "*.js" }] }, await a.attach(tab));
    await b.ok("Fetch.enable", { patterns: [{ urlPattern: "*.css" }] }, await b.attach(tab));
    expect(lastEnable()).toEqual(["Fetch.enable", { patterns: [{ urlPattern: "*.js", requestStage: "Request" }, { urlPattern: "*.css", requestStage: "Request" }] }]);
    paused("r1", { url: "https://work.example/a.js", resourceType: "Script" });
    paused("r2", { url: "https://work.example/a.css", resourceType: "Stylesheet" });
    expect(a.paused()).toEqual(["r1"]);
    expect(b.paused()).toEqual(["r2"]);
  });

  it("authRequired goes to the client that asked for auth", async () => {
    const a = new TestClient(s);
    const b = new TestClient(s);
    await a.ok("Fetch.enable", { patterns: [{ urlPattern: "*.js" }] }, await a.attach(tab));
    await b.ok("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] }, await b.attach(tab));
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Fetch.authRequired", params: { requestId: "a1", request: { url: "https://work.example/x.js" }, frameId: tab.targetId, resourceType: "Script", authChallenge: { origin: "https://work.example", scheme: "basic", realm: "r" } } });
    expect(a.paused("Fetch.authRequired")).toEqual([]);
    expect(b.paused("Fetch.authRequired")).toEqual(["a1"]);
  });

  it("a client that goes away: its patterns leave the union and the requests it held are continued", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    paused("r1", { url: "https://work.example/a.js", resourceType: "Script" });
    paused("r2", { url: "https://work.example/b.js", resourceType: "Script" });
    await c.ok("Fetch.continueRequest", { requestId: "r1" }, root);
    backend.sent.length = 0;
    c.gone();
    await vi.waitFor(() => expect(fetchSent()).toEqual([["Fetch.enable", { patterns: [DOC_RESPONSE] }], ["Fetch.continueRequest", { requestId: "r2" }]]));
  });

  it("a client's Fetch.disable while Sonbal's pattern stays on: the requests it held are continued", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const c = new TestClient(s);
    const root = await c.attach(tab);
    await c.ok("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, root);
    paused("r1", { url: "https://work.example/a.js", resourceType: "Script" });
    backend.sent.length = 0;
    await c.ok("Fetch.disable", {}, root);
    await vi.waitFor(() => expect(fetchSent()).toEqual([["Fetch.enable", { patterns: [DOC_RESPONSE] }], ["Fetch.continueRequest", { requestId: "r1" }]]));
  });

  it("a tab with no Fetch owner delivers its Fetch events to every client as before", async () => {
    const a = new TestClient(s);
    await a.attach(tab);
    paused("r1");
    expect(a.paused()).toEqual(["r1"]);
  });
});

describe("FetchMux: the tab's life", () => {
  it("a tab another session takes with force: its Fetch is turned off for the new owner", async () => {
    const user = tabOf(5, { windowId: 7, url: "https://user.example/" });
    await s.take(user.tabId);
    await s.fetch.register(user.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    const b = await sessions.open(KEY_B);
    backend.sent.length = 0;
    await b.take(user.tabId, { force: true });
    await vi.waitFor(() => expect(fetchSent(user.tabId)).toEqual([["Fetch.disable", {}]]));
  });

  it("after the debugger let go and the tab was attached again, the union is sent again", async () => {
    await s.fetch.register(tab.tabId, "pdf-stop", { patterns: [DOC_RESPONSE], onPaused: () => "pass" });
    backend.emit({ kind: "detached", tabId: tab.tabId, reason: "canceled_by_user" });
    backend.sent.length = 0;
    s.reattached(tab.tabId);
    await vi.waitFor(() => expect(fetchSent()).toEqual([["Fetch.enable", { patterns: [DOC_RESPONSE] }]]));
  });
});
