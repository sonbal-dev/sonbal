// The gate's internal reader scope (B1 Task 20, design 5 10.3, RB3): the one door the reads' Playwright (renderer.ts,
// window.ts) uses to reach the dedicated browser, whose DevTools pipe only the daemon holds. Each client connection gets
// a browser session of its own on the pipe (Target.attachToBrowserTarget), so its auto-attach and discovery are its own.
// Download settings are not: the daemon's download owner (pipe-downloads.ts, Task 14b) sets the browser's behaviour once at
// launch and is its only owner (F3 corrected m6: every browser session that sets it gets every event, and one folder is
// in force). A client's Browser.setDownloadBehavior is answered `{}` and never sent; its folder is remembered, and the
// owner sends this connection the browser-level download events of the tabs it opened (and their pop-ups), with each
// file moved by guid into that folder, so the read's own download handling is unchanged. Each connection sees only the targets browser control does not own (TargetClaims): such a target is never
// listed, attached or announced to it (an auto-attach of one is run and let go at once), and a command naming one fails as
// for a target that does not exist. Everything else passes through unchanged, in the browser's order: a read's own
// dialogs, pop-ups, authentication and certificate handling stay with the read (LocalRenderer). Browser.close is a no-op;
// the daemon closes the browser over the pipe itself.
import type { WebSocket } from "ws";
import type { CdpPipe, PipeEvent, PipeReply, TargetClaims } from "../browser/cdp-pipe.js";
import { INVALID_PARAMS, INVALID_REQUEST, PARSE_ERROR, SESSION_NOT_FOUND } from "./cdp.js";
import type { PipeDownloads, ReaderDownloads } from "./pipe-downloads.js";

/** What the scope needs: the pipe, the claims, and the browser's identity for /json/version. */
export interface ReaderSource {
  pipe: CdpPipe;
  claims: TargetClaims;
  version(): { product: string; userAgent: string; revision: string };
  /** The browser's download owner (none: a client's download behaviour still answers `{}` and is not applied). */
  downloads?: Pick<PipeDownloads, "addReader">;
}

/** The browser-level commands that name a target by `targetId`: refused for one browser control owns. */
const BY_TARGET = new Set([
  "Target.attachToTarget", "Target.closeTarget", "Target.activateTarget", "Target.getTargetInfo", "Target.detachFromTarget",
  "Target.exposeDevToolsProtocol", "Target.autoAttachRelated", "Browser.getWindowForTarget", "Target.openDevTools",
]);
/** Browser-level events that carry a target (as `targetInfo` or `targetId`). */
const TARGET_EVENTS = new Set(["Target.attachedToTarget", "Target.targetCreated", "Target.targetInfoChanged", "Target.targetDestroyed", "Target.detachedFromTarget", "Target.targetCrashed"]);
const NO_TARGET = "No target with given id found";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One message to the client: ready (`m`), or a browser-level target event decided when its turn comes (`decide`). */
type Out = { m?: unknown; decide?: PipeEvent; wait?: () => Promise<void> };

export class ReaderScope {
  private readonly conns = new Set<ReaderConn>();
  constructor(private readonly src: ReaderSource) {}

  version(): { product: string; userAgent: string; revision: string } { return this.src.version(); }

  /** Takes over an accepted `/devtools/browser` WebSocket of a read. */
  connect(ws: WebSocket): void {
    const c = new ReaderConn(this.src, ws, () => this.conns.delete(c));
    this.conns.add(c);
  }

  /** Closes every read's connection (the browser is going). */
  close(): void { for (const c of [...this.conns]) c.close(1001, "the dedicated browser closed"); }
}

