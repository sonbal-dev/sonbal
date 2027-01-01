import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { globalFetch } from "../../src/core/http.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import type { FetchLike } from "../../src/core/types.js";
import {
  CIMD_TIMEOUT_MS, OAuthError, fetchCimd, newCimdCache, redirectAllowed, validExtraRedirect, validateRegistration,
} from "../../src/server/oauth/clients.js";
import { fakeClock } from "../helpers/clock.js";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const DOC_URL = "https://app.example.com/oauth/client.json";
const DAY = 86_400_000;

/** Names under example.com resolve to a public address; anything named "internal" to a private one. */
const lookup: LookupFn = async (host) => [{ address: host.includes("internal") ? "10.0.0.7" : "93.184.215.14", family: 4 }];

interface Seen { url: string; method: string; headers: Record<string, string>; redirect: string; signal?: AbortSignal }
type Reply = { status?: number; body?: string; headers?: Record<string, string>; stream?: ReadableStream<Uint8Array> };

function docFetch(reply: (url: string) => Reply | Promise<Reply>): { fetch: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, signal: init.signal });
    const r = await reply(url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) headers[k.toLowerCase()] = v;
    const bytes = new TextEncoder().encode(r.body ?? "");
    return {
      status: r.status ?? 200,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ...(r.stream ? { body: r.stream } : {}),
    } as Awaited<ReturnType<FetchLike>>;
  };
  return { fetch, seen };
}

const doc = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ client_id: DOC_URL, client_name: "Example App", redirect_uris: [CALLBACK], ...over });

async function refused(p: Promise<unknown>, code: string, text?: RegExp): Promise<void> {
  const e = await p.then(() => undefined, (err: unknown) => err);
  expect(e).toBeInstanceOf(OAuthError);
  expect((e as OAuthError).code).toBe(code);
  if (text) expect((e as OAuthError).message).toMatch(text);
}

function refusedSync(f: () => unknown, code: string, text?: RegExp): void {
  let e: unknown;
  try { f(); } catch (err) { e = err; }
  expect(e).toBeInstanceOf(OAuthError);
  expect((e as OAuthError).code).toBe(code);
  if (text) expect((e as OAuthError).message).toMatch(text);
}

afterEach(() => { vi.useRealTimers(); });

