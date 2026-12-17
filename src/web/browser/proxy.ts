// Egress proxy for the dedicated browser under `network.private_addresses: deny`. The browser sends every request
// through it (loopback included), and it resolves each name itself, refuses anything that is, or resolves to, a private
// address or this daemon's own admin origin, and connects only to the address it checked. A name whose DNS answer
// changes later (rebinding) therefore cannot move the connection to a private address.
import { promises as dns } from "node:dns";
import http from "node:http";
import net from "node:net";
import { pipeline, type Duplex } from "node:stream";
import { unbracket } from "../../core/netaddr.js";

export interface EgressProxyOptions {
  /** All addresses of a name (injected in tests). Default: `dns.lookup(host, { all: true })`, IPv4 first. */
  lookup?: (host: string) => Promise<string[]>;
  /** Whether an address is anything other than public unicast (`isPrivateIp` from core/netaddr). */
  isPrivateIp: (ip: string) => boolean;
  /** This daemon's own origins; no request may go there. */
  selfOrigins?: Set<string>;
  /** Called for each refusal with the host and a short reason (never a URL). */
  onBlock?: (host: string, reason: string) => void;
  /** Called when a name could not be resolved or reached: host label and an error code (ENOTFOUND, EAI_AGAIN, ETIMEDOUT...). */
  onFail?: (host: string, code: string) => void;
  /** Test hooks. Defaults: 10 s to connect, 5 min idle. */
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Opens the connection to a checked address (CONNECT tunnels and plain HTTP). Default: `net.connect`. Test hook. */
  connect?: (target: { host: string; port: number }) => net.Socket;
}

export interface EgressProxy { url: string; close(): Promise<void> }

const MAX_HEADER_BYTES = 16 * 1024;
const IDLE_MS = 5 * 60_000;
const CONNECT_MS = 10_000;

const defaultLookup = async (host: string): Promise<string[]> => {
  const all = await dns.lookup(host, { all: true, verbatim: true });
  return [...all].sort((a, b) => a.family - b.family).map((a) => a.address); // IPv4 first
};

class Refusal extends Error {
  constructor(readonly status: number, message: string, readonly reason?: string, readonly code?: string) { super(message); }
}

const normHost = (h: string): string => unbracket(h.trim()).toLowerCase().replace(/\.+$/, "");
const codeOf = (e: unknown): string => (e as { code?: unknown } | null)?.code?.toString() ?? "ERR";
/** `host:port` for reports, an IPv6 host in brackets (`[::1]:80`); never a path or query, which can carry tokens. */
const labelOf = (host: string, port: number): string => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Marks answers the proxy made itself, so the renderer can tell them from an upstream page's. */
const mine = (kind: "refused" | "failed"): Record<string, string> => ({ "Content-Type": "text/plain", "X-Sonbal-Proxy": kind });

/** `host:port` of each self origin, lowercase, scheme ignored (the proxy sees https targets as CONNECT host:443). */
function selfHostPorts(origins: Set<string> | undefined): Set<string> {
  const out = new Set<string>();
  for (const o of origins ?? []) {
    try {
      const u = new URL(o);
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      out.add(`${unbracket(u.hostname).toLowerCase()}:${port}`);
    } catch { /* not a URL: ignore */ }
  }
  return out;
}

