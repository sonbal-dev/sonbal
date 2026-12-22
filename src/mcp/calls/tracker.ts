// Tracks every top-level tool call: races it against the client's answer budget, answers `still_running` when the
// budget runs out, or a tool's own early answer (answerWith), while the call goes on and its result is kept; and is the
// only sender of progress notifications.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Budget, CallHandle } from "../../core/calls.js";
import type { Config } from "../../core/config.js";
import { render } from "../../core/envelope.js";
import type { Logger } from "../../core/log.js";
import type { ProgressUpdate } from "../../core/pipeline.js";
import type { Redactor } from "../../core/redact.js";
import type { Envelope, SessionInfo, ViewOptions } from "../../core/types.js";
import type { Session } from "../session.js";
import { budgetFor } from "./budget.js";
import { CallStore, PERSIST_MS, type PersistedCall } from "./store.js";
import type { KvStore } from "../../core/kv.js";

/** How often a running call repeats its last step as a progress notification. */
export const PROGRESS_EVERY_MS = 5_000;
/** How long a finished call is kept in memory, and how many finished calls at most. */
export const KEEP_MS = 30 * 60_000;
export const KEEP_MAX = 200;

/** One answer carries at most this many late results (the oldest first); the rest wait for the client's next answer. */
export const LATE_RESULTS_MAX = 10;
/** The late-result summary keeps this many characters of the answer. */
export const SUMMARY_CHARS = 300;
/** A session that ended this recently still hands its late results to the same client's new session. */
export const RECONNECT_MS = 10 * 60_000;
/** An identical non-read call this recent (or still running) is reported as the same call. */
export const SAME_CALL_MS = 30_000;
/** A request the shim sent again finds its first try among calls started this recently. */
export const RESEND_MS = 10 * 60_000;

/** The handle of the tracked call running in this async context (the in-chat approval reads `answered` from it: RV6). */
export const currentHandle = new AsyncLocalStorage<CallHandle>();

/** A finished call the client has not received, as attached to its next answer. */
export interface LateResult { call_id: string; tool: string; ok: boolean; summary: string; size: number }

/** The late results one answer carries, and how many more are left for the next answers. */
export interface LateBatch { late: LateResult[]; more: number }

/** A call's outcome: the answer as sent, plus the envelope and view options it was rendered from (for call_result). */
export interface Finished {
  result: CallToolResult; env: Envelope; view: ViewOptions;
  /** The path of the collection view options page over (the toolset's withMain marker), kept for call_result. */
  main?: ReadonlyArray<string | number>;
}

export interface CallRecord {
  id: string; tool: string; clientKey: string; sessionId: string; readOnly: boolean; argsHash: string;
  /** The JSON-RPC id of the request that started the call (a resend carries the same id). */
  requestId?: string | number;
  startedAt: number; endedAt?: number; finished?: Finished;
  /** Set when the call ended: whether it succeeded, the first characters of its answer text and that text's length. */
  ok?: boolean; summary?: string; size?: number;
  /** An identical non-read call of the same client that was running or had just ended when this one started. */
  same?: { id: string; hint: string };
  /** The client has the result: it was the call's own answer, or was handed over later. */
  delivered: boolean;
  /** The call answered still_running, or early with answerWith. */
  answered: boolean;
  /** It answered early with answerWith and goes on, often waiting for the client's next call. */
  early?: true;
  step?: string;
  extras?: () => Record<string, unknown>;
}

export interface TrackerOptions { config: () => Config; log: Logger; redactor: Redactor; kv: Pick<KvStore, "get" | "set"> }
export interface RunOptions {
  session: Session; tool: string; args: unknown; readOnly: boolean;
  /** The JSON-RPC id of the request; a resend is matched to its first try by it. */
  requestId?: string | number;
  /** The request's progress sender (it asked with a progressToken); none means no progress is sent. */
  progress?: (p: ProgressUpdate) => void;
}

/** Who a call belongs to across reconnects: the route and the client's name. */
export const clientKey = (s: SessionInfo): string => `${s.route}|${s.client}`;

/** The fields of the still_running answer that extras never replace. */
const OWN_FIELDS = new Set(["ok", "cause", "call_id", "tool", "started_at", "step", "hints", "error", "next_steps"]);

const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const textResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

/** JSON with object keys sorted, so the same arguments always give the same text. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x === undefined ? null : x)).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const keys = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
const hashArgs = (args: unknown): string => createHash("sha256").update(canonical(args ?? null), "utf8").digest("hex");

/** One handle's extras and the extras of the child it ran last (they go under running_step). */
interface ExtrasNode { own?: () => Record<string, unknown>; inner?: ExtrasNode }

