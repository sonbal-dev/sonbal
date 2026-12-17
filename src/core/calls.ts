import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SonbalError } from "./types.js";

/** How long a tool call may be waited for: `waitMs` before the first answer may say "still running", `answerMs` before the answer must be sent. */
export interface Budget { waitMs: number; answerMs: number }

/** A tracked call as tools and core code see it (Task 3 makes them). */
export interface CallHandle {
  readonly id: string;                 // "call_" + 12 hex
  readonly budget: Budget;
  readonly startedAt: number;          // Date.now() at the start
  /** A budget never aborts a started call. Nothing aborts it today (CallTracker.close is not called on daemon stop, to keep the persisted list). */
  readonly signal: AbortSignal;
  /** True once the call answered still_running or answerWith (no progress, no in-chat question after it: RV6). */
  readonly answered: boolean;
  /**
   * The current step: the progress message, and `step` in still_running. A new step is sent at once; `quiet` only
   * updates it (the next repeat carries it), for a step refreshed on a timer such as "n s left".
   */
  step(text: string, quiet?: boolean): void;
  /** Set when a non-read call with the same arguments of the same client is running or ended within 30 s: that call's id and the hint text. */
  readonly same?: { readonly id: string; readonly hint: string };
  /** Extra fields for still_running and call_result while it runs. The last one given wins. */
  extras(fields: () => Record<string, unknown>): void;
  /** A handle for an inner call (a sequence step): its step reads "<label>: <text>", its extras go under `running_step`. */
  child(label: string): CallHandle;
  /**
   * Answers the client now with `result`, as still_running does: `answered` becomes true and progress stops. The work
   * goes on; its result is kept as a late result and for call_result. False when the call has already answered. On a
   * child handle it answers the top-level call (the one the client waits on).
   */
  answerWith(result: CallToolResult): boolean;
}

/** Nothing ran: the line was busy for too long. Safe to send again. */
export function notExecuted(what: string, waitedMs: number): SonbalError {
  const s = Math.round(Math.max(0, waitedMs) / 1000);
  return new SonbalError("not_executed", `${what} was busy for ${s} s; nothing was done.`, {
    next_steps: ["It is safe to send this call again.", "status shows what is running."],
  });
}

export interface QueueEntry { label?: string; since: number }
export interface QueueOptions {
  /** The call this wait belongs to: waiting past startedAt + budget.waitMs leaves with notExecuted (the call has not started). */
  call?: CallHandle;
  /** Epoch ms (Date.now()): leave the line then, with onLeave()'s error. A renderer line passes deadline - MIN_RENDER_MS (RV2). */
  leaveAt?: number;
  onLeave?: () => Error;
  /** Abort: leave the line with the signal's reason (a SonbalError) or a plain "cancelled" unreachable. */
  signal?: AbortSignal;
  /** What status shows for this entry (a call id, a host); never a URL path or a secret. */
  label?: string;
  /** What the not_executed text names as busy ("browser session default"); the key by default. */
  what?: string;
}

interface Waiter { entry: QueueEntry; go: () => void }
interface Line { running: QueueEntry; waiters: Waiter[] }

const cancelled = (signal?: AbortSignal): Error =>
  signal?.reason instanceof SonbalError ? signal.reason : new SonbalError("unreachable", "the call was cancelled by the caller");

/**
 * FIFO lines keyed by string: calls of one key run one at a time in arrival order, other keys never wait for each
 * other. A waiter leaves on abort, at `leaveAt`, or when its call's wait budget is spent; a waiter that left never
 * takes the turn. The turn passes on in `finally`, whatever the work did.
 */
export class CallQueue {
  private readonly lines = new Map<string, Line>();

  async run<T>(key: string, o: QueueOptions, work: () => Promise<T>): Promise<T> {
    const entry: QueueEntry = { label: o.label, since: Date.now() };
    const line = this.lines.get(key);
    if (!line) this.lines.set(key, { running: entry, waiters: [] });
    else await this.wait(key, line, entry, o);
    try {
      return await work();
    } finally {
      this.release(key);
    }
  }

  private wait(key: string, line: Line, entry: QueueEntry, o: QueueOptions): Promise<void> {
    const now = Date.now();
    const callEnd = o.call ? o.call.startedAt + o.call.budget.waitMs : undefined;
    const callLeft = callEnd === undefined ? undefined : callEnd - now;
    const leaveLeft = o.leaveAt === undefined ? undefined : o.leaveAt - now;
    const what = o.what ?? key;
    const byCall = (): Error => notExecuted(what, Date.now() - (o.call?.startedAt ?? now));
    const byLeave = (): Error => {
      // An onLeave that throws must not escape (from the timer it would be an uncaught exception): nothing ran either way,
      // so the answer is not_executed, and what onLeave threw goes with it.
      try { return o.onLeave?.() ?? notExecuted(what, Date.now() - now); } catch (e) {
        const n = notExecuted(what, Date.now() - now);
        return new SonbalError(n.cause, n.message, { ...n.extra, leave_error: e instanceof Error ? e.message : String(e) });
      }
    };
    // The sooner bound decides; on a tie the call's wait wins. The same rule whether it has passed already or not.
    const useCall = callLeft !== undefined && (leaveLeft === undefined || callLeft <= leaveLeft);
    const ms = useCall ? callLeft : leaveLeft;
    if (o.signal?.aborted) return Promise.reject(cancelled(o.signal));
    if (ms !== undefined && ms <= 0) return Promise.reject(useCall ? byCall() : byLeave());
    return new Promise<void>((ok, no) => {
      let timer: NodeJS.Timeout | undefined;
      const leave = (): void => {
        const at = line.waiters.indexOf(waiter);
        if (at >= 0) line.waiters.splice(at, 1);
        o.signal?.removeEventListener("abort", onAbort);
        if (timer) clearTimeout(timer);
      };
      const onAbort = (): void => { leave(); no(cancelled(o.signal)); };
      const waiter: Waiter = { entry, go: () => { leave(); ok(); } };
      line.waiters.push(waiter);
      o.signal?.addEventListener("abort", onAbort, { once: true });
      if (ms !== undefined) {
        timer = setTimeout(() => { leave(); no(useCall ? byCall() : byLeave()); }, ms);
        timer.unref?.();
      }
    });
  }

  private release(key: string): void {
    const line = this.lines.get(key);
    if (!line) return;
    const next = line.waiters[0];
    if (next) { line.running = { ...next.entry, since: Date.now() }; next.go(); }   // the line stays taken by the next call
    else this.lines.delete(key);
  }

  /** For status: who holds the key, how many wait, and the waiters in line order (copies). */
  pending(key: string): { running?: QueueEntry; waiting: number; waiters: QueueEntry[] } {
    const line = this.lines.get(key);
    if (!line) return { waiting: 0, waiters: [] };
    return { running: { ...line.running }, waiting: line.waiters.length, waiters: line.waiters.map((w) => ({ ...w.entry })) };
  }

  /** Every key with a holder or a waiter, optionally under a prefix ("local|"). */
  busy(prefix = ""): { key: string; running?: QueueEntry; waiting: number }[] {
    const out: { key: string; running?: QueueEntry; waiting: number }[] = [];
    for (const [key, line] of this.lines) if (key.startsWith(prefix)) out.push({ key, running: { ...line.running }, waiting: line.waiters.length });
    return out;
  }
}
