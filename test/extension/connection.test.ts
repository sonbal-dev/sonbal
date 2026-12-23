import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  browserInfo, DaemonLink, QUICK_RETRY_MS, RECONNECT_ALARM, RECONNECT_PERIOD_MINUTES, REFUSED_KEY, TOKEN_KEY, type DaemonRequest,
} from "../../extension/src/connection.js";
import { CLOSE, DAEMON_FILE, EVENT_BATCH_MAX_ITEMS, PING_INTERVAL_MS } from "../../src/web/extension/protocol.js";
import { EXTENSION_BASE, FakeWebSocket, installFakeBrowser, settle, TEST_SECRET, type FakeBrowser } from "./fake-browser.js";

const WELCOME = { op: "welcome", admin_origins: ["http://127.0.0.1:7662"], build: "0.1.0", tabs: 4 };

let b: FakeBrowser;
let requests: DaemonRequest[];

function newLink(): DaemonLink {
  requests = [];
  return new DaemonLink({ onRequest: (r) => requests.push(r) });
}

/** Starts `link` and opens its socket (the hello is sent); the socket. */
async function opened(link: DaemonLink): Promise<FakeWebSocket> {
  await link.start();
  const ws = b.socket();
  ws.accept();
  return ws;
}

/** Starts `link`, opens its socket and does the daemon's side of the handshake; the socket. */
async function started(link: DaemonLink): Promise<FakeWebSocket> {
  const ws = await opened(link);
  await ws.handshake();
  return ws;
}

