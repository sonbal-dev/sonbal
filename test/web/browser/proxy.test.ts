import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { isPrivateIp } from "../../../src/core/netaddr.js";
import { startEgressProxy, type EgressProxy } from "../../../src/web/browser/proxy.js";
import { waitFor } from "../../helpers/wait.js";

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

// The test servers listen on loopback; this predicate treats loopback as public so they can stand in for the internet.
const loopbackIsPublic = (ip: string): boolean => (ip === "127.0.0.1" ? false : isPrivateIp(ip));

async function upstream(): Promise<number> {
  const srv = http.createServer((req, res) => { res.setHeader("x-seen-host", String(req.headers.host)); res.end("hello from upstream"); });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  closers.push(() => new Promise<void>((ok) => { srv.closeAllConnections(); srv.close(() => ok()); }));
  return (srv.address() as net.AddressInfo).port;
}

async function proxy(extra: Partial<Parameters<typeof startEgressProxy>[0]> = {}): Promise<{ p: EgressProxy; port: number; blocks: Array<[string, string]> }> {
  const blocks: Array<[string, string]> = [];
  const p = await startEgressProxy({
    isPrivateIp: loopbackIsPublic,
    lookup: async (h) => ({ "pub.example.test": ["127.0.0.1"], "mixed.example.test": ["127.0.0.1", "10.0.0.1"], "lan.example.test": ["10.0.0.1"], "gone.example.test": [] } as Record<string, string[]>)[h] ?? Promise.reject(new Error("ENOTFOUND")),
    onBlock: (h, r) => blocks.push([h, r]),
    ...extra,
  });
  closers.push(() => p.close());
  return { p, port: Number(new URL(p.url).port), blocks };
}