describe("redirect rule", () => {
  it("redirects: the claude.ai callback always; a program on this computer on any port and path; extras only when listed", () => {
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback", [])).toBe(true);
    expect(redirectAllowed("http://localhost:3118/callback", [])).toBe(true);
    expect(redirectAllowed("http://127.0.0.1:55555/callback", [])).toBe(true);
    // An agent with a path of its own; it was refused before the consent page.
    for (const own of [`http://127.0.0.1:18748/mcp/oauth/callback/${"a1".repeat(32)}`, "http://[::1]:5555/callback", "http://localhost:5555/other", "http://localhost:5555/", "http://localhost:5555"]) expect(redirectAllowed(own, []), own).toBe(true);
    for (const bad of ["http://127.0.0.1.example.com/callback", "http://10.0.0.5/callback", "http://[::2]/callback",
      "https://claude.ai/api/mcp/auth_callback/x", "https://evil.example.net/cb"]) expect(redirectAllowed(bad, [])).toBe(false);
    expect(redirectAllowed("https://app.example.com/cb", ["https://app.example.com/cb"])).toBe(true);
  });

  it("matches the claude.ai callback and extras exactly, and loopback by its parts", () => {
    expect(redirectAllowed("http://localhost/callback", [])).toBe(true);
    expect(redirectAllowed("http://127.0.0.1/callback", [])).toBe(true);
    expect(redirectAllowed("http://localhost:3118/callback?state=1", [])).toBe(true);
    // Codex adds one part of its own.
    expect(redirectAllowed("http://127.0.0.1:64236/callback/88ccMTMRaS_K", [])).toBe(true);
    for (const bad of [
      `${CALLBACK}/`, `${CALLBACK}?x=1`, `${CALLBACK}#x`, "https://claude.ai/api/mcp/auth_callbac", "https://claude.ai.example.net/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback",
      "https://localhost:3118/callback", "http://localhost:3118/callback/../x", "http://localhost:3118/callback/%2e%2e", "http://example.com/callback/88ccMTMRaS_K", "http://localhost:3118/callback#frag", "http://localhost:3118/callback#",
      "http://user@localhost:3118/callback", "http://user:pw@127.0.0.1/callback", "http://localhost.example.com/callback",
      "http://local\nhost/callback", " http://localhost/callback", "http:\\\\localhost\\callback", "http://0.0.0.0/callback",
      "http://localhost/%63allback", "javascript:alert(1)//localhost/callback", "", "not a url",
    ]) expect(redirectAllowed(bad, []), bad).toBe(false);
    // Extras: exact string only, no prefix or trailing-slash tolerance.
    const extra = ["https://app.example.com/cb"];
    for (const bad of ["https://app.example.com/cb/", "https://app.example.com/cb?x=1", "https://app.example.com/cbx", "https://app.example.com/"])
      expect(redirectAllowed(bad, extra), bad).toBe(false);
    expect(redirectAllowed(undefined as unknown as string, extra)).toBe(false);
  });

  it("an extra that is not an https URL or a loopback http one never matches", () => {
    for (const ok of ["https://app.example.com/cb", "https://app.example.com:8443/oauth/cb?x=1", "http://localhost:9000/any/path", "http://127.0.0.1/cb", "http://[::1]:9000/cb"])
      expect(validExtraRedirect(ok), ok).toBe(true);
    for (const bad of ["http://app.example.com/cb", "https://user@app.example.com/cb", "https://app.example.com/cb#f", "com.example.app:/cb",
      "javascript:alert(1)", "relative/cb", "https://app.example.com/c b", `https://app.example.com/${"a".repeat(2000)}`])
      expect(validExtraRedirect(bad), bad).toBe(false);
    expect(redirectAllowed("http://app.example.com/cb", ["http://app.example.com/cb"])).toBe(false);
    expect(redirectAllowed("com.example.app:/cb", ["com.example.app:/cb"])).toBe(false);
    expect(redirectAllowed("http://[::1]:9000/cb", ["http://[::1]:9000/cb"])).toBe(true);
  });
});

