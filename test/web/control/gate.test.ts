import { connect } from "node:net";
import { request, type IncomingHttpHeaders } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { acceptRequest, CdpGate, dropGateSecret, gateVersion, newGateSecret, secretEquals, type GateTarget } from "../../../src/web/control/gate.js";
import { startControl } from "../../../src/web/control/sessions.js";
import { tabOf } from "../../helpers/fake-backend.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { readAll, testCore } from "../../helpers/test-core.js";
import type { TabInfo } from "../../../src/web/extension/protocol.js";

type Core = Awaited<ReturnType<typeof testCore>>;
let core: Core;
let gate: CdpGate | undefined;
let port: number;
const secrets: string[] = [];

class Target implements GateTarget {
  connected: WebSocket[] = [];
  /** The options each connection came with (the engine alias's tag). */
  connectedWith: ({ engine?: string } | undefined)[] = [];
  tabList: TabInfo[] = [];
  readonly ends = new AbortController();
  get endSignal(): AbortSignal { return this.ends.signal; }
  constructor(readonly secret: string) {}
  version() { return { product: "Chrome/157.0.7000.12", userAgent: "UA-157", revision: "@0" }; }
  targets(): TabInfo[] { return this.tabList; }
  connect(ws: WebSocket, o?: { engine?: string }): void {
    this.connected.push(ws);
    this.connectedWith.push(o);
    ws.on("message", (d) => { const m = JSON.parse(String(d)) as { id: number }; ws.send(JSON.stringify({ id: m.id, result: { ok: true } })); });
    ws.send(JSON.stringify({ method: "Hello.there", params: {} }));
  }
}
let target: Target;

async function boot(): Promise<void> {
  core = await testCore();
  target = new Target(newGateSecret(core.redactor));
  secrets.push(target.secret);
  gate = new CdpGate(core, (s) => (secretEquals(s, target.secret) ? target : undefined));
  port = await gate.listen();
}

beforeEach(boot);
afterEach(async () => { vi.useRealTimers(); await gate?.close(); await core.close(); secrets.length = 0; });

