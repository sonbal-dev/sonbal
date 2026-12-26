import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { globalFetch, CERT_TEXT, DNS_TEXT, REFUSED_TEXT, TCP_TIMEOUT_TEXT, RESET_TEXT, connectTimeoutText, describe as describeNet, HttpSender, hostNotFound, type CertKind, type NetKind } from "../../src/core/http.js";
import { makeCa, makeLeaf } from "../helpers/certs.js";
import { waitFor } from "../helpers/wait.js";
import { resolvesPrivate, type LookupFn } from "../../src/core/netaddr.js";
import { SonbalError, type FetchLike } from "../../src/core/types.js";

type Reply = { status: number; body?: Uint8Array | string; headers?: Record<string, string> };

function fake(replies: (url: string, init: { method: string; body?: string }) => Reply) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    const r = replies(url, init);
    const bytes = typeof r.body === "string" ? new TextEncoder().encode(r.body) : r.body ?? new Uint8Array();
    const h = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: r.status,
      headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    };
  };
  return { fetch, calls };
}

const init = { method: "GET", headers: {} };

describe("HttpSender", () => {
  it("decodes JSON and text as UTF-8 text", async () => {
    const { fetch } = fake(() => ({ status: 200, body: '{"a":"한"}', headers: { "content-type": "application/json" } }));
    const r = await new HttpSender(fetch).send("https://a.test/x", init, "none");
    expect(r.body).toEqual({ kind: "text", text: '{"a":"한"}' }); expect(r.status).toBe(200); expect(r.finalUrl).toBe("https://a.test/x");
  });

  it("decodes charset=euc-kr", async () => {
    const bytes = new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb]); // "한글" in EUC-KR
    const { fetch } = fake(() => ({ status: 200, body: bytes, headers: { "content-type": "text/plain; charset=euc-kr" } }));
    expect((await new HttpSender(fetch).send("https://a.test/x", init, "none")).body).toEqual({ kind: "text", text: "한글" });
  });

  it("no content type and no NUL is text; NUL makes it binary", async () => {
    const { fetch } = fake((url) => ({ status: 200, body: url.endsWith("/t") ? "plain" : new Uint8Array([1, 0, 2]) }));
    const s = new HttpSender(fetch);
    expect((await s.send("https://a.test/t", init, "none")).body).toEqual({ kind: "text", text: "plain" });
    expect((await s.send("https://a.test/b", init, "none")).body).toMatchObject({ kind: "binary", contentType: "application/octet-stream" });
  });

  it("other content types are binary with the filename", async () => {
    const { fetch } = fake(() => ({ status: 200, body: "PK", headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="a b.zip"' } }));
    const r = await new HttpSender(fetch).send("https://a.test/x", init, "none");
    expect(r.body).toMatchObject({ kind: "binary", contentType: "application/zip", filename: "a b.zip" });
    expect((r.body as { bytes: Uint8Array }).bytes.length).toBe(2);
  });

  it("filename* wins over filename", async () => {
    const { fetch } = fake(() => ({ status: 200, body: "x", headers: { "content-type": "application/pdf",
      "content-disposition": "attachment; filename=\"fallback.pdf\"; filename*=UTF-8''%EB%B3%B4%ED%98%B8.pdf" } }));
    expect((await new HttpSender(fetch).send("https://a.test/x", init, "none")).body).toMatchObject({ filename: "보호.pdf" });
  });

  it("does not follow redirects with none", async () => {
    const { fetch, calls } = fake(() => ({ status: 302, headers: { location: "/next" } }));
    expect((await new HttpSender(fetch).send("https://a.test/x", init, "none")).status).toBe(302); expect(calls).toHaveLength(1);
  });

  it("same_host follows same-origin redirects only, up to 5", async () => {
    const { fetch, calls } = fake((url) => url.endsWith("/x")
      ? { status: 302, headers: { location: "/y" } }
      : url.endsWith("/y") ? { status: 301, headers: { location: "https://other.test/z" } } : { status: 200, body: "ok" });
    const r = await new HttpSender(fetch).send("https://a.test/x", init, "same_host");
    expect(r.status).toBe(301); expect(r.finalUrl).toBe("https://a.test/y"); expect(calls.map((c) => c.url)).toEqual(["https://a.test/x", "https://a.test/y"]);

    const loop = fake(() => ({ status: 307, headers: { location: "/again" } }));
    expect((await new HttpSender(loop.fetch).send("https://a.test/x", init, "same_host")).status).toBe(307);
    expect(loop.calls).toHaveLength(6);
  });

  it("a 303 turns into GET without a body", async () => {
    const { fetch, calls } = fake((url) => (url.endsWith("/x") ? { status: 303, headers: { location: "/done" } } : { status: 200, body: "ok" }));
    await new HttpSender(fetch).send("https://a.test/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, "same_host");
    expect(calls[1]).toMatchObject({ method: "GET", body: undefined });
  });

  it("transport exceptions become unreachable with name and message", async () => {
    const fetch: FetchLike = async () => { throw new TypeError("fetch failed"); };
    const err = await new HttpSender(fetch).send("https://a.test/x", init, "none").catch((e) => e);
    expect(err).toBeInstanceOf(SonbalError); expect(err.cause).toBe("unreachable"); expect(err.message).toMatch(/^TypeError: fetch failed/);
  });

  it("the default adapter (Node fetch) reads bodies and leaves redirects to the sender", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/r") { res.writeHead(302, { location: "/t" }); res.end(); return; }
      res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":1}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const s = new HttpSender();
      expect((await s.send(`${base}/r`, init, "none")).status).toBe(302);
      const r = await s.send(`${base}/r`, init, "same_host");
      expect(r).toMatchObject({ status: 200, body: { kind: "text", text: '{"ok":1}' }, finalUrl: `${base}/t` });
      const err = await s.send("http://127.0.0.1:1/x", init, "none").catch((e) => e);
      expect(err.cause).toBe("unreachable");
    } finally {
      server.close();
    }
  });

  it("times out", async () => {
    const fetch: FetchLike = (_u, i) => new Promise((_res, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const err = await new HttpSender(fetch, { timeoutMs: 20 }).send("https://a.test/x", init, "none").catch((e) => e);
    expect(err.cause).toBe("unreachable"); expect(err.message).toMatch(/TimeoutError: no answer/);
    expect(err.extra.net).toEqual({ kind: "timeout", code: "NO_ANSWER" });
    // An answer that began and did not end in time is another matter: a large file, not a server that keeps programs waiting.
    const slow: FetchLike = async (_u, i) => ({ status: 200, headers: { get: () => null }, arrayBuffer: () => new Promise((_res, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted")))) });
    const late = await new HttpSender(slow, { timeoutMs: 20 }).send("https://a.test/x", init, "none").catch((e) => e);
    expect(late.extra.net).toEqual({ kind: "timeout", code: "TIMEOUT" });
  });

  it("a same-host redirect is followed only while the check allows the new request", async () => {
    const { fetch, calls } = fake((url) => (url.endsWith("/a") ? { status: 307, headers: { location: "/order" } } : { status: 200, body: "ok" }));
    const seen: Array<[string, string]> = [];
    const r = await new HttpSender(fetch).send("https://a.test/a", { method: "POST", headers: {} }, "same_host", (url, method) => { seen.push([url, method]); return false; });
    expect(r.status).toBe(307); expect(calls).toHaveLength(1); expect(seen).toEqual([["https://a.test/order", "POST"]]);
    const ok = await new HttpSender(fetch).send("https://a.test/a", { method: "POST", headers: {} }, "same_host", () => true);
    expect(ok.status).toBe(200); expect(ok.finalUrl).toBe("https://a.test/order");
  });
});

describe("HttpSender private address guard", () => {
  const MAP: Record<string, string> = { "lan.example.test": "192.168.0.10", "pub.example.test": "93.184.216.34" };
  const lookup: LookupFn = async (host) => {
    if (host === "broken.example.test") throw new Error("ENOTFOUND");
    return [{ address: MAP[host]!, family: 4 }];
  };
  const guardFor = (mode: "allow" | "deny") => async (host: string) => mode === "deny" && await resolvesPrivate(host, lookup, { onLookupFailure: "public" });
  const ok = () => ({ status: 200, body: "{}", headers: { "content-type": "application/json" } });

  for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://10.1.2.3/", "http://lan.example.test/"]) {
    it(`deny refuses ${url} without a fetch call`, async () => {
      const { fetch, calls } = fake(ok);
      const e = await new HttpSender(fetch, { privateGuard: guardFor("deny") }).send(url, init, "none").catch((x) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect(e).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "network.private_addresses" } });
      expect(e.extra.next_steps.length).toBeGreaterThan(0);
      expect(calls).toHaveLength(0);
    });
    it(`allow fetches ${url}`, async () => {
      const { fetch, calls } = fake(ok);
      await new HttpSender(fetch, { privateGuard: guardFor("allow") }).send(url, init, "none");
      expect(calls).toHaveLength(1);
    });
  }

  it("deny fetches a name that resolves to a public address", async () => {
    const { fetch, calls } = fake(ok);
    await new HttpSender(fetch, { privateGuard: guardFor("deny") }).send("https://pub.example.test/", init, "none");
    expect(calls).toHaveLength(1);
  });

  it("a failed lookup does not block; the fetch failure is unreachable", async () => {
    const fetch: FetchLike = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
    const e = await new HttpSender(fetch, { privateGuard: guardFor("deny") }).send("https://broken.example.test/", init, "none").catch((x) => x);
    expect(e).toMatchObject({ cause: "unreachable" });
  });

  it("a redirect hop whose host now resolves private is refused and the first response is not returned", async () => {
    const { fetch, calls } = fake((url) => (calls.length === 1 ? { status: 302, headers: { location: "/next" } } : ok()));
    let asked = 0;
    const guard = async () => ++asked > 1;   // public on the first hop, private on the second (DNS changed)
    const e = await new HttpSender(fetch, { privateGuard: guard }).send("https://pub.example.test/a", init, "same_host").catch((x) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy" });
    expect(calls).toHaveLength(1);
  });
});

describe("HttpSender redirects: any, and the size cap", () => {
  async function servers(handlers: Array<(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void>) {
    const list = handlers.map((h) => createServer(h));
    await Promise.all(list.map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()))));
    const bases = list.map((s) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`);
    return { bases, close: () => list.forEach((s) => s.close()) };
  }

  it("any follows a cross-origin redirect and lists the hops", async () => {
    const s = await servers([(_q, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("there"); }]);
    const first = createServer((_q, res) => { res.writeHead(301, { location: `${s.bases[0]}/end` }); res.end(); });
    await new Promise<void>((r) => first.listen(0, "127.0.0.1", () => r()));
    try {
      const url = `http://127.0.0.1:${(first.address() as AddressInfo).port}/start`;
      const r = await new HttpSender().send(url, init, "any");
      expect(r).toMatchObject({ status: 200, body: { kind: "text", text: "there" }, finalUrl: `${s.bases[0]}/end`, redirects: [`${s.bases[0]}/end`] });
      expect(new TextDecoder().decode(r.bytes)).toBe("there");
      const same = await new HttpSender().send(url, init, "same_host");
      expect(same.status).toBe(301);   // regression: same_host still refuses cross-origin
      expect(same.redirects).toEqual([]);
    } finally { first.close(); s.close(); }
  });

  it("any stops after 10 redirects with a cause naming the count", async () => {
    const fake1 = fake((url) => ({ status: 302, headers: { location: url + "x" } }));
    const e = await new HttpSender(fake1.fetch).send("https://a.test/", init, "any").catch((x) => x);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect(e.message).toMatch(/10 redirects/);
    expect(fake1.calls).toHaveLength(11);
  });

  it("does not send credentials to another origin on a redirect", async () => {
    const seen: Array<Record<string, string>> = [];
    const f: FetchLike = async (url, i) => {
      seen.push(i.headers);
      return url.includes("a.test")
        ? { status: 302, headers: { get: (n) => (n === "location" ? "https://b.test/" : null) }, arrayBuffer: async () => new ArrayBuffer(0) }
        : { status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    await new HttpSender(f).send("https://a.test/", { method: "GET", headers: { Authorization: "Bearer x", Accept: "*/*" } }, "any");
    expect(seen[0]).toHaveProperty("Authorization");
    expect(seen[1]).toEqual({ Accept: "*/*" });
  });

  it("a redirect to a private host is refused at that hop under deny, and the private server gets no request", async () => {
    let privateHits = 0;
    let pubHits = 0;
    const seenHosts: string[] = [];
    const priv = await servers([(_q, res) => { privateHits++; res.end("secret"); }]);
    const pub = createServer((_q, res) => { pubHits++; res.writeHead(302, { location: `${priv.bases[0]}/` }); res.end(); });
    await new Promise<void>((r) => pub.listen(0, "127.0.0.1", () => r()));
    try {
      const guard = async (host: string) => { seenHosts.push(host); return host === "127.0.0.1"; };
      const pubUrl = `http://localhost:${(pub.address() as AddressInfo).port}/`;
      const e = await new HttpSender(undefined, { privateGuard: guard }).send(pubUrl, init, "any").catch((x) => x);
      expect(e).toMatchObject({ cause: "blocked_by_policy" });
      expect(privateHits).toBe(0);
      expect(pubHits).toBe(1);
      expect(seenHosts).toEqual(["localhost", "127.0.0.1"]);
    } finally { pub.close(); priv.close(); }
  });

  it("any refuses a redirect to a non-web scheme", async () => {
    const f = fake(() => ({ status: 302, headers: { location: "data:text/plain,hi" } }));
    const e = await new HttpSender(f.fetch).send("https://a.test/", init, "any").catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(e.message).toBe("redirected to a non-web address (data)");
    expect(f.calls).toHaveLength(1);
  });

  it("any uses one deadline for the whole chain", async () => {
    const f: FetchLike = (url, i) => new Promise((res, rej) => {
      const n = Number(new URL(url).pathname.slice(1) || 0);
      const t = setTimeout(() => res({ status: 302, headers: { get: (h) => (h === "location" ? `/${n + 1}` : null) }, arrayBuffer: async () => new ArrayBuffer(0) }), 40);
      i.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); });
    });
    const t0 = performance.now();
    const e = await new HttpSender(f).send("https://a.test/0", init, "any", undefined, undefined, { timeoutMs: 100 }).catch((x) => x);
    expect(e.message).toMatch(/TimeoutError.*within 0.1 s/);
    expect(performance.now() - t0).toBeLessThan(400);
  });

  it("does not read the body of a redirect it follows", async () => {
    let reads = 0;
    const f: FetchLike = async (url) => url.endsWith("/a")
      ? { status: 302, headers: { get: (h) => (h === "location" ? "/b" : null) }, arrayBuffer: async () => { reads++; return new ArrayBuffer(0); } }
      : { status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    await new HttpSender(f).send("https://a.test/a", init, "any", undefined, undefined, { maxBytes: 10 });
    expect(reads).toBe(0);
  });

  it("maxBytes rejects on a larger Content-Length before reading", async () => {
    let reads = 0;
    const f: FetchLike = async () => ({ status: 200, headers: { get: (h) => (h === "content-length" ? "999" : null) }, arrayBuffer: async () => { reads++; return new ArrayBuffer(0); } });
    const e = await new HttpSender(f).send("https://a.test/", init, "none", undefined, undefined, { maxBytes: 100 }).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(reads).toBe(0);
  });

  it("maxBytes stops a large body while streaming and aborts the request", async () => {
    let closed = false;
    const s = await servers([(req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      req.on("close", () => { closed = true; });
      const t = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(Buffer.alloc(64 * 1024)); else clearInterval(t); }, 1);
      res.on("close", () => clearInterval(t));
    }]);
    try {
      const e = await new HttpSender().send(`${s.bases[0]}/`, init, "any", undefined, undefined, { maxBytes: 100_000 }).catch((x) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect(e).toMatchObject({ cause: "bad_request" });
      expect(e.message).toMatch(/larger than the limit .* set web\.max_bytes/);
      // The request was aborted: the server sees its socket close (on Windows a Node client's FIN can take up to a second).
      await waitFor(() => closed);
    } finally { s.close(); }
  });

  it("maxBytes lets a body at or under the limit through", async () => {
    const { fetch } = fake(() => ({ status: 200, body: "12345" }));
    const r = await new HttpSender(fetch).send("https://a.test/", init, "none", undefined, undefined, { maxBytes: 5 });
    expect(r.bytes.length).toBe(5);
    const e = await new HttpSender(fetch).send("https://a.test/", init, "none", undefined, undefined, { maxBytes: 4 }).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
  });
});