/** Send a CONNECT and return the status line plus anything after it. */
function connect(proxyPort: number, target: string): Promise<{ status: string; sock: net.Socket }> {
  return new Promise((ok, no) => {
    const sock = net.connect(proxyPort, "127.0.0.1", () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    closers.push(() => sock.destroy());
    sock.once("error", no);
    let buf = "";
    sock.on("data", (d) => { buf += d.toString(); if (buf.includes("\r\n\r\n")) { sock.removeAllListeners("data"); ok({ status: buf.split("\r\n")[0]!, sock }); } });
    sock.once("close", () => { if (!buf.includes("\r\n\r\n")) ok({ status: buf.split("\r\n")[0] ?? "", sock }); });
  });
}

function viaProxyGet(proxyPort: number, url: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((ok, no) => {
    const u = new URL(url);
    const req = http.request({ host: "127.0.0.1", port: proxyPort, path: url, method: "GET", headers: { Host: u.host } }, (res) => {
      let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => ok({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", no); req.end();
  });
}

describe("egress proxy", () => {
  it("tunnels CONNECT to a name that resolves to public addresses", async () => {
    const up = await upstream();
    const { port } = await proxy();
    const { status, sock } = await connect(port, `pub.example.test:${up}`);
    expect(status).toBe("HTTP/1.1 200 Connection Established");
    const reply = await new Promise<string>((ok) => { let b = ""; sock.on("data", (d) => { b += d; if (b.includes("hello from upstream")) ok(b); }); sock.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"); });
    expect(reply).toContain("hello from upstream");
  });

  it("refuses CONNECT to a name that resolves to 10.0.0.1 with 403 and reports it", async () => {
    const { port, blocks } = await proxy();
    const { status } = await connect(port, "lan.example.test:443");
    expect(status).toBe("HTTP/1.1 403 Forbidden");
    expect(blocks).toEqual([["lan.example.test:443", "private address"]]);
  });

  it("refuses a name that resolves to [public, private]", async () => {
    const { port, blocks } = await proxy();
    const { status } = await connect(port, "mixed.example.test:443");
    expect(status).toContain("403");
    expect(blocks).toHaveLength(1);
  });

  it("refuses IP literals without a lookup, IPv6 loopback and loopback under the real predicate", async () => {
    let looked = 0;
    const { port, blocks } = await proxy({ isPrivateIp, lookup: async () => { looked++; return ["8.8.8.8"]; } });
    for (const t of ["[::1]:443", "127.0.0.1:7662", "192.168.1.1:80", "[::ffff:7f00:1]:80"]) expect((await connect(port, t)).status).toContain("403");
    expect(looked).toBe(0);
    expect(blocks).toHaveLength(4);
  });

  it("refuses a self origin even when its name looks public", async () => {
    const up = await upstream();
    const { port, blocks } = await proxy({ selfOrigins: new Set([`http://pub.example.test:${up}`]) });
    expect((await connect(port, `pub.example.test:${up}`)).status).toContain("403");
    expect(blocks[0]![1]).toBe("self origin");
    // the same name on another port is not the admin page
    const other = await upstream();
    expect((await connect(port, `pub.example.test:${other}`)).status).toContain("200");
  });

  it("forwards a plain HTTP GET to the checked address and keeps the Host header", async () => {
    const up = await upstream();
    const { port } = await proxy();
    const r = await viaProxyGet(port, `http://pub.example.test:${up}/a?b=1`);
    expect(r.status).toBe(200);
    expect(r.body).toBe("hello from upstream");
    expect(r.headers["x-seen-host"]).toBe(`pub.example.test:${up}`);
  });

  it("refuses a plain HTTP GET to a private name and reports host:port only, never the path", async () => {
    const { port, blocks } = await proxy();
    const r = await viaProxyGet(port, "http://lan.example.test:8080/secret?token=abc");
    expect(r.status).toBe(403);
    expect(blocks).toEqual([["lan.example.test:8080", "private address"]]);
    expect(JSON.stringify(blocks)).not.toContain("token");
  });

  it("answers 502 when the name does not resolve, and does not call onBlock", async () => {
    const { port, blocks } = await proxy();
    expect((await connect(port, "nowhere.example.test:443")).status).toContain("502");
    expect((await connect(port, "gone.example.test:443")).status).toContain("502");
    expect(blocks).toEqual([]);
  });

  it("answers 400 for malformed CONNECT targets and for non-absolute plain requests", async () => {
    const { port } = await proxy();
    for (const t of ["nohost", "host:0", "host:99999", "a:b:443", ":443"]) expect((await connect(port, t)).status).toContain("400");
    const r = await new Promise<number>((ok, no) => { const q = http.request({ host: "127.0.0.1", port, path: "/x" }, (res) => { res.resume(); ok(res.statusCode!); }); q.on("error", no); q.end(); });
    expect(r).toBe(400);
  });

  it("drops a request whose headers exceed 16 KB", async () => {
    const { port } = await proxy();
    const up = await upstream();
    const send = (pad: number): Promise<string> => new Promise((ok) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write(`GET http://pub.example.test:${up}/ HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(pad)}\r\nConnection: close\r\n\r\n`));
      let got = "";
      sock.on("data", (d) => (got += d));
      sock.on("error", () => ok(got));
      sock.on("close", () => ok(got));
    });
    expect(await send(100)).toContain("hello from upstream"); // same request below the cap is served
    expect(await send(40_000)).toBe(""); // over the cap: dropped without a response
  });

  it("close() is idempotent and tears down open tunnels", async () => {
    const up = await upstream();
    const { p, port } = await proxy();
    const { sock } = await connect(port, `pub.example.test:${up}`);
    const closed = new Promise<void>((ok) => sock.once("close", () => ok()));
    await Promise.all([p.close(), p.close()]);
    await closed;
    await p.close();
    await expect(connect(port, `pub.example.test:${up}`)).rejects.toBeDefined();
  });

  /** A raw TCP upstream that answers every request with `reply` (a function so it can stream). */
  async function rawUpstream(onConn: (s: net.Socket) => void): Promise<number> {
    const srv = net.createServer((s) => { s.on("error", () => {}); s.once("data", () => onConn(s)); });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    closers.push(() => new Promise<void>((ok) => { srv.close(() => ok()); }));
    return (srv.address() as net.AddressInfo).port;
  }

  it("survives upstream responses with an invalid status or a control character in the reason", async () => {
    const { port } = await proxy();
    for (const line of ["HTTP/1.1 099 x\r\n\r\n", "HTTP/1.1 000 x\r\n\r\n", "HTTP/1.1 200 o\x01k\r\nContent-Length: 0\r\n\r\n"]) {
      const up = await rawUpstream((s) => s.end(line));
      const r = await viaProxyGet(port, `http://pub.example.test:${up}/`).catch(() => ({ status: 0 }));
      expect([502, 200, 0]).toContain(r.status); // a handled outcome; the point is that the process lives
    }
    const up = await upstream();
    expect((await viaProxyGet(port, `http://pub.example.test:${up}/`)).status).toBe(200);
  });

  it("answers 502 (marked as the proxy's) for an invalid upstream status", async () => {
    const { port } = await proxy();
    const up = await rawUpstream((s) => s.end("HTTP/1.1 099 x\r\nContent-Length: 0\r\n\r\n"));
    const r = await viaProxyGet(port, `http://pub.example.test:${up}/`);
    expect(r.status).toBe(502);
    expect(r.headers["x-sonbal-proxy"]).toBe("failed");
  });

  it("a refused plain-HTTP answer carries X-Sonbal-Proxy: refused", async () => {
    const { port } = await proxy();
    expect((await viaProxyGet(port, "http://lan.example.test/")).headers["x-sonbal-proxy"]).toBe("refused");
  });

  it("20 requests on one keep-alive connection raise no listener warning", async () => {
    const up = await upstream();
    const { port } = await proxy();
    const warnings: string[] = [];
    const spy = (w: Error): void => { warnings.push(w.name); };
    process.on("warning", spy);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (let i = 0; i < 20; i++) {
        await new Promise<void>((ok, no) => {
          const q = http.request({ host: "127.0.0.1", port, path: `http://pub.example.test:${up}/`, agent, headers: { Host: "x" } }, (res) => { res.resume(); res.on("end", ok); });
          q.on("error", no); q.end();
        });
      }
      await new Promise((r) => setImmediate(r));
    } finally { process.off("warning", spy); agent.destroy(); }
    expect(warnings).not.toContain("MaxListenersExceededWarning");
  });

  it("an upstream that closes mid-body resets the client promptly (Content-Length and chunked)", async () => {
    const { port } = await proxy();
    const cases = [
      "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npartial",
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n",
    ];
    for (const raw of cases) {
      const up = await rawUpstream((s) => { s.write(raw); setTimeout(() => s.destroy(), 20); });
      const t0 = Date.now();
      const outcome = await new Promise<string>((ok) => {
        const q = http.request({ host: "127.0.0.1", port, path: `http://pub.example.test:${up}/`, headers: { Host: "x" } }, (res) => {
          res.on("data", () => {}); res.on("end", () => ok(res.complete ? "complete" : "truncated-end")); res.on("error", () => ok("reset")); res.on("aborted", () => ok("reset"));
        });
        q.on("error", () => ok("reset")); q.end();
      });
      expect(["reset", "truncated-end"]).toContain(outcome);
      expect(outcome).not.toBe("complete");
      expect(Date.now() - t0).toBeLessThan(3000);
    }
  });

  it("refuses a plain-HTTP self origin, CONNECT [::ffff:127.0.0.1], and a decimal-IP URL", async () => {
    const up = await upstream();
    const { port, blocks } = await proxy({ isPrivateIp, selfOrigins: new Set([`http://pub.example.test:${up}`]) });
    expect((await viaProxyGet(port, `http://pub.example.test:${up}/`)).status).toBe(403);
    expect((await connect(port, "[::ffff:127.0.0.1]:80")).status).toContain("403");
    expect((await viaProxyGet(port, "http://2130706433/")).status).toBe(403);
    expect(blocks.map((b) => b[1])).toEqual(["self origin", "private address", "private address"]);
  });

  it("looks the name up once per request and connects to that answer (rebinding)", async () => {
    const up = await upstream();
    let calls = 0;
    const { port } = await proxy({ lookup: async () => (++calls === 1 ? ["127.0.0.1"] : ["10.0.0.1"]) });
    expect((await viaProxyGet(port, `http://flip.example.test:${up}/`)).status).toBe(200);
    expect(calls).toBe(1);
    expect((await viaProxyGet(port, `http://flip.example.test:${up}/`)).status).toBe(403);
    expect(calls).toBe(2);
  });

  // How the client leaves: a FIN (end) or a reset. Not `destroy()`: on Windows a Node client's destroy() can hold its FIN
  // back for up to a second, so the proxy could not know the client had gone (Chrome's own close is prompt).
  it.each(["end", "resetAndDestroy"] as const)("does not contact the upstream when the client leaves during the lookup (%s)", async (leave) => {
    let hits = 0;
    const up = await rawUpstream((s) => { hits++; s.end(); });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let looked = false;
    const { port } = await proxy({ lookup: async () => { looked = true; await gate; return ["127.0.0.1"]; } });
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`GET http://slow.example.test:${up}/ HTTP/1.1\r\nHost: x\r\n\r\n`));
    sock.on("error", () => {});
    closers.push(() => sock.destroy());
    await waitFor(() => looked);
    const closed = new Promise((r) => sock.once("close", r));
    sock[leave]();
    await closed;
    // The proxy must see the client gone before the lookup ends; under load its close event can take a while.
    await new Promise((r) => setTimeout(r, 500));
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(hits).toBe(0);
  });

  it.each(["end", "resetAndDestroy"] as const)("does not open a tunnel when the client leaves during the CONNECT lookup (%s)", async (leave) => {
    let accepted = 0;
    const srv = net.createServer((s) => { accepted++; s.destroy(); });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    closers.push(() => new Promise<void>((ok) => { srv.close(() => ok()); }));
    const up = (srv.address() as net.AddressInfo).port;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let looked = false;
    const { port } = await proxy({ lookup: async () => { looked = true; await gate; return ["127.0.0.1"]; } });
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`CONNECT slow.example.test:${up} HTTP/1.1\r\nHost: slow.example.test:${up}\r\n\r\n`));
    sock.on("error", () => {});
    closers.push(() => sock.destroy());
    await waitFor(() => looked);
    sock[leave]();
    await new Promise((r) => setTimeout(r, 50));
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(accepted).toBe(0);
  });

  it("a CONNECT client that leaves with a FIN while the connection is being made gets no tunnel, and the site gets nothing", async () => {
    let got = 0;
    let closedAtSite = false;
    const srv = net.createServer((s) => { s.on("data", (d) => { got += d.length; }); s.on("close", () => { closedAtSite = true; }); s.on("error", () => {}); });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    closers.push(() => new Promise<void>((ok) => { srv.close(() => ok()); }));
    const up = (srv.address() as net.AddressInfo).port;
    let pending: net.Socket | undefined;
    // The connection is made only when the test says: the client leaves first.
    const { port } = await proxy({ connect: () => { pending = new net.Socket(); closers.push(() => pending?.destroy()); return pending; } });
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`CONNECT pub.example.test:${up} HTTP/1.1\r\nHost: pub.example.test:${up}\r\n\r\n`));
    let reply = "";
    sock.on("data", (d) => { reply += d; });
    sock.on("error", () => {});
    closers.push(() => sock.destroy());
    await waitFor(() => pending !== undefined);
    sock.end();   // a browser sends nothing into a tunnel before its 200, so a FIN here is the client leaving
    await new Promise((r) => setTimeout(r, 50));
    pending!.connect(up, "127.0.0.1");
    await waitFor(() => closedAtSite);
    await new Promise((r) => setTimeout(r, 50));
    expect(reply).not.toContain("200 Connection Established");
    expect(got).toBe(0);
  });

  it("refuses a plain-HTTP Upgrade with 501", async () => {
    const up = await upstream();
    const { port } = await proxy();
    const got = await new Promise<string>((ok) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write(`GET http://pub.example.test:${up}/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      let b = ""; sock.on("data", (d) => (b += d)); sock.on("close", () => ok(b)); sock.on("error", () => ok(b));
    });
    expect(got.split("\r\n")[0]).toBe("HTTP/1.1 501 Not Implemented");
  });

  /** A socket that never connects (as to an address where nothing answers), so no packet leaves this machine. */
  const neverConnects = (): net.Socket => {
    const s = new net.Socket();
    let connecting = true;   // net.Socket clears it itself when destroyed
    Object.defineProperty(s, "connecting", { get: () => connecting, set: (v: boolean) => { connecting = v; } });
    closers.push(() => s.destroy());
    return s;
  };

  it("times out a connect that never completes (502 and onFail, CONNECT and plain HTTP) and an idle tunnel", async () => {
    const fails: Array<[string, string]> = [];
    const targets: string[] = [];
    const { port } = await proxy({
      lookup: async (h) => (h === "blackhole.example.test" ? ["203.0.113.9"] : ["127.0.0.1"]),
      isPrivateIp: () => false,
      connect: (t) => {
        targets.push(`${t.host}:${t.port}`);
        return t.host === "203.0.113.9" ? neverConnects() : net.connect(t.port, t.host);
      },
      connectTimeoutMs: 150, idleTimeoutMs: 300,
      onFail: (h, c) => fails.push([h, c]),
    });
    const t0 = Date.now();
    expect((await connect(port, "blackhole.example.test:81")).status).toContain("502");
    expect((await viaProxyGet(port, "http://blackhole.example.test:82/")).status).toBe(502);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fails).toEqual([["blackhole.example.test:81", "ETIMEDOUT"], ["blackhole.example.test:82", "ETIMEDOUT"]]);
    expect(targets).toEqual(["203.0.113.9:81", "203.0.113.9:82"]);   // the checked address, through the injected connect

    const up = await upstream();
    const { sock } = await connect(port, `pub.example.test:${up}`);
    const closed = await new Promise<boolean>((ok) => { sock.once("close", () => ok(true)); setTimeout(() => ok(false), 3000); });
    expect(closed).toBe(true);
  });

  it("an upstream that accepts but never answers is dropped after the idle time (no connection left open)", async () => {
    let upstreamClosed = false;
    const up = await rawUpstream((s) => { s.once("close", () => { upstreamClosed = true; }); });
    const { port } = await proxy({ idleTimeoutMs: 300 });
    const t0 = Date.now();
    const r = await viaProxyGet(port, `http://pub.example.test:${up}/`).catch(() => ({ status: 0 }));
    expect([502, 0]).toContain(r.status);
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => upstreamClosed, 3000);
  });

  it("brackets IPv6 hosts in the labels it reports", async () => {
    const { port, blocks } = await proxy({ isPrivateIp });
    await connect(port, "[::1]:443");
    await viaProxyGet(port, "http://[::1]:80/x");
    expect(blocks).toEqual([["[::1]:443", "private address"], ["[::1]:80", "private address"]]);
  });

  it("reports lookup failure codes through onFail", async () => {
    const fails: Array<[string, string]> = [];
    const { port } = await proxy({ lookup: async () => { throw Object.assign(new Error("x"), { code: "EAI_AGAIN" }); }, onFail: (h, c) => fails.push([h, c]) });
    expect((await connect(port, "x.example.test:443")).status).toContain("502");
    expect(fails).toEqual([["x.example.test:443", "EAI_AGAIN"]]);
  });
});
