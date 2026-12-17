// The dedicated browser's DevTools pipe (B1 Task 20, design 5 10.3, J17): Chrome started with --remote-debugging-pipe
// reads commands on its fd 3 and writes answers and events on its fd 4, each message one JSON text ended by a NUL byte.
// Only the daemon holds the pipe; every CDP client reaches the browser through the CDP gate (the reader scope, or a
// control session's PipeBackend). `TargetClaims` is what both sides share: the targets browser control owns, which the
// reader scope never shows a read.
import type { Readable, Writable } from "node:stream";
import { ANSWERS, TOO_MANY_ANSWERS, type AnswerBudget } from "../answer-budget.js";

/** An error the browser answered a command with (`{ id, error: { code, message, data? } }`), or the pipe's end. */
export class CdpPipeError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "CdpPipeError";
  }
}

/** One message the browser sent on its own. */
export interface PipeEvent { method: string; params: unknown; sessionId?: string }
/** The browser's raw answer to one command. */
export interface PipeReply { id: number; result?: unknown; error?: { code: number; message: string; data?: unknown }; sessionId?: string }

/** The code of every command failed because the pipe ended (the browser exited, or the daemon let go of it). */
export const PIPE_CLOSED = -32000;
const CLOSED_TEXT = "the dedicated browser's pipe is closed";
/** The largest message the browser may send before a NUL (an answer of 256 MB at most, as the extension's). */
const MESSAGE_MAX_BYTES = 256 * 1024 * 1024;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The CDP server error code a message the budget had no room for is failed with (its data carries `bad_request`). */
const SERVER_ERROR = -32000;
/** This much of a message's start is kept while it is dropped: the browser writes `{"id":<n>,` first, which names its command. */
const HEAD_BYTES = 64;

export class CdpPipe {
  private nextId = 0;
  /** Answer handlers by command id: called in the order the browser's messages arrive, events included. */
  private readonly pending = new Map<number, (r: PipeReply) => void>();
  private readonly listeners = new Set<(m: PipeEvent) => void>();
  private readonly closeListeners = new Set<() => void>();
  private chunks: Buffer[] = [];
  private bytes = 0;
  /** The message being read had no room in the answer budget: it is skipped up to its NUL. */
  private dropping = false;
  private open = true;
  private readonly answers: AnswerBudget;

  /** `o.answers`: the budget a message held over several reads counts in (default: the daemon's one, ANSWERS). */
  constructor(private readonly toBrowser: Writable, private readonly fromBrowser: Readable, o: { answers?: AnswerBudget } = {}) {
    this.answers = o.answers ?? ANSWERS;
    fromBrowser.on("data", (d: Buffer | string) => this.onData(typeof d === "string" ? Buffer.from(d, "utf8") : d));
    fromBrowser.on("end", () => this.close());
    fromBrowser.on("close", () => this.close());
    fromBrowser.on("error", () => this.close());
    toBrowser.on("error", () => this.close());
  }

  /** The pipe is still there (the browser runs and the daemon holds it). */
  get isOpen(): boolean { return this.open; }

