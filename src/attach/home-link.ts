// The PC's side of the encrypted home link (design 2026-12-22-home-link): requests to the hub go straight to its address
// on the home network, over TLS 1.3 with a key this PC makes at every start and hands over sealed to the hub's pinned
// key; when that way does not work, they go to hub.url as before. A request that may have reached the hub is never sent
// again here: only a connection that never came up is replaced.
import { randomBytes } from "node:crypto";
import { Agent, request } from "node:https";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import type { TLSSocket } from "node:tls";
import { HOME_KEY_BYTES, HOME_SEAL_SLOT, HOME_TLS } from "../home-tls.js";
import { NODE_PREFIX, NODE_PUSH_PATH } from "../node-link.js";
import { seal, sealContext, type TransportPublic } from "../server/transport-key.js";
import { errorText } from "../core/util.js";

/** The home address must answer within this; the public one takes over then. */
export const HOME_CONNECT_MS = 1_000;
export const HOME_CHECK_MS = 60_000;
/** Sooner once after it went down: a busy hub is often only slow for a moment. */
export const HOME_RECHECK_MS = 10_000;
/** A connection that timed out is taken for a busy moment when a request went through this lately. */
export const HOME_WORKED_MS = 5_000;
/** The hub names at most this many addresses. */
export const HOME_HOSTS_MAX = 8;

export type HomeState = "off" | "no address" | "down" | "up";

export interface HomeLinkOptions {
  /** hub.url, in origin form. */
  base: string;
  nodeId: () => string | undefined;
  token: () => string;
  enabled: () => boolean;
  /** The hub's pinned key, checked against the one it shows now (checkedKey). */
  hubKey: () => Promise<TransportPublic>;
  /** Called when the way changes. */
  onChange?: (state: HomeState, address?: string) => void;
  log?: (message: string) => void;
  fetch?: typeof fetch;
  recheckMs?: number;
}

/** The connection never came up, so the hub got nothing of the request. */
class NotConnected extends Error {}

export class HomeLink {
  private address: string | undefined;
  private hosts: string[] | undefined;
  private key: Buffer | undefined;
  private agent: Agent | undefined;
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private last: HomeState | undefined;
  private stopped = false;
  /** When a request last went through at home. */
  private workedAt = 0;
  private readonly publicFetch: typeof fetch;

  constructor(private readonly o: HomeLinkOptions) { this.publicFetch = o.fetch ?? fetch; }

  get state(): HomeState {
    if (!this.o.enabled()) return "off";
    if (this.address !== undefined) return "up";
    return this.hosts !== undefined && this.hosts.length === 0 ? "no address" : "down";
  }
  /** host:port in use, while up. */
  get where(): string | undefined { return this.o.enabled() ? this.address : undefined; }