class ReaderConn implements ReaderDownloads {
  /** The connection's own browser session on the pipe (its "browser level"). */
  private root: string | undefined;
  private readonly ready: Promise<boolean>;
  /** Every session this client may use, and those of them that are browser sessions (filtered like the browser level). */
  private readonly sessions = new Set<string>();
  private readonly browsers = new Set<string>();
  /** Targets and sessions hidden from this client. */
  private readonly hiddenTargets = new Set<string>();
  private readonly hiddenSessions = new Set<string>();
  /** Targets this client was shown (a later decision never hides one of them). */
  private readonly shown = new Set<string>();
  /** What goes to the client, in the browser's order: one entry may wait (a target being created by browser control). */
  private readonly out: Out[] = [];
  private draining = false;
  private closed = false;
  private readonly offPipe: () => void;
  private readonly offClose: () => void;
  private readonly offDownloads: () => void;
  /** The tabs this client opened (Target.createTarget) and their pop-ups: their downloads are its own. */
  private readonly ownTargets = new Set<string>();
  /** Each page session of the client to its top target (a frame's session to its tab's). */
  private readonly sessionTop = new Map<string, string>();
  /** The download behaviour the client asked for (answered `{}`, never sent). */
  private asked: { behavior: string; downloadPath?: string } | undefined;

