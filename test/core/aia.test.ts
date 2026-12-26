import { createServer as createHttpsServer } from "node:https";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { getDiffieHellman } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIA_CACHE_MS, AIA_MAX_DEPTH, AIA_TEST_ROOTS, AIA_TIMEOUT_MS, CA_CONNECT_TIMEOUT_S, aiaIntermediates, caFetch, clearAiaCache } from "../../src/core/aia.js";
import { CERT_TEXT, HttpSender } from "../../src/core/http.js";
import { makeCa, makeLeaf, type Ca } from "../helpers/certs.js";

const day = 86_400_000;
const valid = { notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + day) };
const init = { method: "GET", headers: {} };
const closers: Array<() => Promise<void>> = [];
const listen = async (srv: ReturnType<typeof createServer> | ReturnType<typeof createHttpsServer>): Promise<number> => {
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return (srv.address() as AddressInfo).port;
};

/** An http server for AIA paths: what each path answers, and the hits per path. `hang` paths never answer. */
async function aiaServer(): Promise<{ base: string; local: string; certs: Map<string, Buffer | string>; hang: Set<string>; hits: Map<string, number>; total: () => number }> {
  const certs = new Map<string, Buffer | string>();
  const hang = new Set<string>();
  const hits = new Map<string, number>();
  const srv = createServer((q: IncomingMessage, res: ServerResponse) => {
    const path = q.url ?? "/";
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (q.headers.cookie !== undefined || q.headers.authorization !== undefined) { res.writeHead(400); res.end("credentials sent"); return; }
    if (hang.has(path)) return;
    const body = certs.get(path);
    if (body === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": typeof body === "string" ? "application/x-pem-file" : "application/pkix-cert" });
    res.end(body);
  });
  const port = await listen(srv);
  return { base: `http://127.0.0.1:${port}`, local: `http://localhost:${port}`, certs, hang, hits, total: () => [...hits.values()].reduce((a, b) => a + b, 0) };
}

/** An https site sending only its leaf (no intermediates); it echoes the method and body. */
async function site(leaf: { keyPem: string; certPem: string }, gzip = false): Promise<string> {
  const srv = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem }, (q, res) => {
    let body = "";
    q.on("data", (c: Buffer) => { body += c.toString(); });
    q.on("end", () => {
      const text = `ok ${q.method} ${body}`;
      if (gzip) { res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }); res.end(gzipSync(text)); }
      else { res.writeHead(200, { "content-type": "text/plain" }); res.end(text); }
    });
  });
  return `https://127.0.0.1:${await listen(srv)}/`;
}

const sender = (o: ConstructorParameters<typeof HttpSender>[1] = {}): HttpSender => new HttpSender(caFetch([]), { connectTimeoutS: CA_CONNECT_TIMEOUT_S, ...o });
const missing = { cause: "unreachable", message: CERT_TEXT.missing_intermediate, extra: { net: { kind: "cert", cert: "missing_intermediate" } } };
const text = (r: { body: { kind: string; text?: string } }): string | undefined => r.body.text;

let root: Ca;
beforeEach(() => { clearAiaCache(); root = makeCa("AIA Test Root"); AIA_TEST_ROOTS.push(root.certPem); });
afterEach(async () => { AIA_TEST_ROOTS.length = 0; clearAiaCache(); for (const c of closers.splice(0)) await c(); });