  start(): Promise<void> {
    this.timer = setInterval(() => { void this.check(); }, HOME_CHECK_MS);
    this.timer.unref();
    return this.check();
  }
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.agent?.destroy();
    this.address = undefined;
  }

  /** Looks for the home way when it is not up; never throws. */
  check(): Promise<void> {
    if (this.stopped || !this.o.enabled() || this.address !== undefined) { this.changed(); return Promise.resolve(); }
    return this.checking ??= this.look().catch((e: unknown) => { this.o.log?.(`home link: ${errorText(e)}`); })
      .finally(() => { this.checking = undefined; this.changed(); });
  }

  /** fetch for requests to hub.url; anything else, and what this way cannot carry, goes the usual way. */
  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" || input instanceof URL ? new URL(input) : undefined;
    const body = init?.body ?? undefined;
    const plain = body === undefined || typeof body === "string" || body instanceof Uint8Array;
    const address = this.where;
    if (address === undefined || url === undefined || url.origin !== this.o.base || !plain) return this.publicFetch(input, init);
    try {
      const res = await this.send(address, url, init ?? {}, body as string | Uint8Array | undefined);
      this.workedAt = Date.now();
      return res;
    } catch (e) {
      if (!(e instanceof NotConnected)) throw e;
      // One slow connection while others get through is a busy computer, not a lost network: only this request takes the other way.
      if (/ETIMEDOUT/.test(e.message) && Date.now() - this.workedAt < HOME_WORKED_MS) return this.publicFetch(input, init);
      if (this.address === address) { this.address = undefined; this.o.log?.(`home link down (${e.message}); using ${this.o.base}`); this.changed(); setTimeout(() => { void this.check(); }, this.o.recheckMs ?? HOME_RECHECK_MS).unref(); }
      return this.publicFetch(input, init);
    }
  };

  private changed(): void {
    const s = this.state;
    if (s === this.last || this.stopped) return;
    this.last = s;
    try { this.o.onChange?.(s, this.where); } catch (e) { this.o.log?.(`home link: ${errorText(e)}`); }
  }

  private async look(): Promise<void> {
    if (this.key === undefined || this.hosts === undefined) { await this.register(); if (await this.tryHosts()) return; return; }
    if (this.hosts.length === 0) { await this.register(); await this.tryHosts(); return; }
    const r = await this.tryHosts();
    // The hub restarted (it keeps the keys in memory only) or lost this key: hand over a new one, once per check.
    if (!r && this.refused) { await this.register(); await this.tryHosts(); }
  }

  private refused = false;
  private async tryHosts(): Promise<boolean> {
    this.refused = false;
    for (const h of this.hosts ?? []) {
      try {
        const res = await this.send(h, new URL(`${this.o.base}${NODE_PREFIX}ping`), {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.o.token()}` }, signal: AbortSignal.timeout(5_000),
        }, "{}");
        await res.arrayBuffer();
        if (res.status !== 200) continue;
        this.address = h;
        this.workedAt = Date.now();
        this.o.log?.(`home link up (${h}, encrypted)`);
        return true;
      } catch (e) {
        // An answer that is not a time-out or an unreachable address: something is there and does not take the key.
        if (!/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(errorText(e))) this.refused = true;
      }
    }
    return false;
  }

  /** Makes a new key, hands it over sealed on the usual way, and learns the hub's home addresses. */
  private async register(): Promise<void> {
    const id = this.o.nodeId();
    if (id === undefined) return;
    const key = randomBytes(HOME_KEY_BYTES);
    const sealed = await seal(await this.o.hubKey(), key.toString("base64url"), sealContext(HOME_SEAL_SLOT, id));
    const res = await this.publicFetch(`${this.o.base}${NODE_PUSH_PATH}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${this.o.token()}` },
      body: JSON.stringify({ kind: "home_link", sealed }),
    });
    const data = await res.json().catch(() => undefined) as { hosts?: unknown } | undefined;
    // An older hub answers 400 (it does not know the kind): no home link with it.
    if (res.status === 400) { this.hosts = []; return; }
    if (!res.ok || !Array.isArray(data?.hosts)) throw new Error(`the hub did not take the key (HTTP ${res.status})`);
    this.hosts = data.hosts.filter((h): h is string => typeof h === "string" && /^[^\s/@]+:\d{1,5}$/.test(h)).slice(0, HOME_HOSTS_MAX);
    this.key = key;
    // Answers still coming over the connections of the old key are let finish; only idle ones are closed.
    const old = this.agent;
    if (old !== undefined) {
      (old as unknown as { keepAlive: boolean }).keepAlive = false;
      for (const s of Object.values(old.freeSockets).flat()) s?.destroy();
    }
    this.agent = new Agent({ keepAlive: true, maxCachedSessions: 0 });
  }

  private send(address: string, url: URL, init: RequestInit, body: string | Uint8Array | undefined): Promise<Response> {
    const i = address.lastIndexOf(":");
    const host = address.slice(0, i).replace(/^\[|\]$/g, ""), port = Number(address.slice(i + 1));
    const key = this.key!, identity = this.o.nodeId() ?? "";
    const signal = init.signal ?? undefined;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
      headers.host = url.host;
      if (body !== undefined) headers["content-length"] = String(typeof body === "string" ? Buffer.byteLength(body) : body.byteLength);
      let secured = false;
      let answered: IncomingMessage | undefined;
      const req = request({
        ...HOME_TLS, host, port, path: `${url.pathname}${url.search}`, method: init.method ?? "GET", headers, agent: this.agent,
        pskCallback: () => ({ psk: key, identity }),
        // The shared key is the only proof of identity: no certificate is ever good enough, whoever signed it.
        ca: [], rejectUnauthorized: true, checkServerIdentity: () => new Error("the home link takes no certificate"),
      } as unknown as Parameters<typeof request>[0]);
      const slow = setTimeout(() => { if (!secured) req.destroy(new Error("ETIMEDOUT no answer on the home network")); }, HOME_CONNECT_MS);
      const abort = (): void => { req.destroy(signal!.reason instanceof Error ? signal!.reason : new Error("aborted")); answered?.destroy(signal!.reason as Error); };
      signal?.addEventListener("abort", abort, { once: true });
      const done = (): void => { clearTimeout(slow); signal?.removeEventListener("abort", abort); };
      req.on("socket", (s) => {
        const t = s as TLSSocket;
        const ok = (): void => { secured = true; clearTimeout(slow); };
        if (req.reusedSocket) ok(); else t.once("secureConnect", ok);
      });
      req.on("error", (e) => {
        done();
        if (signal?.aborted) { reject(signal.reason); return; }
        if (!secured) { reject(new NotConnected(`${(e as NodeJS.ErrnoException).code ?? ""} ${e.message}`.trim())); return; }
        reject(new TypeError("fetch failed", { cause: e }));   // the shape global fetch gives: callers read cause.code
      });
      req.on("response", (res) => {
        answered = res;
        res.once("close", done);
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && init.redirect === "error") { res.destroy(); done(); reject(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })); return; }
        const h = new Headers();
        for (let k = 0; k < res.rawHeaders.length; k += 2) h.append(res.rawHeaders[k]!, res.rawHeaders[k + 1]!);
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage ?? "", headers: h }));
      });
      req.end(body);
    });
  }
}