  constructor(private readonly src: ReaderSource, private readonly ws: WebSocket, private readonly gone: () => void) {
    this.offPipe = src.pipe.on((m) => this.onPipe(m));
    this.offDownloads = src.downloads?.addReader(this) ?? (() => {});
    this.offClose = src.pipe.onClose(() => this.close(1001, "the dedicated browser closed"));
    ws.on("message", (d) => this.onMessage(String(d)));
    ws.on("close", () => this.cleanup());
    ws.on("error", () => this.cleanup());
    this.ready = src.pipe.send("Target.attachToBrowserTarget").then((r) => {
      const sid = (r as { sessionId?: string }).sessionId;
      // m1: an answer without a session is a refusal too: the connection closes (never a rejection nobody handles).
      if (typeof sid !== "string") { this.close(1011, "the dedicated browser did not take the connection"); return false; }
      if (this.closed) { void src.pipe.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {}); return false; }
      this.root = sid;
      this.sessions.add(sid);
      this.browsers.add(sid);
      return true;
    }, () => { this.close(1011, "the dedicated browser did not take the connection"); return false; });
  }

  close(code: number, reason: string): void {
    try { this.ws.close(code, reason); } catch { /* closing */ }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    this.offPipe();
    this.offClose();
    this.offDownloads();
    this.out.length = 0;
    // The browser sessions go with their children (auto-attached tabs keep running: the reads' own pages are closed by them).
    for (const b of this.browsers) void this.src.pipe.send("Target.detachFromTarget", { sessionId: b }).catch(() => {});
    this.gone();
  }

  // From the client

  private onMessage(text: string): void {
    let m: unknown;
    try { m = JSON.parse(text); } catch { this.sendNow({ error: { code: PARSE_ERROR, message: "Message must be a valid JSON" } }); return; }
    if (!isObj(m) || typeof m.id !== "number" || typeof m.method !== "string") { this.sendNow({ error: { code: INVALID_REQUEST, message: "Invalid request" } }); return; }
    const cmd = { id: m.id, method: m.method, params: isObj(m.params) ? m.params : undefined, sessionId: str(m.sessionId) };
    void this.ready.then((ok) => { if (ok && !this.closed) this.command(cmd); }).catch(() => this.close(1011, "the connection to the dedicated browser failed"));
  }

  private command(c: { id: number; method: string; params: Record<string, unknown> | undefined; sessionId: string | undefined }): void {
    const sid = c.sessionId ?? this.root!;
    const answer = (body: { result: unknown } | { error: unknown }): void => this.push({ m: { id: c.id, ...body, ...(c.sessionId !== undefined ? { sessionId: c.sessionId } : {}) } });
    if (!this.sessions.has(sid)) { answer({ error: { code: SESSION_NOT_FOUND, message: "Session with given id not found" } }); return; }
    if (this.browsers.has(sid)) {
      if (c.method === "Browser.close") { answer({ result: {} }); return; }
      // With no download owner (it did not start), the client's own setting goes to the browser as before.
      if (c.method === "Browser.setDownloadBehavior" && this.src.downloads) {
        const behavior = str(c.params?.behavior) ?? "default";
        const downloadPath = str(c.params?.downloadPath);
        this.asked = { behavior, ...(downloadPath !== undefined ? { downloadPath } : {}) };
        answer({ result: {} });
        return;
      }
      const targetId = str(c.params?.targetId);
      if (BY_TARGET.has(c.method) && targetId !== undefined && this.hides(targetId)) { answer({ error: { code: INVALID_PARAMS, message: NO_TARGET } }); return; }
      if (c.method === "Target.detachFromTarget" || c.method === "Target.sendMessageToTarget") {
        const s = str(c.params?.sessionId);
        if (s !== undefined && !this.sessions.has(s)) { answer({ error: { code: SESSION_NOT_FOUND, message: "Session with given id not found" } }); return; }
      }
    }
    this.src.pipe.sendRaw(c.method, c.params, sid, (r) => this.onReply(c, r, answer));
  }

  private onReply(c: { method: string; sessionId: string | undefined }, r: PipeReply, answer: (body: { result: unknown } | { error: unknown }) => void): void {
    if (this.closed) return;
    if (r.error) { answer({ error: r.error }); return; }
    let result = r.result ?? {};
    if (this.browsers.has(c.sessionId ?? this.root!)) {
      if (c.method === "Target.getTargets" && isObj(result) && Array.isArray(result.targetInfos)) {
        result = { ...result, targetInfos: result.targetInfos.filter((t) => !(isObj(t) && typeof t.targetId === "string" && this.hidesInfo(t))) };
      } else if (c.method === "Target.createTarget" && isObj(result) && typeof result.targetId === "string") {
        this.ownTargets.add(result.targetId);
      } else if (c.method === "Target.attachToBrowserTarget" || c.method === "Target.attachToTarget") {
        const s = isObj(result) ? str(result.sessionId) : undefined;
        if (s !== undefined) { this.sessions.add(s); if (c.method === "Target.attachToBrowserTarget") this.browsers.add(s); }
      }
    }
    answer({ result });
  }

  // From the browser

  private onPipe(e: PipeEvent): void {
    if (this.closed || e.sessionId === undefined || !this.sessions.has(e.sessionId)) return;
    const browserLevel = this.browsers.has(e.sessionId);
    const p = isObj(e.params) ? e.params : {};
    if (!browserLevel || !TARGET_EVENTS.has(e.method)) {
      this.childEvent(e, p);
      this.push({ m: this.forClient(e) });
      return;
    }
    const info = isObj(p.targetInfo) ? p.targetInfo : undefined;
    const targetId = str(info?.targetId) ?? str(p.targetId);
    // A new page with no opener while browser control is creating one may be that one: decided once it is created.
    const undecided = (): boolean => info !== undefined && targetId !== undefined && !this.shown.has(targetId) && !this.hiddenTargets.has(targetId)
      && str(info.type) === "page" && !str(info.openerId) && this.src.claims.busy;
    this.push({ decide: e, ...(undecided() ? { wait: () => this.src.claims.idle() } : {}) });
  }

  /** Session bookkeeping of an event in one of the client's sessions (a page's own children). */
  private childEvent(e: PipeEvent, p: Record<string, unknown>): void {
    const s = str(p.sessionId);
    if (s === undefined) return;
    if (e.method === "Target.attachedToTarget") {
      this.sessions.add(s);
      const top = e.sessionId !== undefined ? this.sessionTop.get(e.sessionId) : undefined;
      if (top !== undefined) this.sessionTop.set(s, top);
    } else if (e.method === "Target.detachedFromTarget") {
      this.sessions.delete(s);
      this.sessionTop.delete(s);
    }
  }

  // Downloads (ReaderDownloads: the pipe's download owner asks)

  open(): boolean { return !this.closed; }
  ownsTarget(targetId: string): boolean { return this.ownTargets.has(targetId); }
  ownsSession(sessionId: string): boolean {
    const top = this.sessionTop.get(sessionId);
    return top !== undefined && this.ownTargets.has(top);
  }
  behavior(): { behavior: string; downloadPath?: string } | undefined { return this.asked; }
  deliver(method: string, params: Record<string, unknown>): void { this.push({ m: { method, params } }); }

  /** A page target the client was shown: its session's top target, and whether it is a pop-up of one of the client's tabs. */
  private notePage(info: Record<string, unknown> | undefined, sid: string | undefined): void {
    const targetId = str(info?.targetId);
    if (targetId === undefined) return;
    if (sid !== undefined) this.sessionTop.set(sid, targetId);
    const opener = str(info?.openerId);
    if (opener !== undefined && this.ownTargets.has(opener)) this.ownTargets.add(targetId);
  }

  /** The event as the client gets it: its own browser session is its browser level (no sessionId). */
  private forClient(e: PipeEvent): unknown {
    return { method: e.method, ...(e.params !== undefined ? { params: e.params } : {}), ...(e.sessionId !== this.root ? { sessionId: e.sessionId } : {}) };
  }

  private hides(targetId: string): boolean {
    return this.hiddenTargets.has(targetId) || (!this.shown.has(targetId) && this.src.claims.isControl({ targetId }));
  }

  private hidesInfo(t: Record<string, unknown>): boolean {
    const targetId = t.targetId as string;
    if (this.hiddenTargets.has(targetId)) return true;
    if (this.shown.has(targetId)) return false;
    return this.src.claims.isControl({ targetId, ...(str(t.openerId) ? { openerId: t.openerId as string } : {}) });
  }

  /** Decides a browser-level target event now (in order): delivered, or hidden (an auto-attach of a hidden target is let go). */
  private decide(e: PipeEvent): unknown {
    const p = isObj(e.params) ? e.params : {};
    const info = isObj(p.targetInfo) ? p.targetInfo : undefined;
    const sid = str(p.sessionId);
    const targetId = str(info?.targetId) ?? str(p.targetId);
    if (e.method === "Target.detachedFromTarget") {
      if (sid !== undefined && this.hiddenSessions.has(sid)) { this.hiddenSessions.delete(sid); return undefined; }
      if (sid !== undefined) { this.sessions.delete(sid); this.sessionTop.delete(sid); }
      return this.forClient(e);
    }
    if (targetId === undefined) return this.forClient(e);
    const hidden = info ? this.hidesInfo(info) : this.hides(targetId);
    if (e.method === "Target.targetDestroyed") {
      const was = this.hiddenTargets.delete(targetId);
      this.shown.delete(targetId);
      this.ownTargets.delete(targetId);
      return was || hidden ? undefined : this.forClient(e);
    }
    if (hidden) {
      this.hiddenTargets.add(targetId);
      if (e.method === "Target.attachedToTarget" && sid !== undefined) {
        this.hiddenSessions.add(sid);
        const browser = e.sessionId;
        const waiting = p.waitingForDebugger === true;
        void (async () => {
          if (waiting) await this.src.pipe.send("Runtime.runIfWaitingForDebugger", undefined, sid).catch(() => {});
          await this.src.pipe.send("Target.detachFromTarget", { sessionId: sid }, browser).catch(() => {});
        })();
      }
      return undefined;
    }
    this.shown.add(targetId);
    if (e.method === "Target.attachedToTarget" && sid !== undefined) this.sessions.add(sid);
    if (e.method === "Target.attachedToTarget" || e.method === "Target.targetCreated" || e.method === "Target.targetInfoChanged") this.notePage(info, e.method === "Target.attachedToTarget" ? sid : undefined);
    return this.forClient(e);
  }

  // Ordered output

  private push(o: Out): void {
    if (this.closed) return;
    this.out.push(o);
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (this.out.length > 0 && !this.closed) {
        const o = this.out[0]!;
        if (o.wait) await o.wait();
        this.out.shift();
        if (this.closed) return;
        const m = o.decide ? this.decide(o.decide) : o.m;
        if (m !== undefined) this.sendNow(m);
      }
    } finally {
      this.draining = false;
    }
  }

  private sendNow(m: unknown): void {
    try { this.ws.send(JSON.stringify(m)); } catch { /* closing */ }
  }
}
