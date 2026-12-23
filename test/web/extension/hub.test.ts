import { createHash, createPublicKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startHttp } from "../../../src/daemon/http.js";
import { VERSION } from "../../../src/version.js";
import { acceptsPeer } from "../../../src/web/peer.js";
import { acceptsOrigin, ASSIST_ANSWER_MS, ASSIST_REFUSED, ASSIST_RESERVE_MS, LOADED_LOG, PASS_LINE, PRESSED_NOTE, PUT_BACK_LOG, RAISED_NOTE, refuseUpgrades, serveExtension, serveExtensionPort, ExtensionHub, ANSWERS_IN_FLIGHT_MAX } from "../../../src/web/extension/hub.js";
import { AnswerBudget } from "../../../src/web/answer-budget.js";
import { UIA_DETAIL, UIA_MIN_MS, UIA_TIMEOUT_MS, uiaStepNote, type UiaPassResult } from "../../../src/web/extension/uia-pass.js";
import { DANGER, NO_DIALOG, workWindowTitle } from "../../../src/web/extension/wire.js";
import { UIA_WHY } from "../../../src/web/extension/uia-pass.js";
import { EXTENSION_PUBLIC_KEY, extensionIdOf } from "../../../src/web/extension/key.js";
import { CLOSE, CONTROL_ANSWER_MAX_BYTES, CONTROL_OPS, CONTROL_TIMEOUT_MS, EVENT_ASSEMBLIES_MAX, EVENT_BATCH_MAX_ITEMS, EVENT_CHUNKS_TOTAL_MAX_BYTES, EXTENSION_IDS, MAX_CHUNKS_PER_JSON, HELLO_TIMEOUT_MS, proofOf, type ExtEvent } from "../../../src/web/extension/protocol.js";
import { handshake, nonce, sendAnswer, sendChunkedAnswer, sendChunkedEvent, sendEvent } from "../../helpers/fake-extension.js";
import { nodeHub } from "../../helpers/node-hub.js";
import { readAll, testCore } from "../../helpers/test-core.js";
import { ExtensionBackend } from "../../../src/web/control/ext-backend.js";
import { extensionView } from "../../../src/web/extension/install.js";
import { extensionStatusText } from "../../../src/cli/commands.js";
import { fakeClock } from "../../helpers/clock.js";
import { blockAdminRequests } from "../../helpers/admin-block.js";

const ORIGIN = `chrome-extension://${EXTENSION_IDS[0]}`;
const CHROME = { name: "chrome", version: "157.0.7000.12" };
const EDGE = { name: "edge", version: "140.0.3000.1" };
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

/** A fake extension: a ws client on /extension with a message queue. */
interface Fake {
  ws: WebSocket;
  send(m: unknown): void;
  /** The next message from the daemon (rejects after 3 s). */
  next(): Promise<Msg>;
  /** The close code. */
  closed: Promise<number>;
}

const sockets: WebSocket[] = [];

/** `origin` null: no Origin header. */
function open(url: string, origin: string | null = ORIGIN): Promise<Fake> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin === null ? {} : { origin });
    sockets.push(ws);
    const queue: Msg[] = [];
    const waiting: ((m: Msg) => void)[] = [];
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as Msg;
      const w = waiting.shift();
      if (w) w(m); else queue.push(m);
    });
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("open", () => resolve({
      ws, closed,
      send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
      next: () => {
        const m = queue.shift();
        if (m) return Promise.resolve(m);
        return new Promise((r, j) => {
          const t = setTimeout(() => j(new Error("no message within 3 s")), 3000);
          waiting.push((x) => { clearTimeout(t); r(x); });
        });
      },
    }));
  });
}

/** The HTTP status an upgrade to `url` is refused with. */
function refusedWith(url: string, origin: string | null = ORIGIN): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin === null ? {} : { origin });
    sockets.push(ws);
    ws.on("unexpected-response", (req, res) => { resolve(res.statusCode ?? 0); req.destroy(); });
    ws.on("error", (e) => reject(e));
    ws.on("open", () => reject(new Error("the upgrade was accepted")));
  });
}

let core: Awaited<ReturnType<typeof testCore>>;
let hub: ExtensionHub;
let first = "";
/** The profile a new pairing's browser says it last used (the Local State lookup), per test. */
let profileOf: (b: { name: string }) => string | undefined;
let server: Server;
let url: string;

beforeEach(async () => {
  profileOf = () => undefined;
  core = await testCore({ clock: fakeClock(), browserProfileOf: (b) => profileOf(b) });
  hub = core.extension;
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_req, res) => { res.statusCode = 404; res.end(); });
  server = started.server;
  serveExtension(server, hub);
  url = `ws://127.0.0.1:${started.port}/extension`;
  core.selfOrigins = new Set([`http://127.0.0.1:${started.port}`, `http://localhost:${started.port}`]);
  blockAdminRequests(core);
});

