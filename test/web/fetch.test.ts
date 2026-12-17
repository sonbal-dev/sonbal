import { DNS_TEXT } from "../../src/core/http.js";
import { describe, expect, it, vi } from "vitest";
import { globalFetch } from "../../src/core/http.js";
import { SonbalError, type FetchLike } from "../../src/core/types.js";
import { WEB_HEADERS, fetchRaw } from "../../src/web/fetch.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { testCore } from "../helpers/test-core.js";

function reply(status: number, body: string, headers: Record<string, string>): ReturnType<FetchLike> {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const bytes = new TextEncoder().encode(body);
  return Promise.resolve({
    status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  });
}

describe("fetchRaw", () => {
  it("sends the web headers and returns the RFC 5987 filename", async () => {
    const sent: Array<Record<string, string>> = [];
    const fetch: FetchLike = (_u, init) => {
      sent.push(init.headers);
      return reply(200, "PK", { "content-type": "application/zip", "content-disposition": "attachment; filename*=UTF-8''%EB%B3%B4%ED%98%B8.zip" });
    };
    const core = await testCore({ fetch });
    const r = await fetchRaw(core, "https://example.test/a", { headers: { "X-Extra": "1" } });
    expect(sent[0]).toMatchObject({ "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8", "User-Agent": WEB_HEADERS["User-Agent"], "X-Extra": "1" });
    expect(r).toMatchObject({ finalUrl: "https://example.test/a", status: 200, contentType: "application/zip", contentTypeHeader: "application/zip", filename: "보호.zip", redirects: [] });
    expect(r.bytes.length).toBe(2);
    await core.close();
  });

  it("an unknown host is unreachable: the DNS sentence, with its class", async () => {
    const fetch: FetchLike = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND nope.example.test"), { code: "ENOTFOUND" }) }); };
    const core = await testCore({ fetch });
    const e = await fetchRaw(core, "https://nope.example.test/", {}).catch((x) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect(e.message).toBe(`nope.example.test: ${DNS_TEXT}`);
    expect(e.extra.net).toEqual({ kind: "dns", code: "ENOTFOUND" });
    await core.close();
  });

  it("web.max_bytes caps the body", async () => {
    const fetch: FetchLike = () => reply(200, "x".repeat(2 * 1048576), { "content-type": "text/plain" });
    const core = await testCore({ fetch, config: "web:\n  max_bytes: 1048576\n" });
    const e = await fetchRaw(core, "https://example.test/big", {}).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect(e.message).toMatch(/limit \(1 MB\).*web\.max_bytes/);
    await core.close();
  });

  it("the default for web.max_bytes is 50 MB and 1 MB is the minimum", async () => {
    const core = await testCore({});
    expect(core.config.get().web.max_bytes).toBe(52428800);
    await core.close();
    const low = await testCore({ config: "web:\n  max_bytes: 1000\n" });
    expect(low.config.get().web.max_bytes).toBe(52428800);   // invalid value ignored, default kept
    await low.close();
  });

  it("deny refuses a redirect to a private host and never requests it", async () => {
    const asked: string[] = [];
    const fetch: FetchLike = (url) => { asked.push(url); return reply(302, "", { location: "http://internal.example.test/" }); };
    const lookup = async (host: string) => [{ address: host === "internal.example.test" ? "10.0.0.1" : "93.184.216.34", family: 4 as const }];
    const core = await testCore({ config: "network:\n  private_addresses: deny\n", lookup, fetch });
    const e = await fetchRaw(core, "https://a.example.test/", {}).catch((x) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy" });
    expect(asked).toEqual(["https://a.example.test/"]);
    await core.close();
  });

  it("a timeout is reported as a timeout", async () => {
    const fetch: FetchLike = (_u, i) => new Promise((_r, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const core = await testCore({ fetch });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const p = fetchRaw(core, "https://example.test/slow", {}).catch((x) => x);
      await vi.advanceTimersByTimeAsync(30_001);
      const e = await p;
      expect(e).toMatchObject({ cause: "unreachable" });
      expect(e.message).toMatch(/TimeoutError.*within 30 s/);
    } finally { vi.useRealTimers(); }
    await core.close();
  });

  it("the cap applies to a streamed body", async () => {
    const server = createServer((_q, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const t = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(256 * 1024)); else clearInterval(t); }, 1);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const core = await testCore({ config: "web:\n  max_bytes: 1048576\n", fetch: globalFetch });
      const e = await fetchRaw(core, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {}).catch((x) => x);
      expect(e).toMatchObject({ cause: "bad_request" });
      expect(e.message).toContain("limit (1 MB)");
      await core.close();
    } finally { server.close(); }
  });
});

describe("fetchRaw waits and hops", () => {
  it("gives retryInS for a 429 (Retry-After, else 60) and for a 503 only with Retry-After", async () => {
    const answers: Array<[number, Record<string, string>]> = [[429, { "retry-after": "30" }], [429, {}], [503, { "retry-after": "5" }], [503, {}], [200, {}]];
    let i = 0;
    const core = await testCore({ fetch: () => { const [s, h] = answers[i++]!; return reply(s, "x", h); } });
    const got = [];
    for (let n = 0; n < answers.length; n++) got.push((await fetchRaw(core, "https://example.test/", {})).retryInS);
    expect(got).toEqual([30, 60, 5, undefined, undefined]);
    await core.close();
  });

  it("asks hop before following a redirect; a throw refuses it unsent", async () => {
    const asked: string[] = [];
    const fetch: FetchLike = (url) => { asked.push(url); return reply(302, "", { location: "https://next.example.test/b" }); };
    const core = await testCore({ fetch });
    const seen: string[] = [];
    const e = await fetchRaw(core, "https://a.example.test/", { hop: (next) => { seen.push(next); throw new SonbalError("bad_request", "no"); } }).catch((x) => x);
    expect(e).toMatchObject({ cause: "bad_request", message: "no" });
    expect(seen).toEqual(["https://next.example.test/b"]);
    expect(asked).toEqual(["https://a.example.test/"]);
    await core.close();
  });
});

describe("fetchRaw headers", () => {
  it("a caller header replaces a default one case-insensitively", async () => {
    const sent: Array<Record<string, string>> = [];
    const fetch: FetchLike = (_u, init) => { sent.push(init.headers); return reply(200, "x", {}); };
    const core = await testCore({ fetch });
    await fetchRaw(core, "https://example.test/", { headers: { "user-agent": "custom" } });
    expect(Object.keys(sent[0]!).filter((k) => k.toLowerCase() === "user-agent")).toEqual(["user-agent"]);
    expect(sent[0]!["user-agent"]).toBe("custom");
    await core.close();
  });
});
