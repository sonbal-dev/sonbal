// A raw CDP client over a WebSocket (no Playwright): `send` answers with the command's result or rejects with its error,
// `events` keeps every event in order, `waitFor` resolves on the next (or an already received) event of a method.
import { WebSocket } from "ws";

export interface CdpEvent { method: string; params: unknown; sessionId?: string }

export class CdpClient {
  readonly events: CdpEvent[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly waiters: { method: string; resolve: (e: CdpEvent) => void }[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as { id?: number; result?: unknown; error?: { code: number; message: string }; method?: string; params?: unknown; sessionId?: string };
      if (typeof m.id === "number") {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p?.reject(new Error(`${m.error.code}: ${m.error.message}`)); else p?.resolve(m.result);
        return;
      }
      if (typeof m.method === "string") {
        const e: CdpEvent = { method: m.method, params: m.params, ...(m.sessionId !== undefined ? { sessionId: m.sessionId } : {}) };
        this.events.push(e);
        for (const w of this.waiters.filter((x) => x.method === e.method)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(e); }
      }
    });
    ws.on("close", () => { for (const p of this.pending.values()) p.reject(new Error("closed")); this.pending.clear(); });
  }

  static connect(url: string, o: { headers?: Record<string, string> } = {}): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: false, ...(o.headers ? { headers: o.headers } : {}) });
      ws.once("open", () => resolve(new CdpClient(ws)));
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
    });
  }

  send(method: string, params?: object, sessionId?: string): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) }), (err) => {
        if (err) { this.pending.delete(id); reject(err); }
      });
    });
  }

  waitFor(method: string, timeoutMs = 5000): Promise<CdpEvent> {
    const seen = this.events.find((e) => e.method === method);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no ${method} within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({ method, resolve: (e) => { clearTimeout(t); resolve(e); } });
    });
  }

  close(): void { this.ws.close(); }
}