interface Res { status: number; body: string; headers: IncomingHttpHeaders }
function get(path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = "";
      res.on("data", (c) => { body += String(c); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}
const base = (): string => `/cdp/${target.secret}`;
const log = (): string => readAll(core.paths.logs);

describe("acceptRequest", () => {
  const ok = { remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:9" } as IncomingHttpHeaders, url: `/cdp/${"a".repeat(43)}/json/list?x=1` };

  it("accepts the four conditions and splits the path into the secret and the rest", () => {
    expect(acceptRequest(ok, 9)).toEqual({ ok: true, secret: "a".repeat(43), rest: "/json/list" });
    expect(acceptRequest({ ...ok, remoteAddress: "::1", headers: { host: "localhost:9" }, url: `/cdp/${"a".repeat(43)}` }, 9)).toEqual({ ok: true, secret: "a".repeat(43), rest: "" });
    expect(acceptRequest({ ...ok, remoteAddress: "::ffff:127.0.0.1" }, 9).ok).toBe(true);
  });

  it("refuses a non-loopback peer", () => {
    for (const remoteAddress of ["10.0.0.5", "192.0.2.1", "::ffff:10.0.0.5", "2001:db8::1", undefined]) {
      expect(acceptRequest({ ...ok, ...(remoteAddress !== undefined ? { remoteAddress } : { remoteAddress: undefined }) }, 9)).toEqual({ ok: false, status: 403 });
    }
  });

  it("refuses any Origin header, an empty one too", () => {
    for (const origin of ["chrome-extension://abcdefghijklmnop", "null", "http://127.0.0.1:9", ""]) {
      expect(acceptRequest({ ...ok, headers: { ...ok.headers, origin } }, 9)).toEqual({ ok: false, status: 403 });
    }
  });

  it("refuses a Host other than 127.0.0.1:<port> or localhost:<port>", () => {
    for (const host of ["evil.example:9", "127.0.0.1:10", "[::1]:9", "127.0.0.1", "localhost", "localhost:9.evil.example", ""]) {
      expect(acceptRequest({ ...ok, headers: { host } }, 9)).toEqual({ ok: false, status: 403 });
    }
    expect(acceptRequest({ ...ok, headers: {} }, 9)).toEqual({ ok: false, status: 403 });
    expect(acceptRequest({ ...ok, headers: { host: "LOCALHOST:9" } }, 9).ok).toBe(true);
  });

  it("answers 404 for a path that does not carry a secret segment", () => {
    for (const url of [undefined, "/", "/cdp", "/cdp/", "/cdpx/abc", "/json/version", "//cdp/abc"]) {
      expect(acceptRequest({ ...ok, ...(url !== undefined ? { url } : { url: undefined }) }, 9)).toEqual({ ok: false, status: 404 });
    }
  });
});

describe("secrets", () => {
  it("are 43 base64url characters from 32 random bytes and registered with the redactor until dropped", async () => {
    const a = newGateSecret(core.redactor);
    const b = newGateSecret(core.redactor);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(core.redactor.redact(`x ${a} y`)).not.toContain(a);
    dropGateSecret(core.redactor, a);
    expect(core.redactor.redact(`x ${a} y`)).toContain(a);
    dropGateSecret(core.redactor, b);
  });

  it("compare in constant time: equal strings match, any difference or a length difference does not", () => {
    const s = newGateSecret(core.redactor);
    expect(secretEquals(s, s)).toBe(true);
    expect(secretEquals(s, `${s.slice(0, 42)}${s.endsWith("A") ? "B" : "A"}`)).toBe(false);
    expect(secretEquals(s, s.slice(0, 42))).toBe(false);
    expect(secretEquals(s, `${s}A`)).toBe(false);
    expect(secretEquals(s, "")).toBe(false);
    dropGateSecret(core.redactor, s);
  });
});

describe("the gate", () => {
  it("binds a loopback port of its own that is not the admin port, and names the endpoints", () => {
    expect(gate!.port).toBe(port);
    expect(port).not.toBe(core.config.get().admin.port);
    expect(gate!.endpoint("S")).toEqual({ ws: `ws://127.0.0.1:${port}/cdp/S/devtools/browser`, http: `http://127.0.0.1:${port}/cdp/S` });
  });

  it("refuses a bad Host and any Origin over HTTP", async () => {
    expect((await get(`${base()}/json/version`, { Host: "evil.example:" + port })).status).toBe(403);
    expect((await get(`${base()}/json/version`, { Host: `127.0.0.1:${port + 1}` })).status).toBe(403);
    expect((await get(`${base()}/json/version`, { Host: `[::1]:${port}` })).status).toBe(403);
    expect((await get(`${base()}/json/version`, { Origin: "chrome-extension://abcdefghijklmnop" })).status).toBe(403);
    expect((await get(`${base()}/json/version`, { Origin: "null" })).status).toBe(403);
    expect((await get(`${base()}/json/version`, { Host: `localhost:${port}` })).status).toBe(200);
  });

  it("refuses any Origin and a bad Host on the upgrade too", async () => {
    const url = `ws://127.0.0.1:${port}${base()}/devtools/browser`;
    await expect(CdpClient.connect(url, { headers: { Origin: "chrome-extension://abcdefghijklmnop" } })).rejects.toThrow("403");
    await expect(CdpClient.connect(url, { headers: { Origin: "null" } })).rejects.toThrow("403");
    await expect(CdpClient.connect(url, { headers: { Host: "evil.example" } })).rejects.toThrow("403");
    expect(target.connected).toHaveLength(0);
  });

  it("a wrong secret and an unknown path both get 404 with the same body", async () => {
    const flipped = target.secret.slice(0, 42) + (target.secret.endsWith("A") ? "B" : "A");
    const wrong = await get(`/cdp/${flipped}/json/version`);
    const unknown = await get(`${base()}/nothing/here`);
    const bare = await get("/");
    const short = await get(`/cdp/${target.secret.slice(0, 10)}/json/version`);
    for (const r of [wrong, unknown, bare, short]) expect(r.status).toBe(404);
    expect(new Set([wrong.body, unknown.body, bare.body, short.body]).size).toBe(1);
    const url = `ws://127.0.0.1:${port}/cdp/${flipped}/devtools/browser`;
    await expect(CdpClient.connect(url)).rejects.toThrow("404");
  });

  it("a secret the lookup stops knowing gets the 404 at once", async () => {
    const s = target.secret;
    gate = await replaceLookup(() => undefined);
    expect((await get(`/cdp/${s}/json/version`)).status).toBe(404);
  });

  it("/json/version names the secret path in webSocketDebuggerUrl and the backend's product and user agent", async () => {
    const r = await get(`${base()}/json/version`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(r.body)).toEqual({
      Browser: "Chrome/157.0.7000.12", "Protocol-Version": "1.3", "User-Agent": "UA-157", "V8-Version": "", "WebKit-Version": "",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp/${target.secret}/devtools/browser`,
    });
  });

  it("/json/list and /json list the owner's attachable owned tabs as {id, type, title, url} with no page endpoint", async () => {
    target.tabList = [
      tabOf(1, { targetId: "AAA", title: "One", url: "https://one.example/" }),
      tabOf(2, { targetId: "BBB", title: "Not attachable", url: "chrome://settings", attachable: false }),
      tabOf(3, { targetId: "CCC", title: "Three", url: "https://three.example/" }),
      tabOf(4, { targetId: undefined, title: "No target yet" }),
    ];
    const want = [
      { id: "AAA", type: "page", title: "One", url: "https://one.example/" },
      { id: "CCC", type: "page", title: "Three", url: "https://three.example/" },
    ];
    for (const p of ["/json/list", "/json", "/json/list/", "/json/"]) {
      const r = await get(`${base()}${p}`);
      expect(r.status, p).toBe(200);
      expect(JSON.parse(r.body)).toEqual(want);
      expect(r.body).not.toContain("webSocketDebuggerUrl");
    }
    target.tabList = [];
    expect(JSON.parse((await get(`${base()}/json/list`)).body)).toEqual([]);
  });

  it("/json/list shows each secret only its own tabs", async () => {
    const other = new Target(newGateSecret(core.redactor));
    other.tabList = [tabOf(9, { targetId: "OTHER" })];
    target.tabList = [tabOf(1, { targetId: "MINE" })];
    gate = await replaceLookup((s) => (secretEquals(s, target.secret) ? target : secretEquals(s, other.secret) ? other : undefined));
    expect(JSON.parse((await get(`${base()}/json/list`)).body).map((t: { id: string }) => t.id)).toEqual(["MINE"]);
    expect(JSON.parse((await get(`/cdp/${other.secret}/json/list`)).body).map((t: { id: string }) => t.id)).toEqual(["OTHER"]);
    dropGateSecret(core.redactor, other.secret);
  });

  it("everything else is 404: other routes, other methods, a plain GET on the browser endpoint", async () => {
    for (const p of ["/json/new", "/json/protocol", "/json/activate/AAA", "/devtools/browser", "/other"]) expect((await get(`${base()}${p}`)).status, p).toBe(404);
    expect((await get(`${base()}/json/version`, {}, "POST")).status).toBe(404);
    expect((await get(`${base()}/json/list`, {}, "PUT")).status).toBe(404);
  });

  it("an upgrade on /devtools/browser goes to target.connect; any other upgrade path is 404", async () => {
    const c = await CdpClient.connect(gate!.endpoint(target.secret).ws);
    expect((await c.waitFor("Hello.there")).method).toBe("Hello.there");
    expect(await c.send("Browser.getVersion")).toEqual({ ok: true });
    expect(target.connected).toHaveLength(1);
    c.close();
    await expect(CdpClient.connect(`ws://127.0.0.1:${port}${base()}/devtools/page/AAA`)).rejects.toThrow("404");
    expect(target.connected).toHaveLength(1);
  });

  it("internal(\"reader\"): a scope of the daemon's own behind the same four checks, with a masked secret of its own until it is dropped", async () => {
    const reader = new Target("unused");
    const door = gate!.internal("reader", reader);
    const secret = /\/cdp\/([^/]+)\/devtools\/browser$/.exec(door.ws)![1]!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secret).not.toBe(target.secret);
    expect(core.redactor.redact(`x ${secret} y`)).not.toContain(secret);
    await expect(CdpClient.connect(door.ws, { headers: { Origin: "null" } })).rejects.toThrow("403");
    const c = await CdpClient.connect(door.ws);
    expect((await c.waitFor("Hello.there")).method).toBe("Hello.there");
    expect(reader.connected).toHaveLength(1);
    expect(target.connected).toHaveLength(0);   // the sessions' own lookup never saw it
    c.close();
    door.drop();
    door.drop();   // twice is once
    expect(core.redactor.redact(`x ${secret} y`)).toContain(secret);
    await expect(CdpClient.connect(door.ws)).rejects.toThrow("404");
    expect((await get(`/cdp/${secret}/json/version`)).status).toBe(404);
  });

  describe("the engine alias (B2 Task 4, S4)", () => {
    const secretOf = (ws: string): string => /\/cdp\/([^/]+)\/devtools\/browser$/.exec(ws)![1]!;

    it("a connection on the engine alias reaches connect() with the tag; one on the plain secret has none", async () => {
      const alias = gate!.alias(target, "agent-browser");
      const secret = secretOf(alias.ws);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(secret).not.toBe(target.secret);
      expect(alias.http).toBe(`http://127.0.0.1:${port}/cdp/${secret}`);
      const engine = await CdpClient.connect(alias.ws);
      expect(await engine.send("Browser.getVersion")).toEqual({ ok: true });
      const plain = await CdpClient.connect(gate!.endpoint(target.secret).ws);
      await plain.waitFor("Hello.there");
      expect(target.connectedWith).toEqual([{ engine: "agent-browser" }, undefined]);
      const run = gate!.alias(target, "browser_run");
      const child = await CdpClient.connect(run.ws);
      await child.waitFor("Hello.there");
      expect(target.connectedWith.at(-1)).toEqual({ engine: "browser_run" });
      // The alias gets the same four checks as the plain secret.
      await expect(CdpClient.connect(alias.ws, { headers: { Origin: "null" } })).rejects.toThrow("403");
      for (const c of [engine, plain, child]) c.close();
      alias.drop();
      run.drop();
    });

    it("the alias dies with the session (404 after end), and is masked while it lives", async () => {
      const alias = gate!.alias(target, "agent-browser");
      const secret = secretOf(alias.ws);
      expect(core.redactor.redact(`x ${secret} y`)).not.toContain(secret);
      expect((await get(`/cdp/${secret}/json/version`)).status).toBe(200);
      // The session ends: its end signal drops the alias.
      target.ends.abort();
      expect(core.redactor.redact(`x ${secret} y`)).toContain(secret);
      expect((await get(`/cdp/${secret}/json/version`)).status).toBe(404);
      await expect(CdpClient.connect(alias.ws)).rejects.toThrow("404");
      alias.drop();   // the tool session's drop after the session's own is a no-op
      // No alias is given for a session that already ended.
      expect(() => gate!.alias(target, "agent-browser")).toThrow(/ended/);
    });

    it("an alias of a session the lookup no longer knows is refused and dropped at its next request", async () => {
      const other = new Target(newGateSecret(core.redactor));
      let live = true;
      gate = await replaceLookup((s) => (secretEquals(s, target.secret) ? target : live && secretEquals(s, other.secret) ? other : undefined));
      const alias = gate.alias(other, "browser_run");
      const secret = secretOf(alias.ws);
      expect((await get(`/cdp/${secret}/json/list`)).status).toBe(200);
      live = false;
      expect((await get(`/cdp/${secret}/json/list`)).status).toBe(404);
      expect(core.redactor.redact(`x ${secret} y`)).toContain(secret);
      live = true;
      // Dropped for good: the session coming back does not open the old alias again.
      expect((await get(`/cdp/${secret}/json/list`)).status).toBe(404);
      dropGateSecret(core.redactor, other.secret);
    });

    it("/json/version under the alias names the alias address", async () => {
      const alias = gate!.alias(target, "agent-browser");
      const r = await get(`/cdp/${secretOf(alias.ws)}/json/version`);
      expect(JSON.parse(r.body)).toMatchObject({ Browser: "Chrome/157.0.7000.12", webSocketDebuggerUrl: alias.ws });
      alias.drop();
      expect((await get(`/cdp/${secretOf(alias.ws)}/json/version`)).status).toBe(404);
    });
  });

  it("close() ends open sockets and stops listening", async () => {
    const c = await CdpClient.connect(gate!.endpoint(target.secret).ws);
    const closed = new Promise<void>((r) => c.ws.once("close", () => r()));
    await gate!.close();
    await closed;
    expect(gate!.port).toBeUndefined();
    await expect(get("/")).rejects.toThrow();
    await gate!.close();   // twice is fine
  });
});

async function replaceLookup(lookup: (s: string) => GateTarget | undefined): Promise<CdpGate> {
  await gate!.close();
  const g = new CdpGate(core, lookup);
  port = await g.listen();
  return g;
}

describe("the log", () => {
  it("the secret never reaches the log: refused and accepted requests leave none of it, and a line that did carry it is masked", async () => {
    await get(`${base()}/json/version`);
    await get(`${base()}/json/version`, { Origin: "null" });
    await get(`${base()}/json/version`, { Host: "evil.example" });
    await get(`/cdp/${target.secret.slice(0, 42)}x/json/version`);
    await CdpClient.connect(`ws://127.0.0.1:${port}${base()}/devtools/browser`, { headers: { Origin: "null" } }).catch(() => undefined);
    await gate!.close();   // flushes any counted refusals
    core.log.info(`oops ${target.secret}`);
    const text = log();
    expect(text).not.toContain(target.secret);
    expect(text).toContain("oops");
    expect(text).toMatch(/refused \d+ CDP requests?/);
  });

  it("refusals are logged at most once a minute, as a count with their reasons", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const count = (): number => (log().match(/refused \d+ CDP request/g) ?? []).length;
    for (let i = 0; i < 3; i++) await get(`${base()}/json/version`, { Host: "evil.example" });
    expect(count()).toBe(1);
    expect(log()).toContain("refused 1 CDP request (bad Host)");
    vi.setSystemTime(new Date("2030-01-01T00:00:59Z"));
    await get(`${base()}/json/version`, { Origin: "null" });
    expect(count()).toBe(1);
    vi.setSystemTime(new Date("2030-01-01T00:01:01Z"));
    await get(`${base()}/json/version`, { Host: "evil.example" });
    expect(count()).toBe(2);
    expect(log()).toContain("refused 4 CDP requests (bad Host, bad Origin)");
  });

  it("pending counts are written when the gate closes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    for (let i = 0; i < 3; i++) await get(`${base()}/json/version`, { Origin: "null" });
    await gate!.close();
    expect(log()).toContain("refused 2 CDP requests (bad Origin)");
  });
});

describe("gateVersion", () => {
  it("maps a backend's version to the gate's values", () => {
    expect(gateVersion({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: "UA" })).toEqual({ product: "Chrome/157.0.7000.12", userAgent: "UA", revision: "@0" });
  });
  it("synthesizes a user agent from the version when the backend sent none", () => {
    expect(gateVersion({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: "" }).userAgent)
      .toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.7000.12 Safari/537.36");
  });
});

describe("startControl", () => {
  it("a hub without a browser of its own opens no gate and no port (B5: with one it does, see hub-control.test.ts); a PC's gate listens on a port of its own", async () => {
    const bare = await testCore({ config: `web:
  browser:
    path: ${JSON.stringify("/nowhere/at/all/chromium")}
` });
    try { expect(await startControl(bare, { hubMode: true })).toBeUndefined(); } finally { await bare.close(); }
    const c = await startControl(core, { hubMode: false });
    expect(c?.gate.port).toBeGreaterThan(0);
    expect(c!.gate.port).not.toBe(core.config.get().admin.port);
    expect(c!.gate.port).not.toBe(port);
    const r = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: c!.gate.port, path: "/", headers: { Host: `127.0.0.1:${c!.gate.port}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject); req.end();
    });
    expect(r).toBe(404);
    await c!.sessions.close();
    await c!.gate.close();
  });
});

describe("robustness", () => {
  function halfOpen(path: string, headers: string): Promise<{ socket: ReturnType<typeof connect>; status: Promise<string> }> {
    return new Promise((resolve) => {
      const socket = connect({ host: "127.0.0.1", port, allowHalfOpen: true }, () => {
        socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n`);
        resolve({ socket, status: new Promise((r) => socket.once("data", (d) => r(String(d).split("\r\n")[0]!))) });
      });
      socket.on("error", () => {});
    });
  }
  const within = (p: Promise<unknown>, ms: number): Promise<string> =>
    Promise.race([p.then(() => "closed"), new Promise<string>((r) => setTimeout(() => r("hung"), ms))]);

  it("close() does not hang on a refused upgrade whose client keeps its side open", async () => {
    const a = await halfOpen(`${base()}/devtools/browser`, "Origin: null\r\n");
    expect(await a.status).toContain("403");
    const b = await halfOpen(`/cdp/${"A".repeat(43)}/devtools/browser`, "");
    expect(await b.status).toContain("404");
    expect(await within(gate!.close(), 1000)).toBe("closed");
    a.socket.destroy(); b.socket.destroy();
  });

  it("close() destroys an upgrade socket that never finished its request", async () => {
    const s = connect({ host: "127.0.0.1", port: port, allowHalfOpen: true });
    s.on("error", () => {});
    await new Promise((r) => s.once("connect", r));
    expect(await within(gate!.close(), 1000)).toBe("closed");
    s.destroy();
  });

  it("a throwing target answers 500 (without the URL) and the gate keeps serving", async () => {
    target.version = () => { throw new Error("boom"); };
    const r = await get(`${base()}/json/version`);
    expect(r.status).toBe(500);
    expect(r.body).not.toContain(target.secret);
    target.targets = () => { throw new Error("boom"); };
    expect((await get(`${base()}/json/list`)).status).toBe(500);
    target.connect = () => { throw new Error("boom"); };
    const c = await CdpClient.connect(gate!.endpoint(target.secret).ws);
    await new Promise<void>((r) => (c.ws.readyState === c.ws.CLOSED ? r() : c.ws.once("close", () => r())));   // the gate ends it
    gate = await replaceLookup(() => { throw new Error("boom"); });
    expect((await get(`/cdp/${"A".repeat(43)}/json/version`)).status).toBe(500);
    expect((await get("/")).status).toBe(404);
  });

  it("the refusal count is written on time by a timer, without another refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    for (let i = 0; i < 3; i++) await get(`${base()}/json/version`, { Origin: "null" });
    expect(log()).toContain("refused 1 CDP request (bad Origin)");
    expect(log()).not.toContain("refused 2");
    await vi.advanceTimersByTimeAsync(60_001);
    expect(log()).toContain("refused 2 CDP requests (bad Origin)");
  });
});