export async function startEgressProxy(o: EgressProxyOptions): Promise<EgressProxy> {
  const lookup = o.lookup ?? defaultLookup;
  const connectMs = o.connectTimeoutMs ?? CONNECT_MS;
  const idleMs = o.idleTimeoutMs ?? IDLE_MS;
  const self = selfHostPorts(o.selfOrigins);
  const sockets = new Set<Duplex>();
  const connectTo = o.connect ?? ((t: { host: string; port: number }): net.Socket => net.connect(t));
  const agent = new http.Agent({ keepAlive: false });
  if (o.connect) {
    const open = o.connect;
    agent.createConnection = ((opts: { host?: string | null; port?: number | null }) =>
      open({ host: opts.host ?? "", port: Number(opts.port) })) as typeof agent.createConnection;
  }
  const track = (s: Duplex): void => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
    s.on("error", () => {});
  };

  // The address to connect to, or a Refusal. Every address of a name must be public.
  async function checked(host: string, port: number): Promise<string> {
    if (host === "") throw new Refusal(400, "bad target");
    if (self.has(`${host}:${port}`)) throw new Refusal(403, "this computer's own admin page is not reachable from the browser", "self origin");
    let addrs: string[];
    if (net.isIP(host.split("%")[0]!)) addrs = [host];
    else {
      try { addrs = await lookup(host); } catch (e) { throw new Refusal(502, "name lookup failed", undefined, codeOf(e)); }
      if (addrs.length === 0) throw new Refusal(502, "name lookup failed", undefined, "ENODATA");
    }
    const bad = addrs.find((a) => o.isPrivateIp(a));
    if (bad !== undefined) throw new Refusal(403, "private addresses are blocked (network.private_addresses is deny)", "private address");
    const ip = addrs[0]!;
    if (self.has(`${normHost(ip)}:${port}`)) throw new Refusal(403, "this computer's own admin page is not reachable from the browser", "self origin");
    return ip;
  }

  const refuse = (label: string, e: unknown): Refusal => {
    const r = e instanceof Refusal ? e : new Refusal(502, "proxy error", undefined, codeOf(e));
    try {
      if (r.reason) o.onBlock?.(label, r.reason);
      else if (r.code) o.onFail?.(label, r.code);
    } catch { /* a callback must not break the proxy */ }
    return r;
  };

  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    const reply = (status: number, text: string, kind: "refused" | "failed" = "failed"): void => {
      try {
        if (!res.headersSent) res.writeHead(status, mine(kind));
        res.end(text);
      } catch { res.destroy(); }
    };
    let u: URL;
    try { u = new URL(req.url ?? ""); } catch { reply(400, "bad request"); return; }
    if (u.protocol !== "http:") { reply(400, "only http:// is forwarded; https uses CONNECT"); return; }
    const port = Number(u.port || 80);
    const host = normHost(u.hostname);
    const label = labelOf(host, port);
    let gone = false;
    let up: http.ClientRequest | undefined;
    res.on("close", () => { gone = true; up?.destroy(); });
    void (async () => {
      let ip: string;
      try { ip = await checked(host, port); } catch (e) {
        const r = refuse(label, e);
        reply(r.status, r.message, r.reason ? "refused" : "failed");
        return;
      }
      if (gone || res.destroyed) return; // the client left during the lookup: send nothing upstream
      const headers: string[] = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!/^proxy-/i.test(req.rawHeaders[i]!)) headers.push(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
      }
      const request = http.request({ host: ip, port, method: req.method, path: u.pathname + u.search, headers, setHost: false, agent }, (r) => {
        const status = r.statusCode ?? 0;
        if (!(status >= 100 && status <= 999)) { r.destroy(); reply(502, "upstream sent an invalid response"); return; }
        try { res.writeHead(status, r.rawHeaders); } catch { r.destroy(); reply(502, "upstream sent an invalid response"); return; }
        pipeline(r, res, (err) => { if (err) res.destroy(); });
      });
      up = request;
      request.on("socket", (s) => {
        request.setTimeout(idleMs);   // from here: connect, then the wait for the first byte, then gaps in the body
        if (!s.connecting) return;
        const t = setTimeout(() => request.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })), connectMs);
        s.once("connect", () => clearTimeout(t));
        s.once("close", () => clearTimeout(t));
      });
      request.on("timeout", () => request.destroy(Object.assign(new Error("idle timeout"), { code: "ETIMEDOUT" })));
      request.on("error", (e) => {
        if (res.headersSent) { res.destroy(); return; }
        const r = refuse(label, e);
        reply(r.status === 403 ? 502 : r.status, "could not reach the site");
      });
      req.pipe(request);
    })();
  });

  server.on("connection", (s) => { track(s); s.setTimeout(idleMs, () => s.destroy()); });
  server.on("clientError", (_e, sock) => { sock.destroy(); });
  // Plain-HTTP upgrades are not tunnelled (Chrome sends WebSocket through CONNECT).
  server.on("upgrade", (_req, sock: Duplex) => { sock.end("HTTP/1.1 501 Not Implemented\r\nX-Sonbal-Proxy: refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });

  server.on("connect", (req, sock: Duplex, head: Buffer) => {
    sock.on("error", () => {});
    const m = /^(\[[^\]]+\]|[^:\s\[\]]+):(\d{1,5})$/.exec(req.url ?? "");
    const port = m ? Number(m[2]) : 0;
    if (!m || port < 1 || port > 65535) { sock.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); return; }
    const host = normHost(m[1]!);
    const label = labelOf(host, port);
    // The server hands CONNECT sockets over half-open, so a client that leaves with a FIN only ends the socket; it is
    // not destroyed. Either way the client is gone: nothing is dialled for it, and a connection made meanwhile carries
    // nothing. Once the tunnel stands, a FIN is the client's half-close and is piped on.
    let left = false;
    const onLeave = (): void => { left = true; };
    sock.once("end", onLeave);
    sock.once("close", onLeave);
    void (async () => {
      let ip: string;
      try { ip = await checked(host, port); } catch (e) {
        const r = refuse(label, e);
        const text = r.status === 403 ? "Forbidden" : r.status === 400 ? "Bad Request" : "Bad Gateway";
        if (!sock.destroyed) sock.end(`HTTP/1.1 ${r.status} ${text}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(r.message)}\r\n\r\n${r.message}`);
        return;
      }
      if (left || sock.destroyed) { sock.destroy(); return; } // the client left during the lookup: dial nothing
      const up = connectTo({ host: ip, port });
      track(up);
      let established = false;
      let failure = "ETIMEDOUT";
      const failTimer = setTimeout(() => up.destroy(new Error("connect timeout")), connectMs);
      up.once("connect", () => {
        clearTimeout(failTimer);
        // A client that left while the connection was being made gets no tunnel, and the site gets nothing.
        if (left) { up.destroy(); sock.destroy(); return; }
        sock.off("end", onLeave);
        sock.off("close", onLeave);
        established = true;
        up.setTimeout(idleMs, () => up.destroy());
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      up.once("error", (e) => {
        clearTimeout(failTimer);
        failure = (e as { code?: string }).code ?? failure;
        if (!established) {
          try { o.onFail?.(label, failure); } catch { /* ignore */ }
          if (!sock.destroyed) sock.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        } else sock.destroy();
      });
      up.once("close", () => { clearTimeout(failTimer); sock.destroy(); });
      sock.once("close", () => { clearTimeout(failTimer); up.destroy(); });
    })();
  });

  await new Promise<void>((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", () => { server.off("error", no); ok(); }); });
  const port = (server.address() as net.AddressInfo).port;

  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}`,
    close(): Promise<void> {
      closing ??= new Promise<void>((ok) => {
        server.close(() => ok());
        agent.destroy();
        for (const s of sockets) s.destroy();
      });
      return closing;
    },
  };
}
