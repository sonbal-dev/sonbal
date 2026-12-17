// A fetch made on an attached PC (W4; design 3 6.8): an address on the PC's own network (localhost, a NAS, a printer),
// or any address when the caller asked for `via: "pc"`, is requested by the PC through a `web.fetch` job. The PC sends
// the answer back and the hub reads it like one of its own fetches. The PC followed the redirects on its own network, so
// the hub's PC-side check on hops does not apply to them; the hub's admin page is still refused (a caller's `hop`).
import type { WebFetchAnswer } from "../attach/web-jobs.js";
import type { Core } from "../core/index.js";
import { SonbalError, type SessionInfo } from "../core/types.js";
import { PC_FILE_MAX_BYTES, PC_JOB_GRACE_MS, WEB_FETCH_CAPABILITY } from "../node-link.js";
import type { RawResponse } from "./fetch.js";
import { WEB_TIMEOUT_MS } from "./fetch.js";
import { BASE64, base64Bytes } from "./pc-renderer.js";
import { BlockRests } from "./block-rest.js";

export interface PcFetchOptions {
  /** A smaller body cap than config web.max_bytes (images: 1.2 MB). */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Asked with each address the PC went through (redirects, the final one); a throw fails the fetch. */
  hop?: (next: string) => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The attached session's own PC when it can take a `web.fetch` job now (connected, advertising it, heard from lately). */
export function pcFetchNode(core: Core, session: SessionInfo): string | undefined {
  if (session.route !== "attached" || session.node === undefined) return undefined;
  const n = core.nodeJobs?.pick(WEB_FETCH_CAPABILITY, session.node);
  return n?.id === session.node ? n.id : undefined;
}

/** Rejects when `signal` aborts, else settles as `p` does. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  const aborted = (): Error => Object.assign(new Error("the read was cancelled"), { name: "AbortError" });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

const badAnswers = new WeakSet<SonbalError>();
/** The PC's answer itself was malformed (not a fetch that failed on the PC). */
export const isBadPcAnswer = (e: SonbalError): boolean => badAnswers.has(e);

/** Fetches `url` on the PC `nodeId`; the answer is shaped like fetchRaw's. */
export async function pcFetchRaw(core: Core, nodeId: string, url: string, o: PcFetchOptions = {}): Promise<RawResponse> {
  const jobs = core.nodeJobs;
  if (!jobs) throw new SonbalError("unreachable", "no attached PC is online to fetch this address");
  const limit = Math.max(1, Math.min(core.config.get().web.max_bytes, o.maxBytes ?? Infinity, PC_FILE_MAX_BYTES));
  const denyPrivate = core.config.get().network.private_addresses === "deny";
  const started = core.clock.now();
  const sentMark = BlockRests.of(core).sendMark();
  const answer = await untilAborted(
    jobs.send(nodeId, WEB_FETCH_CAPABILITY, { url, max_bytes: limit, deny_private: denyPrivate }, WEB_TIMEOUT_MS + PC_JOB_GRACE_MS), o.signal);
  const bad = (what: string): SonbalError => {
    const e = new SonbalError("upstream_error", `the PC sent a malformed fetch result (${what})`);
    badAnswers.add(e);
    return e;
  };
  if (!isObj(answer)) throw bad("not an object");
  const a = answer as Partial<Record<keyof WebFetchAnswer, unknown>>;
  if (typeof a.final_url !== "string") throw bad("final_url");
  if (typeof a.status !== "number" || !Number.isInteger(a.status) || a.status < 100 || a.status > 599) throw bad("status");
  if (typeof a.content_type_header !== "string") throw bad("content_type_header");
  if (typeof a.body_base64 !== "string") throw bad("body_base64");
  const redirects = Array.isArray(a.redirects) ? a.redirects.filter((x): x is string => typeof x === "string") : [];
  const contentTypeHeader = a.content_type_header;
  const contentType = contentTypeHeader.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
  // Sized before it is decoded (the PC enforces the cap itself; this is the hub's own line).
  const size = base64Bytes(a.body_base64);
  if (size > limit) {
    throw new SonbalError("bad_request", `the answer is larger than the limit (${(limit / 1_000_000).toFixed(1)} MB); set web.max_bytes to read it`, {
      setting: "web.max_bytes", body: { content_type: contentType, bytes: size },
    });
  }
  if (!BASE64.test(a.body_base64)) throw bad("body_base64");
  for (const hopped of [...redirects, a.final_url]) o.hop?.(hopped);
  return {
    finalUrl: a.final_url, status: a.status, contentType, contentTypeHeader,
    ...(typeof a.filename === "string" ? { filename: a.filename } : {}),
    bytes: new Uint8Array(Buffer.from(a.body_base64, "base64")), redirects, elapsedMs: core.clock.now() - started,
    ...(typeof a.retry_in_s === "number" && Number.isFinite(a.retry_in_s) && a.retry_in_s > 0 ? { retryInS: Math.ceil(a.retry_in_s) } : {}),
    ...(typeof a.retry_after_s === "number" && Number.isFinite(a.retry_after_s) && a.retry_after_s >= 0 ? { retryAfterS: a.retry_after_s } : {}),
    ...(a.site_wait === true || typeof a.retry_after_s === "number" ? { siteWait: true as const } : {}),
    sentMark,
  };
}