afterEach(async () => {
  vi.useRealTimers();
  for (const s of sockets.splice(0)) s.terminate();
  await core.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Connects, does the handshake (no install window is opened) and returns the fake with the daemon's first answer. */
async function hello(browser: object = CHROME, token?: string): Promise<Fake & { first: Msg }> {
  const f = await open(url);
  return Object.assign(f, { first: await handshake(f, hub.secret, { build: VERSION, browser, ...(token !== undefined ? { token } : {}) }) });
}

/** hello inside the install window: a new extension pairs at once (the window is closed again after). */
async function pair(browser: object = CHROME): Promise<Fake & { first: Msg }> {
  hub.pairings.openAutoAccept();
  try { return await hello(browser); } finally { hub.pairings.closeAutoAccept(); }
}

/** Sends a hello on `f` and returns its nonce and the daemon's challenge. */
async function challenged(f: Fake, browser: object = CHROME): Promise<{ mine: string; c: Msg }> {
  const mine = nonce();
  f.send({ op: "hello", nonce: mine, build: VERSION, browser });
  return { mine, c: await f.next() };
}

describe("extensionIdOf", () => {
  // A small fixed key (RSA-512, SPKI DER, base64): the id is the Chrome rule applied to it, worked out here on its own.
  const SMALL_KEY = "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAKftxAOW4ABwVhq57SDWhA3eXElljDgrxXR3iWWoB8mfjwrU1b/7bvsC0w0ovdic+wkGI+1l8rwGz3q1wi5rd8UCAwEAAQ==";
  const SMALL_ID = "klehbkifpmeilgjgahilcbklpdoknhlc";

  it("is the first 32 hex digits of the key's SHA-256, mapped 0-f to a-p", () => {
    const hex = createHash("sha256").update(Buffer.from(SMALL_KEY, "base64")).digest("hex").slice(0, 32);
    const byRule = [...hex].map((c) => "abcdefghijklmnop"[parseInt(c, 16)]).join("");
    expect(extensionIdOf(SMALL_KEY)).toBe(byRule);
    expect(extensionIdOf(SMALL_KEY)).toBe(SMALL_ID);
    expect(extensionIdOf(SMALL_KEY)).toMatch(/^[a-p]{32}$/);
  });

  it("gives the repo key's id as the only allowed extension", () => {
    const details = createPublicKey({ key: Buffer.from(EXTENSION_PUBLIC_KEY, "base64"), format: "der", type: "spki" }).asymmetricKeyDetails;
    expect(details?.modulusLength).toBe(2048);
    expect(EXTENSION_IDS).toEqual([extensionIdOf(EXTENSION_PUBLIC_KEY)]);
    expect(EXTENSION_IDS[0]).toMatch(/^[a-p]{32}$/);
  });
});

describe("who may connect", () => {
  it("accepts only loopback peers", () => {
    for (const a of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) expect(acceptsPeer(a), a).toBe(true);
    for (const a of [undefined, "", "203.0.113.5", "::ffff:198.51.100.7", "fe80::1", "::", "0.0.0.0", "128.0.0.1"]) expect(acceptsPeer(a), String(a)).toBe(false);
  });

  it("accepts only the Sonbal extension's origin", () => {
    expect(acceptsOrigin(ORIGIN)).toBe(true);
    for (const o of [undefined, "", "null", "https://example.com", `chrome-extension://${"a".repeat(32)}`, `${ORIGIN}/`, `CHROME-EXTENSION://${EXTENSION_IDS[0]}`]) {
      expect(acceptsOrigin(o), String(o)).toBe(false);
    }
  });

  it("refuses a wrong Origin with 403 and another path with 404", async () => {
    expect(await refusedWith(url, "https://example.com")).toBe(403);
    expect(await refusedWith(url, `chrome-extension://${"a".repeat(32)}`)).toBe(403);
    expect(await refusedWith(url, null)).toBe(403);
    expect(await refusedWith(url.replace("/extension", "/other"))).toBe(404);
    expect(hub.pending()).toEqual([]);
  });

  it("refuses a non-loopback peer on the live path", async () => {
    const s = createServer();
    serveExtension(s, hub);
    // The listener is loopback-only, so the peer address is replaced the way a socket on another interface would show it.
    s.prependListener("upgrade", (req) => { Object.defineProperty(req.socket, "remoteAddress", { value: "203.0.113.5" }); });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    try {
      expect(await refusedWith(`ws://127.0.0.1:${(s.address() as AddressInfo).port}/extension`)).toBe(403);
    } finally {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("closes a connection that says no hello within 5 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await open(url);
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1);
    expect(f.ws.readyState).toBe(WebSocket.OPEN);
    vi.advanceTimersByTime(1);
    expect(await f.closed).toBe(CLOSE.helloTimeout);
  });

  it("the 5 s cover the whole handshake: a hello without its prove is closed too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await open(url);
    const { c } = await challenged(f);
    expect(c.op).toBe("challenge");
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS);
    expect(await f.closed).toBe(CLOSE.helloTimeout);
    expect(hub.pending()).toEqual([]);
  });

  it("does not pair a prove that arrives once the 5 s ran out (the socket is closing)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    hub.pairings.openAutoAccept();
    const f = await open(url);
    const { mine, c } = await challenged(f);
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS);
    f.send({ op: "prove", proof: proofOf(hub.secret, "extension", mine, c.nonce) });   // sent before the client sees the close frame
    expect(await f.closed).toBe(CLOSE.helloTimeout);
    expect(hub.pairings.list()).toEqual([]);
    expect(hub.paired()).toBe(false);
    expect(hub.connected()).toEqual([]);
  });

  it("does not pair a prove that arrives while the daemon is stopping", async () => {
    hub.pairings.openAutoAccept();
    const f = await open(url);
    const { mine, c } = await challenged(f);
    const closing = hub.close();
    f.send({ op: "prove", proof: proofOf(hub.secret, "extension", mine, c.nonce) });
    expect(await f.closed).toBe(CLOSE.stopping);
    await closing;
    expect(hub.pairings.list()).toEqual([]);
    expect(hub.pending()).toEqual([]);
  });

  it("closes a connection whose first message is not a hello, or a hello that carries a token or a bad field", async () => {
    const a = await open(url);
    a.send({ op: "ping" });
    expect(await a.closed).toBe(CLOSE.badHello);
    const b = await open(url);
    b.send("not json");
    expect(await b.closed).toBe(CLOSE.badHello);
    const bad: object[] = [
      { op: "hello", nonce: nonce(), build: VERSION, browser: { name: "firefox", version: "1" } },
      { op: "hello", build: VERSION, browser: CHROME },   // no nonce: an older extension's hello
      { op: "hello", nonce: "short", build: VERSION, browser: CHROME },
      { op: "hello", nonce: nonce(), build: VERSION, browser: CHROME, token: "tok" },   // the token goes in the prove only
      { op: "hello", nonce: nonce(), build: VERSION, browser: { name: "chrome", version: "157\u001b[2J" } },
      { op: "hello", nonce: nonce(), build: VERSION, browser: { name: "chrome", version: "157\nfake log line" } },
      { op: "hello", nonce: nonce(), build: "0.1.0\r\n", browser: CHROME },
    ];
    for (const m of bad) {
      const c = await open(url);
      c.send(m);
      expect(await c.closed, JSON.stringify(m)).toBe(CLOSE.badHello);
    }
    expect(hub.pending()).toEqual([]);
  });

  it("sends a challenge with the daemon's proof for the hello's nonce, and a new nonce each time", async () => {
    const f = await open(url);
    const { mine, c } = await challenged(f);
    expect(c).toEqual({ op: "challenge", nonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), proof: proofOf(hub.secret, "daemon", mine, c.nonce) });
    const g = await open(url);
    const second = await challenged(g);
    expect(second.c.nonce).not.toBe(c.nonce);
    expect(hub.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("closes a prove with a wrong proof with 4402 (no token is looked at, nothing pairs), and a malformed one with 4400", async () => {
    const a = await pair();
    hub.pairings.openAutoAccept();
    const proofs = [
      (mine: string, d: string) => proofOf("x".repeat(43), "extension", mine, d),   // another secret
      (mine: string, d: string) => proofOf(hub.secret, "daemon", mine, d),          // the daemon's own proof sent back
      (_mine: string, d: string) => proofOf(hub.secret, "extension", nonce(), d),   // for another hello
    ];
    for (const make of proofs) {
      const f = await open(url);
      const { mine, c } = await challenged(f);
      f.send({ op: "prove", proof: make(mine, c.nonce), token: a.first.token });
      expect(await f.closed).toBe(CLOSE.badProof);
    }
    expect(CLOSE.badProof).toBe(4402);
    const g = await open(url);
    await challenged(g);
    g.send({ op: "ping" });
    expect(await g.closed).toBe(CLOSE.badHello);
    expect(hub.pairings.list()).toHaveLength(1);
    expect(hub.connected()).toHaveLength(1);   // the real one still holds
  });

  it("registers the secret with the redactor", () => {
    expect(core.redactor.redact(`secret ${hub.secret} here`)).not.toContain(hub.secret);
  });

  it("logs a refused Origin as a JSON string of at most 200 characters", async () => {
    const warn = vi.spyOn(core.log, "warn");
    expect(await refusedWith(url, `https://evil.example/${"a".repeat(500)}`)).toBe(403);
    const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes("origin"))!;
    expect(line).toContain(`"https://evil.example/${"a".repeat(200 - "https://evil.example/".length)}"`);
    expect(line).not.toContain("a".repeat(201));
  });

  it("the admin server refuses every upgrade (404), on a hub or not: a tunnel reaches only that port", async () => {
    const h = await nodeHub();
    try {
      refuseUpgrades(h.server);
      expect(await refusedWith(`${h.base.replace(/^http/, "ws")}/extension`)).toBe(404);
      expect(h.core.extension.pending()).toEqual([]);
      expect(h.core.extension.connected()).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("the extension's own port is a loopback port that serves /extension and nothing else", async () => {
    const own = await serveExtensionPort(hub);
    try {
      expect(hub.port).toBe(own.port);
      expect((own.server.address() as AddressInfo).address).toBe("127.0.0.1");
      expect((await fetch(`http://127.0.0.1:${own.port}/`)).status).toBe(404);
      const f = await open(`ws://127.0.0.1:${own.port}/extension`);
      expect(await handshake(f, hub.secret, { build: VERSION, browser: CHROME })).toEqual({ op: "pending" });
    } finally {
      for (const x of sockets.splice(0)) x.terminate();
      own.server.closeAllConnections();
      await new Promise<void>((r) => own.server.close(() => r()));
    }
  });
});

describe("pairing", () => {
  it("holds even the very first extension as pending outside the install window (ruling R29)", async () => {
    const f = await hello();
    expect(f.first).toEqual({ op: "pending" });
    expect(hub.paired()).toBe(false);
    expect(hub.pending()).toEqual([expect.objectContaining({ browser: CHROME })]);
  });

  it("pairs a new extension at once inside the install window and stores only the token's hash", async () => {
    const f = await pair();
    expect(f.first).toEqual({
      op: "welcome", token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), admin_origins: [...core.selfOrigins!], build: VERSION, tabs: 4,
    });
    await hub.pairings.flush();
    const stored = core.kv.get("extension.pairings", "all")!;
    expect(stored).not.toContain(f.first.token);
    expect(JSON.parse(stored)[0].token_hash).toBe(sha256(f.first.token));
    expect(hub.paired()).toBe(true);
    expect(hub.connected()).toEqual([expect.objectContaining({ browser: CHROME, build: VERSION, pairing: expect.objectContaining({ name: "Chrome 157" }) })]);
  });

  it("reconnects with its token and gets a welcome without a new one", async () => {
    const a = await pair();
    a.ws.close();
    await a.closed;
    const b = await hello(CHROME, a.first.token);
    expect(b.first.op).toBe("welcome");
    expect(b.first).not.toHaveProperty("token");
    expect(hub.pairings.list()).toHaveLength(1);
  });

  it("closes a connection with a wrong token with 4401", async () => {
    const a = await pair();
    const b = await open(url);
    await handshake(b, hub.secret, { build: VERSION, browser: EDGE, token: `${a.first.token.slice(0, -1)}${a.first.token.endsWith("A") ? "B" : "A"}` }).catch(() => undefined);
    expect(await b.closed).toBe(4401);
    expect(CLOSE.badToken).toBe(4401);
  });

  it("holds a second unknown extension as pending until it is accepted", async () => {
    const statuses: string[] = [];
    hub.onStatus((e) => statuses.push(e.type));
    await pair();
    const b = await hello(EDGE);
    expect(b.first).toEqual({ op: "pending" });
    const [p] = hub.pending();
    expect(p).toEqual({ key: expect.any(String), browser: EDGE, at: core.clock.now() });
    b.send({ op: "ping" });
    expect(await b.next()).toEqual({ op: "pong" });   // a pending extension stays open and alive
    const pairing = hub.accept(p!.key);
    expect(pairing?.name).toBe("Edge 140");
    expect(await b.next()).toMatchObject({ op: "welcome", token: expect.any(String) });
    expect(hub.pending()).toEqual([]);
    expect(hub.connected()).toHaveLength(2);
    expect(hub.accept(p!.key)).toBeUndefined();
    expect(statuses).toEqual(["connected", "pending", "pending_closed", "connected"]);
  });

  it("closes a rejected pending extension", async () => {
    await pair();
    const b = await hello(EDGE);
    expect(hub.reject(hub.pending()[0]!.key)).toBe(true);
    expect(await b.closed).toBe(CLOSE.rejected);
    expect(hub.pending()).toEqual([]);
    expect(hub.pairings.list()).toHaveLength(1);
  });

  it("drops a pending extension that went away", async () => {
    await pair();
    const b = await hello(EDGE);
    b.ws.close();
    await b.closed;
    await vi.waitFor(() => expect(hub.pending()).toEqual([]));
  });

  it("accepts a new extension inside the auto-accept window", async () => {
    await pair();
    hub.pairings.openAutoAccept();
    const b = await hello(EDGE);
    expect(b.first).toMatchObject({ op: "welcome", token: expect.any(String) });
    (core.clock as ReturnType<typeof fakeClock>).advance(600_000);
    const c = await hello({ name: "chromium", version: "150.0" });
    expect(c.first).toEqual({ op: "pending" });
  });

  it("records the browser profile of a new pairing (the browser's last used one), also of one the user accepted", async () => {
    const asked: string[] = [];
    profileOf = (b) => { asked.push(b.name); return b.name === "chrome" ? "Profile 2" : "Default"; };
    const a = await pair();
    expect(a.first.op).toBe("welcome");
    expect(hub.pairings.list()).toEqual([expect.objectContaining({ name: "Chrome 157", profile: "Profile 2" })]);
    await hub.pairings.flush();
    expect(JSON.parse(core.kv.get("extension.pairings", "all")!)[0].profile).toBe("Profile 2");

    const b = await hello(EDGE);
    expect(b.first).toEqual({ op: "pending" });
    expect(hub.accept(hub.pending()[0]!.key)).toMatchObject({ name: "Edge 140", profile: "Default" });

    // A reconnect with its token is no new pairing: the profile is not looked up again.
    a.ws.close();
    await a.closed;
    await hello(CHROME, a.first.token);
    expect(asked).toEqual(["chrome", "edge"]);
  });

  it("a profile that cannot be found, or a lookup that fails, leaves the pairing without one", async () => {
    profileOf = () => undefined;
    await pair();
    expect(hub.pairings.list()[0]).not.toHaveProperty("profile");
    hub.pairings.openAutoAccept();
    profileOf = () => { throw new Error("EACCES"); };
    expect((await hello(EDGE)).first.op).toBe("welcome");
    expect(hub.pairings.list().map((p) => p.profile)).toEqual([undefined, undefined]);
  });

  it("a pairing made without a profile gets one when it reconnects and the profile can be read by then", async () => {
    profileOf = () => undefined;
    const a = await pair();
    expect(hub.pairings.list()[0]).not.toHaveProperty("profile");
    a.ws.close();
    await a.closed;
    profileOf = () => "Default";
    expect((await hello(CHROME, a.first.token)).first.op).toBe("welcome");
    expect(hub.pairings.list()[0]).toMatchObject({ profile: "Default" });
  });

  it("closes the connection of a pairing that is removed", async () => {
    const a = await pair();
    hub.pairings.clear();
    expect(await a.closed).toBe(CLOSE.badToken);
    await vi.waitFor(() => expect(hub.connected()).toEqual([]));
  });

  it("a removed extension that connects again without its token waits to be accepted, also inside the install window", async () => {
    for (const end of [(id: string) => hub.pairings.remove(id), () => hub.pairings.clear()]) {
      hub.pairings.openAutoAccept();
      const a = await hello();
      expect(a.first).toMatchObject({ op: "welcome", token: expect.any(String) });
      end(hub.pairings.list()[0]!.id);
      expect(await a.closed).toBe(CLOSE.badToken);
      expect(hub.pairings.autoAccepting()).toBe(false);
      const again = await hello();
      expect(again.first).toEqual({ op: "pending" });
      expect(hub.paired()).toBe(false);
      hub.reject(hub.pending()[0]!.key);
      await again.closed;
    }
  });

  it("answers ping with pong and keeps the last signal", async () => {
    const a = await pair();
    const before = hub.connected()[0]!.lastSignal;
    (core.clock as ReturnType<typeof fakeClock>).advance(20_000);
    a.send({ op: "ping" });
    expect(await a.next()).toEqual({ op: "pong" });
    expect(hub.connected()[0]!.lastSignal).toBe(before + 20_000);
  });
});

describe("pick and waitForConnection", () => {
  it("prefers the pinned pairing, then the most recently connected", async () => {
    const clock = core.clock as ReturnType<typeof fakeClock>;
    const a = await pair();
    hub.pairings.openAutoAccept();
    clock.advance(1000);
    await hello(EDGE);
    expect(hub.pick()?.browser).toEqual(EDGE);
    const chrome = hub.connected().find((c) => c.browser.name === "chrome")!;
    hub.pairings.pin(chrome.pairing.id);
    expect(hub.pick()?.browser).toEqual(CHROME);
    a.ws.close();
    await a.closed;
    await vi.waitFor(() => expect(hub.pick()?.browser).toEqual(EDGE));   // the pinned one is not connected
  });

  it("waits for a connection, or gives up after the time or on abort", async () => {
    expect(await hub.waitForConnection(20)).toBeUndefined();
    const ac = new AbortController();
    const aborted = hub.waitForConnection(60_000, ac.signal);
    ac.abort();
    expect(await aborted).toBeUndefined();
    const waiting = hub.waitForConnection(5000);
    await pair();
    expect((await waiting)?.browser).toEqual(CHROME);
    expect((await hub.waitForConnection(1))?.browser).toEqual(CHROME);   // already connected: at once
  });
});

describe("requests", () => {
  const READ = { req: { url: "http://127.0.0.1:9/page", timeout_ms: 30_000, max_bytes: 1000 } };

  it("sends a request and returns its answer", async () => {
    const ext = await pair();
    const answer = hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000 });
    const r = await ext.next();
    expect(r).toEqual({ id: expect.any(String), op: "read", ...READ });
    ext.send({ id: r.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html: "<p>hi</p>" } });
    expect(await answer).toEqual({ final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html: "<p>hi</p>" });
  });

  it("turns an error answer into a SonbalError with its cause", async () => {
    const ext = await pair();
    const a = hub.request(hub.pick()!, "open", { url: "https://example.com/" }, { timeoutMs: 5000 });
    const r1 = await ext.next();
    ext.send({ id: r1.id, ok: false, error: { cause: "blocked_by_policy", message: "that is the admin page" } });
    await expect(a).rejects.toMatchObject({ name: "SonbalError", cause: "blocked_by_policy", message: "that is the admin page" });
    const b = hub.request(hub.pick()!, "open", { url: "https://example.com/" }, { timeoutMs: 5000 });
    const r2 = await ext.next();
    ext.send({ id: r2.id, ok: false, error: { cause: "tab_closed", message: "the tab was closed" } });
    await expect(b).rejects.toMatchObject({ cause: "upstream_error", message: "the tab was closed" });
  });

  it("reassembles a file sent in chunks", async () => {
    const ext = await pair();
    const answer = hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000 });
    const r = await ext.next();
    const parts = [Buffer.from("%PDF-1.7 first "), Buffer.from("second part")];
    parts.forEach((p, seq) => ext.send({ id: r.id, op: "chunk", seq, data: p.toString("base64") }));
    const size = parts[0]!.length + parts[1]!.length;
    ext.send({ id: r.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "file", file: { name: "a.pdf", mime: "application/pdf", size, chunks: 2 } } });
    const result = await answer as { file: { name: string; mime: string; bytes: Uint8Array } };
    expect(result.file.name).toBe("a.pdf");
    expect(result.file.mime).toBe("application/pdf");
    expect(Buffer.from(result.file.bytes).toString()).toBe("%PDF-1.7 first second part");
    expect(result.file).not.toHaveProperty("chunks");
  });

  it("puts a 5 MB page and its frame back together from chunks (a page too large for one 4 MiB frame)", async () => {
    const ext = await pair();
    const big = { req: { ...READ.req, max_bytes: 10 * 1024 * 1024 } };
    const answer = hub.request(hub.pick()!, "read", big, { timeoutMs: 5000 });
    const r = await ext.next();
    // Multi-byte text, so a character is split across chunk boundaries.
    const html = `<html><body><p>${"가나다라 abc ".repeat(400_000)}</p></body></html>`;
    const frame = `<html><body>${"프레임 ".repeat(1000)}</body></html>`;
    expect(Buffer.byteLength(html)).toBeGreaterThan(5_000_000);
    let seq = 0;
    const send = (text: string): number => {
      const bytes = Buffer.from(text);
      let n = 0;
      for (let off = 0; off < bytes.length; off += 1024 * 1024, n++) ext.send({ id: r.id, op: "chunk", seq: seq++, data: bytes.subarray(off, off + 1024 * 1024).toString("base64") });
      return n;
    };
    const htmlChunks = send(html);
    const frameChunks = send(frame);
    expect(htmlChunks).toBe(Math.ceil(Buffer.byteLength(html) / (1024 * 1024)));
    ext.send({ id: r.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html_chunks: htmlChunks, frames: [{ url: "https://f.example/", html_chunks: frameChunks }] } });
    const got = await answer as Record<string, unknown>;
    expect(got).toEqual({ final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html, frames: [{ url: "https://f.example/", html: frame }] });
    expect(hub.connected()).toHaveLength(1);   // the link held
  });

  it("a chunked page with missing chunks or a malformed description is an upstream_error", async () => {
    const ext = await pair();
    const a = hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000 });
    const r1 = await ext.next();
    ext.send({ id: r1.id, op: "chunk", seq: 0, data: Buffer.from("<p>").toString("base64") });
    ext.send({ id: r1.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html_chunks: 2 } });
    await expect(a).rejects.toMatchObject({ cause: "upstream_error", message: "the browser extension sent 1 of 2 page chunk(s)" });
    const b = hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000 });
    const r2 = await ext.next();
    ext.send({ id: r2.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html_chunks: 0, frames: [{ url: 1 }] } });
    await expect(b).rejects.toMatchObject({ cause: "upstream_error", message: "the browser extension sent a malformed page description" });
  });

  it("refuses a file larger than max_bytes with bad_request and cancels the request", async () => {
    const ext = await pair();
    const answer = hub.request(hub.pick()!, "read", { req: { ...READ.req, max_bytes: 10 } }, { timeoutMs: 5000 });
    const r = await ext.next();
    ext.send({ id: r.id, op: "chunk", seq: 0, data: Buffer.alloc(8).toString("base64") });
    ext.send({ id: r.id, op: "chunk", seq: 1, data: Buffer.alloc(8).toString("base64") });
    await expect(answer).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/larger than 10 bytes/) });
    expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r.id });
  });

  it("refuses a file whose chunks do not add up", async () => {
    const ext = await pair();
    const answer = hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000 });
    const r = await ext.next();
    ext.send({ id: r.id, op: "chunk", seq: 0, data: Buffer.from("abc").toString("base64") });
    ext.send({ id: r.id, ok: true, result: { kind: "file", file: { name: "a.bin", mime: "application/octet-stream", size: 3, chunks: 2 } } });
    await expect(answer).rejects.toMatchObject({ cause: "upstream_error" });
  });

  it("sends cancel when the caller aborts or the time runs out", async () => {
    const ext = await pair();
    const ac = new AbortController();
    const aborted = hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000, signal: ac.signal });
    const r1 = await ext.next();
    ac.abort();
    await expect(aborted).rejects.toMatchObject({ cause: "unreachable" });
    expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r1.id });

    const timed = hub.request(hub.pick()!, "read", READ, { timeoutMs: 30 });
    const r2 = await ext.next();
    await expect(timed).rejects.toMatchObject({ cause: "unreachable", message: expect.stringMatching(/did not answer/) });
    expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r2.id });

    const pre = new AbortController();
    pre.abort();
    await expect(hub.request(hub.pick()!, "read", READ, { timeoutMs: 5000, signal: pre.signal })).rejects.toMatchObject({ cause: "unreachable" });
  });

  it("fails a request when the extension disconnects", async () => {
    const ext = await pair();
    const conn = hub.pick()!;
    const answer = hub.request(conn, "read", READ, { timeoutMs: 5000 });
    await ext.next();
    ext.ws.close();
    await expect(answer).rejects.toMatchObject({ cause: "unreachable", message: expect.stringMatching(/disconnected/) });
    await ext.closed;
    await vi.waitFor(() => expect(hub.connected()).toEqual([]));
    await expect(hub.request(conn, "read", READ, { timeoutMs: 5000 })).rejects.toMatchObject({ cause: "unreachable" });
  });
});

