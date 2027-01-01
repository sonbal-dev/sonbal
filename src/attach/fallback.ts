// Standalone mode of an attached PC (design 6.5, "back to standalone"). When the hub cannot be reached (the relay went
// down, or the job stream did), the PC answers on its own with its vault and its copy of the hub's settings, and every
// tool answer carries the standalone notice. The job stream tries the hub again every 30 s meanwhile; once it is up,
// new client sessions relay again and the audit records the PC made since the period began go to the hub's
// /node/audit (added once each, by id). Sessions the PC answers on its own stay so until their client reconnects (with
// the notice and halved limits, SessionInfo.standalone); while any is open the period is not over: their records go
// up when the last one closes. `since` is kept in state/hub-standalone.json, so a restart in the middle still uploads.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuditLog, AuditRecord, ImportResult } from "../core/audit.js";
import { AsideHold, readDurable, writeDurable, type RepairReporter } from "../core/durable.js";
import type { Paths } from "../core/paths.js";
import type { Clock, Envelope } from "../core/types.js";
import { AUDIT_UPLOAD_BYTES, AUDIT_UPLOAD_RECORDS, NODE_AUDIT_PATH } from "../node-link.js";
import { errorText } from "../core/util.js";

/** While standalone, the job stream tries the hub again this often (seconds). */
export const STANDALONE_RETRY_S = 30;
/** Sooner at first: a hub that restarts is back within a minute or two. */
export const STANDALONE_RETRY_SOON_S = 5;
const SOON_MS = 5 * 60_000;
/** How long one audit upload may take. */
const UPLOAD_TIMEOUT_MS = 30_000;
/** A record bigger than this (serialized) goes up without its body, which stays on the PC. */
const RECORD_MAX_BYTES = 256 * 1024;
/** After a failed upload, it is tried again this long after (while the hub stays reachable). */
const RETRY_UPLOAD_MS = 30_000;

/**
 * An answer that asks the user for a key or a sign-in while the hub that holds them is away: whichever way it came about
 * (an MCP server's sign-in, a tool's own check), the reason is the hub, and nobody is to be asked for anything.
 */
