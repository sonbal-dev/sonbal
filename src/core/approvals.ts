// Trade approvals (design section 6.7 steps 1, 5 and 6). An approval is bound to one prepared request by its hash,
// is decided once, expires, and runs its request at most once, right when a person approves it.
//
// The `run` callback lives only in memory, so nothing approved before a restart can run after it. Every status change
// is appended to state/approvals.jsonl (summary and decision; never request bodies or field details), redacted before it
// is written. The request hash is kept there only as an HMAC under a key that lives in this process: the hash of a
// request with few unknowns (an account number) cannot be guessed back from the file.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { testsSkipSync } from "./durable.js";
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "./paths.js";
import type { Redactor } from "./redact.js";
import type { TradeDescription } from "./trade-describe.js";
import { SonbalError, type Clock, type Envelope, type PreparedRequest } from "./types.js";
import { errorText } from "./util.js";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "executed" | "failed";
export type DecidedBy = "chat" | "admin" | "auto";

export interface Approval {
  id: string; created: number; expires: number; status: ApprovalStatus;
  connector: string; tool: string; session: { client: string; route: string };
  description: TradeDescription; hash: string;           // requestHash: method, origin, path, query, headers, body text
  decided?: { by: DecidedBy; at: number; decision: "approve" | "reject"; note?: string };
  result?: Envelope;                                     // the executed request's envelope (already redacted)
  /** Why the approval ended the way it did when no decision explains it (expiry, or a daemon restart). */
  note?: string;
}

export type ApprovalInput = Omit<Approval, "id" | "created" | "status" | "decided" | "result" | "note"> & {
  /** An id made earlier with `newId()`, so the request can carry it (e.g. a client order id) before the approval exists. */
  id?: string;
};

type Listener = (a: Approval) => void;

const FILE = "approvals.jsonl";
/** Finished approvals older than this are dropped from the history when the daemon starts (the audit log keeps them). */
export const APPROVAL_KEEP_DAYS = 90;
const STATUSES = new Set<ApprovalStatus>(["pending", "approved", "rejected", "expired", "executed", "failed"]);
const FINAL = new Set<ApprovalStatus>(["rejected", "expired", "executed", "failed"]);
const DECIDERS = new Set<string>(["chat", "admin", "auto"]);
export const APPROVAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,30}$/;
export const RESTART_PENDING_NOTE = "daemon restarted; nothing was sent";
export const RESTART_SENDING_NOTE = "daemon restarted while sending; outcome unknown";
export const EXPIRED_NOTE = "not decided before it expired; nothing was sent";
/** An approval whose approved status could not be written down is never run (design 6.7 step 5). */
export const UNRECORDED_NOTE = "could not record the approval; nothing was sent";
const RESTART_SENDING_RESULT: Envelope = {
  ok: false, cause: "outcome_unknown",
  error: "The daemon restarted while this approved request was being sent; it may have reached the provider.",
  next_steps: ["Check open orders and recent fills in the exchange or broker before sending it again."],
};
/** waitFor sleeps in steps of at most this, so an early end leaves no long timer behind. */
const WAIT_STEP_MS = 1000;
const ERROR_MAX = 500;

/**
 * Hash of what a request does: method, origin, path, query pairs, raw query, headers and body text. Query pairs are
 * sorted by key only, with a stable sort, so repeated keys keep their order (`a=1&a=2` is not `a=2&a=1`).
 * Headers count by lower-cased name and value (a KIS buy or sell is told apart by its tr_id header). A value goes in
 * through `view`, its non-secret form: the pipeline turns secret placeholders into their reference (owner, profile,
 * field) and masks registered secrets, so no secret goes into the hash, a renewed token of the same key keeps it, and
 * a header switched to another key changes it.
 * `volatileParams` (e.g. timestamp, signature) are left out of the query, the raw query and the headers, so a
 * connector's refresh can renew them after approval; the list itself is part of the hash, so a refresh cannot widen it.
 */