describe("assist: the extension asks the daemon to pass a warning (W6 Task 20)", () => {
  const READ = { req: { url: "http://plain.example.com/a", timeout_ms: 30_000, max_bytes: 1000 } };
  const NONCE = "00112233445566778899aabb";
  const ASSIST = { op: "assist", kind: "https_first", title: "plain.example.com", host: "plain.example.com", redirects: [] as string[], wait_ms: 20_000, nonce: NONCE };
  /** Replaces the hub's UI Automation pass with a fake that records its calls. */
  const fakePass = (answer: UiaPassResult = { ok: true }) => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return answer; };
    return calls;
  };

  it("during a read it is waiting on: the pass runs with the read's kind, title and host, and its answer goes back", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: true });
    expect(calls).toEqual([{ kind: "https_first", windowTitle: "plain.example.com", host: "plain.example.com", timeoutMs: UIA_TIMEOUT_MS, marker: workWindowTitle(NONCE) }]);
  });

  it("a pass that failed answers ok false with its cause", async () => {
    fakePass({ ok: false, why: "only on Windows" });
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, kind: "certificate", title: "Privacy error" });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: "only on Windows" });
  });

  it("a pass that failed writes the UI Automation step that failed in the daemon's log; the answer keeps the cause only", async () => {
    fakePass({ ok: false, why: UIA_WHY.noControls, detail: UIA_DETAIL.tabNotFound });
    const info = vi.spyOn(core.log, "info");
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: UIA_WHY.noControls });
    expect(info).toHaveBeenCalledWith(`did not pass Chrome's HTTPS-First warning for plain.example.com: ${UIA_WHY.noControls}${uiaStepNote(UIA_DETAIL.tabNotFound)}`);
    expect(uiaStepNote(UIA_DETAIL.tabNotFound)).toBe(" (UI Automation step: tab_not_found)");
  });

  it("a pass whose press was not seen to work answers pressed: true (the extension waits for the page a little) and logs it", async () => {
    fakePass({ ok: false, why: UIA_WHY.noControls, detail: UIA_DETAIL.continueStayed, pressed: true });
    const info = vi.spyOn(core.log, "info");
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: UIA_WHY.noControls, pressed: true });
    expect(info).toHaveBeenCalledWith(`did not pass Chrome's HTTPS-First warning for plain.example.com: ${UIA_WHY.noControls}${uiaStepNote(UIA_DETAIL.continueStayed)}${PRESSED_NOTE}`);
  });

  it("a certificate pass that raised its window says so in its log line, passed or not; the answer is unchanged (17b)", async () => {
    const info = vi.spyOn(core.log, "info");
    for (const [answer, line] of [
      [{ ok: true, raised: true, restored: true, restore: "done" }, `passed Chrome's certificate warning for plain.example.com in the browser extension's pass window (`],
      [{ ok: false, why: UIA_WHY.noLink, detail: UIA_DETAIL.noProceedLink, raised: true, restored: true, restore: "done" }, `did not pass Chrome's certificate warning for plain.example.com: ${UIA_WHY.noLink}${uiaStepNote(UIA_DETAIL.noProceedLink)}`],
    ] as const) {
      fakePass(answer as UiaPassResult);
      const ext = await pair();
      void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
      const r = await ext.next();
      ext.send({ id: r.id, ...ASSIST, kind: "certificate", title: "Privacy error" });
      expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: answer.ok, ...(answer.ok ? {} : { why: UIA_WHY.noLink }) });
      const logged = info.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith(line));
      expect(logged).toHaveLength(1);
      expect(logged[0]!.endsWith(`${RAISED_NOTE}; the window that was in front was given back`)).toBe(true);
      ext.ws.close();
      await ext.closed;
      await vi.waitFor(() => expect(hub.connected()).toEqual([]));
    }
  });

  it("a pass window left topmost is a warning in the daemon's log (17b)", async () => {
    fakePass({ ok: true, raised: true, leftTopmost: true, restored: true, restore: "done" });
    const warn = vi.spyOn(core.log, "warn");
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, kind: "certificate", title: "Privacy error" });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: true });
    expect(warn).toHaveBeenCalledWith("the pass window for plain.example.com could not be taken out of the topmost band; it stays above the other windows until the browser extension closes it");
  });

  it("a read whose request said warning_pass skip gets no pass: its assist is refused (an older extension may still ask)", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", { req: { ...READ.req, warning_pass: "skip" } }, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    expect(r.req.warning_pass).toBe("skip");
    ext.send({ id: r.id, ...ASSIST, prove: true });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.skip });
    expect(calls).toEqual([]);
  });

  it("assist_note: the tabs the extension put back during its read's pass are counted in the daemon's log", async () => {
    const info = vi.spyOn(core.log, "info");
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, op: "assist_note", put_back: 3 });
    // Malformed notes and notes of no read are ignored.
    for (const bad of [{ id: r.id, op: "assist_note", put_back: -1 }, { id: r.id, op: "assist_note", put_back: 1.5 }, { id: r.id, op: "assist_note" }, { id: "nobody", op: "assist_note", put_back: 1 }]) ext.send(bad);
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(PUT_BACK_LOG(3, "plain.example.com")));
    await new Promise((ok) => setTimeout(ok, 100));
    expect(info.mock.calls.filter(([l]) => String(l).includes("put the pass window's active tab back"))).toHaveLength(1);
    expect(PUT_BACK_LOG(1, "plain.example.com")).toBe("the browser extension put the pass window's active tab back 1 time during the warning pass for plain.example.com");
    expect(PUT_BACK_LOG(3, "plain.example.com")).toBe("the browser extension put the pass window's active tab back 3 times during the warning pass for plain.example.com");
  });

  it("a pass that found Safe Browsing's warning answers with the machine code DANGER (the extension ends the read, final)", async () => {
    fakePass({ ok: false, why: UIA_WHY.danger });
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, kind: "certificate", title: "Privacy error" });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: DANGER });
  });

  it("the pass's time is bounded by what is left of the read", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 12_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST });
    await ext.next();
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(12_000 - ASSIST_RESERVE_MS);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(12_000 - ASSIST_RESERVE_MS - 1_000);
  });

  it("the pass ends at least 1 s inside the extension's own wait for the answer", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, wait_ms: 9_000 });
    await ext.next();
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(9_000 - ASSIST_ANSWER_MS);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(9_000 - ASSIST_ANSWER_MS - 1_000);
  });

  it("only for the site being read, or a host the extension reports its main navigation reached through server redirects", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r1 = await ext.next();
    const r2 = await ext.next();
    ext.send({ id: r1.id, ...ASSIST, title: "third.example.net", host: "third.example.net" });
    expect(await ext.next()).toEqual({ id: r1.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.otherSite });
    ext.send({ id: r2.id, ...ASSIST, title: "moved.example.org", host: "moved.example.org", redirects: ["moved.example.org"] });
    expect(await ext.next()).toEqual({ id: r2.id, op: "assist_done", ok: true });
    expect(calls.map((c) => c.host)).toEqual(["moved.example.org"]);
  });

  it("is refused (ok false, no pass) outside a read: an unknown id, an open request, and a read that already ended", async () => {
    const calls = fakePass();
    const ext = await pair();
    ext.send({ id: "r999", ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: "r999", op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });
    void hub.request(hub.pick()!, "open", { url: "https://example.com/" }, { timeoutMs: 60_000 }).catch(() => {});
    const open = await ext.next();
    ext.send({ id: open.id, ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: open.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });
    const done = hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 });
    const r = await ext.next();
    ext.send({ id: r.id, ok: true, result: { final_url: READ.req.url, status: 200, challenge: "none", kind: "html", html: "<p>hi</p>" } });
    await done;
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });
    expect(calls).toEqual([]);
  });

  it("only once per read, and only for the two warnings it knows", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, kind: "safe_browsing" });
    expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.malformed });
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: true });
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.again });
    expect(calls).toHaveLength(1);
  });

  it("a malformed nonce is refused (the marker could not be the pass's own)", async () => {
    const calls = fakePass();
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    for (const nonce of [undefined, "", "short", "00112233445566778899AABB", "00112233445566778899aabbcc", 42]) {
      ext.send({ id: r.id, ...ASSIST, nonce });
      expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.malformed });
    }
    expect(calls).toEqual([]);
  });

  it("one second ask per pass, only after no_dialog, with the same nonce: it is given the window the first ask proved", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return calls.length === 1 ? { ok: false, why: NO_DIALOG, handle: 4242, pid: 99 } : { ok: true }; };
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: NO_DIALOG });
    ext.send({ id: r.id, ...ASSIST, retry: true, nonce: "ffffffffffffffffffffffff" });
    expect(await ext.next()).toMatchObject({ ok: false, why: ASSIST_REFUSED.again });
    ext.send({ id: r.id, ...ASSIST, retry: true });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: true });
    ext.send({ id: r.id, ...ASSIST, retry: true });
    expect(await ext.next()).toMatchObject({ ok: false, why: ASSIST_REFUSED.again });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ handle: 4242, marker: workWindowTitle(NONCE) });
    expect(calls[0]!.handle).toBeUndefined();
  });

  it("an HTTPS-First first ask that only proves the window is passed on as proveOnly; prove with retry or for a certificate is malformed", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return calls.length === 1 ? { ok: false, why: NO_DIALOG, handle: 4242, pid: 99 } : { ok: true }; };
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    for (const bad of [{ ...ASSIST, prove: true, retry: true }, { ...ASSIST, prove: true, kind: "certificate", title: "Privacy error" }, { ...ASSIST, prove: 1 }]) {
      ext.send({ id: r.id, ...bad });
      expect(await ext.next()).toMatchObject({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.malformed });
    }
    ext.send({ id: r.id, ...ASSIST, prove: true });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: NO_DIALOG });
    ext.send({ id: r.id, ...ASSIST, retry: true });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ proveOnly: true });
    expect(calls[0]!.handle).toBeUndefined();
    expect(calls[1]).toMatchObject({ handle: 4242 });
    expect(calls[1]!.proveOnly).toBeUndefined();
  });

  it("the press and its retry must be for the first ask's warning: the same kind, host and title", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return { ok: false, why: NO_DIALOG, handle: 4242, pid: 99 }; };
    const ext = await pair();
    const READ2 = { req: { ...READ.req, url: "http://plain.example.com/a" } };
    void hub.request(hub.pick()!, "read", READ2, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, prove: true, redirects: ["other.example.com"] });
    expect(await ext.next()).toMatchObject({ why: NO_DIALOG });
    for (const bad of [{ title: "other.example.com" }, { host: "other.example.com", title: "other.example.com" }]) {
      ext.send({ id: r.id, ...ASSIST, redirects: ["other.example.com"], ...bad, retry: true });
      expect(await ext.next()).toMatchObject({ ok: false, why: ASSIST_REFUSED.again });
    }
    ext.send({ id: r.id, ...ASSIST, redirects: ["other.example.com"], retry: true });
    expect(await ext.next()).toMatchObject({ why: NO_DIALOG });
    expect(calls).toHaveLength(2);
    // The window's process from the proof goes with the press.
    expect(calls[1]).toMatchObject({ handle: 4242, pid: 99 });
  });

  it("an assist_note saying the page loaded without a press is logged as such (not as passed)", async () => {
    const info = vi.spyOn(core.log, "info");
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, op: "assist_note", put_back: 0, loaded: true });
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(LOADED_LOG("plain.example.com")));
    expect(info.mock.calls.some(([l]) => String(l).startsWith("passed"))).toBe(false);
  });

  it("a press whose proven window has no known process is refused (fails closed)", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return { ok: false, why: NO_DIALOG, handle: 4242 }; };   // no pid
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, prove: true });
    expect(await ext.next()).toMatchObject({ why: NO_DIALOG });
    ext.send({ id: r.id, ...ASSIST, retry: true });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noProcess });
    expect(calls).toHaveLength(1);
  });

  it("after a proof: the press and its one retry after NO_DIALOG, never a third press", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return { ok: false, why: NO_DIALOG, handle: 4242, pid: 99 }; };
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, ...ASSIST, prove: true });
    expect(await ext.next()).toMatchObject({ why: NO_DIALOG });
    for (let i = 0; i < 2; i++) {
      ext.send({ id: r.id, ...ASSIST, retry: true });
      expect(await ext.next()).toMatchObject({ why: NO_DIALOG });
    }
    ext.send({ id: r.id, ...ASSIST, retry: true });
    expect(await ext.next()).toMatchObject({ ok: false, why: ASSIST_REFUSED.again });
    expect(calls.map((c) => c.handle)).toEqual([undefined, 4242, 4242]);
  });

  it("a second ask without a no_dialog first, or as a first ask, is refused", async () => {
    const calls = fakePass({ ok: false, why: "the warning's buttons were not found" });
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r1 = await ext.next();
    const r2 = await ext.next();
    ext.send({ id: r1.id, ...ASSIST, retry: true });
    expect(await ext.next()).toMatchObject({ id: r1.id, ok: false, why: ASSIST_REFUSED.malformed });
    ext.send({ id: r2.id, ...ASSIST });
    expect(await ext.next()).toMatchObject({ id: r2.id, ok: false });
    ext.send({ id: r2.id, ...ASSIST, retry: true });
    expect(await ext.next()).toMatchObject({ id: r2.id, ok: false, why: ASSIST_REFUSED.again });
    expect(calls).toHaveLength(1);
  });

  it("an extension that is not paired gets no pass: its assist is never read", async () => {
    const calls = fakePass();
    const f = await hello();   // waits to be accepted
    expect(f.first).toEqual({ op: "pending" });
    f.send({ id: "r1", ...ASSIST });
    await expect(f.next()).rejects.toThrow(/no message/);
    expect(calls).toEqual([]);
  });

  it("passes one warning at a time: a second read's pass waits for the first", async () => {
    let release!: () => void;
    const order: string[] = [];
    hub.passWarning = async (o) => {
      order.push(`start ${o.host}`);
      if (o.host === "a.example.com") await new Promise<void>((r) => { release = r; });
      order.push(`end ${o.host}`);
      return { ok: true };
    };
    const ext = await pair();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    const r1 = await ext.next();
    const r2 = await ext.next();
    ext.send({ id: r1.id, ...ASSIST, title: "a.example.com", host: "a.example.com", redirects: ["a.example.com"] });
    ext.send({ id: r2.id, ...ASSIST, title: "b.example.com", host: "b.example.com", redirects: ["b.example.com"] });
    await vi.waitFor(() => expect(order).toEqual(["start a.example.com"]));
    release();
    expect(await ext.next()).toMatchObject({ id: r1.id, ok: true });
    expect(await ext.next()).toMatchObject({ id: r2.id, ok: true });
    expect(order).toEqual(["start a.example.com", "end a.example.com", "start b.example.com", "end b.example.com"]);
  });

  /** Two reads waiting on their passes: the first pass runs until `release()`; `order` says when each started and was answered. */
  async function twoPasses(o: { timeoutMs?: number; waitMs?: number } = {}) {
    let release!: () => void;
    const order: string[] = [];
    const calls: string[] = [];
    hub.passWarning = async (p) => {
      calls.push(p.host);
      order.push(`start ${p.host}`);
      if (p.host === "a.example.com") await new Promise<void>((r) => { release = r; });
      return { ok: true };
    };
    const ext = await pair();
    const ac = new AbortController();
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: 60_000 }).catch(() => {});
    void hub.request(hub.pick()!, "read", READ, { timeoutMs: o.timeoutMs ?? 60_000, signal: ac.signal }).catch(() => {});
    const r1 = await ext.next();
    const r2 = await ext.next();
    ext.send({ id: r1.id, ...ASSIST, title: "a.example.com", host: "a.example.com", redirects: ["a.example.com"] });
    await vi.waitFor(() => expect(order).toEqual(["start a.example.com"]));
    ext.send({ id: r2.id, ...ASSIST, title: "b.example.com", host: "b.example.com", redirects: ["b.example.com"], ...(o.waitMs !== undefined ? { wait_ms: o.waitMs } : {}) });
    return { ext, r1, r2, order, calls, release: () => release(), cancelSecond: () => ac.abort() };
  }

  it("passes never overlap: a second read's pass starts after the first answered", async () => {
    const { ext, r1, r2, order, release } = await twoPasses();
    // What the daemon sends, in the same order list as the passes' starts (the fake extension hears it later).
    const h = hub as unknown as { send: (ws: WebSocket, m: Msg) => void };
    const send = h.send.bind(hub);
    h.send = (ws, m) => { if (m.op === "assist_done") order.push(`answered ${m.id === r1.id ? "a" : "b"}`); send(ws, m); };
    await vi.waitFor(() => expect(core.queue.pending(PASS_LINE)).toMatchObject({ running: { label: "a.example.com" }, waiting: 1 }));
    expect(PASS_LINE).toBe("uia-pass");
    expect(order).toEqual(["start a.example.com"]);
    release();
    expect(await ext.next()).toEqual({ id: r1.id, op: "assist_done", ok: true });
    expect(await ext.next()).toEqual({ id: r2.id, op: "assist_done", ok: true });
    expect(order).toEqual(["start a.example.com", "answered a", "start b.example.com", "answered b"]);
    expect(core.queue.pending(PASS_LINE)).toEqual({ waiting: 0, waiters: [] });
  });

  it("a pass whose read ends while it waits leaves the line and nobody is answered", async () => {
    const { ext, r1, calls, release, cancelSecond } = await twoPasses();
    await vi.waitFor(() => expect(core.queue.pending(PASS_LINE).waiting).toBe(1));
    cancelSecond();   // the read ends (the caller gave up): it leaves the line at once
    expect(core.queue.pending(PASS_LINE).waiting).toBe(0);
    expect(await ext.next()).toMatchObject({ op: "cancel", target: expect.any(String) });
    release();
    expect(await ext.next()).toEqual({ id: r1.id, op: "assist_done", ok: true });
    await expect(ext.next()).rejects.toThrow(/no message/);   // no assist_done for the read that ended
    expect(calls).toEqual(["a.example.com"]);
  });

  it("a pass that would get less than UIA_MIN_MS leaves the line with noTime", async () => {
    // The extension waits 6 s for the answer: the pass must end 1 s inside it and needs UIA_MIN_MS, so it leaves the line at +1 s.
    const { ext, r1, r2, calls, release } = await twoPasses({ waitMs: ASSIST_ANSWER_MS + UIA_MIN_MS + 1_000 });
    const t0 = Date.now();
    expect(await ext.next()).toEqual({ id: r2.id, op: "assist_done", ok: false, why: UIA_WHY.noTime });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(Date.now() - t0).toBeLessThan(2_500);
    expect(core.queue.pending(PASS_LINE)).toMatchObject({ running: { label: "a.example.com" }, waiting: 0 });
    release();
    expect(await ext.next()).toEqual({ id: r1.id, op: "assist_done", ok: true });
    expect(calls).toEqual(["a.example.com"]);
  });

  it("the read's own end bounds the wait in the line too (endsAt − ASSIST_RESERVE_MS − UIA_MIN_MS)", async () => {
    const { ext, r1, r2, calls, release } = await twoPasses({ timeoutMs: ASSIST_RESERVE_MS + UIA_MIN_MS + 1_000 });
    expect(await ext.next()).toEqual({ id: r2.id, op: "assist_done", ok: false, why: UIA_WHY.noTime });
    release();
    expect(await ext.next()).toEqual({ id: r1.id, op: "assist_done", ok: true });
    expect(calls).toEqual(["a.example.com"]);
  });
});

