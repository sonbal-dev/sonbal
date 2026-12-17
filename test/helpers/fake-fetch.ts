import type { FetchLike } from "../../src/core/types.js";

export const TOKEN = "kis-token-abcdefghijklmnop";

export interface Recorded { method: string; url: URL; headers: Record<string, string>; body?: string }
export type FakeReply = { status: number; json?: unknown; text?: string; bytes?: Uint8Array; headers?: Record<string, string> };

/**
 * Records every request (header names keep the case the caller used) and answers with the handler's
 * reply. With no handler, or when it returns undefined, a default reply is used: a token for
 * /oauth2/tokenP, a server time for paths ending in /time, otherwise an echo of the url and headers.
 */
export function fakeFetch(handler?: (r: Recorded) => FakeReply | undefined): { fetch: FetchLike; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    const req: Recorded = { method: init.method, url: new URL(url), headers: { ...init.headers }, body: init.body };
    requests.push(req);
    let reply = handler?.(req);
    if (!reply) {
      let json: unknown;
      if (req.url.pathname === "/oauth2/tokenP") json = { access_token: TOKEN, expires_in: 86400 };
      else if (req.url.pathname.endsWith("/time")) json = { serverTime: 1_700_000_000_000 };
      else json = { url: req.url.toString(), headers: req.headers, rt_cd: "0" }; // echo credentials to prove redaction
      reply = { status: 200, json };
    }
    const body = reply.text ?? JSON.stringify(reply.json ?? null);
    const headers: Record<string, string> = { "content-type": reply.bytes ? "application/octet-stream" : reply.text !== undefined ? "text/plain" : "application/json" };
    for (const [k, v] of Object.entries(reply.headers ?? {})) headers[k.toLowerCase()] = v;
    const bytes = reply.bytes ?? new TextEncoder().encode(body);
    return {
      status: reply.status,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    };
  };
  return { fetch, requests };
}