export function requestHash(p: PreparedRequest, view: (value: string) => string = (v) => v): string {
  const volatile = new Set((p.volatileParams ?? []).map(String));
  const volatileHeaders = new Set([...volatile].map((k) => k.toLowerCase()));
  const headers = Object.entries(p.headers ?? {})
    .map(([k, v]) => [String(k).toLowerCase(), String(v)] as [string, string])
    .filter(([k]) => !volatileHeaders.has(k))
    .map(([k, v]): [string, string] => [k, view(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = [...p.query]
    .map(([k, v]) => [String(k), String(v)] as [string, string])
    .filter(([k]) => !volatile.has(k))
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); // Array.prototype.sort is stable
  let rawQuery = p.rawQuery ?? null;
  if (rawQuery !== null && volatile.size > 0) rawQuery = rawQuery.split("&").filter((piece) => !volatile.has(rawKey(piece))).join("&");
  const canonical = JSON.stringify({
    method: p.method, origin: p.origin, path: p.path, query, rawQuery, headers, body: p.body ?? null,
    // Only when there are any, so the hash of a request without them is unchanged.
    ...(volatile.size > 0 ? { volatile: [...volatile].sort() } : {}),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** The decoded name of one `k=v` piece of a raw query. */
function rawKey(piece: string): string {
  const k = piece.split("=")[0] ?? "";
  try { return decodeURIComponent(k.replace(/\+/g, " ")); } catch { return k; }
}

interface Entry { a: Approval; run?: () => Promise<Envelope> }

function bad(message: string): SonbalError {
  return new SonbalError("bad_request", message);
}

export class ApprovalStore {
  private readonly file: string;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = { pending: new Set<Listener>(), changed: new Set<Listener>() };
  private readonly waiters = new Set<Listener>();
  private counter = 0;
  /** Key of the history's hash HMAC; never written anywhere, so the hashes in the file mean nothing after a restart. */
  private readonly hashKey = randomBytes(32);

  constructor(
    private readonly p: Paths,
    private readonly clock: Clock,
    private readonly redactor: Redactor,
    private readonly warn: (message: string) => void = () => {},
  ) {
    this.file = join(p.state, FILE);
    this.load();
  }

  /** A fresh approval id: letters, digits, `_` and `-` only, at most 30 characters. */
  newId(): string {
    const seq = (this.counter++ % 36 ** 2).toString(36).padStart(2, "0");
    return `${this.clock.now().toString(36)}${seq}${randomBytes(6).toString("hex")}`;
  }

  /** Records a pending approval. `run` sends the prepared request once; it is called only by an approving `decide`. */
  create(o: ApprovalInput, run: () => Promise<Envelope>): Approval {
    const id = o.id ?? this.newId();
    if (!APPROVAL_ID_PATTERN.test(id)) throw bad(`Invalid approval id "${id}".`);
    if (this.entries.has(id)) throw bad(`Approval id "${id}" is already used.`);
    const { covered: _covered, details, ...description } = o.description;
    const a: Approval = {
      id, created: this.clock.now(), expires: o.expires, status: "pending",
      connector: o.connector, tool: o.tool, session: { client: o.session.client, route: o.session.route },
      description: { ...description, summary: this.redactor.redact(String(o.description.summary)) },
      hash: o.hash,
    };
    if (a.description.amount) a.description.amount = { ...a.description.amount };
    if (Array.isArray(details) && details.length > 0) {
      a.description.details = details.map((d) => ({ name: this.redactor.redact(String(d.name)), value: this.redactor.redact(String(d.value)) }));
    }
    // Recorded before it exists in memory: an approval that leaves no history is never created.
    this.append(a);
    this.entries.set(id, { a, run });
    this.emit("pending", a);
    return this.snap(a);
  }

  get(id: string): Approval | undefined {
    const e = this.entries.get(id);
    if (!e) return undefined;
    this.expireIfDue(e);
    return this.snap(e.a);
  }

  /** Approvals still waiting for a decision, oldest first. */
  pending(): Approval[] {
    const out: Approval[] = [];
    for (const e of this.entries.values()) {
      this.expireIfDue(e);
      if (e.a.status === "pending") out.push(this.snap(e.a));
    }
    return out;
  }

  /** Newest first, any status, including those read back from the history file. */
  recent(limit: number): Approval[] {
    const all = [...this.entries.values()].reverse();
    for (const e of all) this.expireIfDue(e);
    return all
      .sort((x, y) => y.a.created - x.a.created)
      .slice(0, Math.max(0, limit))
      .map((e) => this.snap(e.a));
  }

  /**
   * Decides a pending approval. Approving runs the request once and resolves after it finished, with the result.
   * Refused (bad_request) for an unknown id, an expired approval or one that is not pending any more; a refused
   * decision never runs anything. The status changes before anything is awaited, so a second, concurrent decision
   * finds it no longer pending.
   */
  async decide(id: string, decision: "approve" | "reject", by: DecidedBy, note?: string): Promise<Approval> {
    // Checked at run time: the value may come from an HTTP body, and only an explicit "approve" may send anything.
    if (decision !== "approve" && decision !== "reject") throw bad(`Unknown decision "${String(decision)}"; use approve or reject. This decision sent nothing.`);
    if (!DECIDERS.has(by)) throw bad(`Unknown decider "${String(by)}". This decision sent nothing.`);
    // Before any state change: a note that cannot become text must not leave a half-made decision behind.
    let noteText: string | undefined;
    try { noteText = note !== undefined ? this.redactor.redact(String(note)) : undefined; } catch (err) {
      throw bad(`The decision note cannot be read as text (${errorText(err)}). This decision sent nothing.`);
    }
    const e = this.entries.get(id);
    if (!e) throw bad(`Unknown approval "${id}". This decision sent nothing.`);
    this.expireIfDue(e);
    if (e.a.status === "expired") throw bad(`Approval "${id}" has expired. This decision sent nothing; the approval is expired.`);
    if (e.a.status !== "pending") throw bad(`Approval "${id}" is not pending. This decision sent nothing; the approval is ${e.a.status}.`);

    const run = e.run;
    e.run = undefined;
    e.a.status = decision === "approve" ? "approved" : "rejected";
    e.a.decided = { by, at: this.clock.now(), decision, ...(noteText !== undefined ? { note: noteText } : {}) };
    if (decision !== "approve") {
      this.change(e);
      return this.snap(e.a);
    }
    // The approved line reaches the disk (fsync) before anything is sent, so a restart finds it and settles the approval
    // as "outcome unknown". If it cannot be written, nothing runs.
    try { this.append(e.a, true); } catch (err) {
      this.say(() => `approvals: could not record ${e.a.id} as approved, so it was not run: ${errorText(err)}`);
      e.a.status = "failed";
      e.a.note = UNRECORDED_NOTE;
      e.a.result = {
        ok: false, cause: "plugin_error",
        error: this.redactor.redact(`Could not record the approval, so nothing was sent (${errorText(err)}).`),
        next_steps: ["Check that the state folder can be written (disk full, permissions), then ask for the trade again."],
      };
      this.change(e);
      return this.snap(e.a);
    }
    this.emit("changed", e.a);

    let env: Envelope;
    try {
      if (!run) throw new Error("the request is no longer held in memory");
      env = await run();
      if (!env || typeof env !== "object") throw new Error("the request runner returned no envelope");
    } catch (err) {
      env = { ok: false, cause: "plugin_error", error: this.redactor.redact(`The approved request failed to run: ${errorText(err)}`) };
    }
    e.a.result = this.normalise(env);
    e.a.status = e.a.result.ok === true ? "executed" : "failed";
    this.change(e);
    return this.snap(e.a);
  }

  /** A plain JSON copy of the result, so a value that cannot be cloned cannot fail a request that was already sent. */
  private normalise(env: Envelope): Envelope {
    try {
      const copy = JSON.parse(JSON.stringify(env)) as unknown;
      if (copy && typeof copy === "object" && !Array.isArray(copy)) return copy as Envelope;
      throw new Error("not an object");
    } catch (err) {
      return {
        ok: env.ok === true,
        ...(typeof env.cause === "string" ? { cause: env.cause } : {}),
        error: this.redactor.redact(`The request was sent, but its answer could not be stored: ${errorText(err)}`),
        ...(typeof env.audit_id === "string" ? { audit_id: env.audit_id } : {}),
      };
    }
  }

  /**
   * Waits until the approval reaches a final status (rejected, expired, executed or failed), `ms` of clock time
   * passes or `signal` aborts, and returns it as it is then. Expiry is checked on the way, by clock time.
   */
  waitFor(id: string, ms: number, signal?: AbortSignal): Promise<Approval> {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return Promise.reject(bad(`The wait must be a finite number of milliseconds (got ${String(ms)}).`));
    const e = this.entries.get(id);
    if (!e) return Promise.reject(bad(`Unknown approval "${id}".`));
    const deadline = this.clock.now() + Math.max(0, ms);
    return new Promise<Approval>((resolve, reject) => {
      let done = false;
      const stop = (): boolean => {
        if (done) return false;
        done = true;
        this.waiters.delete(onChange);
        signal?.removeEventListener("abort", finish);
        return true;
      };
      const finish = (): void => {
        if (!stop()) return;
        this.expireIfDue(e);
        resolve(this.snap(e.a));
      };
      const onChange: Listener = (a) => { if (a.id === id && FINAL.has(a.status)) finish(); };
      this.waiters.add(onChange);
      signal?.addEventListener("abort", finish, { once: true });
      const loop = async (): Promise<void> => {
        while (!done) {
          this.expireIfDue(e);
          const now = this.clock.now();
          if (FINAL.has(e.a.status) || signal?.aborted || now >= deadline) return finish();
          let step = Math.min(WAIT_STEP_MS, deadline - now);
          if (e.a.status === "pending") step = Math.min(step, e.a.expires - now);
          await this.clock.sleep(step);
        }
      };
      // A failing clock is reported with its own cause instead of looking like an ordinary timeout.
      loop().catch((err: unknown) => { if (stop()) reject(err); });
    });
  }

  /** Listens for new and changed approvals; the returned function stops listening. */
  on(event: "pending" | "changed", f: (a: Approval) => void): () => void {
    this.listeners[event].add(f);
    return () => { this.listeners[event].delete(f); };
  }

  private expireIfDue(e: Entry): void {
    if (e.a.status !== "pending" || this.clock.now() < e.a.expires) return;
    e.run = undefined;
    e.a.status = "expired";
    e.a.note = EXPIRED_NOTE;
    this.change(e);
  }

  /** Records a status change and tells listeners. A failed write does not undo it: memory decides what may run. */
  private change(e: Entry): void {
    try { this.append(e.a); } catch (err) {
      // The in-memory state stays authoritative; a restart settles what the file missed.
      this.say(() => `approvals: could not record ${e.a.id} as ${e.a.status}: ${errorText(err)}`);
    }
    this.emit("changed", e.a);
  }

  private emit(event: "pending" | "changed", a: Approval): void {
    const targets = event === "changed" ? [...this.waiters, ...this.listeners.changed] : [...this.listeners.pending];
    for (const f of targets) {
      try { f(this.snap(a)); } catch { /* a listener must not break the store */ }
    }
  }

  private snap(a: Approval): Approval {
    return structuredClone(a);
  }

  /**
   * What the history keeps: no request and no field details, the hash only as an HMAC under this process's key, and of
   * the result only its outcome and where the full answer is audited.
   */
  private record(a: Approval): Record<string, unknown> {
    const { result, hash, description, ...rest } = a;
    const { details: _details, ...shortDescription } = description;
    const out: Record<string, unknown> = {
      ts: new Date(this.clock.now()).toISOString(), ...rest, description: shortDescription,
      hash: createHmac("sha256", this.hashKey).update(String(hash)).digest("hex"),
    };
    if (result) {
      const r: Record<string, unknown> = { ok: result.ok === true };
      if (typeof result.cause === "string") r.cause = result.cause;
      if (typeof result.error === "string") r.error = result.error.slice(0, ERROR_MAX);
      if (typeof result.http_status === "number") r.http_status = result.http_status;
      if (typeof result.audit_id === "string") r.audit_id = result.audit_id;
      if (Array.isArray(result.next_steps)) r.next_steps = result.next_steps.filter((s) => typeof s === "string").map((s: string) => s.slice(0, ERROR_MAX));
      out.result = r;
    }
    return out;
  }

  private deep(value: unknown): unknown {
    if (typeof value === "string") return this.redactor.redact(value);
    if (Array.isArray(value)) return value.map((v) => this.deep(v));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[this.redactor.redact(k)] = this.deep(v);
      return out;
    }
    return value;
  }

  /** One line per change, appended synchronously so lines keep the order of the changes; `durable` waits for the disk. */
  private append(a: Approval, durable = false): void {
    const line = this.redactor.redact(JSON.stringify(this.deep(this.record(a))));
    mkdirSync(this.p.state, { recursive: true });
    if (!durable) { appendFileSync(this.file, `${line}\n`, "utf8"); return; }
    const fd = openSync(this.file, "a");
    try {
      writeSync(fd, `${line}\n`, null, "utf8");
      if (!testsSkipSync()) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Reads the history. Whatever the last process left open is settled: a pending approval sent nothing and becomes
   * expired; an approved one may already have reached the provider, so it becomes failed with outcome_unknown.
   */
  private load(): void {
    let text: string;
    try { text = readFileSync(this.file, "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.say(() => `approvals: could not read the history file ${this.file}: ${errorText(err)}`);
      }
      return;
    }
    let skipped = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(line) as Record<string, unknown>; } catch { skipped++; continue; }
      const a = toApproval(rec);
      if (!a) { skipped++; continue; }
      const prev = this.entries.get(a.id);
      if (prev) prev.a = a; else this.entries.set(a.id, { a });
    }
    if (skipped > 0) this.say(() => `approvals: skipped ${skipped} unreadable line(s) in ${this.file}`);
    // Retention: finished approvals past APPROVAL_KEEP_DAYS go; the file is rewritten with one line per approval kept
    // when that drops anything or the file holds many superseded lines (each change appends one).
    const cutoff = this.clock.now() - APPROVAL_KEEP_DAYS * 86_400_000;
    let dropped = 0;
    for (const [id, e] of this.entries) {
      if (FINAL.has(e.a.status) && (e.a.decided?.at ?? e.a.created) < cutoff) { this.entries.delete(id); dropped++; }
    }
    const lines = text.split("\n").filter((l) => l.trim()).length;
    if (dropped > 0 || lines > 2 * this.entries.size + 100) {
      try {
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, [...this.entries.values()].map((e) => `${this.redactor.redact(JSON.stringify(this.deep(this.record(e.a))))}\n`).join(""), "utf8");
        renameSync(tmp, this.file);
        text = readFileSync(this.file, "utf8");
      } catch (err) {
        this.say(() => `approvals: could not compact the history file: ${errorText(err)}`);
      }
    }
    try {
      // A line torn by a crash must not swallow the next record.
      if (text.length > 0 && !text.endsWith("\n")) appendFileSync(this.file, "\n", "utf8");
    } catch (err) {
      this.say(() => `approvals: could not repair the history file: ${errorText(err)}`);
    }
    for (const e of this.entries.values()) {
      if (e.a.status === "pending") {
        e.a.status = "expired";
        e.a.note = RESTART_PENDING_NOTE;
      } else if (e.a.status === "approved") {
        e.a.status = "failed";
        e.a.note = RESTART_SENDING_NOTE;
        e.a.result = structuredClone(RESTART_SENDING_RESULT);
      } else continue;
      try { this.append(e.a); } catch (err) {
        // Settled in memory either way; nothing restored can run.
        this.say(() => `approvals: could not record ${e.a.id} as ${e.a.status}: ${errorText(err)}`);
      }
    }
  }

  /** Warns, redacted. A warn callback that throws (a broken log) never breaks the store. */
  private say(message: () => string): void {
    try { this.warn(this.redactor.redact(message())); } catch { /* nothing else to tell */ }
  }
}

function toApproval(rec: Record<string, unknown>): Approval | undefined {
  const { ts: _ts, ...a } = rec;
  const ok = typeof a.id === "string" && typeof a.created === "number" && typeof a.expires === "number"
    && typeof a.status === "string" && STATUSES.has(a.status as ApprovalStatus)
    && typeof a.hash === "string" && typeof a.description === "object" && a.description !== null
    && typeof a.session === "object" && a.session !== null;
  return ok ? (a as unknown as Approval) : undefined;
}