describe("pass.start: an assist of a control tab's pass (B1 Task 17a, F12)", () => {
  const NONCE = "00112233445566778899aabb";
  const ASSIST = { op: "assist", kind: "https_first", title: "plain.example.com", host: "plain.example.com", redirects: [] as string[], wait_ms: 20_000, nonce: NONCE };
  const START = { tabId: 7, kind: "https_first", host: "Plain.Example.com" };

  it("an assist for a pass.start request is accepted and bounded by its end; for a pass.start that ended it is refused noRead; for a control op that is not pass.start it is refused noRead", async () => {
    const calls: Parameters<ExtensionHub["passWarning"]>[0][] = [];
    hub.passWarning = async (o) => { calls.push(o); return { ok: true }; };
    const ext = await pair();
    // The pass.start's own host (lowercase) is the one an assist may name.
    const ac = new AbortController();
    void hub.request(hub.pick()!, "pass.start", START, { timeoutMs: 12_000, signal: ac.signal }).catch(() => {});
    const r = await ext.next();
    expect(r).toMatchObject({ op: "pass.start", tabId: 7, kind: "https_first" });
    ext.send({ id: r.id, ...ASSIST, title: "third.example.net", host: "third.example.net" });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.otherSite });
    ac.abort();
    expect(await ext.next()).toMatchObject({ op: "cancel", target: r.id });
    ext.send({ id: r.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });

    void hub.request(hub.pick()!, "pass.start", START, { timeoutMs: 12_000 }).catch(() => {});
    const r2 = await ext.next();
    ext.send({ id: r2.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r2.id, op: "assist_done", ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutMs).toBeLessThanOrEqual(12_000 - ASSIST_RESERVE_MS);
    expect(calls[0]!.timeoutMs).toBeGreaterThan(12_000 - ASSIST_RESERVE_MS - 1_000);

    void hub.request(hub.pick()!, "dbg.send", { tabId: 7, method: "Page.enable" }, { timeoutMs: CONTROL_TIMEOUT_MS }).catch(() => {});
    const r3 = await ext.next();
    ext.send({ id: r3.id, ...ASSIST });
    expect(await ext.next()).toEqual({ id: r3.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });
    expect(calls).toHaveLength(1);
  });

  it("an assist_note of a pass.start is logged as a read's is", async () => {
    const info = vi.spyOn(core.log, "info");
    const ext = await pair();
    void hub.request(hub.pick()!, "pass.start", START, { timeoutMs: 12_000 }).catch(() => {});
    const r = await ext.next();
    ext.send({ id: r.id, op: "assist_note", put_back: 2 });
    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(PUT_BACK_LOG(2, "plain.example.com")));
  });

  it("two sessions and one read hit HTTPS-First together: the three passes run one after the other in PASS_LINE, each on its own host (Review Focus 6)", async () => {
    const order: string[] = [];
    const releases: (() => void)[] = [];
    hub.passWarning = async (o) => {
      order.push(`start ${o.host}`);
      await new Promise<void>((r) => { releases.push(r); });
      order.push(`end ${o.host}`);
      return { ok: true };
    };
    const ext = await pair();
    const conn = hub.pick()!;
    const one = new ExtensionBackend(hub, conn);
    const two = new ExtensionBackend(hub, conn);
    const passed: unknown[] = [];
    void one.passWarning(7, "https_first", "a.example.com").then((x) => passed.push(x), () => {});
    void two.passWarning(8, "https_first", "b.example.com").then((x) => passed.push(x), () => {});
    void hub.request(conn, "read", { req: { url: "http://c.example.com/", timeout_ms: 30_000, max_bytes: 1000 } }, { timeoutMs: 60_000 }).catch(() => {});
    const reqs = [await ext.next(), await ext.next(), await ext.next()];
    expect(reqs.map((m) => m.op)).toEqual(["pass.start", "pass.start", "read"]);
    const hostOfReq = (m: Msg): string => (m.op === "read" ? "c.example.com" : m.host as string);
    for (const m of reqs) ext.send({ id: m.id, ...ASSIST, title: hostOfReq(m), host: hostOfReq(m) });
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(order.filter((x) => x.startsWith("start"))).toHaveLength(i + 1));
      await new Promise((r) => setTimeout(r, 50));
      // One at a time: the next waits in PASS_LINE until this one answered.
      expect(core.queue.pending(PASS_LINE)).toMatchObject({ running: { label: order.at(-1)!.slice(6) }, waiting: 2 - i });
      releases[i]!();
      const done = await ext.next();
      expect(done).toMatchObject({ op: "assist_done", ok: true });
      for (const m of reqs) if (m.id === done.id) expect(order).toContain(`end ${hostOfReq(m)}`);
    }
    expect(order.map((x) => x.split(" ")[1]).sort()).toEqual(["a.example.com", "a.example.com", "b.example.com", "b.example.com", "c.example.com", "c.example.com"]);
    for (let i = 0; i < 6; i += 2) expect(order[i + 1]).toBe(order[i]!.replace("start", "end"));
    // The backends' pass.start answers come from the extension (nothing answered them yet).
    for (const m of reqs.filter((x) => x.op === "pass.start")) sendAnswer(ext, m.id, { passed: true });
    await vi.waitFor(() => expect(passed).toEqual([{ passed: true }, { passed: true }]));
  });
});

