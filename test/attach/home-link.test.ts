// The encrypted home link: a hub on one port for plain HTTP and TLS with a per-PC key, and the PC's fetch that uses it
// and falls back to the public address (design 2026-12-22-home-link).
import { createServer, type Server } from "node:http";
import { createServer as createSecure, request } from "node:https";
import { connect, createServer as createNet, type AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeLink } from "../../src/attach/home-link.js";
import { HOME_GROUPS, HOME_SEAL_SLOT, HOME_TLS } from "../../src/home-tls.js";
import { HomeKeys, serveHomeLink } from "../../src/server/home-link.js";
import { sealContext, TransportKey } from "../../src/server/transport-key.js";
import { testCore } from "../helpers/test-core.js";
import { makeLeaf } from "../helpers/certs.js";

const closers: Array<() => unknown> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });
const listen = async (s: Server | ReturnType<typeof createNet>): Promise<number> => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r())); return (s.address() as AddressInfo).port; };

/** A hub: the public address is a second, plain port of the same handler, so the test can tell the ways apart. */
async function hub() {
  const core = await testCore();
  closers.push(() => core.close());
  const key = await TransportKey.open(core.vault);
  const known = new Set(["pc1"]);
  let keys = new HomeKeys((id) => known.has(id));
  const got: Array<{ way: string; path: string; host: string; body: string }> = [];
  const seen = { registered: 0 };
  const handler = (way: string) => (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const secure = "encrypted" in req.socket;
      got.push({ way: secure ? "home" : way, path: req.url!, host: String(req.headers.host), body });
      if (req.url === "/node/push") {
        const b = JSON.parse(body);
        keys.set("pc1", Buffer.from(key.open(b.sealed, sealContext(HOME_SEAL_SLOT, "pc1")), "base64url"));
        seen.registered++;
        return void res.end(JSON.stringify({ ok: true, hosts }));
      }
      if (req.url === "/node/cut") { res.write("part"); setTimeout(() => res.destroy(), 20); return; }
      if (req.url === "/node/empty") return void res.writeHead(204).end();
      if (req.url === "/node/slow") { res.write("data: 1\n\n"); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ way: secure ? "home" : way, auth: req.headers.authorization, method: req.method }));
    });
  };
  const lan = createServer(handler("lan-plain"));
  const wrap = (): void => serveHomeLink(lan, { get: (id: string) => keys.get(id) } as HomeKeys, handler("home"));
  wrap();
  const lanPort = await listen(lan);
  const pub = createServer(handler("public"));
  const base = `http://127.0.0.1:${await listen(pub)}`;
  let hosts = [`127.0.0.1:${lanPort}`];
  closers.push(() => { lan.closeAllConnections(); lan.close(); pub.closeAllConnections(); pub.close(); });
  return {
    base, lan, lanPort, got, seen, known, key,
    setHosts: (h: string[]) => { hosts = h; },
    forget: () => { keys = new HomeKeys((id) => known.has(id)); lan.closeAllConnections(); },
    link: (o: Partial<ConstructorParameters<typeof HomeLink>[0]> = {}) => {
      const l = new HomeLink({ base, nodeId: () => "pc1", token: () => "tok", enabled: () => true, hubKey: async () => key.publicJwk(), ...o });
      closers.push(() => l.stop());
      return l;
    },
  };
}