  /**
   * Sends a command (to the browser target, or to the flattened session `sessionId`) and resolves with its result; an
   * error answer rejects with CdpPipeError, and so does the pipe's end. `onAnswer` is told synchronously when the browser's
   * answer is read (not at the pipe's end), before any event read after it.
   */
  send(method: string, params?: object, sessionId?: string, onAnswer?: () => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.sendRaw(method, params, sessionId, (r) => {
        if (onAnswer && this.open) { try { onAnswer(); } catch { /* the listener's */ } }
        if (r.error) reject(new CdpPipeError(r.error.code, r.error.message, r.error.data));
        else resolve(r.result ?? {});
      });
    });
  }

  /**
   * Sends a command and hands its raw answer to `onReply` synchronously, in the order the browser's messages arrive (an
   * event the browser sent before the answer has reached the listeners first). A relay keeps a client's order with it.
   */
  sendRaw(method: string, params: object | undefined, sessionId: string | undefined, onReply: (r: PipeReply) => void): void {
    const id = ++this.nextId;
    if (!this.open) { queueMicrotask(() => onReply({ id, error: { code: PIPE_CLOSED, message: CLOSED_TEXT } })); return; }
    this.pending.set(id, onReply);
    const text = JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}), ...(sessionId !== undefined ? { sessionId } : {}) });
    try { this.toBrowser.write(`${text}\0`); } catch { this.close(); }
  }

  /** Hears every event (any session's); answers the function that stops it. */
  on(l: (m: PipeEvent) => void): () => void {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }

  /** Called once, when the pipe ends. */
  onClose(l: () => void): () => void {
    if (!this.open) { queueMicrotask(l); return () => {}; }
    this.closeListeners.add(l);
    return () => { this.closeListeners.delete(l); };
  }

  /** Ends the pipe: every command still waiting fails. The browser exits once its end of the pipe closes. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    try { this.toBrowser.end(); } catch { /* gone */ }
    this.fromBrowser.removeAllListeners("data");
    this.answers.give(this.bytes);
    this.chunks = [];
    this.bytes = 0;
    // The close listeners first: a relay closes its client then, so the client sees the browser gone (not a failed command).
    for (const l of [...this.closeListeners]) { try { l(); } catch { /* the listener's */ } }
    this.closeListeners.clear();
    const waiting = [...this.pending];
    this.pending.clear();
    for (const [id, cb] of waiting) { try { cb({ id, error: { code: PIPE_CLOSED, message: CLOSED_TEXT } }); } catch { /* the caller's */ } }
    this.listeners.clear();
  }

  private onData(d: Buffer): void {
    let start = 0;
    for (let i = d.indexOf(0); i >= 0; i = d.indexOf(0, start)) {
      const skipped = this.dropping;
      if (!skipped) this.chunks.push(d.subarray(start, i));
      const text = skipped ? "" : Buffer.concat(this.chunks).toString("utf8");
      // The message is whole (or skipped to its end): what it held of the budget is given back.
      this.answers.give(this.bytes);
      this.chunks = [];
      this.bytes = 0;
      this.dropping = false;
      start = i + 1;
      if (!skipped) this.dispatch(text);
      if (!this.open) return;
    }
    if (start < d.length && !this.dropping) {
      const part = d.subarray(start);
      // P5: a message held over more than one read counts in the daemon-wide budget of answers in assembly.
      if (!this.answers.take(part.length)) { this.overBudget(part); return; }
      this.chunks.push(part);
      this.bytes += part.length;
      if (this.bytes > MESSAGE_MAX_BYTES) this.close();   // a browser that never ends its message: nothing sane follows
    }
  }

  /**
   * A message the budget has no room for: its command fails at once with `bad_request` (named by the `"id"` at the
   * message's start), the rest of it is skipped up to its NUL, and the pipe stays open. A message that names no command
   * at its start (an event) is skipped only.
   */
  private overBudget(part: Buffer): void {
    const held = [...this.chunks, part];
    let head = Buffer.alloc(0);
    for (const c of held) { if (head.length >= HEAD_BYTES) break; head = Buffer.concat([head, c.subarray(0, HEAD_BYTES - head.length)]); }
    this.answers.give(this.bytes);
    this.chunks = [];
    this.bytes = 0;
    this.dropping = true;
    const id = /^\s*\{\s*"id"\s*:\s*(\d+)/.exec(head.toString("latin1"))?.[1];
    const cb = id === undefined ? undefined : this.pending.get(Number(id));
    if (!cb) return;
    this.pending.delete(Number(id));
    try { cb({ id: Number(id), error: { code: SERVER_ERROR, message: TOO_MANY_ANSWERS, data: { cause: "bad_request" } } }); } catch { /* the caller's */ }
  }

  private dispatch(text: string): void {
    let m: unknown;
    try { m = JSON.parse(text); } catch { return; }
    if (!isObj(m)) return;
    if (typeof m.id === "number") {
      const cb = this.pending.get(m.id);
      if (!cb) return;
      this.pending.delete(m.id);
      try { cb(m as unknown as PipeReply); } catch { /* the caller's */ }
      return;
    }
    if (typeof m.method !== "string") return;
    const e: PipeEvent = { method: m.method, params: m.params, ...(typeof m.sessionId === "string" ? { sessionId: m.sessionId } : {}) };
    for (const l of [...this.listeners]) { try { l(e); } catch { /* the listener's */ } }
  }
}

/** What a target looks like to TargetClaims (CDP's TargetInfo, the fields it reads). */
export interface ClaimInfo { targetId: string; type?: string; openerId?: string }

/**
 * The targets of the dedicated browser that browser control owns (PipeBackend claims them): the reader scope never shows
 * one to a read, and refuses a read's command naming one. A pop-up of an owned target is owned from its first sight (its
 * opener says so). While PipeBackend is creating a target, a new target without an opener may be that one: a reader
 * waits (`idle`) before it decides about it.
 */
export class TargetClaims {
  private readonly owned = new Set<string>();
  private creating = 0;
  private waiters: Array<() => void> = [];

  claim(targetId: string): void { this.owned.add(targetId); }
  unclaim(targetId: string): void { this.owned.delete(targetId); }
  has(targetId: string): boolean { return this.owned.has(targetId); }

  /** Whether browser control owns the target (it, or the target that opened it). */
  isControl(t: ClaimInfo): boolean {
    return this.owned.has(t.targetId) || (t.openerId !== undefined && t.openerId !== "" && this.owned.has(t.openerId));
  }

  /** A target is being created by browser control now. */
  get busy(): boolean { return this.creating > 0; }

  /** Resolves once no target is being created by browser control. */
  idle(): Promise<void> {
    if (this.creating === 0) return Promise.resolve();
    return new Promise((r) => { this.waiters.push(r); });
  }

  /** Runs `fn` (which creates a target and claims it before it resolves) with the claims marked busy. */
  async creatingTarget<T>(fn: () => Promise<T>): Promise<T> {
    this.creating++;
    try {
      return await fn();
    } finally {
      if (--this.creating === 0) for (const w of this.waiters.splice(0)) w();
    }
  }
}