describe("control ops, events and large answers (B1 Task 2)", () => {
  const SEND = { tabId: 3, method: "Page.enable" };
  const control = (conn = hub.pick()!, o: { timeoutMs?: number } = {}): Promise<unknown> => hub.request(conn, "dbg.send", SEND, { timeoutMs: o.timeoutMs ?? CONTROL_TIMEOUT_MS });

  it("lists the control ops", () => {
    expect(CONTROL_OPS).toContain("dbg.send");
    expect(CONTROL_OPS).toHaveLength(20);
    expect(CONTROL_OPS).toContain("pass.start");
    expect(CONTROL_OPS).toContain("clipboard.write");
    expect(CONTROL_OPS).toContain("tab.snapshot");
    expect(CONTROL_OPS).toContain("perms.get");
    expect(CONTROL_OPS).toContain("admin.block");
  });

  it("a control op goes out with its payload and its answer comes back", async () => {
    const ext = await pair();
    const a = control();
    const r = await ext.next();
    expect(r).toEqual({ id: expect.any(String), op: "dbg.send", ...SEND });
    sendAnswer(ext, r.id, { ok: 1 });
    expect(await a).toEqual({ ok: 1 });
  });

  it("a control answer over 1 MB comes in chunks and is parsed whole", async () => {
    const ext = await pair();
    const a = control();
    const r = await ext.next();
    const big = { data: "가나다라 abc ".repeat(150_000), nested: { n: [1, 2, 3] } };   // multi-byte text: a character is split across chunks
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(2 * 1024 * 1024);
    expect(sendChunkedAnswer(ext, r.id, big)).toBe(3);
    expect(await a).toEqual(big);
    expect(hub.connected()).toHaveLength(1);
  });

  it("an answer over 256 MB fails only that request", async () => {
    const ext = await pair();
    const a = control();
    const r = await ext.next();
    const piece = Buffer.alloc(1024 * 1024).toString("base64");
    const count = CONTROL_ANSWER_MAX_BYTES / (1024 * 1024);
    for (let seq = 0; seq < count; seq++) ext.send({ id: r.id, op: "chunk", seq, data: piece });
    ext.send({ id: r.id, op: "chunk", seq: count, data: Buffer.alloc(1).toString("base64") });
    await expect(a).rejects.toMatchObject({ name: "SonbalError", cause: "bad_request", message: "the response is too large (over 256 MB)" });
    expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r.id });
    const b = control();
    const r2 = await ext.next();
    sendAnswer(ext, r2.id, { second: true });
    expect(await b).toEqual({ second: true });
  }, 30_000);

  it("maxBytes in the options replaces the default limit", async () => {
    const ext = await pair();
    const a = hub.request(hub.pick()!, "dbg.send", SEND, { timeoutMs: CONTROL_TIMEOUT_MS, maxBytes: 10 });
    const r = await ext.next();
    ext.send({ id: r.id, op: "chunk", seq: 0, data: Buffer.alloc(11).toString("base64") });
    await expect(a).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/too large/) });
  });

  it("a control op with no answer within 10 s fails with the op and tab", async () => {
    const ext = await pair();
    const a = control();
    const r = await ext.next();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const failed = expect(a).rejects.toMatchObject({ name: "SonbalError", cause: "unreachable", message: "the browser did not answer dbg.send within 10 s (tab 3)" });
    await vi.advanceTimersByTimeAsync(CONTROL_TIMEOUT_MS);
    await failed;
    vi.useRealTimers();
    expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r.id });
    expect(hub.connected()).toHaveLength(1);   // the link stays open
  });

  it("the no-answer text has no tab part when the payload has no tabId", async () => {
    const ext = await pair();
    const a = hub.request(hub.pick()!, "tabs.list", {}, { timeoutMs: 20 });
    await ext.next();
    await expect(a).rejects.toMatchObject({ message: "the browser did not answer tabs.list within 20 ms" });
  });

  describe("events", () => {
    const EV = { kind: "detached", tabId: 3, reason: "target_closed" } as const;
    let seen: { conn: unknown; e: ExtEvent }[];
    beforeEach(() => { seen = []; hub.onEvent((conn, e) => seen.push({ conn, e })); });

    it("events reach onEvent with their connection, and the listener can be removed", async () => {
      const ext = await pair();
      const off = hub.onEvent(() => { throw new Error("a listener that fails does not stop the others"); });
      sendEvent(ext, EV);
      sendEvent(ext, { kind: "cdp", tabId: 3, sessionId: "s1", method: "Page.frameNavigated", params: { a: 1 } });
      sendEvent(ext, { kind: "paused", sessionId: "0123456789ab", label: "client / default" });
      await vi.waitFor(() => expect(seen).toHaveLength(3));
      expect(seen[0]).toEqual({ conn: hub.pick(), e: { op: "ev", ...EV } });
      expect(seen[1]!.e).toMatchObject({ kind: "cdp", method: "Page.frameNavigated", params: { a: 1 } });
      expect(seen[2]!.e).toEqual({ op: "ev", kind: "paused", sessionId: "0123456789ab", label: "client / default" });
      off();
    });

    it("an evs frame's events reach onEvent in order; a bad item is dropped and the rest still come (FC-08)", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      const cdp = (n: number) => ({ kind: "cdp", tabId: 3, method: "Runtime.consoleAPICalled", params: { n } });
      ext.send({ op: "evs", list: [cdp(0), { kind: "cdp", tabId: 3, eid: "x", json_chunks: 2 }, "nonsense", cdp(1), EV] });
      await vi.waitFor(() => expect(seen).toHaveLength(3));
      expect(seen.map((x) => x.e)).toEqual([{ op: "ev", ...cdp(0) }, { op: "ev", ...cdp(1) }, { op: "ev", ...EV }]);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("in a batch"))).toHaveLength(2);
      ext.send({ op: "evs", list: "nope" });
      ext.send({ op: "evs", list: Array.from({ length: EVENT_BATCH_MAX_ITEMS + 1 }, (_, n) => cdp(n)) });
      sendEvent(ext, EV);
      await vi.waitFor(() => expect(seen).toHaveLength(4));
      expect(warn.mock.calls.filter(([m]) => String(m).includes("malformed event batch"))).toHaveLength(2);
    });

    it("a chunked event is reassembled", async () => {
      const ext = await pair();
      const e = { kind: "cdp", tabId: 3, method: "Page.screencastFrame", params: { data: "x".repeat(2_500_000) } } as const;
      expect(sendChunkedEvent(ext, "e1", e)).toBe(3);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]!.e).toEqual({ op: "ev", ...e });
    });

    it("a malformed event is dropped with a warning, and the link stays", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      sendEvent(ext, { kind: "nonsense" });
      sendEvent(ext, { kind: "cdp", tabId: "3", method: 7 });
      sendEvent(ext, { kind: "paused", sessionId: "not-hex", label: "x" });
      ext.send({ op: "ev", eid: "e9", json_chunks: 2 });   // chunks that never came
      sendEvent(ext, EV);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]!.e).toMatchObject({ kind: "detached" });
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("malformed event"))).toHaveLength(4);
      expect(hub.connected()).toHaveLength(1);
    });

    it("a control tab's download event reaches onEvent; one with a wrong field, or a done without its path, is dropped", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      const started = { kind: "download", tabId: 4, id: "17", sessionId: "0123456789ab", state: "started", url: "https://files.example/a.csv", name: "a.csv", mime: "text/csv" } as const;
      const done = { ...started, state: "done", size: 12, path: "/home/user/Downloads/Sonbal/0123456789ab/a.csv" } as const;
      const failed = { ...started, state: "failed", error: "NETWORK_FAILED" } as const;
      sendEvent(ext, { ...started, state: "paused" });
      sendEvent(ext, { ...started, id: 17 });
      sendEvent(ext, { ...done, path: undefined });
      sendEvent(ext, { ...done, size: -1 });
      sendEvent(ext, { ...started, sessionId: "not-a-session" });
      sendEvent(ext, started);
      sendEvent(ext, done);
      sendEvent(ext, failed);
      await vi.waitFor(() => expect(seen).toHaveLength(3));
      expect(seen.map((s) => s.e)).toEqual([{ op: "ev", ...started }, { op: "ev", ...done }, { op: "ev", ...failed }]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("malformed event"))).toHaveLength(5);
    });

    it("an incomplete chunked event is dropped after 30 s", async () => {
      const ext = await pair();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      sendChunkedEvent(ext, "e2", { kind: "cdp", tabId: 3, method: "M", params: { d: "y".repeat(1_500_000) } }, { only: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
      ext.send({ op: "ev", eid: "e2", json_chunks: 2 });   // the first chunk is gone: nothing to put back together
      sendEvent(ext, EV);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]!.e).toMatchObject({ kind: "detached" });
    });
  });

  describe("event assembly bounds and chunk counts", () => {
    const EV = { kind: "detached", tabId: 3, reason: "r" } as const;
    let seen: ExtEvent[];
    beforeEach(() => { seen = []; hub.onEvent((_c, e) => seen.push(e)); });
    const marker = (f: { send(m: unknown): void }, eid: string): void => f.send({ op: "ev", eid, json_chunks: 1 });

    it("the caps are 8 assemblies, 256 MB and 256 chunks", () => {
      expect(EVENT_ASSEMBLIES_MAX).toBe(8);
      expect(EVENT_CHUNKS_TOTAL_MAX_BYTES).toBe(256 * 1024 * 1024);
      expect(MAX_CHUNKS_PER_JSON).toBe(256);
    });

    it("a 9th live assembly drops the oldest, with a warning", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      for (let i = 1; i <= 9; i++) sendChunkedEvent(ext, `e${i}`, EV, { only: 1 });   // one chunk each, no marker yet
      await vi.waitFor(() => expect(warn.mock.calls.some((c) => String(c[0]).includes("too many"))).toBe(true));
      marker(ext, "e1");   // dropped
      marker(ext, "e2");
      marker(ext, "e9");
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("malformed event"))).toHaveLength(2);   // the eviction and e1's missing chunks
    });

    it("event assemblies together may hold 256 MB: the chunk that passes it drops its assembly", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      const piece = Buffer.alloc(1024 * 1024).toString("base64");
      for (let seq = 0; seq < 200; seq++) ext.send({ eid: "a", op: "ev_chunk", seq, data: piece });
      for (let seq = 0; seq < 57; seq++) ext.send({ eid: "b", op: "ev_chunk", seq, data: piece });   // 257 MB in all
      ext.send({ op: "ev", eid: "b", json_chunks: 57 });
      sendEvent(ext, EV);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 20_000 });
      expect(warn.mock.calls.some((c) => String(c[0]).includes("256 MB"))).toBe(true);
      expect(hub.connected()).toHaveLength(1);
    }, 30_000);

    it("an event chunk with a seq of 256 or more drops its assembly", async () => {
      const ext = await pair();
      const warn = vi.spyOn(core.log, "warn");
      ext.send({ eid: "x", op: "ev_chunk", seq: 0, data: Buffer.from("{}").toString("base64") });
      ext.send({ eid: "x", op: "ev_chunk", seq: MAX_CHUNKS_PER_JSON, data: Buffer.from("{}").toString("base64") });
      marker(ext, "x");
      sendEvent(ext, EV);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(warn.mock.calls.some((c) => String(c[0]).includes("too many chunks"))).toBe(true);
    });

    it("a read with a 300 MB limit accepts 300 chunks; one far past its limit is refused naming web.max_bytes", async () => {
      const ext = await pair();
      const read = { req: { url: "http://127.0.0.1:9/page", timeout_ms: 30_000, max_bytes: 300 * 1024 * 1024 } };
      const a = hub.request(hub.pick()!, "read", read, { timeoutMs: 20_000 });
      const r = await ext.next();
      for (let seq = 0; seq < 300; seq++) ext.send({ id: r.id, op: "chunk", seq, data: Buffer.from("x").toString("base64") });
      ext.send({ id: r.id, ok: true, result: { kind: "file", file: { name: "a.bin", mime: "application/octet-stream", size: 300, chunks: 300 } } });
      const got = await a as { file: { bytes: Uint8Array } };
      expect(got.file.bytes.length).toBe(300);
      const b = hub.request(hub.pick()!, "read", read, { timeoutMs: 20_000 });
      const r2 = await ext.next();
      ext.send({ id: r2.id, op: "chunk", seq: 300 + 64, data: Buffer.from("x").toString("base64") });
      await expect(b).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("web.max_bytes") });
    });

    it("an answer chunk with a seq of 256 or more fails that request as too large", async () => {
      const ext = await pair();
      const a = control();
      const r = await ext.next();
      ext.send({ id: r.id, op: "chunk", seq: MAX_CHUNKS_PER_JSON, data: Buffer.from("{}").toString("base64") });
      await expect(a).rejects.toMatchObject({ cause: "bad_request", message: "the response is too large (over 256 MB)" });
    });
  });

  it("the answer budget (P5, small numbers): an answer past the total fails at once bad_request, its later chunks are dropped, a small answer meanwhile succeeds, and the link stays open", async () => {
    expect(ANSWERS_IN_FLIGHT_MAX).toBe(512 * 1024 * 1024);
    // A hub of its own with a 3 MB budget, on a server of its own.
    const budget = new AnswerBudget(3 * 1024 * 1024);
    const own = new ExtensionHub(core, { answers: budget });
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_req, res) => { res.statusCode = 404; res.end(); });
    serveExtension(started.server, own);
    const [mainHub, mainUrl] = [hub, url];
    hub = own;
    url = `ws://127.0.0.1:${started.port}/extension`;
    try {
      const ext = await pair();
      const MB = 1024 * 1024;
      const piece = (fill: number): string => Buffer.alloc(MB, fill).toString("base64");
      const first = control();
      const r1 = await ext.next();
      const second = control();
      const r2 = await ext.next();
      // The first answer holds 2 MB, the second 1 MB: 3 MB in all, which fits.
      ext.send({ id: r1.id, op: "chunk", seq: 0, data: piece(0x61) });
      ext.send({ id: r1.id, op: "chunk", seq: 1, data: piece(0x61) });
      ext.send({ id: r2.id, op: "chunk", seq: 0, data: piece(0x62) });
      // The second's next megabyte would pass the total: it fails at once and is cancelled.
      ext.send({ id: r2.id, op: "chunk", seq: 1, data: piece(0x62) });
      await expect(second).rejects.toMatchObject({ name: "SonbalError", cause: "bad_request", message: "too many large answers at once; try again" });
      expect(await ext.next()).toEqual({ id: expect.any(String), op: "cancel", target: r2.id });
      // Its later chunks are dropped as they come; a small answer meanwhile goes through.
      ext.send({ id: r2.id, op: "chunk", seq: 2, data: piece(0x62) });
      const small = control();
      const r3 = await ext.next();
      sendAnswer(ext, r3.id, { small: true });
      expect(await small).toEqual({ small: true });
      expect(budget.inUse).toBe(2 * MB);
      // The first one is finished and parsed whole; its room is given back.
      const text = JSON.stringify({ big: "x".repeat(2 * MB + 100) });
      ext.send({ id: r1.id, ok: false, error: { cause: "upstream_error", message: "never mind" } });
      await expect(first).rejects.toMatchObject({ message: "never mind" });
      expect(budget.inUse).toBe(0);
      // With room again, a 2 MB answer assembles.
      const again = control();
      const r4 = await ext.next();
      expect(sendChunkedAnswer(ext, r4.id, JSON.parse(text))).toBe(3);
      expect(await again).toEqual(JSON.parse(text));
      expect(budget.inUse).toBe(0);
      expect(hub.connected()).toHaveLength(1);
    } finally {
      hub = mainHub;
      url = mainUrl;
      await own.close();
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
    }
  });

  it("an assist that refers to a control request is refused noRead (only reads, until Task 17) [regression: passes on main]", async () => {
    const ext = await pair();
    const a = control();
    const r = await ext.next();
    ext.send({ id: r.id, op: "assist", kind: "certificate", title: "t", host: "example.com", redirects: [], wait_ms: 30_000, nonce: "0123456789abcdef01234567" });
    expect(await ext.next()).toEqual({ id: r.id, op: "assist_done", ok: false, why: ASSIST_REFUSED.noRead });
    sendAnswer(ext, r.id, {});
    await a;
  });

  it("the hello's userAgent stays on the connection; an older extension sends none", async () => {
    const f = await open(url);
    const mine = nonce();
    f.send({ op: "hello", nonce: mine, build: VERSION, browser: CHROME, userAgent: "Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36" });
    const c = await f.next();
    f.send({ op: "prove", proof: proofOf(hub.secret, "extension", mine, c.nonce) });
    expect((await f.next()).op).toBe("pending");
    const key = hub.pending()[0]!.key;
    hub.accept(key);
    await vi.waitFor(() => expect(hub.pick()).toBeDefined());
    expect(hub.pick()!.userAgent).toBe("Mozilla/5.0 Chrome/157.0.0.0 Safari/537.36");
    f.ws.close();
    await f.closed;
    await pair();
    expect(hub.pick()!.userAgent).toBeUndefined();
  });

  it("a hello saying Chrome lets the extension into file: pages is kept on the connection, shown in the status view and logged once", async () => {
    for (let i = 0; i < 2; i++) {
      const f = await open(url);
      const mine = nonce();
      hub.pairings.openAutoAccept();
      f.send({ op: "hello", nonce: mine, build: VERSION, browser: CHROME, fileAccess: true });
      const c = await f.next();
      f.send({ op: "prove", proof: proofOf(hub.secret, "extension", mine, c.nonce), ...(i > 0 ? { token: first } : {}) });
      const w = await f.next();
      hub.pairings.closeAutoAccept();
      if (i === 0) first = w.token as string;
      await vi.waitFor(() => expect(hub.pick()?.fileAccess).toBe(true));
      const view = extensionView(hub, { dir: "d", port: 1 });
      expect(view.pairings[0]!.file_access).toBe(true);
      f.ws.close();
      await f.closed;
    }
    const text = extensionStatusText({ available: true, ...extensionView(hub, { dir: "d", port: 1 }), pairings: extensionView(hub, { dir: "d", port: 1 }).pairings.map((p) => ({ ...p, last_seen: "2026-01-01T00:00:00Z" })), pending: [] }).join("\n");
    expect(text).toMatch(/Note: the browser's "Allow access to file URLs" is on for this extension/);
    expect(text).toMatch(/still refuses the Sonbal home, \/proc and the master key file/);
    expect(text).not.toMatch(/Warning|unless you need it/);
    const logged = readAll(core.paths.logs).split("\n").filter((l) => l.includes("Allow access to file URLs"));
    expect(logged).toHaveLength(1);
    // It describes the default of an unpacked extension: an informational line, not a warning.
    expect(logged[0]).toContain("INFO");
    // A hello without it (or with something else there) is not file access.
    const e = await pair();
    expect(hub.pick()!.fileAccess).toBeUndefined();
    expect(extensionView(hub, { dir: "d", port: 1 }).pairings.some((p) => p.file_access === true)).toBe(false);
    e.ws.close();
  });

  it("a hello with a userAgent that is not text, or too long, is accepted without it", async () => {
    for (const bad of [5, "x".repeat(501), String.fromCharCode(97, 1, 98)]) {
      const f = await open(url);
      const mine = nonce();
      f.send({ op: "hello", nonce: mine, build: VERSION, browser: CHROME, userAgent: bad });
      const c = await f.next();
      expect(c.op).toBe("challenge");
      f.ws.close();
      await f.closed;
    }
    const e = await pair();
    expect(hub.pick()!.userAgent).toBeUndefined();
    e.ws.close();
  });

});