interface Live { rec: CallRecord; abort: AbortController; handle?: CallHandle }

export class CallTracker {
  private readonly calls = new Map<string, Live>();
  private readonly sessionEnds = new Map<string, number>();
  /** An answer that went to a request whose call a resend had already answered with still_running: it is not the late result's delivery. */
  private readonly ownAnswer = new WeakMap<CallToolResult, CallRecord>();

  private readonly store: CallStore;
  /** Calls that answered still_running and are not over (this run's) plus those a restart interrupted. */
  private readonly open = new Map<string, PersistedCall>();

  constructor(private readonly o: TrackerOptions) {
    this.store = new CallStore(o.kv, o.log);
    const now = Date.now();
    for (const c of this.store.load()) {
      if (now - c.startedAt > PERSIST_MS) continue;
      this.open.set(c.id, { ...c, interrupted: true });
    }
  }

  /** A call a restart interrupted: it answered still_running before the daemon stopped, and nothing is known of its end. */
  interrupted(id: string, key: string): PersistedCall | undefined {
    const c = this.open.get(id);
    return c !== undefined && c.interrupted === true && c.clientKey === key && Date.now() - c.startedAt <= PERSIST_MS ? c : undefined;
  }

  private persist(): void {
    const now = Date.now();
    for (const [id, c] of this.open) if (now - c.startedAt > PERSIST_MS) this.open.delete(id);
    void this.store.save([...this.open.values()]);
  }

  /** Marks a call as answered still_running and keeps it across a restart (RV5). */
  private markAnswered(rec: CallRecord): void {
    rec.answered = true;
    if (rec.endedAt !== undefined || this.open.has(rec.id)) return;
    this.open.set(rec.id, { id: rec.id, tool: rec.tool, clientKey: rec.clientKey, readOnly: rec.readOnly, startedAt: rec.startedAt });
    this.persist();
  }

  /**
   * The first try of a request the shim sent again: the newest call of the same client, tool and arguments started
   * within RESEND_MS. Still running: its still_running answer. Finished: its result, marked delivered. None: undefined
   * (the pipeline's resent rule then decides).
   */
  resentFirstTry(session: Session, tool: string, args: unknown, requestId: string | number): CallToolResult | undefined {
    const key = clientKey(session.info);
    const hash = hashArgs(args);
    const now = Date.now();
    let best: CallRecord | undefined;
    for (const { rec } of this.calls.values()) {
      if (rec.clientKey !== key || rec.tool !== tool || rec.argsHash !== hash || now - rec.startedAt > RESEND_MS) continue;
      // The same request id, from this session or one that ended recently: an identical call of another request (another
      // window of the same client, an earlier try) is not this request's first try.
      if (rec.requestId !== requestId) continue;
      if (rec.sessionId !== session.info.id) {
        const gone = this.sessionEnds.get(rec.sessionId);
        if (gone === undefined || now - gone > RESEND_MS) continue;
      }
      if (best === undefined || rec.startedAt > best.startedAt) best = rec;
    }
    if (best === undefined) return undefined;
    this.o.log.info(`resent ${tool} request matched to its first try ${best.id}`);
    if (best.finished === undefined) {
      this.markAnswered(best);
      return this.stillRunning(best);
    }
    best.delivered = true;
    return best.finished.result;
  }

