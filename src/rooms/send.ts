// One signed or plain POST to an address outside: the address the name leads to is checked at the moment of connecting
// (a name that changes its answer cannot lead inside), redirects are not followed, and only a category comes back.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { isPrivateIp, unbracket } from "../core/netaddr.js";

const TIMEOUT_MS = 10_000;
const ANSWER_MAX = 64 * 1024;
export interface PostResult { ok: boolean; status?: number; body: string; error?: "timeout" | "connection_refused" | "tls_error" | "private_address" | "http_4xx" | "http_5xx" | "http_other" }
export type Post = (url: string, headers: Record<string, string>, body: string, o?: { private?: boolean }) => Promise<PostResult>;

export const postOut: Post = (url, headers, body, o = {}) => new Promise((resolve) => {
  const u = new URL(url), host = unbracket(u.hostname), bytes = Buffer.from(body, "utf8");
  const failed = (error: PostResult["error"]): void => resolve({ ok: false, body: "", ...(error !== undefined ? { error } : {}) });
  if (o.private !== true && isIP(host) !== 0 && isPrivateIp(host)) return failed("private_address");
  let inside = false;
  const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
    method: "POST", headers: { ...headers, "content-length": bytes.length }, timeout: TIMEOUT_MS,
    lookup: (name, options, done) => dnsLookup(name, { ...options, all: true }, (e, found) => {
      if (e) return done(e, [] as never, 0);
      const good = o.private === true ? found : found.filter((a) => !isPrivateIp(a.address));
      if (good.length === 0) { inside = true; return done(new Error("private address"), [] as never, 0); }
      if ((options as { all?: boolean }).all) done(null, good as never, 0); else done(null, good[0]!.address, good[0]!.family);
    }),
  }, (res) => {
    let text = "";
    res.setEncoding("utf8");
    res.on("data", (d: string) => { if (text.length < ANSWER_MAX) text += d; });
    res.on("end", () => {
      const status = res.statusCode ?? 0, ok = status >= 200 && status < 300;
      resolve({ ok, status, body: text, ...(ok ? {} : { error: status >= 500 ? "http_5xx" as const : status >= 400 ? "http_4xx" as const : "http_other" as const }) });
    });
    res.on("error", () => failed("connection_refused"));
  });
  const timer = setTimeout(() => { req.destroy(new Error("timeout")); }, TIMEOUT_MS);
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", (e: NodeJS.ErrnoException) => failed(inside ? "private_address" : e.message === "timeout" ? "timeout" : /CERT|SSL|TLS|certificate/i.test(`${e.code} ${e.message}`) ? "tls_error" : "connection_refused"));
  req.on("close", () => clearTimeout(timer));
  req.end(bytes);
});