describe("a server with an old key exchange", () => {
  it("one that offers a Diffie-Hellman key too small is read without that exchange, as Chrome does", async () => {
    const leaf = makeLeaf({ names: ["127.0.0.1"], ca: root, ...valid });
    const p = getDiffieHellman("modp2").getPrime();   // 1024 bits
    const int = Buffer.concat([Buffer.from([0x02, 0x81, p.length + 1, 0]), p]), g = Buffer.from([0x02, 0x01, 0x02]);
    const der = Buffer.concat([Buffer.from([0x30, 0x81, int.length + g.length]), int, g]);
    const dhparam = `-----BEGIN DH PARAMETERS-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END DH PARAMETERS-----\n`;
    let hits = 0;
    const srv = createHttpsServer({ key: leaf.keyPem, cert: leaf.certPem, dhparam, maxVersion: "TLSv1.2", honorCipherOrder: true, ciphers: "DHE-RSA-AES128-GCM-SHA256:AES128-GCM-SHA256:@SECLEVEL=0" }, (_q, res) => { hits++; res.writeHead(200, { "content-type": "text/plain" }); res.end("old but read"); });
    const url = `https://127.0.0.1:${await listen(srv)}/`;
    const raw = await caFetch([])(url, { method: "GET", headers: {}, redirect: "manual" }).catch((x: Error) => (x.cause as Error).message);
    expect(raw).toMatch(/dh key too small/i);
    expect(text(await sender().send(url, init, "none"))).toBe("old but read");
    expect(hits).toBe(1);
  });
});