  run(o: RunOptions, work: (h: CallHandle) => Promise<Finished>): Promise<CallToolResult> {
    const info = o.session.info;
    const budget = budgetFor(info, this.o.config());
    const rec: CallRecord = {
      id: `call_${randomBytes(6).toString("hex")}`, tool: o.tool, clientKey: clientKey(info), sessionId: info.id,
      readOnly: o.readOnly, argsHash: hashArgs(o.args), ...(o.requestId !== undefined ? { requestId: o.requestId } : {}), startedAt: Date.now(), delivered: false, answered: false,
    };
    if (!o.readOnly) rec.same = this.sameCall(rec);
    const abort = new AbortController();
    const live: Live = { rec, abort };
    this.calls.set(rec.id, live);
    this.prune();
    const root: ExtrasNode = {};
    rec.extras = () => this.extrasOf(rec, root);

    let sent = 0;
    let senderFailed = false;
    const send = (message: string): void => {
      if (!o.progress || rec.answered || rec.endedAt !== undefined) return;
      try {
        // Redacted like every other answer (a step may carry a URL with a value from the vault).
        o.progress({ progress: ++sent, message: this.o.redactor.redact(message) });
      } catch (e) {
        if (!senderFailed) this.o.log.warn(`call ${rec.id} (${rec.tool}): progress could not be sent: ${errorText(e)}`);
        senderFailed = true;
      }
    };
    const setStep = (text: string, quiet?: boolean): void => {
      if (text === rec.step) return;
      rec.step = text;
      if (quiet !== true) send(text);
    };
    // Set below, before the work starts: the executor of the promise runs at once.
    let answerWith: (result: CallToolResult) => boolean = () => false;
    const handle = makeHandle(rec, budget, abort.signal, setStep, root, (result) => answerWith(result));
    live.handle = handle;

    return new Promise<CallToolResult>((resolve) => {
      // Whichever of the work, the answer timer and answerWith comes first decides what run() returns; the others never answer.
      let settled = false;
      const heartbeat = o.progress
        ? setInterval(() => send(rec.step ?? `running, ${Math.round((Date.now() - rec.startedAt) / 1000)} s`), PROGRESS_EVERY_MS)
        : undefined;
      heartbeat?.unref?.();
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.markAnswered(rec);
        if (heartbeat) clearInterval(heartbeat);
        this.o.log.info(`call ${rec.id} (${rec.tool}) answered still_running after ${Math.round((Date.now() - rec.startedAt) / 1000)} s`);
        resolve(this.stillRunning(rec));
      }, budget.answerMs);
      timer.unref?.();
      // The tool answers now and works on (needs_decision): the client gets `result`, the work's result becomes a late one.
      answerWith = (result) => {
        if (settled || rec.answered) return false;
        settled = true;
        clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        rec.early = true;
        this.markAnswered(rec);
        this.o.log.info(`call ${rec.id} (${rec.tool}) answered early after ${Math.round((Date.now() - rec.startedAt) / 1000)} s; it goes on`);
        resolve(result);
        return true;
      };

      const end = (fin: Finished): void => {
        clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        // Kept masked as the redactor stands now (I3): a value a browser session holds is let go when the session ends,
        // and call_result renders this envelope again (offset, fields, save) up to KEEP_MS later.
        rec.finished = { ...fin, env: this.maskedNow(fin.env) };
        rec.endedAt = Date.now();
        for (const tell of this.waiting.get(rec.id) ?? []) tell();
        const text = textOf(fin.result);
        rec.ok = fin.env.ok;
        rec.size = text.length;
        rec.summary = text.slice(0, SUMMARY_CHARS);
        // Extras describe a running call only; dropping them frees whatever the tool's closures hold.
        rec.extras = undefined;
        if (this.open.delete(rec.id)) this.persist();
        root.own = undefined;
        root.inner = undefined;
        if (settled) {
          this.o.log.info(`call ${rec.id} (${rec.tool}) ended after its first answer; its result is kept`);
        } else {
          settled = true;
          // A resend may already have answered still_running: then the client does not have this result.
          rec.delivered = !rec.answered;
          if (rec.answered) this.ownAnswer.set(fin.result, rec);
          resolve(fin.result);
        }
        // After delivered is set: a call answered here must not push out a late result the client has not had.
        this.prune();
      };
      let running: Promise<Finished>;
      try { running = work(handle); } catch (e) { running = Promise.reject(e); }
      running.then(end, (e: unknown) => end(this.thrown(rec, e)));
    });
  }

  get(id: string): CallRecord | undefined {
    return this.calls.get(id)?.rec;
  }

  private readonly waiting = new Map<string, Set<() => void>>();

  /** Resolves when the call ended, or after `ms`. A call that answered early waits for the client itself: not waited for. */
  async settled(rec: CallRecord, ms: number): Promise<void> {
    if (rec.finished !== undefined || rec.early === true || ms <= 0) return;
    const set = this.waiting.get(rec.id) ?? new Set<() => void>();
    this.waiting.set(rec.id, set);
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        set.delete(done);
        if (set.size === 0) this.waiting.delete(rec.id);
        resolve();
      };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
  }

  /** The server tells when an MCP session ended: its undelivered late results may then go to the client's next session. */
  sessionEnded(id: string, at: number = Date.now()): void {
    this.sessionEnds.set(id, at);
    for (const [k, t] of this.sessionEnds) if (at - t > KEEP_MS) this.sessionEnds.delete(k);
  }

  /** The handle of a call that was started here (a nested tool run keeps reporting to it). */
  handleOf(id: string): CallHandle | undefined {
    return this.calls.get(id)?.handle;
  }

  /**
   * Pops the results of calls that answered still_running and ended since, for the session's client: its own session's,
   * and those of another session of the same route and client name that last worked within RECONNECT_MS. At most
   * LATE_RESULTS_MAX go, those that ended first; `more` counts the rest, which stay undelivered for the next answer. A
   * popped result is marked delivered and never handed out again.
   */
  lateFor(session: Session, answer?: CallToolResult): LateBatch {
    const own = answer === undefined ? undefined : this.ownAnswer.get(answer);
    // The answer goes to a request a resend already answered: nobody reads it, so it takes nobody's late results.
    if (own !== undefined) return { late: [], more: 0 };
    const info = session.info;
    const key = clientKey(info);
    const now = Date.now();
    const out: { rec: CallRecord; late: LateResult }[] = [];
    for (const { rec } of this.calls.values()) {
      if (rec.delivered || !rec.finished || rec.endedAt === undefined || rec.clientKey !== key) continue;
      // Another session of the same client gets it only once the call's own session has ended (a reconnect), within RECONNECT_MS of that end.
      if (rec.sessionId !== info.id) {
        const gone = this.sessionEnds.get(rec.sessionId);
        if (gone === undefined || now - gone > RECONNECT_MS) continue;
      }
      out.push({ rec, late: { call_id: rec.id, tool: rec.tool, ok: rec.ok === true, summary: rec.summary ?? "", size: rec.size ?? 0 } });
    }
    out.sort((a, b) => a.rec.endedAt! - b.rec.endedAt!);
    const sent = out.slice(0, LATE_RESULTS_MAX);
    for (const { rec } of sent) rec.delivered = true;
    return { late: sent.map((x) => x.late), more: out.length - sent.length };
  }

  /** An identical (same client, tool and arguments) non-read call running or ended within SAME_CALL_MS, newest first. */
  private sameCall(mine: CallRecord): { id: string; hint: string } | undefined {
    const now = Date.now();
    let best: CallRecord | undefined;
    for (const { rec } of this.calls.values()) {
      if (rec.id === mine.id || rec.readOnly || rec.clientKey !== mine.clientKey || rec.tool !== mine.tool || rec.argsHash !== mine.argsHash) continue;
      if (rec.endedAt !== undefined && now - rec.endedAt > SAME_CALL_MS) continue;
      if (best === undefined || rec.startedAt > best.startedAt) best = rec;
    }
    if (best === undefined) return undefined;
    const hint = best.endedAt === undefined
      ? `The same call is running (call_id ${best.id})`
      : `The same call ${best.ok === false ? "failed" : "ended"} ${Math.round((now - best.endedAt) / 1000)} s ago (call_id ${best.id})`;
    return { id: best.id, hint };
  }

  /** Finished results the client has not received (B1's session status reads this). */
  unreceived(key: string): { call_id: string; tool: string; ended_at: number }[] {
    const out: { call_id: string; tool: string; ended_at: number }[] = [];
    for (const { rec } of this.calls.values()) {
      if (rec.clientKey === key && rec.finished && !rec.delivered) out.push({ call_id: rec.id, tool: rec.tool, ended_at: rec.endedAt! });
    }
    return out;
  }

  /** Running calls of a client, for status. */
  running(key: string): { call_id: string; tool: string; started_at: number; step?: string }[] {
    const out: { call_id: string; tool: string; started_at: number; step?: string }[] = [];
    for (const { rec } of this.calls.values()) {
      if (rec.clientKey === key && !rec.finished) out.push({ call_id: rec.id, tool: rec.tool, started_at: rec.startedAt, ...(rec.step !== undefined ? { step: rec.step } : {}) });
    }
    return out;
  }

  /** Aborts every running call's signal. Nothing calls it yet (core.close does not: it would empty the persisted list), so handle.signal never fires today. */
  close(): void {
    for (const { rec, abort } of this.calls.values()) if (!rec.finished) abort.abort();
  }

  /**
   * The still_running answer for a running call, rendered (and so redacted) like any other answer. Extras that cannot
   * be rendered (a circular value, a BigInt) are left out with one log line: this answer must always be given.
   */
  private stillRunning(rec: CallRecord): CallToolResult {
    try {
      return textResult(render(this.stillRunningEnv(rec, rec.extras?.() ?? {}), {}, this.o.redactor));
    } catch (e) {
      this.o.log.warn(`call ${rec.id} (${rec.tool}): extras left out of still_running: ${errorText(e)}`);
      return textResult(render(this.stillRunningEnv(rec, {}), {}, this.o.redactor));
    }
  }

  /** The still_running envelope of a running call, with its current step and extras (call_result answers with it). */
  runningEnv(rec: CallRecord): Envelope {
    let extras: Record<string, unknown> = {};
    try { extras = rec.extras?.() ?? {}; } catch (e) { this.o.log.warn(`call ${rec.id} (${rec.tool}): extras left out: ${errorText(e)}`); }
    return this.stillRunningEnv(rec, extras);
  }

  private stillRunningEnv(rec: CallRecord, extras: Record<string, unknown>): Envelope {
    const s = Math.round((Date.now() - rec.startedAt) / 1000);
    const env: Envelope = {
      ok: false, cause: "still_running", call_id: rec.id, tool: rec.tool, started_at: new Date(rec.startedAt).toISOString(),
      ...(rec.step !== undefined ? { step: rec.step } : {}),
    };
    for (const [k, v] of Object.entries(extras)) if (!OWN_FIELDS.has(k)) env[k] = v;
    if (rec.same) env.hints = [rec.same.hint];
    env.error = `${rec.tool} is still running after ${s} s; its result is kept.`;
    env.next_steps = [
      "Do not send this call again.",
      `call_result {"call_id": "${rec.id}"} returns it when it ends; it is also attached to your next call as late_results.`,
    ];
    return env;
  }

  /** A handle's extras with its last child's under running_step; extras that throw are left out with one log line. */
  private extrasOf(rec: CallRecord, node: ExtrasNode): Record<string, unknown> {
    let out: Record<string, unknown> = {};
    if (node.own) {
      try { out = { ...node.own() }; } catch (e) { this.o.log.warn(`call ${rec.id} (${rec.tool}): extras left out: ${errorText(e)}`); }
    }
    if (node.inner) {
      const inner = this.extrasOf(rec, node.inner);
      if (Object.keys(inner).length > 0) out.running_step = inner;
    }
    return out;
  }

  /**
   * The envelope with every value the redactor masks now replaced by the mask (masked forms keep the JSON valid). One
   * that cannot be copied this way is kept as its masked text, never as it was.
   */
  private maskedNow(env: Envelope): Envelope {
    let text: string;
    try { text = JSON.stringify(env) ?? "{}"; } catch (e) {
      return { ok: env.ok === true, error: `the result could not be kept for call_result: ${errorText(e)}`, cause: "plugin_error" };
    }
    const masked = this.o.redactor.redact(text);
    if (masked === text) return env;
    try { return JSON.parse(masked) as Envelope; } catch { return { ok: env.ok === true, data: masked }; }
  }

  /** A tool that threw instead of answering: kept as a plugin_error result, like the toolset's own catch. */
  private thrown(rec: CallRecord, e: unknown): Finished {
    this.o.log.error(`tool ${rec.tool} failed (call ${rec.id}): ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    const env: Envelope = { ok: false, error: `Tool ${rec.tool} failed: ${errorText(e)}`, cause: "plugin_error" };
    return { result: textResult(render(env, {}, this.o.redactor)), env, view: {} };
  }

  /**
   * Finished calls are kept KEEP_MS after they ended and at most KEEP_MAX of them: past the cap the oldest delivered
   * go first, then the oldest. Running calls always stay.
   */
  private prune(): void {
    const now = Date.now();
    const done: CallRecord[] = [];
    for (const { rec } of this.calls.values()) {
      if (rec.endedAt === undefined) continue;
      if (now - rec.endedAt > KEEP_MS) this.calls.delete(rec.id);
      else done.push(rec);
    }
    let over = done.length - KEEP_MAX;
    if (over <= 0) return;
    done.sort((a, b) => Number(b.delivered) - Number(a.delivered) || a.endedAt! - b.endedAt!);
    for (const rec of done) {
      if (over-- <= 0) break;
      this.calls.delete(rec.id);
    }
  }
}

/**
 * A handle on one tracked call; a child shares the call and reports its step and extras through its parent. Every
 * handle of a call shares `answer`: a child's answerWith answers the top-level call.
 */
function makeHandle(
  rec: CallRecord, budget: Budget, signal: AbortSignal, step: (text: string, quiet?: boolean) => void, node: ExtrasNode,
  answer: (result: CallToolResult) => boolean,
): CallHandle {
  return {
    id: rec.id, budget, startedAt: rec.startedAt, signal, ...(rec.same ? { same: rec.same } : {}),
    get answered() { return rec.answered; },
    step,
    extras(fields) { if (rec.endedAt === undefined) node.own = fields; },
    child(label) {
      const inner: ExtrasNode = {};
      if (rec.endedAt === undefined) node.inner = inner;
      return makeHandle(rec, budget, signal, (text, quiet) => step(`${label}: ${text}`, quiet), inner, answer);
    },
    answerWith: answer,
  };
}