describe("dynamic client registration", () => {
  it("DCR needs at least one redirect URI and refuses any not allowed", () => {
    expect(validateRegistration({ redirect_uris: [CALLBACK], client_name: "Claude" }, [])).toEqual({ client_name: "Claude", redirect_uris: [CALLBACK] });
    expect(validateRegistration({ redirect_uris: [CALLBACK, "http://localhost:4000/callback", CALLBACK] }, []))
      .toEqual({ redirect_uris: [CALLBACK, "http://localhost:4000/callback"] });
    for (const body of [{}, { redirect_uris: [] }, { redirect_uris: CALLBACK }, { redirect_uris: [42] }])
      refusedSync(() => validateRegistration(body, []), "invalid_redirect_uri");
    // One URI outside the rule refuses the whole registration (review focus 3).
    for (const bad of ["http://10.0.0.5:5555/callback", "http://127.0.0.1.example.com/callback"])
      refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK, bad] }, []), "invalid_redirect_uri", /not allowed/);
    expect(validateRegistration({ redirect_uris: ["https://app.example.com/cb"] }, ["https://app.example.com/cb"]).redirect_uris)
      .toEqual(["https://app.example.com/cb"]);
  });

  it("caps unauthenticated input and checks the declared auth method, grant and response types", () => {
    refusedSync(() => validateRegistration(null, []), "invalid_client_metadata", /JSON object/);
    refusedSync(() => validateRegistration([CALLBACK], []), "invalid_client_metadata", /JSON object/);
    refusedSync(() => validateRegistration("x", []), "invalid_client_metadata");
    const many = Array.from({ length: 11 }, (_, i) => `http://localhost:${4000 + i}/callback`);
    refusedSync(() => validateRegistration({ redirect_uris: many }, []), "invalid_redirect_uri", /10/);
    expect(validateRegistration({ redirect_uris: many.slice(0, 10) }, []).redirect_uris).toHaveLength(10);
    refusedSync(() => validateRegistration({ redirect_uris: [`http://localhost/callback?${"a".repeat(2000)}`] }, []), "invalid_redirect_uri", /2000/);

    // client_name: control characters stripped, trimmed, at most 100 characters, empty means none.
    expect(validateRegistration({ redirect_uris: [CALLBACK], client_name: "  Evil\r\nSet-Cookie: x\u0000‮  " }, []).client_name).toBe("EvilSet-Cookie: x");
    expect(validateRegistration({ redirect_uris: [CALLBACK], client_name: " \t\n " }, [])).toEqual({ redirect_uris: [CALLBACK] });
    expect(validateRegistration({ redirect_uris: [CALLBACK], client_name: `  ${"n".repeat(100)}  ` }, []).client_name).toBe("n".repeat(100));
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], client_name: "n".repeat(101) }, []), "invalid_client_metadata", /100/);
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], client_name: 7 }, []), "invalid_client_metadata");

    for (const m of ["none", "client_secret_post", "client_secret_basic"])
      expect(validateRegistration({ redirect_uris: [CALLBACK], token_endpoint_auth_method: m }, []).redirect_uris).toEqual([CALLBACK]);
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "private_key_jwt" }, []), "invalid_client_metadata");
    expect(validateRegistration({ redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, [])
      .redirect_uris).toEqual([CALLBACK]);
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], grant_types: ["client_credentials"] }, []), "invalid_client_metadata", /authorization_code/);
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], grant_types: "authorization_code" }, []), "invalid_client_metadata");
    refusedSync(() => validateRegistration({ redirect_uris: [CALLBACK], response_types: ["token"] }, []), "invalid_client_metadata", /code/);
    // Unknown fields are ignored.
    expect(validateRegistration({ redirect_uris: [CALLBACK], logo_uri: "https://app.example.com/l.png", scope: "sonbal" }, []))
      .toEqual({ redirect_uris: [CALLBACK] });
  });
});