const failing = (code: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`boom ${code}`), { code, ...extra }) });
const OPTS = { host: "x.example.test", connectTimeoutS: 10 };

describe("describe(): network failures are classified", () => {
  const rows: Array<[string, NetKind, string, CertKind?]> = [
    ["ENOTFOUND", "dns", `x.example.test: ${DNS_TEXT}`], ["EAI_NONAME", "dns", `x.example.test: ${DNS_TEXT}`],
    ["ENOENT", "dns", `x.example.test: ${DNS_TEXT}`], ["EAI_AGAIN", "dns", `x.example.test: ${DNS_TEXT}`],
    ["ECONNRESET", "reset", RESET_TEXT], ["UND_ERR_SOCKET", "reset", RESET_TEXT], ["EPIPE", "reset", RESET_TEXT],
    ["UND_ERR_CONNECT_TIMEOUT", "connect_timeout", connectTimeoutText(10)], ["ETIMEDOUT", "connect_timeout", TCP_TIMEOUT_TEXT],
    ["ECONNREFUSED", "refused", `x.example.test: ${REFUSED_TEXT}`],
    ["CERT_HAS_EXPIRED", "cert", CERT_TEXT.expired, "expired"], ["CERT_NOT_YET_VALID", "cert", CERT_TEXT.not_yet_valid, "not_yet_valid"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "cert", CERT_TEXT.name_mismatch, "name_mismatch"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "cert", CERT_TEXT.missing_intermediate, "missing_intermediate"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "cert", CERT_TEXT.missing_intermediate, "missing_intermediate"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "cert", CERT_TEXT.self_signed, "self_signed"], ["SELF_SIGNED_CERT_IN_CHAIN", "cert", CERT_TEXT.self_signed, "self_signed"],
    ["CERT_REVOKED", "cert", CERT_TEXT.untrusted, "untrusted"],
  ];
  for (const [code, kind, message, cert] of rows) {
    it(`${code} is ${kind}`, () => {
      expect(describeNet(failing(code), OPTS)).toEqual({ kind, code, message, ...(cert ? { cert } : {}) });
    });
  }
  it("a code one cause level deeper counts", () => {
    const e = new TypeError("fetch failed", { cause: new Error("outer", { cause: Object.assign(new Error("inner"), { code: "ECONNRESET" }) }) });
    expect(describeNet(e, OPTS)).toMatchObject({ kind: "reset", code: "ECONNRESET" });
  });
  it("socket hang up is a reset", () => {
    expect(describeNet(new Error("socket hang up"), OPTS)).toMatchObject({ kind: "reset", message: RESET_TEXT });
  });
  it("an unknown error keeps the old wording", () => {
    expect(describeNet(failing("EWHATEVER"), OPTS)).toMatchObject({ kind: "other", code: "EWHATEVER", message: "TypeError: fetch failed (boom EWHATEVER)" });
    expect(describeNet(new Error("plain"), OPTS)).toMatchObject({ kind: "other", code: "", message: "Error: plain" });
  });
  it("the connect timeout sentence states the sender's own value; ETIMEDOUT states none", async () => {
    expect(describeNet(failing("UND_ERR_CONNECT_TIMEOUT"), { host: "h", connectTimeoutS: 4 }).message).toBe("could not connect within 4 s");
    expect(describeNet(failing("ETIMEDOUT"), { host: "h", connectTimeoutS: 4 }).message).not.toMatch(/\d/);
    const e = await new HttpSender(async () => { throw failing("UND_ERR_CONNECT_TIMEOUT"); }, { connectTimeoutS: 7 }).send("https://r.example.test/", init, "none").catch((x) => x);
    expect(e.message).toBe("could not connect within 7 s");
    const d = await new HttpSender(async () => { throw failing("UND_ERR_CONNECT_TIMEOUT"); }).send("https://r.example.test/", init, "none").catch((x) => x);
    expect(d.message).toBe("could not connect within 10 s");
  });
  it("hostNotFound keeps its sentence", () => { expect(hostNotFound("a.test")).toBe("Host not found (a.test)"); });

  it("HttpSender.once throws unreachable with the sentence and the net class; a timeout is its own kind", async () => {
    const e = await new HttpSender(async () => { throw failing("ECONNRESET"); }).send("https://r.example.test/", init, "none").catch((x) => x);
    expect(e).toMatchObject({ cause: "unreachable", message: RESET_TEXT, extra: { net: { kind: "reset", code: "ECONNRESET" } } });
    const slow: FetchLike = (_u, i) => new Promise((_r, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const t = await new HttpSender(slow, { timeoutMs: 20 }).send("https://r.example.test/", init, "none").catch((x) => x);
    expect(t).toMatchObject({ cause: "unreachable", extra: { net: { kind: "timeout" } } });
  });
});

describe("describe(): a real loopback TLS server", () => {
  const day = 86_400_000;
  /** A FetchLike over node:https with the given trust, so the errors are the real TLS ones. */
  const viaHttps = (ca: string | undefined): FetchLike => (url) => new Promise((resolve, reject) => {
    const req = httpsRequest(url, { ca, method: "GET" }, (res) => { res.resume(); resolve({ status: res.statusCode ?? 0, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }); });
    req.on("error", (err) => reject(Object.assign(new TypeError("fetch failed"), { cause: err })));
    req.end();
  });
  async function serve(chain: { keyPem: string; certPem: string }, extra = ""): Promise<{ url: string; close: () => Promise<void> }> {
    const srv = createHttpsServer({ key: chain.keyPem, cert: chain.certPem + extra }, (_q, res) => res.end("ok"));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    return { url: `https://127.0.0.1:${(srv.address() as AddressInfo).port}/`, close: () => new Promise<void>((r) => srv.close(() => r())) };
  }
  const cases: Array<[string, CertKind, () => Promise<{ site: { url: string; close: () => Promise<void> }; trust: string | undefined }>]> = [
    ["expired", "expired", async () => { const ca = makeCa("Root"); return { site: await serve(makeLeaf({ names: ["127.0.0.1"], ca, notBefore: new Date(Date.now() - 3 * day), notAfter: new Date(Date.now() - day) })), trust: ca.certPem }; }],
    ["mismatched", "name_mismatch", async () => { const ca = makeCa("Root"); return { site: await serve(makeLeaf({ names: ["other.example.test"], ca, notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + day) })), trust: ca.certPem }; }],
    ["self-signed", "self_signed", async () => ({ site: await serve(makeLeaf({ names: ["127.0.0.1"], selfSigned: true, notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + day) })), trust: undefined })],
    ["missing an intermediate", "missing_intermediate", async () => {
      const root = makeCa("Root"); const mid = makeCa("Mid", { parent: root });
      return { site: await serve(makeLeaf({ names: ["127.0.0.1"], ca: mid, notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + day) })), trust: root.certPem };
    }],
  ];
  for (const [label, kind, make] of cases) {
    it(`an ${label} certificate gives cert (${kind})`, async () => {
      const { site, trust } = await make();
      try {
        const e = await new HttpSender(viaHttps(trust)).send(site.url, init, "none").catch((x) => x);
        expect(e).toMatchObject({ cause: "unreachable", message: CERT_TEXT[kind], extra: { net: { kind: "cert", cert: kind } } });
      } finally { await site.close(); }
    });
  }
});

it("a reading keeps its connection past the four seconds of the built-in fetch; a write does not share it", async () => {
  const server = createServer((_q, r) => r.end("ok"));
  server.keepAliveTimeout = 0;   // says nothing of how long it keeps one
  let connections = 0;
  server.on("connection", () => { connections++; });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const send = async (method: string) => { await (await globalFetch(url, { method, headers: {}, redirect: "manual" })).arrayBuffer(); };
  try {
    await send("GET");   // the first one of a process may still go by the built-in dispatcher
    await send("GET");
    const before = connections;
    await new Promise((done) => setTimeout(done, 5000));
    await send("GET");
    expect(connections).toBe(before);
    await send("POST");
    expect(connections).toBe(before + 1);
  } finally { server.closeAllConnections(); server.close(); }
}, 15_000);