describe("home link", () => {
  it("hands over a sealed key once and then sends requests on the home network, encrypted, with the hub's own host name", async () => {
    const h = await hub();
    const changes: string[] = [];
    const l = h.link({ onChange: (s, a) => changes.push(`${s} ${a ?? ""}`) });
    await l.start();
    expect([l.state, l.where, h.seen.registered]).toEqual(["up", `127.0.0.1:${h.lanPort}`, 1]);
    const r = await l.fetch(`${h.base}/node/x?a=1`, { method: "POST", headers: { authorization: "Bearer tok" }, body: '{"가":1}' });
    expect(await r.json()).toEqual({ way: "home", auth: "Bearer tok", method: "POST" });
    expect(h.got.at(-1)).toEqual({ way: "home", path: "/node/x?a=1", host: new URL(h.base).host, body: '{"가":1}' });
    expect((await l.fetch(`${h.base}/node/empty`)).status).toBe(204);
    expect(changes).toEqual([`up 127.0.0.1:${h.lanPort}`]);
    // The key itself never went over the public way in the open.
    expect(h.got[0]!.path).toBe("/node/push");
    expect(Object.keys(JSON.parse(h.got[0]!.body).sealed)).toContain("ct");
  });
  it("uses TLS 1.3 with a post-quantum key exchange where the runtime has one", async () => {
    const h = await hub();
    const keys = new HomeKeys(() => true), k = randomBytes(32);
    keys.set("x", k);
    const s = createServer(); serveHomeLink(s, keys, (_q, r) => { r.end("ok"); });
    const port = await listen(s); closers.push(() => { s.closeAllConnections(); s.close(); });
    const info = await new Promise<string[]>((resolve, reject) => {
      const q = request({ ...HOME_TLS, host: "127.0.0.1", port, path: "/node/a", pskCallback: () => ({ psk: k, identity: "x" }), agent: false } as never, (r) => {
        const t = r.socket as import("node:tls").TLSSocket; r.resume(); resolve([t.getProtocol()!, (t.getEphemeralKeyInfo() as { name: string }).name]);
      });
      q.on("error", reject); q.end();
    });
    expect(info).toEqual(["TLSv1.3", HOME_GROUPS.split(":")[0]]);
    void h;
  });
  it("plain HTTP on the same port works as before, and the encrypted way serves only /node/", async () => {
    const h = await hub();
    expect(await (await fetch(`http://127.0.0.1:${h.lanPort}/health`)).json()).toMatchObject({ way: "lan-plain" });
    const l = h.link(); await l.start();
    expect((await l.fetch(`${h.base}/admin`)).status).toBe(404);
  });
  it("goes to the public address when the home one is gone, without a lost or doubled request, and comes back", async () => {
    const h = await hub();
    const l = h.link(); await l.start();
    h.lan.closeAllConnections(); await new Promise((r) => h.lan.close(r));
    const r = await l.fetch(`${h.base}/node/write`, { method: "POST", body: "1" });
    expect(await r.json()).toMatchObject({ way: "public" });
    expect(h.got.filter((g) => g.path === "/node/write")).toHaveLength(1);
    expect(l.state).toBe("down");
    await new Promise<void>((res) => h.lan.listen(h.lanPort, "127.0.0.1", () => res()));
    await l.check();
    expect(l.state).toBe("up");
    expect(h.seen.registered).toBe(1);
  });
  it("looks again by itself soon after it went down", async () => {
    const h = await hub();
    const l = h.link({ recheckMs: 300 }); await l.start();
    h.lan.closeAllConnections(); await new Promise((r) => h.lan.close(r));
    await (await l.fetch(`${h.base}/node/x`, { method: "POST", body: "1" })).text();
    expect(l.state).toBe("down");
    await new Promise<void>((res) => h.lan.listen(h.lanPort, "127.0.0.1", () => res()));
    await vi.waitFor(() => expect(l.state).toBe("up"), { timeout: 5_000 });
  });

  it("one connection that is slow while others get through does not take the link down; silence for a while does", async () => {
    const h = await hub(), l = h.link(); await l.start();
    await (await l.fetch(`${h.base}/node/a`, { method: "POST", body: "1" })).text(); expect(l.state).toBe("up");
    // From here the port takes connections and says nothing, as a computer does that is too busy.
    h.lan.closeAllConnections(); await new Promise((r) => h.lan.close(r));
    const silent = createNet(() => {}); await new Promise<void>((r) => silent.listen(h.lanPort, "127.0.0.1", () => r())); closers.push(() => { silent.close(); });
    expect(await (await l.fetch(`${h.base}/node/b`, { method: "POST", body: "1" })).json()).toMatchObject({ way: "public" }); expect(l.state).toBe("up");
    const real = Date.now, late = vi.spyOn(Date, "now").mockImplementation(() => real() + 10_000);
    expect(await (await l.fetch(`${h.base}/node/c`, { method: "POST", body: "1" })).json()).toMatchObject({ way: "public" }); late.mockRestore(); expect(l.state).toBe("down"); l.stop();
  }, 15_000);
  it("a hub that restarted gets a new key", async () => {
    const h = await hub();
    const l = h.link(); await l.start();
    h.forget();
    expect(await (await l.fetch(`${h.base}/node/a`)).json()).toMatchObject({ way: "public" });
    await l.check();
    expect([l.state, h.seen.registered]).toEqual(["up", 2]);
  });
  it("a detached PC's key stops working", async () => {
    const h = await hub();
    const l = h.link(); await l.start();
    h.known.delete("pc1"); h.lan.closeAllConnections();
    expect(await (await l.fetch(`${h.base}/node/a`)).json()).toMatchObject({ way: "public" });
  });
  it("a request that was on its way when the home connection broke fails; it is not sent again", async () => {
    const h = await hub();
    const l = h.link(); await l.start();
    const r = await l.fetch(`${h.base}/node/cut`, { method: "POST", body: "x" });
    await expect(r.text()).rejects.toThrow();
    expect(h.got.filter((g) => g.path === "/node/cut")).toHaveLength(1);
  });
  it("an abort ends a running stream", async () => {
    const h = await hub();
    const l = h.link(); await l.start();
    const ac = new AbortController();
    const r = await l.fetch(`${h.base}/node/slow`, { signal: ac.signal });
    const reader = r.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    ac.abort();
    await expect(reader.read()).rejects.toThrow();
  });
  it("another machine at that address never gets the token: not one with a valid certificate, not one that speaks plain HTTP, not a silent one", async () => {
    const h = await hub();
    const leaf = makeLeaf({ names: ["127.0.0.1", "localhost"], selfSigned: true, notBefore: new Date(Date.now() - 86_400_000), notAfter: new Date(Date.now() + 86_400_000) });
    const heard: string[] = [];
    const plain = createServer((q, r) => { heard.push(q.url!); r.end("{}"); });
    const silent = createNet(() => {});
    const noPsk = createSecure({ minVersion: "TLSv1.3", cert: leaf.certPem, key: leaf.keyPem }, (q, r) => { heard.push(q.url!); r.end("{}"); });
    for (const s of [plain, silent, noPsk]) {
      const port = await listen(s as never);
      closers.push(() => { (s as Server).closeAllConnections?.(); s.close(); });
      h.setHosts([`127.0.0.1:${port}`]);
      const l = h.link();
      await l.check();
      expect(l.state).toBe("down");
      expect(await (await l.fetch(`${h.base}/node/a`, { headers: { authorization: "Bearer tok" } })).json()).toMatchObject({ way: "public" });
      l.stop();
    }
    expect(heard).toEqual([]);
  }, 20_000);
  it("off, a hub without addresses, and an older hub: everything goes the usual way", async () => {
    const h = await hub();
    const off = h.link({ enabled: () => false }); await off.start();
    expect([off.state, h.seen.registered]).toEqual(["off", 0]);
    h.setHosts([]);
    const none = h.link(); await none.check();
    expect(none.state).toBe("no address");
    expect(await (await none.fetch(`${h.base}/node/a`)).json()).toMatchObject({ way: "public" });
    const old = h.link({ fetch: vi.fn(async () => new Response('{"error":"kind"}', { status: 400 })) as unknown as typeof fetch }); await old.check();
    expect(old.state).toBe("no address");
  });
  it("a connection that sends nothing is dropped, and a broken one does not stop the hub", async () => {
    const h = await hub();
    const s = connect(h.lanPort, "127.0.0.1"); s.on("error", () => {});
    await new Promise((r) => s.once("connect", r));
    s.write(Buffer.from([0x16, 1, 2, 3, 4, 5, 6, 7])); s.destroy();
    expect((await fetch(`http://127.0.0.1:${h.lanPort}/health`)).status).toBe(200);
  });
});