describe("AIA: the missing intermediate", () => {
  it("has the brief's values", () => {
    expect([AIA_MAX_DEPTH, AIA_TIMEOUT_MS, AIA_CACHE_MS]).toEqual([2, 5_000, 3_600_000]);
  });

  it("the read fails without AIA (the server sends no intermediate)", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const e = await caFetch([])(url, { ...init, redirect: "manual" }).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as { cause?: { code?: string } }).cause?.code).toMatch(/UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY/);
  });

  it("a missing intermediate is fetched over AIA and the read succeeds", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const r = await sender().send(url, { method: "POST", headers: { "content-type": "text/plain", cookie: "a=b" }, body: "hello" }, "none");
    expect(r.status).toBe(200);
    expect(text(r)).toBe("ok POST hello");
    expect(aia.hits.get("/mid.cer")).toBe(1);   // and no cookie went to the AIA server (it answers 400 then)
  });

  it("a PEM answer works too, and a gzip body of the re-check is decoded", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.pem", mid.certPem);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.pem` }), true);
    const r = await sender().send(url, init, "none");
    expect(text(r)).toBe("ok GET ");
  });

  it("the intermediate is cached: a second read makes no AIA request within 1 h, and one after it does", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    let t = 1_000_000;
    const s = sender({ now: () => t });
    await s.send(url, init, "none");
    t += AIA_CACHE_MS - 60_000;
    await s.send(url, init, "none");
    expect(aia.hits.get("/mid.cer")).toBe(1);
    t += 120_000;
    await s.send(url, init, "none");
    expect(aia.hits.get("/mid.cer")).toBe(2);
  });

  it("an AIA server that does not answer within 5 s fails with the original missing_intermediate error", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.hang.add("/mid.cer");
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const started = Date.now();
    const e = await sender().send(url, init, "none").catch((x) => x);
    const took = Date.now() - started;
    expect(e).toMatchObject(missing);
    expect(aia.hits.get("/mid.cer")).toBe(1);
    expect(took).toBeGreaterThanOrEqual(AIA_TIMEOUT_MS - 200);
    expect(took).toBeLessThan(AIA_TIMEOUT_MS + 3_000);
  }, 15_000);

  it("a caller that stops waiting during AIA gets its abort, not the certificate sentence", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.hang.add("/mid.cer");
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const ctrl = new AbortController();
    const started = Date.now();
    const pending = sender().send(url, init, "none", undefined, ctrl.signal).catch((x) => x);
    const timer = setInterval(() => { if (aia.total() > 0) { clearInterval(timer); ctrl.abort(); } }, 10);
    const e = await pending;
    clearInterval(timer);
    expect(e).toMatchObject({ cause: "unreachable", message: expect.stringMatching(/aborted by the caller/) });
    expect(Date.now() - started).toBeLessThan(AIA_TIMEOUT_MS);
  });

  it("two levels are followed (leaf -> C -> B -> root)", async () => {
    const aia = await aiaServer();
    const b = makeCa("AIA B", { parent: root, aia: `${aia.base}/root.cer` });
    const c = makeCa("AIA C", { parent: b, aia: `${aia.base}/b.cer` });
    aia.certs.set("/c.cer", c.der); aia.certs.set("/b.cer", b.der); aia.certs.set("/root.cer", root.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: c, ...valid, aia: `${aia.base}/c.cer` }));
    const r = await sender().send(url, init, "none");
    expect(r.status).toBe(200);
    expect(aia.hits.get("/c.cer")).toBe(1);
    expect(aia.hits.get("/b.cer")).toBe(1);
    expect(aia.hits.get("/root.cer")).toBeUndefined();   // B is issued by a trusted root: nothing more to fetch
  });

  it("AIA stops after 2 levels", async () => {
    const aia = await aiaServer();
    const a = makeCa("AIA A", { parent: root });
    const b = makeCa("AIA B", { parent: a, aia: `${aia.base}/a.cer` });
    const c = makeCa("AIA C", { parent: b, aia: `${aia.base}/b.cer` });
    aia.certs.set("/c.cer", c.der); aia.certs.set("/b.cer", b.der); aia.certs.set("/a.cer", a.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: c, ...valid, aia: `${aia.base}/c.cer` }));
    const e = await sender().send(url, init, "none").catch((x) => x);
    expect(e).toMatchObject(missing);
    expect(aia.hits.get("/c.cer")).toBe(1);
    expect(aia.hits.get("/b.cer")).toBe(1);
    expect(aia.hits.get("/a.cer")).toBeUndefined();
    // The two intermediates were had, but they are not trust anchors: without A no chain reaches the root.
    const host = new URL(url);
    expect(await aiaIntermediates(host.hostname, Number(host.port))).toHaveLength(2);
  });

  it("an AIA URL on a private address is refused under network.private_addresses: deny", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.local}/mid.cer` }));
    // The sender's guard, as core builds it under deny; the site itself (127.0.0.1) is let through for the test.
    const e = await sender({ privateGuard: async (h) => h === "localhost" }).send(url, init, "none").catch((x) => x);
    expect(e).toMatchObject(missing);
    expect(aia.total()).toBe(0);
    // A request's own denyPrivate (a hub's stricter policy) covers the AIA fetch as well.
    const site2 = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const guard = async (h: string): Promise<boolean> => h !== "127.0.0.1";
    await expect(sender({ privateGuard: guard }).send(site2, init, "none")).resolves.toMatchObject({ status: 200 });
    clearAiaCache();
    const before = aia.total();
    const e2 = await sender().send(`https://localhost:${new URL(site2).port}/`, init, "none", undefined, undefined, { denyPrivate: true }).catch((x) => x);
    expect(e2).toMatchObject({ cause: "blocked_by_policy" });   // the site itself is refused first; nothing reaches AIA
    expect(aia.total()).toBe(before);
  });

  it("an AIA URL on this daemon's admin page is refused", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const e = await sender({ selfOrigins: () => new Set([aia.base]) }).send(url, init, "none").catch((x) => x);
    expect(e).toMatchObject(missing);
    expect(aia.total()).toBe(0);
  });

  it("a certificate that does not issue the leaf is not used", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    const other = makeCa("AIA Mid", { parent: root });   // same name, another key: it did not sign the leaf
    aia.certs.set("/mid.cer", other.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const host = new URL(url);
    expect(await aiaIntermediates(host.hostname, Number(host.port))).toEqual([]);
    expect(await sender().send(url, init, "none").catch((x) => x)).toMatchObject(missing);
  });

  it("a root served over AIA is not added to the trust", async () => {
    const aia = await aiaServer();
    const untrusted = makeCa("AIA Untrusted Root");
    aia.certs.set("/root.cer", untrusted.der);
    const leaf = makeLeaf({ names: ["127.0.0.1"], ca: untrusted, ...valid, aia: `${aia.base}/root.cer` });
    const url = await site(leaf);
    const host = new URL(url);
    expect(await aiaIntermediates(host.hostname, Number(host.port))).toEqual([]);
    expect(await sender().send(url, init, "none").catch((x) => x)).toMatchObject(missing);
  });

  it("an answer over 64 KB, a non-http(s) address and an error status give nothing", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/big.cer", Buffer.concat([mid.der, Buffer.alloc(70 * 1024)]));
    for (const aiaUrl of [`${aia.base}/big.cer`, "ldap://127.0.0.1/cn=mid", `${aia.base}/missing.cer`]) {
      clearAiaCache();
      const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: aiaUrl }));
      expect(await sender().send(url, init, "none").catch((x) => x)).toMatchObject(missing);
    }
  });

  it("expired and self-signed certificates are not retried over AIA", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const self = await site(makeLeaf({ names: ["127.0.0.1"], selfSigned: true, ...valid, aia: `${aia.base}/mid.cer` }));
    expect(await sender().send(self, init, "none").catch((x) => x)).toMatchObject({ extra: { net: { cert: "self_signed" } } });
    const expired = await site(makeLeaf({ names: ["127.0.0.1"], ca: root, notBefore: new Date(Date.now() - 3 * day), notAfter: new Date(Date.now() - day), aia: `${aia.base}/mid.cer` }));
    expect(await sender().send(expired, init, "none").catch((x) => x)).toMatchObject({ extra: { net: { cert: "expired" } } });
    expect(aia.total()).toBe(0);
  });

  it("the re-check is the same request on the wire as Node's fetch sends (default headers, a body with its length)", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const plain = createServer((q, res) => { seen.push(q.headers); q.resume(); q.on("end", () => res.end()); });
    const port = await listen(plain);
    const at = `http://127.0.0.1:${port}/`;
    const names = (h: Record<string, unknown>): string[] => Object.keys(h).filter((k) => k !== "host" && k !== "connection").sort();
    for (const method of ["POST", "GET"]) {
      const body = method === "POST" ? "abc" : undefined;
      seen.length = 0;
      await (await fetch(at, { method, ...(body !== undefined ? { body } : {}) })).arrayBuffer();
      await (await caFetch([])(at, { method, headers: {}, redirect: "manual", ...(body !== undefined ? { body } : {}) })).arrayBuffer();
      const [byFetch, byCa] = seen as [Record<string, string>, Record<string, string>];
      expect(names(byCa)).toEqual(names(byFetch));
      for (const k of names(byFetch)) expect(byCa[k], k).toBe(byFetch[k]);
      expect(byCa["transfer-encoding"]).toBeUndefined();
    }
    // Through the AIA retry: what the site receives (the first attempt never reaches it, it fails in TLS).
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const got: Array<Record<string, string | string[] | undefined>> = [];
    const srv = createHttpsServer({ ...(() => { const l = makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }); return { key: l.keyPem, cert: l.certPem }; })() },
      (q, res) => { got.push(q.headers); q.resume(); q.on("end", () => res.end("ok")); });
    const url = `https://127.0.0.1:${await listen(srv)}/`;
    await sender().send(url, { method: "POST", headers: { "x-key": "k" }, body: "héllo" }, "none");
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ "content-length": "6", accept: "*/*", "user-agent": "node", "content-type": "text/plain;charset=UTF-8", "x-key": "k" });
    expect(got[0]!["transfer-encoding"]).toBeUndefined();
  });

  it("a missing intermediate plus a wrong host name still fails after the retry, and reports the mismatch", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["other.example.test"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const e = await sender().send(url, init, "none").catch((x) => x);
    expect(e).toMatchObject({ cause: "unreachable", message: CERT_TEXT.name_mismatch, extra: { net: { kind: "cert", cert: "name_mismatch" }, aia_first: { cert: "missing_intermediate" } } });
    expect(aia.hits.get("/mid.cer")).toBe(1);
  });

  it("an expired CA found through AIA reports expired, with the first kind kept", async () => {
    const aia = await aiaServer();
    const mid = makeCa("AIA Mid", { parent: root, notBefore: new Date(Date.now() - 3 * day), notAfter: new Date(Date.now() - day) });
    aia.certs.set("/mid.cer", mid.der);
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: `${aia.base}/mid.cer` }));
    const e = await sender().send(url, init, "none").catch((x) => x);
    expect(e).toMatchObject({ message: CERT_TEXT.expired, extra: { net: { kind: "cert", cert: "expired" }, aia_first: { code: expect.stringMatching(/UNABLE_TO/), cert: "missing_intermediate" } } });
  });

  it("a site read from a public address never has AIA fetched from a private one (whatever private_addresses says)", async () => {
    const mid = makeCa("AIA Mid", { parent: root });
    const calls: string[] = [];
    let redirectAllowed: boolean | undefined;
    const get = async (u: string, _s: AbortSignal, allowed: (u: string) => Promise<boolean>): Promise<Uint8Array> => {
      calls.push(u);
      redirectAllowed = await allowed("http://aia.inside.test/next.cer");
      return mid.der;
    };
    const lookup = async (h: string): Promise<Array<{ address: string; family: number }>> =>
      h === "aia.inside.test" ? [{ address: "10.0.0.5", family: 4 }] : h === "aia.outside.test" ? [{ address: "93.184.216.34", family: 4 }] : [];
    // Loopback stands in for a public address here: only 10/8 counts as private.
    const asPublic = { isPrivate: (ip: string) => ip.startsWith("10."), lookup, get };
    for (const aiaUrl of ["http://aia.inside.test/mid.cer", "http://10.1.2.3/mid.cer", "http://unresolved.test/mid.cer"]) {
      clearAiaCache();
      const u = new URL(await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: aiaUrl })));
      expect(await aiaIntermediates(u.hostname, Number(u.port), asPublic), aiaUrl).toEqual([]);
    }
    expect(calls).toEqual([]);
    const u = new URL(await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: "http://aia.outside.test/mid.cer" })));
    expect(await aiaIntermediates(u.hostname, Number(u.port), asPublic)).toHaveLength(1);
    expect(calls).toEqual(["http://aia.outside.test/mid.cer"]);
    expect(redirectAllowed).toBe(false);   // a redirect inward is refused too
    // A site on a private address may use a private AIA address (loopback to loopback, as the other tests do).
    clearAiaCache();
    calls.length = 0;
    const v = new URL(await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid, aia: "http://aia.inside.test/mid.cer" })));
    expect(await aiaIntermediates(v.hostname, Number(v.port), { lookup, get })).toHaveLength(1);
  });

  it("AIA_TEST_ROOTS is honoured only under the test runner", async () => {
    const mid = makeCa("AIA Mid", { parent: root });
    const url = await site(makeLeaf({ names: ["127.0.0.1"], ca: mid, ...valid }));
    const saved = process.env.VITEST;
    try {
      delete process.env.VITEST;
      const e = await caFetch([mid.certPem])(url, { ...init, redirect: "manual" }).catch((x) => x);
      expect(e).toBeInstanceOf(TypeError);   // the test root is not trusted outside tests
    } finally { process.env.VITEST = saved; }
    expect((await caFetch([mid.certPem])(url, { ...init, redirect: "manual" })).status).toBe(200);
  });

  it("aiaIntermediates gives [] for a host that does not answer TLS", async () => {
    const srv = createServer((_q, res) => res.end("plain"));
    const port = await listen(srv);
    expect(await aiaIntermediates("127.0.0.1", port)).toEqual([]);
  });
});