export function keyIsOnHub(env: Envelope, cause: string): Envelope {
  const steps = Array.isArray(env.next_steps) ? env.next_steps.map(String) : [];
  if (env.ok || env.cause !== "not_configured" || !steps.some((s) => /\b(?:secret_request|oauth_connect)\(/.test(s))) return env;
  return {
    ...env, cause: "unreachable", error: `The keys and sign-ins are on the hub, which cannot be reached right now (${cause}); nothing is missing and nothing was sent.`,
    next_steps: ["Call again in half a minute: the hub is usually back by then."],
  };
}

/** The notice every tool answer carries while standalone. */
export function standaloneNotice(cause: string): string {
  return `hub unreachable (${cause}); answered by this PC on its own`;
}

/**
 * The notice of a session still answered on this PC after the hub came back. A session rejoins the hub at its next
 * request, so this shows only on an answer this PC was already giving when the hub came back.
 */
export function hubBackNotice(client: string): string {
  return `the hub is back (${client.trim() || "this client"} goes back to it at its next request); answered by this PC on its own`;
}

function parseState(text: string): { since?: unknown; cause?: unknown } {
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not a JSON object");
  return v as { since?: unknown; cause?: unknown };
}
const validState = (b: Buffer): boolean => { try { parseState(b.toString("utf8")); return true; } catch { return false; } };

/** The part of browser control that `letGoOfTakenTabs` uses. */
export interface TakenTabsControl {
  sessions: { list(): Array<{ key: { client: string }; ownedTabs(): Array<{ tabId: number; how: string }>; release(tabId: number): Promise<void> }> };
}

/**
 * Back on the hub: the user's tabs that this client's browser sessions took while this PC answered on its own are let
 * go (they stay open), so they are not left held by a session the client no longer reaches. The tabs those sessions
 * opened stay theirs, with whatever work is in them, until the session's idle end. Returns how many were let go.
 */
export async function letGoOfTakenTabs(control: TakenTabsControl | undefined, client: string, warn: (m: string) => void = () => {}): Promise<number> {
  let n = 0;
  for (const s of control?.sessions.list() ?? []) {
    if (s.key.client !== client) continue;
    for (const t of s.ownedTabs()) {
      if (t.how !== "taken") continue;
      try { await s.release(t.tabId); n++; } catch (e) { warn(`letting go of tab ${t.tabId} failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }
  return n;
}

export const standaloneFile = (p: Paths): string => join(p.state, "hub-standalone.json");

export interface FallbackOptions {
  paths: Paths;
  clock: Clock;
  audit: Pick<AuditLog, "recordsSince">;
  /** Sends one batch of records to the hub (auditUploader); throws when the hub does not take it. */
  upload(records: AuditRecord[]): Promise<Pick<ImportResult, "added" | "skipped">>;
  log?: (message: string) => void;
  /** Records per upload (default AUDIT_UPLOAD_RECORDS). */
  batchRecords?: number;
  /** How long after the hub went away requests wait for it to come back before this PC answers them (settling; default 0). */
  graceMs?: number;
  /** How long after a failed upload it is tried again (default 30 s). */
  retryMs?: number;
  /** Told when a damaged state file is restored from its previous version or reset (core.repairs.report). */
  onRepair?: RepairReporter;
}

export class Fallback {
  /** True while the PC answers on its own. */
  active = false;
  /** When the period whose audit records are not uploaded yet began (epoch ms); undefined when nothing waits. */
  since?: number;
  /** Why the hub could not be reached (the latest cause while active). */
  cause?: string;
  /**
   * The hub may be reachable but this PC refused it (design 6.10: a version it cannot work with, or a changed transport
   * key): with hub.fallback fail nothing is relayed to it either (tool calls are answered with the cause).
   */
  refused = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly log: (message: string) => void;
  /** Sessions answered on this PC that are still open (openLocal). */
  private local = 0;
  /** Local sessions closed so far (an upload that saw one close keeps `since`: that session's last records wait). */
  private closes = 0;
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly hold: AsideHold;

  constructor(private readonly o: FallbackOptions) {
    this.log = o.log ?? (() => {});
    this.hold = new AsideHold(standaloneFile(o.paths), () => o.clock.now(), o.onRepair);
    // A daemon that stopped while standalone (or before its upload went through) left the start of that period here.
    // Standalone again only once something fails: the hub may well be back.
    // A damaged file is restored from its previous version or reset, and reported (never silently empty).
    try {
      const r = readDurable(standaloneFile(o.paths), { parse: parseState, onRepair: this.hold.report, now: () => o.clock.now() });
      if ((r.state === "ok" || r.state === "restored") && typeof r.value.since === "number" && Number.isFinite(r.value.since)) this.since = r.value.since;
    } catch { /* unreadable: nothing waits */ }
  }

  private enteredAt = 0;
  private readonly waiters = new Set<() => void>();
  /**
   * While the hub has only just gone away: resolves once it is back or the grace is over; undefined when there is
   * nothing to wait for. A link that moves (a restart, the change to the home network) is down for a second or two, and
   * this PC, which has none of the hub's keys, answered such calls "not registered".
   */
  settling(): Promise<void> | undefined {
    if (!this.active || this.refused || this.stopped) return undefined;
    const left = (this.o.graceMs ?? 0) - (this.o.clock.now() - this.enteredAt);
    if (left <= 0) return undefined;
    return new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, left);
      this.waiters.add(done);
    });
  }

  private settled(): void { for (const w of [...this.waiters]) w(); }

  /** The longest pause before the hub is tried again, in seconds; undefined while it is not away. */
  retryCapS(): number | undefined {
    if (!this.active) return undefined;
    return this.o.clock.now() - this.enteredAt < SOON_MS ? STANDALONE_RETRY_SOON_S : STANDALONE_RETRY_S;
  }

  /** The hub cannot be reached (or is refused): answer on this PC from now on (a new cause replaces the old, except that a plain one never replaces a refusal; the first since stays). */
  enter(cause: string, refused = false): void {
    // A refusal (version, changed key) is not lifted or reworded by a relay that went down meanwhile: only a new refusal or leave() changes it.
    if (this.active && this.refused && !refused) return;
    if (!this.active || cause !== this.cause) this.log(`hub unreachable (${cause}); answering on this PC on its own until it is back`);
    if (!this.active) this.enteredAt = this.o.clock.now();
    this.active = true;
    this.cause = cause;
    this.refused = refused;
    this.since ??= this.o.clock.now();
    this.save();
  }

  /**
   * A session is answered on this PC from now on; the returned function is called when it closes. While any is open,
   * the period is not over (`since` stays after leave); when the last one closes after the return, its records go up.
   * A period starts here too when none is under way (a request the hub never got, after the return), so its records
   * are uploaded as well.
   */
  openLocal(): () => void {
    this.local++;
    if (this.since === undefined) {
      this.since = this.o.clock.now();
      this.save();
    }
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.local--;
      this.closes++;
      if (this.local === 0 && !this.active && this.since !== undefined) this.flush().catch((e: unknown) => this.log(`uploading the audit records to the hub failed: ${errorText(e)}`));
    };
  }

  /**
   * The hub is reachable again: new sessions relay from now on. Then the audit records made since `since` (every day
   * file of the period) go up, and `since` is cleared unless sessions answered here are still open. A failed upload
   * keeps `since`, is tried again in 30 s, and rejects; the hub skips the records it already has, so trying again
   * never adds one twice. Uploads run one at a time.
   */
  leave(): Promise<void> {
    if (this.active) this.log("the hub is reachable again; new sessions go to the hub");
    this.active = false;
    this.cause = undefined;
    this.refused = false;
    this.settled();
    return this.flush();
  }

  /** Sessions answered on this PC that are still open (`hub status` shows them). */
  get localSessions(): number {
    return this.local;
  }

  /** Stops the upload retry (the daemon is stopping). */
  stop(): void {
    this.stopped = true;
    this.settled();
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  private flush(): Promise<void> {
    const run = this.chain.then(() => this.upload());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async upload(): Promise<void> {
    const from = this.since;
    if (from === undefined) return;
    const until = this.o.clock.now();
    // A session answered here that was open when this upload began may close while it runs: its records after `until`
    // go up with the next upload (its close queued one), so `since` must stay.
    const localAtStart = this.local, closesAtStart = this.closes;
    let added = 0;
    let skipped = 0;
    let count = 0;
    try {
      const records = (await this.o.audit.recordsSince(from)).filter((r) => Date.parse(r.ts) <= until);
      count = records.length;
      for (const batch of batches(records, this.o.batchRecords ?? AUDIT_UPLOAD_RECORDS)) {
        const r = await this.o.upload(batch);
        added += r.added;
        skipped += r.skipped;
      }
    } catch (e) {
      this.retryLater();
      throw e;
    }
    if (count > 0) this.log(`uploaded the audit records of the time on its own to the hub (${added} added, ${skipped} already there)`);
    // Still answering on this PC (standalone again, or sessions answered here open now or during the upload): the rest waits.
    this.since = this.active || this.local > 0 || localAtStart > 0 || this.closes !== closesAtStart ? until : undefined;
    this.save();
  }

  private retryLater(): void {
    if (this.stopped || this.retry !== undefined) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.active || this.since === undefined) return;   // the next return uploads
      this.flush().catch((e: unknown) => this.log(`uploading the audit records to the hub failed again: ${errorText(e)}`));
    }, this.o.retryMs ?? RETRY_UPLOAD_MS);
    this.retry.unref?.();
  }

  private save(): void {
    const file = standaloneFile(this.o.paths);
    try {
      this.hold.release();   // a damaged file that stayed in place is copied aside first, or it is not written over
      if (this.since === undefined) {
        rmSync(file, { force: true });
        rmSync(`${file}.bak`, { force: true });   // else the next start would "restore" the old since from it
        return;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeDurable(file, `${JSON.stringify({ since: this.since, ...(this.cause !== undefined ? { cause: this.cause } : {}) })}\n`, { backup: true, valid: validState });
    } catch (e) {
      this.log(`saving the standalone state failed: ${errorText(e)}`);
    }
  }
}

/** Upload batches: at most `max` records and about half the hub's body cap each; an oversized record goes without its body. */
function* batches(records: AuditRecord[], max: number): Generator<AuditRecord[]> {
  const budget = AUDIT_UPLOAD_BYTES / 2;
  let batch: AuditRecord[] = [];
  let size = 0;
  for (const r of records) {
    let rec = r;
    let bytes = Buffer.byteLength(JSON.stringify(rec));
    if (bytes > RECORD_MAX_BYTES && rec.body !== undefined) {
      const { body: _dropped, ...rest } = rec;
      rec = { ...rest, note: [rec.note, "body kept on the PC (too large to upload)"].filter(Boolean).join("; ") };
      bytes = Buffer.byteLength(JSON.stringify(rec));
    }
    if (batch.length > 0 && (batch.length >= max || size + bytes > budget)) {
      yield batch;
      batch = [];
      size = 0;
    }
    batch.push(rec);
    size += bytes + 1;
  }
  if (batch.length > 0) yield batch;
}

/** Posts one batch to the hub's /node/audit with the device token; throws unless the hub took it. */
export function auditUploader(o: { hubBase: string; token: () => string; fetch?: typeof fetch }): FallbackOptions["upload"] {
  const doFetch = o.fetch ?? fetch;
  return async (records) => {
    const res = await doFetch(new URL(NODE_AUDIT_PATH, o.hubBase), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      headers: { authorization: `Bearer ${o.token()}`, "content-type": "application/json" },
      body: JSON.stringify({ records }),
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`the hub refused the audit upload (HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""})`);
    const r = JSON.parse(text) as { added?: unknown; skipped?: unknown };
    return { added: typeof r.added === "number" ? r.added : 0, skipped: typeof r.skipped === "number" ? r.skipped : 0 };
  };
}