beforeEach(() => { b = installFakeBrowser(); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("DaemonLink", () => {
  it("connects to the port in the daemon file with a hello (a nonce, no token); the stored token goes only in the prove", async () => {
    b.files.set(DAEMON_FILE, { port: 7777, secret: TEST_SECRET });
    b.local.set(TOKEN_KEY, "tok-1");
    const ws = await opened(newLink());
    expect(ws.url).toBe("ws://127.0.0.1:7777/extension");
    expect(ws.messages()).toEqual([{ op: "hello", nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), build: "0.1.0+test", browser: { name: "chrome", version: "157" }, userAgent: expect.stringContaining("Chrome/157") }]);
    const prove = await ws.handshake();   // checks the extension's proof too
    expect(prove).toEqual({ op: "prove", proof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), token: "tok-1" });
    expect(ws.messages()).toHaveLength(2);
  });

  it("the hello names the build written into the code, not build.json (the daemon may have replaced the files on disk)", async () => {
    vi.stubGlobal("__EXTENSION_BUILD__", "0.1.0+running");
    b.files.set("build.json", { build: "0.1.0+newer-on-disk" });
    const ws = await opened(newLink());
    expect(ws.messages()[0]).toMatchObject({ op: "hello", build: "0.1.0+running" });
  });

  it("a new nonce for each connection", async () => {
    const link = newLink();
    const first = await opened(link);
    first.closeFromServer(1006);
    await settle();
    await link.connect();
    b.socket().accept();
    expect(b.socket().messages()[0]!.nonce).not.toBe(first.messages()[0]!.nonce);
  });

  it("sends a prove without a token when none is stored, and stores the token of the welcome", async () => {
    const link = newLink();
    const ws = await started(link);
    expect(ws.messages()[1]).toEqual({ op: "prove", proof: expect.any(String) });
    ws.receive({ ...WELCOME, token: "new-token" });
    await settle();
    expect(b.local.get(TOKEN_KEY)).toBe("new-token");
    expect(link.state).toBe("connected");
    expect(link.welcome).toMatchObject({ admin_origins: ["http://127.0.0.1:7662"], tabs: 4 });
  });

  it("keeps the welcome in memory without its token", async () => {
    const link = newLink();
    (await started(link)).receive({ ...WELCOME, token: "new-token" });
    await settle();
    expect(link.welcome).toEqual(WELCOME);
  });

  for (const [what, bad] of [
    ["admin_origins is not an array", { admin_origins: "http://127.0.0.1:7662" }],
    ["admin_origins has a non-string", { admin_origins: ["http://127.0.0.1:7662", 7] }],
    ["tabs is missing", { tabs: undefined }],
    ["tabs is 0", { tabs: 0 }],
    ["tabs is not an integer", { tabs: 1.5 }],
    ["the token is not a string", { token: 42 }],
  ] as const) {
    it(`a malformed welcome (${what}): incompatible, the link is closed and takes no requests`, async () => {
      requests = [];
      let gone = 0;
      const ws = await started(new DaemonLink({ onRequest: (r) => requests.push(r), onDisconnect: () => { gone++; } }));
      ws.receive({ ...WELCOME, ...bad });
      ws.receive({ id: "r1", op: "read", req: { url: "https://example.com/" } });
      await settle();
      expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
      expect(requests).toEqual([]);
      expect(gone).toBe(1);
      expect(b.local.has(TOKEN_KEY)).toBe(false);
    });
  }

  it("a malformed welcome shows incompatible; the alarm tries again", async () => {
    const link = newLink();
    (await started(link)).receive({ ...WELCOME, tabs: 0 });
    await settle();
    expect(link.state).toBe("incompatible");
    expect(link.welcome).toBeUndefined();
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(2);
    b.socket().accept();
    await b.socket().handshake();
    b.socket().receive(WELCOME);
    expect(link.state).toBe("connected");
  });

  it("tells onDisconnect when a connected link closes", async () => {
    let gone = 0;
    const link = new DaemonLink({ onRequest: () => {}, onDisconnect: () => { gone++; } });
    const ws = await started(link);
    ws.receive(WELCOME);
    ws.closeFromServer(CLOSE.stopping);
    await settle();
    expect(gone).toBe(1);
  });

  it("a welcome without a token keeps the stored one", async () => {
    b.local.set(TOKEN_KEY, "tok-1");
    const link = newLink();
    (await started(link)).receive(WELCOME);
    await settle();
    expect(b.local.get(TOKEN_KEY)).toBe("tok-1");
    expect(link.state).toBe("connected");
  });

  it("re-reads the daemon file on every attempt", async () => {
    const link = newLink();
    const first = await started(link);
    first.closeFromServer(1006);
    await settle();
    const next = "bmV4dC1zZWNyZXQtb2YtdGhlLWZha2UtZGFlbW9uLi4";
    b.files.set(DAEMON_FILE, { port: 9000, secret: next });
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(b.socket()).not.toBe(first);
    expect(b.socket().url).toBe("ws://127.0.0.1:9000/extension");
    b.socket().accept();
    expect(await b.socket().handshake(next)).toMatchObject({ op: "prove" });   // the new run's secret
  });

  it("a daemon file without a valid secret (an older daemon's): no daemon, no socket", async () => {
    for (const file of [{ port: 7662 }, { port: 7662, secret: "short" }, { port: 7662, secret: 42 }]) {
      b.files.set(DAEMON_FILE, file);
      const link = newLink();
      await link.start();
      expect(link.state, JSON.stringify(file)).toBe("no daemon");
    }
    expect(FakeWebSocket.all).toHaveLength(0);
  });

  it("without the daemon file: no daemon, and the alarm connects once the file is there", async () => {
    b.files.delete(DAEMON_FILE);
    const link = newLink();
    await link.start();
    expect(link.state).toBe("no daemon");
    expect(FakeWebSocket.all).toHaveLength(0);
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(0);
    b.files.set(DAEMON_FILE, { port: 7662, secret: TEST_SECRET });
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it("pending: state pending, the open socket is kept, and the alarm retries once it closes", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive({ op: "pending" });
    await settle();
    expect(link.state).toBe("pending");
    b.fireAlarm(RECONNECT_ALARM);   // still open and waiting: no second socket (it would be a second pending entry)
    await settle();
    expect(FakeWebSocket.all).toHaveLength(1);
    ws.closeFromServer(1006);
    await settle();
    expect(link.state).toBe("no daemon");
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it("a pending socket that is accepted later becomes connected", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive({ op: "pending" });
    ws.receive({ ...WELCOME, token: "t" });
    await settle();
    expect(link.state).toBe("connected");
    expect(b.local.get(TOKEN_KEY)).toBe("t");
  });

  it("a lost link is tried again within a second, more slowly after that, and by the alarm alone in the end; one that never opened is not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const link = newLink();
      const ws = await started(link);
      ws.receive(WELCOME);
      await settle();
      ws.closeFromServer(CLOSE.stopping);
      await settle();
      let n = 1;
      for (const ms of QUICK_RETRY_MS) {
        await vi.advanceTimersByTimeAsync(ms); await settle();
        expect(FakeWebSocket.all).toHaveLength(++n);
        FakeWebSocket.all.at(-1)!.closeFromServer(1006); await settle();
      }
      await vi.advanceTimersByTimeAsync(60_000); await settle();
      expect(FakeWebSocket.all).toHaveLength(n);
    } finally { vi.useRealTimers(); }
  });

  it("close: the reconnect alarm is registered every 30 s and opens a new socket", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    expect(b.alarms.get(RECONNECT_ALARM)).toEqual({ periodInMinutes: RECONNECT_PERIOD_MINUTES });
    expect(RECONNECT_PERIOD_MINUTES).toBe(0.5);
    b.fireAlarm(RECONNECT_ALARM);   // connected: nothing to do
    await settle();
    expect(FakeWebSocket.all).toHaveLength(1);
    ws.closeFromServer(CLOSE.stopping);
    await settle();
    expect(link.state).toBe("no daemon");
    expect(link.welcome).toBeUndefined();
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it("start does not register the alarm twice", async () => {
    b.alarms.set(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES });
    await newLink().start();
    expect(b.chrome.alarms.create).not.toHaveBeenCalled();
  });

  it("concurrent connects make one socket", async () => {
    const link = newLink();
    await Promise.all([link.connect(), link.connect(), link.connect()]);
    await link.connect();
    expect(FakeWebSocket.all).toHaveLength(1);
  });

  it("a bad token (4401) after the proved handshake drops the token and pairs again at once, through the handshake, without it", async () => {
    b.local.set(TOKEN_KEY, "old");
    const link = newLink();
    const ws = await started(link);
    ws.closeFromServer(CLOSE.badToken);
    await settle();
    expect(b.local.has(TOKEN_KEY)).toBe(false);
    expect(FakeWebSocket.all).toHaveLength(2);
    b.socket().accept();
    expect(b.socket().messages()).toEqual([expect.objectContaining({ op: "hello" })]);
    expect(await b.socket().handshake()).toEqual({ op: "prove", proof: expect.any(String) });
  });

  it("rejected (4403): refused, no retry by the alarm, asked again at browser start", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive({ op: "pending" });
    ws.closeFromServer(CLOSE.rejected);
    await settle();
    expect(link.state).toBe("refused");
    expect(b.session.get(REFUSED_KEY)).toBe(true);
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    expect(FakeWebSocket.all).toHaveLength(1);
    // A service worker started anew in the same browser session remembers it.
    const again = newLink();
    await again.start();
    expect(again.state).toBe("refused");
    expect(FakeWebSocket.all).toHaveLength(1);
    await again.startup();
    expect(b.session.has(REFUSED_KEY)).toBe(false);
    expect(FakeWebSocket.all).toHaveLength(2);
  });

  it("sends a ping every 20 s once the handshake is done, and none after the close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const link = newLink();
    const ws = await opened(link);
    vi.advanceTimersByTime(40_000);
    expect(ws.messages().filter((m) => m.op === "ping")).toHaveLength(0);   // nothing but the hello before the proof
    await ws.handshake();
    const pings = (): number => ws.messages().filter((m) => m.op === "ping").length;
    expect(PING_INTERVAL_MS).toBe(20_000);
    vi.advanceTimersByTime(19_999);
    expect(pings()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(pings()).toBe(1);
    ws.receive({ op: "pending" });   // a pending socket keeps pinging too
    vi.advanceTimersByTime(40_000);
    expect(pings()).toBe(3);
    ws.closeFromServer(1006);
    await settle();
    vi.advanceTimersByTime(60_000);
    expect(pings()).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reload calls chrome.runtime.reload", async () => {
    const ws = await started(newLink());
    ws.receive({ op: "reload" });
    expect(b.chrome.runtime.reload).toHaveBeenCalledOnce();
  });

  it("reload waits for the work window to close, but not for long", async () => {
    let closed!: () => void;
    const ws = await started(new DaemonLink({ onRequest: () => {}, onReload: () => new Promise<void>((r) => { closed = r; }) }));
    ws.receive({ op: "reload" });
    await settle();
    expect(b.chrome.runtime.reload).not.toHaveBeenCalled();
    closed();
    await settle();
    expect(b.chrome.runtime.reload).toHaveBeenCalledOnce();
  });

  it("hands requests to onRequest only while connected; answer sends the reply", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive({ op: "pending" });
    ws.receive({ id: "r0", op: "read", req: {} });
    expect(requests).toEqual([]);
    ws.receive(WELCOME);
    ws.receive({ id: "r1", op: "read", req: { url: "https://example.com/" } });
    ws.receive("not an object");
    expect(requests).toEqual([{ id: "r1", op: "read", req: { url: "https://example.com/" } }]);
    expect(link.answer({ id: "r1", ok: true, result: { status: 200 } })).toBe(true);
    expect(ws.messages().at(-1)).toEqual({ id: "r1", ok: true, result: { status: 200 } });
    ws.closeFromServer(1006);
    await settle();
    expect(link.answer({ id: "r2", ok: true, result: {} })).toBe(false);
  });

  it("hands nothing on before the daemon proved itself: welcome, pending, reload and requests end the link as unverified", async () => {
    b.local.set(TOKEN_KEY, "tok-1");
    for (const first of [{ ...WELCOME, token: "planted" }, { op: "pending" }, { op: "reload" }, { id: "r1", op: "read", req: { url: "https://example.com/" } }]) {
      const link = newLink();
      const ws = await opened(link);
      ws.receive(first);
      await settle();
      expect(ws.readyState, JSON.stringify(first)).toBe(FakeWebSocket.CLOSED);
      expect(link.state).toBe("unverified");
      expect(ws.messages().map((m) => m.op)).toEqual(["hello"]);
    }
    expect(requests).toEqual([]);
    expect(b.chrome.runtime.reload).not.toHaveBeenCalled();
    expect(b.local.get(TOKEN_KEY)).toBe("tok-1");
  });

  it("a challenge whose proof is wrong (another secret, a malformed proof, a second challenge) gets no prove and no token", async () => {
    b.local.set(TOKEN_KEY, "tok-1");
    const wrong = [
      { proof: "x".repeat(43) },
      { proof: "not base64url!" },
    ];
    for (const o of wrong) {
      const link = newLink();
      const ws = await opened(link);
      expect(await ws.handshake(TEST_SECRET, o)).toBeUndefined();
      expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
      expect(link.state).toBe("unverified");
      expect(ws.messages().map((m) => m.op)).toEqual(["hello"]);
    }
    const link = newLink();
    const ws = await opened(link);
    expect(await ws.handshake("YW5vdGhlci1zZWNyZXQtdGhhdC1pcy1ub3QtdGhlLWRhZW1vbg")).toBeUndefined();
    expect(ws.messages().map((m) => m.op)).toEqual(["hello"]);
    expect(link.state).toBe("unverified");
    expect(b.local.get(TOKEN_KEY)).toBe("tok-1");
    // The alarm tries again.
    b.fireAlarm(RECONNECT_ALARM);
    await settle();
    b.socket().accept();
    expect(await b.socket().handshake()).toMatchObject({ op: "prove", token: "tok-1" });
  });

  it("close codes before the proof count for nothing: 4401 keeps the token, 4403 does not refuse", async () => {
    b.local.set(TOKEN_KEY, "tok-1");
    const link = newLink();
    (await opened(link)).closeFromServer(CLOSE.badToken);
    await settle();
    expect(b.local.get(TOKEN_KEY)).toBe("tok-1");
    expect(FakeWebSocket.all).toHaveLength(1);   // no re-pairing
    expect(link.state).toBe("no daemon");
    await link.connect();
    b.socket().accept();
    b.socket().closeFromServer(CLOSE.rejected);
    await settle();
    expect(link.state).toBe("no daemon");
    expect(b.session.has(REFUSED_KEY)).toBe(false);
  });

  it("frames of an old socket are ignored", async () => {
    const link = newLink();
    const old = await started(link);
    old.closeFromServer(1006);
    await settle();
    await link.connect();
    b.socket().accept();
    old.receive({ op: "reload" });
    old.receive(WELCOME);
    expect(b.chrome.runtime.reload).not.toHaveBeenCalled();
    expect(link.state).toBe("no daemon");
  });
});