describe("client ID metadata documents", () => {
  it("CIMD: the document's client_id must equal its URL; 5 s timeout, 64 KB cap, private addresses refused; cached 24 h", async () => {
    const clock = fakeClock();
    const cache = newCimdCache();
    const ok = docFetch(() => ({ body: doc({ client_name: " Example\u0007 App " }), headers: { "content-type": "application/json" } }));
    const client = await fetchCimd(DOC_URL, { fetch: ok.fetch, lookup, clock, cache });
    expect(client).toEqual({ client_id: DOC_URL, client_name: "Example App", redirect_uris: [CALLBACK], kind: "cimd", created: clock.now() });
    expect(ok.seen).toHaveLength(1);
    expect(ok.seen[0]).toMatchObject({ url: DOC_URL, method: "GET", redirect: "manual" });
    expect(ok.seen[0]!.signal).toBeInstanceOf(AbortSignal);

    // Cached 24 h: no second request until the day is over.
    clock.advance(DAY - 1);
    await fetchCimd(DOC_URL, { fetch: ok.fetch, lookup, clock, cache });
    expect(ok.seen).toHaveLength(1);
    clock.advance(2);
    await fetchCimd(DOC_URL, { fetch: ok.fetch, lookup, clock, cache });
    expect(ok.seen).toHaveLength(2);

    // The document must name itself.
    const other = docFetch(() => ({ body: doc({ client_id: "https://app.example.com/other.json" }) }));
    await refused(fetchCimd(DOC_URL, { fetch: other.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client", /client_id/);

    // 5 s timeout, covering a server that never answers.
    vi.useFakeTimers();
    const hang = docFetch(() => new Promise<Reply>(() => {}));
    const slow = fetchCimd(DOC_URL, { fetch: hang.fetch, lookup, clock, cache: newCimdCache() });
    const slowCheck = refused(slow, "invalid_client", /5 s/);
    await vi.advanceTimersByTimeAsync(CIMD_TIMEOUT_MS - 1);
    expect(hang.seen[0]!.signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await slowCheck;
    expect(hang.seen[0]!.signal!.aborted).toBe(true);
    vi.useRealTimers();
    expect(CIMD_TIMEOUT_MS).toBe(5000);

    // 64 KB cap: a declared length over it, a body over it, and a stream that never ends (reading stops).
    const big = `{"pad":"${"x".repeat(64 * 1024)}"}`;
    const declared = docFetch(() => ({ body: doc(), headers: { "content-length": String(64 * 1024 + 1) } }));
    await refused(fetchCimd(DOC_URL, { fetch: declared.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client", /64 KB/);
    const long = docFetch(() => ({ body: big }));
    await refused(fetchCimd(DOC_URL, { fetch: long.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client", /64 KB/);
    let pulled = 0;
    let cancelled = false;
    const endless = docFetch(() => ({
      stream: new ReadableStream<Uint8Array>({
        pull(c) { pulled++; c.enqueue(new Uint8Array(16 * 1024).fill(32)); },
        cancel() { cancelled = true; },
      }),
    }));
    await refused(fetchCimd(DOC_URL, { fetch: endless.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client", /64 KB/);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(6);
    const streamed = docFetch(() => ({ stream: new Blob([doc()]).stream() }));
    expect((await fetchCimd(DOC_URL, { fetch: streamed.fetch, lookup, clock, cache: newCimdCache() })).client_id).toBe(DOC_URL);

    // Private addresses are refused before any request: by name, by IP literal, by IPv4-mapped IPv6.
    for (const url of ["https://internal.example.com/c.json", "https://127.0.0.1/c.json", "https://[::1]/c.json",
      "https://[::ffff:127.0.0.1]/c.json", "https://169.254.169.254/latest/meta-data", "https://localhost/c.json"]) {
      const f = docFetch(() => ({ body: doc({ client_id: url }) }));
      const lk: LookupFn = async (h, o) => (h === "localhost" ? [{ address: "127.0.0.1", family: 4 }] : lookup(h, o));
      await refused(fetchCimd(url, { fetch: f.fetch, lookup: lk, clock, cache: newCimdCache() }), "invalid_client", /private/);
      expect(f.seen, url).toHaveLength(0);
    }
    const unresolved = docFetch(() => ({ body: doc() }));
    await refused(fetchCimd(DOC_URL, { fetch: unresolved.fetch, lookup: async () => { throw new Error("ENOTFOUND"); }, clock, cache: newCimdCache() }),
      "invalid_client", /private/);
    expect(unresolved.seen).toHaveLength(0);
  });

  it("CIMD: https URLs with a path only, no redirects, a 200 JSON object with allowed redirect URIs", async () => {
    const clock = fakeClock();
    const never = docFetch(() => ({ body: doc() }));
    for (const url of ["http://app.example.com/c.json", "https://app.example.com/", "https://app.example.com", "https://u:p@app.example.com/c.json",
      "https://app.example.com/c.json#x", "https://app.example.com/a/../c.json", "https://app.example.com/a/%2e%2e/c.json", "not a url",
      `https://app.example.com/${"a".repeat(2000)}`]) {
      await refused(fetchCimd(url, { fetch: never.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client");
    }
    expect(never.seen).toHaveLength(0);

    const bad = async (reply: Reply, text: RegExp, extra?: string[]): Promise<void> => {
      const f = docFetch(() => reply);
      await refused(fetchCimd(DOC_URL, { fetch: f.fetch, lookup, clock, cache: newCimdCache(), extra }), "invalid_client", text);
    };
    await bad({ status: 302, headers: { location: "http://10.0.0.1/" } }, /redirect/);
    await bad({ status: 404, body: "nope" }, /404/);
    await bad({ body: "<html>" }, /JSON/);
    await bad({ body: "[1,2]" }, /JSON object/);
    await bad({ body: doc({ redirect_uris: [] }) }, /redirect_uris/);
    await bad({ body: doc({ redirect_uris: "x" }) }, /redirect_uris/);
    await bad({ body: doc({ redirect_uris: Array.from({ length: 11 }, (_, i) => `http://localhost:${i + 1}/callback`) }) }, /10/);
    await bad({ body: doc({ client_name: "n".repeat(101) }) }, /100/);
    await bad({ body: doc({ client_secret: "s" }) }, /secret/);
    await bad({ body: doc({ token_endpoint_auth_method: "client_secret_basic" }) }, /secret/);

    // With the extras given, only allowed redirect URIs are kept; none left is a refusal.
    const mixed = docFetch(() => ({ body: doc({ redirect_uris: ["https://evil.example.net/cb", CALLBACK, "http://localhost:7000/callback"] }) }));
    expect((await fetchCimd(DOC_URL, { fetch: mixed.fetch, lookup, clock, cache: newCimdCache(), extra: [] })).redirect_uris)
      .toEqual([CALLBACK, "http://localhost:7000/callback"]);
    await bad({ body: doc({ redirect_uris: ["https://evil.example.net/cb"] }) }, /redirect/, []);
    // Without extras the redirect rule still applies (no owner extras): an evil URI is dropped, or refused when alone.
    const noExtra = docFetch(() => ({ body: doc({ redirect_uris: ["https://evil.example.net/cb", CALLBACK] }) }));
    expect((await fetchCimd(DOC_URL, { fetch: noExtra.fetch, lookup, clock, cache: newCimdCache() })).redirect_uris).toEqual([CALLBACK]);
    await bad({ body: doc({ redirect_uris: ["https://evil.example.net/cb"] }) }, /redirect/);
    // An owner extra is honoured only when passed.
    const listed = docFetch(() => ({ body: doc({ redirect_uris: ["https://app.example.com/cb"] }) }));
    await refused(fetchCimd(DOC_URL, { fetch: listed.fetch, lookup, clock, cache: newCimdCache() }), "invalid_client", /redirect/);
    expect((await fetchCimd(DOC_URL, { fetch: listed.fetch, lookup, clock, cache: newCimdCache(), extra: ["https://app.example.com/cb"] })).redirect_uris)
      .toEqual(["https://app.example.com/cb"]);
    // A failure is not cached: the next call asks again.
    const cache = newCimdCache();
    let n = 0;
    const flaky = docFetch(() => (n++ === 0 ? { status: 500 } : { body: doc() }));
    await refused(fetchCimd(DOC_URL, { fetch: flaky.fetch, lookup, clock, cache }), "invalid_client");
    expect((await fetchCimd(DOC_URL, { fetch: flaky.fetch, lookup, clock, cache })).client_id).toBe(DOC_URL);
  });
});

describe("CIMD over a real socket", () => {
  it("the 64 KB cap stops reading an endless chunked answer through the daemon's own fetch (no content-length)", async () => {
    let sent = 0;
    let closed = false;
    let pump: NodeJS.Timeout | undefined;
    const server = createServer((_req, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "application/json" });   // no content-length: chunked
      const chunk = Buffer.alloc(8 * 1024, 0x20);
      res.write("{");
      pump = setInterval(() => { if (!res.destroyed) { res.write(chunk); sent += chunk.length; } }, 2);
      res.on("close", () => { closed = true; clearInterval(pump); });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      // fetchCimd only fetches https URLs; the adapter sends the request to the loopback server with the real fetch.
      const loopback: FetchLike = (url, init) => globalFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
      const started = Date.now();
      await refused(fetchCimd(DOC_URL, { fetch: loopback, lookup, clock: fakeClock(), cache: newCimdCache() }), "invalid_client", /64 KB/);
      expect(Date.now() - started).toBeLessThan(CIMD_TIMEOUT_MS);   // stopped by the cap, not by the 5 s deadline
      await vi.waitFor(() => expect(closed).toBe(true));             // the connection was dropped, not drained
      const atStop = sent;
      await new Promise((r) => setTimeout(r, 50));
      expect(sent).toBe(atStop);
      expect(sent).toBeLessThan(1024 * 1024);
    } finally {
      clearInterval(pump);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