describe("browserInfo", () => {
  it("tells Edge, Chrome and other Chromium browsers apart", async () => {
    vi.unstubAllGlobals();
    installFakeBrowser({ brands: [{ brand: "Not)A;Brand", version: "8" }, { brand: "Chromium", version: "140" }, { brand: "Microsoft Edge", version: "140" }] });
    expect(await browserInfo()).toEqual({ name: "edge", version: "140" });
    installFakeBrowser({ brands: [{ brand: "Chromium", version: "150" }, { brand: "Brave", version: "150" }] });
    expect(await browserInfo()).toEqual({ name: "chromium", version: "150" });
  });

  it("prefers the full version list, and reads the user agent when there are no brands", async () => {
    installFakeBrowser();
    const nav = navigator as unknown as { userAgentData: Record<string, unknown> };
    nav.userAgentData.getHighEntropyValues = async () => ({ fullVersionList: [{ brand: "Google Chrome", version: "157.0.7000.12" }] });
    expect(await browserInfo()).toEqual({ name: "chrome", version: "157.0.7000.12" });
    installFakeBrowser({ brands: [], userAgent: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.3000.1" });
    expect(await browserInfo()).toEqual({ name: "edge", version: "140.0.3000.1" });
  });
});

describe("background", () => {
  async function loadBackground() {
    vi.resetModules();
    const mod = await import("../../extension/src/background.js");
    await settle();
    return mod;
  }
  const popup = { id: "abcdefghijklmnopabcdefghijklmnop", url: `${EXTENSION_BASE}popup.html` };

  it("connects at load and hands the daemon's requests to the reader", async () => {
    b.userWindow();
    await loadBackground();
    const ws = b.socket();
    ws.accept();
    await ws.handshake();
    ws.receive(WELCOME);
    ws.receive({ id: "r1", op: "read", req: { url: "https://example.com/" } });
    ws.receive({ id: "r2", op: "open", url: "https://example.com/" });
    ws.receive({ id: "c3", op: "cancel", target: "r1" });
    await settle();
    expect(ws.messages().filter((m) => "id" in m)).toEqual([
      { id: "r1", ok: false, error: { cause: "bad_request", message: "the read request needs timeout_ms and max_bytes" } },
      { id: "r2", ok: true, result: { opened: "https://example.com/" } },
    ]);
  });

  it("reconnects on the alarm and at browser start", async () => {
    await loadBackground();
    b.socket().closeFromServer(1006);
    await settle();
    b.chrome.alarms.onAlarm.emit({ name: RECONNECT_ALARM, scheduledTime: 0 });
    await settle();
    expect(FakeWebSocket.all).toHaveLength(2);
    b.socket().closeFromServer(1006);
    await settle();
    b.chrome.runtime.onStartup.emit();
    await settle();
    expect(FakeWebSocket.all).toHaveLength(3);
  });

  it("tells the popup the state and the addresses being read, and no one else", async () => {
    await loadBackground();
    const ask = (msg: unknown, sender: unknown): unknown => {
      let answer: unknown;
      b.chrome.runtime.onMessage.emit(msg, sender, (r: unknown) => { answer = r; });
      return answer;
    };
    expect(ask({ type: "status" }, popup)).toEqual({ state: "no daemon", reading: [], sessions: [] });
    b.socket().accept();
    await b.socket().handshake();
    b.socket().receive(WELCOME);
    expect(ask({ type: "status" }, popup)).toEqual({ state: "connected", reading: [], sessions: [] });
    expect(ask({ type: "status" }, { id: popup.id, url: "https://example.com/" })).toBeUndefined();
    expect(ask({ type: "status" }, { id: "another-extension", url: popup.url })).toBeUndefined();
  });

  it("closes the work window for the popup", async () => {
    await loadBackground();
    let answer: unknown;
    const [async] = b.chrome.runtime.onMessage.emit({ type: "close_work_window" }, popup, (r: unknown) => { answer = r; });
    expect(async).toBe(true);
    await settle();
    expect(answer).toEqual({ ok: true });
  });
});

describe("DaemonLink: large answers and events, online and offline (B1 Task 2)", () => {
  const frameBytes = (s: string): number => Buffer.byteLength(s);

  it("sendLarge splits a 3.5 MB answer into 4 chunks of at most 1 MB raw and no frame exceeds 4 MiB", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    const result = { data: "a".repeat(3_500_000) };
    const before = ws.sent.length;
    expect(link.sendLarge({ id: "r7", ok: true, result })).toBe(true);
    const sent = ws.sent.slice(before);
    expect(sent.every((f) => frameBytes(f) <= 4 * 1024 * 1024)).toBe(true);
    const frames = sent.map((f) => JSON.parse(f) as Record<string, unknown>);
    expect(frames.slice(0, 4).map((m) => [m.id, m.op, m.seq])).toEqual([["r7", "chunk", 0], ["r7", "chunk", 1], ["r7", "chunk", 2], ["r7", "chunk", 3]]);
    const raw = frames.slice(0, 4).map((m) => Buffer.from(m.data as string, "base64"));
    expect(raw.every((b) => b.length <= 1024 * 1024)).toBe(true);
    expect(frames[4]).toEqual({ id: "r7", ok: true, result: { json_chunks: 4 } });
    expect(frames).toHaveLength(5);
    expect(JSON.parse(Buffer.concat(raw).toString("utf8"))).toEqual(result);
  });

  it("sendLarge sends a small answer, and an error answer, as they are", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    const before = ws.sent.length;
    expect(link.sendLarge({ id: "r1", ok: true, result: { a: 1 } })).toBe(true);
    expect(link.sendLarge({ id: "r2", ok: false, error: { cause: "upstream_error", message: "x".repeat(2_000_000) } })).toBe(true);
    const frames = ws.messages().slice(before);
    expect(frames[0]).toEqual({ id: "r1", ok: true, result: { a: 1 } });
    expect(frames).toHaveLength(2);
  });

  it("sendLarge chunks a large event under an eid, its body without op and eid; a small event goes as it is", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    const before = ws.sent.length;
    const small = { op: "ev", kind: "detached", tabId: 1, reason: "target_closed" } as const;
    expect(link.sendLarge(small)).toBe(true);
    const big = { op: "ev", kind: "cdp", tabId: 1, method: "M", params: { d: "b".repeat(2_200_000) } } as const;
    expect(link.sendLarge(big)).toBe(true);
    const frames = ws.messages().slice(before);
    expect(frames[0]).toEqual(small);
    const chunks = frames.filter((m) => m.op === "ev_chunk");
    expect(chunks).toHaveLength(3);
    const eid = chunks[0]!.eid as string;
    expect(eid).toEqual(expect.any(String));
    expect(chunks.every((m) => m.eid === eid)).toBe(true);
    expect(frames.at(-1)).toEqual({ op: "ev", eid, json_chunks: 3 });
    const { op: _op, ...body } = big;
    expect(JSON.parse(Buffer.concat(chunks.map((m) => Buffer.from(m.data as string, "base64"))).toString("utf8"))).toEqual(body);
  });

  it("sendLarge sends page events that come together as one evs frame, before any other frame (FC-08)", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    const before = ws.sent.length;
    const ev = (n: number) => ({ op: "ev", kind: "cdp", tabId: 1, method: "Runtime.consoleAPICalled", params: { n } }) as const;
    for (let n = 0; n < 3; n++) expect(link.sendLarge(ev(n))).toBe(true);
    expect(ws.messages().slice(before)).toEqual([]);
    // An answer never overtakes them, nor does another kind of event.
    expect(link.answer({ id: "r1", ok: true, result: {} })).toBe(true);
    link.sendLarge(ev(3));
    link.sendLarge({ op: "ev", kind: "detached", tabId: 1, reason: "target_closed" });
    const strip = (n: number) => { const { op: _op, ...rest } = ev(n); return rest; };
    expect(ws.messages().slice(before)).toEqual([
      { op: "evs", list: [strip(0), strip(1), strip(2)] },
      { id: "r1", ok: true, result: {} },
      { op: "evs", list: [strip(3)] },
      { op: "ev", kind: "detached", tabId: 1, reason: "target_closed" },
    ]);
    // Alone, they go out at the next turn.
    link.sendLarge(ev(4));
    await new Promise((r) => setTimeout(r, 5));
    expect(ws.messages().at(-1)).toEqual({ op: "evs", list: [strip(4)] });
  });

  it("an evs frame holds at most EVENT_BATCH_MAX_ITEMS events", async () => {
    const link = newLink();
    const ws = await started(link);
    ws.receive(WELCOME);
    await settle();
    const before = ws.sent.length;
    for (let n = 0; n < EVENT_BATCH_MAX_ITEMS + 1; n++) link.sendLarge({ op: "ev", kind: "cdp", tabId: 1, method: "M", params: { n } });
    await new Promise((r) => setTimeout(r, 5));
    const frames = ws.messages().slice(before);
    expect(frames.map((f) => (f.list as unknown[]).length)).toEqual([EVENT_BATCH_MAX_ITEMS, 1]);
  });

  it("sendLarge is false when the link is not open", async () => {
    const link = newLink();
    expect(link.sendLarge({ id: "r1", ok: true, result: {} })).toBe(false);
    const ws = await started(link);
    ws.receive(WELCOME);
    ws.closeFromServer(1006);
    await settle();
    expect(link.sendLarge({ op: "ev", kind: "detached", tabId: 1, reason: "x" })).toBe(false);
  });

  it("onOffline fires when the link closes, onOnline when a welcome arrives", async () => {
    const calls: string[] = [];
    const link = new DaemonLink({ onRequest: () => {}, onOnline: () => calls.push("online"), onOffline: () => calls.push("offline") });
    const ws = await started(link);
    expect(calls).toEqual([]);
    ws.receive(WELCOME);
    expect(calls).toEqual(["online"]);
    ws.closeFromServer(1006);
    await settle();
    expect(calls).toEqual(["online", "offline"]);
  });

  it("onOffline does not fire for a link that never got a welcome (pending)", async () => {
    const calls: string[] = [];
    const link = new DaemonLink({ onRequest: () => {}, onOnline: () => calls.push("online"), onOffline: () => calls.push("offline") });
    const ws = await started(link);
    ws.receive({ op: "pending" });
    ws.closeFromServer(1006);
    await settle();
    expect(calls).toEqual([]);
  });
  it("a second welcome on the same socket does not fire onOnline twice", async () => {
    const calls: string[] = [];
    const link = new DaemonLink({ onRequest: () => {}, onOnline: () => calls.push("online"), onOffline: () => calls.push("offline") });
    const ws = await started(link);
    ws.receive(WELCOME);
    ws.receive(WELCOME);
    expect(calls).toEqual(["online"]);
  });

  it("a throwing onDisconnect does not skip onOffline", async () => {
    const calls: string[] = [];
    const link = new DaemonLink({ onRequest: () => {}, onDisconnect: () => { throw new Error("boom"); }, onOffline: () => calls.push("offline") });
    const ws = await started(link);
    ws.receive(WELCOME);
    ws.closeFromServer(1006);
    await settle();
    expect(calls).toEqual(["offline"]);
  });
});
