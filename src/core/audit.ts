// Audit log: one JSON line per call in audit/<local-date>.jsonl, always on. Every string is
// redacted before the record is serialized, and the finished line is redacted once more.

import type { Phases } from "./phases.js";
import { createHash } from "node:crypto";
import { type FileHandle, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import { corruptName, syncDir, testsSkipSync } from "./durable.js";
import type { Paths } from "./paths.js";
import type { Redactor } from "./redact.js";
import { localDate } from "./time.js";
import type { Cause, Clock, Effect, SessionInfo } from "./types.js";
import { isRecord } from "./util.js";

/** The body field with the sentences the context filter took out: shown to the user (admin page), never to a tool's caller. */
export const FILTER_REMOVED = "filter_removed";

export interface AuditRecord {
  ts: string;
  id: string;
  /** node: the attached PC that relayed the session (route attached). */
  session: { client: string; id: string; route: SessionInfo["route"]; node?: string; via?: "hub" };
  tool?: string;
  connector?: string;
  via?: string;
  effect: Effect | "admin";
  request?: { method: string; url: string; params?: string };
  result?: { ok: boolean; http_status?: number; elapsed_ms?: number; bytes?: number; items?: number; cached?: boolean; error?: string; cause?: Cause; phases?: Phases; /** What the render phase went into, ms by browser and stage ("pc.load"). */ stages?: Record<string, number>; /** The browsers that did not give the page, with why. */ tried?: string[] };
  body?: { sent?: unknown; received?: unknown };
  body_ref?: string;
  note?: string;
  /** The tracked tool call this record belongs to, and the sequence it ran in (call states, C1). */
  call_id?: string;
  sequence_id?: string;
  /** An identical non-read call of the same client that was running or had just ended when this one started. */
  same_as?: string;
  /** The call finished after it had answered still_running. */
  late?: true;
  /**
   * A trade's approval (design 6.8): its id, how it was decided (chat, admin, auto), the decision and when. A call that
   * ended before a decision carries the id and the approval's status only.
   */
  approval?: AuditApproval;
  /** Set on records an attached PC made while standalone and uploaded to its hub on return: that PC's name (design 6.5). */
  origin?: string;
  /** An uploaded record's id on its PC (its id here is namespaced by the PC's node: see importRecords). */
  pc_id?: string;
  /** An uploaded record's time on its PC when that was in the future here (its ts is then the time of the upload). */
  pc_ts?: string;
  /** A problem an agent reported with the feedback tool: its kind and what it was about. */
  feedback?: AuditFeedback;
  /** The owner marked a feedback record, or the failure group of an example record, as handled (sonbal issues resolve). */
  resolution?: AuditResolution;
}

export const RESOLUTION_STATUSES = ["fixed", "wontfix", "duplicate"] as const;
export interface AuditResolution { of: string; status: (typeof RESOLUTION_STATUSES)[number] }

export const FEEDBACK_KINDS = ["bug", "confusing", "missing", "slow", "workaround", "other"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export interface AuditFeedback { kind: FeedbackKind; about_tool?: string; about_id?: string }

export interface AuditApproval {
  id: string;
  method?: "chat" | "admin" | "auto";
  decision?: "approve" | "reject";
  decided_at?: string;
  status?: string;
  note?: string;
}

export type AuditInput = Omit<AuditRecord, "ts" | "id" | "body" | "body_ref"> & {
  id?: string;
  bodies?: { sent?: unknown; received?: unknown };
  /**
   * Which setting decides whether `bodies` are kept: `audit.writes` for a write or trade, `audit.reads` for a read (the
   * default, by `effect`). A browser tool's detail follows `audit.writes` whatever its effect (B2 Task 6).
   */
  bodyRule?: "reads" | "writes";
};

export interface AuditQuery { since?: string; until?: string; connector?: string; effect?: string; tool?: string; text?: string; limit?: number; /** Any other condition; a record it refuses does not count towards limit. */ keep?: (rec: AuditRecord) => boolean; /** What the asker gets to see of a record: `text` is looked for in that only. */ seen?: (r: AuditRecord) => unknown }

/** The part of a session an audit record keeps. */
export function auditSession(s: SessionInfo): AuditRecord["session"] {
  return { client: s.client, id: s.id, route: s.route, ...(s.node !== undefined ? { node: s.node } : {}), ...(s.via !== undefined ? { via: s.via } : {}) };
}

/** What importRecords did: records added, already on file (same id), and refused as malformed. */
export interface ImportResult { added: number; skipped: number; invalid: number }

/** The notice for a damaged end of an audit day file that was cut off (`corrupt` is the copy of the cut bytes). */
export const AUDIT_TAIL_TEXT = (file: string, cut: number, corrupt: string): string =>
  `the end of ${file} was damaged (${cut} bytes); it was cut off and kept in ${corrupt}`;

/** Batch mode: the longest a written record waits for its fsync. */
const BATCH_SYNC_MS = 1000;
const INLINE_BODY_MAX = 4096;
const PARAMS_MAX = 2000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;
/** A PC's record id an upload may carry (newId makes ids like this); namespaced, it stays within 64 characters. */
const SAFE_PC_ID = /^[A-Za-z0-9_]{1,48}$/;
const EFFECTS = new Set<string>(["read", "write", "trade", "admin"]);
/** A PC clock this far ahead still counts as now; a record further in the future is filed at the upload time. */
const FUTURE_SLACK_MS = 5 * 60_000;
/** Imported string fields and their caps (longer values are cut). */
const IMPORT_STRINGS = { tool: 128, connector: 128, via: 128, note: 2000 } as const;
/** Imported fields that must be objects when present. */
const IMPORT_OBJECTS = ["request", "result", "approval"] as const;
const SESSION_CAPS = { client: 128, id: 128, route: 16 } as const;
/** The id at the start of a line as write() and importRecords lay it out ({"ts":...,"id":...}); undefined otherwise. */
const LEADING_ID = /^\{"ts":"[^"]*","id":"([A-Za-z0-9_]+)"/;

/**
 * Writes all of `data` with `flag` (a short write is continued), fsyncs it when `sync`, and closes the file again. A file
 * this created gets its directory entry fsynced too.
 */
async function put(path: string, data: string | Uint8Array, flag: "a" | "w" | "wx", sync: boolean): Promise<void> {
  let created = flag === "wx";
  let h;
  if (flag === "a") {
    try { h = await open(path, "ax"); created = true; } catch (e) {
      if ((e as { code?: unknown }).code !== "EEXIST") throw e;
      h = await open(path, "a");
    }
  } else {
    if (flag === "w") created = !(await stat(path).then(() => true, () => false));
    h = await open(path, flag);
  }
  try {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    let off = 0;
    while (off < bytes.length) {
      const { bytesWritten } = await h.write(bytes, off, bytes.length - off);
      if (bytesWritten <= 0) throw new Error(`writing ${path} made no progress`);
      off += bytesWritten;
    }
    if (sync && !testsSkipSync()) await h.sync();
  } finally { await h.close(); }
  if (created) syncDir(dirname(path));
}

/** Saves bytes cut from a damaged file next to it as a fresh `.corrupt-<time>` copy (never overwriting one) and returns its name. */
async function keepCut(file: string, bytes: Uint8Array, now: number): Promise<string> {
  const base = corruptName(file, now);
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    try { await put(name, bytes, "wx", true); return name; } catch (e) {
      if ((e as { code?: unknown }).code !== "EEXIST" || i >= 100) throw e;
    }
  }
}

const TS_FIRST = '{"ts":"', CHUNK_BYTES = 1 << 20, TURN_MS = 10;
/**
 * The lines of a day's file, read in parts. In between, everything else gets its turn: on 2027-01-01 a day held 200,000
 * records, and a query that read it whole made every other call of the hub wait up to 10 s. A file that cannot be read has no lines.
 */
async function* linesOf(file: string): AsyncGenerator<string> {
  let f: FileHandle;
  try { f = await open(file, "r"); } catch { return; }
  try {
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let rest: Buffer[] = [], since = performance.now();
    for (;;) {
      const { bytesRead } = await f.read(buf, 0, CHUNK_BYTES);
      if (bytesRead === 0) break;
      const part = buf.subarray(0, bytesRead), end = part.lastIndexOf(10);   // cut at a newline, never inside a letter of several bytes
      if (end < 0) { rest.push(Buffer.from(part)); continue; }
      const text = Buffer.concat([...rest, part.subarray(0, end)]).toString("utf8");
      rest = [Buffer.from(part.subarray(end + 1))];
      for (const line of text.split("\n")) {
        if (performance.now() - since > TURN_MS) { await new Promise((r) => setImmediate(r)); since = performance.now(); }
        if (line !== "") yield line;
      }
    }
    const last = Buffer.concat(rest).toString("utf8");
    if (last !== "") yield last;
  } finally {
    await f.close();
  }
}

export class AuditLog {
  private counter = 0;
  private tail: Promise<unknown> = Promise.resolve();
  /** Batch mode: day files appended to and not yet fsynced, and the timer that will do it. */
  private readonly dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The audit and blob folders exist (made once; retention never removes them). */
  private dirsReady = false;
  /** Day files this process has appended to or repaired (their end is known to be a line end). */
  private readonly ended = new Set<string>();

  constructor(
    private readonly p: Paths,
    private readonly config: () => Config,
    private readonly redactor: Redactor,
    private readonly clock: Clock,
    private readonly onError: (message: string) => void = () => {},
  ) {}

  /** A newline when the day file does not end in one (a torn line is left there), so a record never joins it; else "". */
  private async lead(file: string): Promise<string> {
    if (this.ended.has(file)) return "";
    try {
      const size = (await stat(file)).size;
      if (size === 0) return "";
      const h = await open(file, "r");
      try {
        const b = Buffer.alloc(1);
        await h.read(b, 0, 1, size - 1);
        return b[0] === 10 ? "" : "\n";
      } finally { await h.close(); }
    } catch { return ""; }
  }

  private async append(file: string, text: string, sync: boolean): Promise<void> {
    await put(file, (await this.lead(file)) + text, "a", sync);
    this.ended.add(file);
  }

  newId(): string {
    const seq = (this.counter++ % 36 ** 4).toString(36).padStart(4, "0");
    const rand = Math.floor(Math.random() * 36 ** 2).toString(36).padStart(2, "0");
    return `a_${this.clock.now().toString(36)}${seq}${rand}`;
  }

  /** Redacts every string (and key) in a value, so escaping done later by JSON.stringify cannot hide a secret. */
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

  private wantsBody(effect: AuditRecord["effect"], rule?: AuditInput["bodyRule"]): boolean {
    const { reads, writes } = this.config().audit;
    if (rule === "writes") return writes === "full";
    if (rule === "reads") return reads === "full";
    if (effect === "write" || effect === "trade") return writes === "full";
    if (effect === "read") return reads === "full";
    return false;
  }

  async write(rec: AuditInput): Promise<string> {
    const id = rec.id ?? this.newId();
    const now = this.clock.now();
    const { bodies, id: _ignored, bodyRule, ...rest } = rec;
    const record: AuditRecord = { ts: new Date(now).toISOString(), id, ...(this.deep(rest) as Omit<AuditInput, "bodies" | "id" | "bodyRule">) };
    if (record.request?.params !== undefined) record.request.params = record.request.params.slice(0, PARAMS_MAX);

    let blob: string | undefined;
    if (bodies && this.wantsBody(rec.effect, bodyRule)) {
      const clean = this.deep(bodies) as { sent?: unknown; received?: unknown };
      const text = JSON.stringify(clean);
      if (text !== undefined && text.length > INLINE_BODY_MAX) {
        record.body_ref = `blobs/${id}.json`;
        blob = this.redactor.redact(text);
      } else if (text !== undefined) {
        record.body = clean;
      }
    }

    const line = this.redactor.redact(JSON.stringify(record));
    const file = join(this.p.audit, `${localDate(now, this.config().timezone)}.jsonl`);
    // writes (default): a record of a change (write, trade, admin) is on disk before the call answers; reads are synced
    // at most once a second. always: every record; batch: none at once.
    const mode = this.config().audit.fsync;
    const syncNow = mode === "always" || (mode === "writes" && rec.effect !== "read");
    const job = this.tail.then(async () => {
      if (!this.dirsReady) { await mkdir(this.p.auditBlobs, { recursive: true }); this.dirsReady = true; }
      if (blob !== undefined) await put(join(this.p.auditBlobs, `${id}.json`), blob, "w", syncNow);   // the blob is written before its line
      if (!syncNow) {
        await this.append(file, `${line}\n`, false);
        this.dirty.add(file);
        this.armTimer();
      } else {
        await this.append(file, `${line}\n`, true);
      }
    });
    this.tail = job.catch(() => undefined);
    await job;
    return id;
  }

  private armTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, BATCH_SYNC_MS);
    this.timer.unref?.();
  }

  /** Fsyncs every day file appended to since the last flush (batch mode), in order after the pending writes. */
  private flush(): Promise<void> {
    const job = this.tail.then(async () => {
      const files = [...this.dirty];
      this.dirty.clear();
      for (const f of files) {
        try { const h = await open(f, "r+"); try { await h.sync(); } finally { await h.close(); } } catch (e) {
          if ((e as { code?: unknown }).code === "ENOENT") continue;   // pruned: nothing to sync
          this.dirty.add(f);   // tried again at the next flush
          this.onError(`syncing ${f} failed: ${(e as Error).message}`);
        }
      }
      if (this.dirty.size > 0) this.armTimer();
    });
    this.tail = job.catch(() => undefined);
    return job;
  }

  /** Waits for the pending writes and fsyncs any batch still waiting. Called at shutdown. */
  async close(): Promise<void> {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    await this.flush();
  }

  /**
   * Cuts a damaged end off today's day file: trailing zero bytes (a crash can leave the file extended with zeros) and a
   * trailing run of lines that do not parse (a torn last line). The cut bytes are kept in a `.corrupt-<time>` copy, and
   * the file is truncated after its last good line. Returns undefined when nothing was cut.
   */
  repairTail(): Promise<{ file: string; cut: number; corrupt: string } | undefined> {
    const job = this.tail.then(async () => {
      const file = join(this.p.audit, `${localDate(this.clock.now(), this.config().timezone)}.jsonl`);
      let buf: Buffer;
      try { buf = await readFile(file); } catch { return undefined; }
      let end = buf.length;
      while (end > 0 && buf[end - 1] === 0) end--;
      const parses = (a: number, b: number): boolean => {
        try { return isRecord(JSON.parse(buf.subarray(a, b).toString("utf8"))); } catch { return false; }
      };
      // Walk back over the lines: an empty line is not damage, a line that does not parse is cut, a good line ends the walk.
      let keep = end;
      let pos = end;
      while (pos > 0) {
        const lineEnd = buf[pos - 1] === 10 ? pos - 1 : pos;
        const start = lineEnd === 0 ? 0 : buf.lastIndexOf(10, lineEnd - 1) + 1;
        if (start < lineEnd) {
          if (parses(start, lineEnd)) break;
          keep = start;
        }
        pos = start;
      }
      const needNewline = keep > 0 && buf[keep - 1] !== 10;   // a good last line that only lacks its newline
      const cut = buf.length - keep;
      if (cut === 0 && !needNewline) return undefined;
      const corrupt = cut > 0 ? await keepCut(file, buf.subarray(keep), this.clock.now()) : undefined;
      const h = await open(file, "r+");
      try {
        if (cut > 0) await h.truncate(keep);
        if (needNewline) await h.write("\n", keep);
        await h.sync();
      } finally { await h.close(); }
      this.ended.add(file);
      return corrupt === undefined ? undefined : { file, cut, corrupt };
    });
    this.tail = job.catch(() => undefined);
    return job;
  }

  /**
   * Adds records an attached PC uploaded (design 6.5). Each gets a namespaced id `n<node hash>_<PC id>` (the PC's id
   * kept as pc_id), so a PC can never shadow or overwrite a record of the hub or of another PC; it is stamped `origin`
   * (the PC's name) and `session.node`, its fields are checked and capped, it is redacted with this daemon's secrets,
   * and it is filed into the day file of its own time. A time more than 5 minutes in the future is filed at now (the
   * PC's time kept as pc_ts); one older than audit.retention_days is refused. Idempotent: a record whose namespaced id
   * is already in its day file or the days on either side (a timezone change between two tries) is skipped, so an
   * upload repeated after a crash mid-way adds nothing twice. Blobs are never overwritten.
   */
  async importRecords(records: readonly unknown[], node: { id: string; name: string }): Promise<ImportResult> {
    const tz = this.config().timezone;
    const now = this.clock.now();
    const days = this.config().audit.retention_days;
    const oldest = days > 0 ? now - days * DAY_MS : -Infinity;
    const prefix = `n${createHash("sha256").update(node.id).digest("hex").slice(0, 10)}_`;
    const wanted: Array<{ id: string; day: string; line: string; blob?: string }> = [];
    let invalid = 0;
    for (const r of records) {
      const record = this.imported(r, node, prefix, now, oldest);
      if (record === undefined) { invalid++; continue; }
      const id = record.id;
      let blob: string | undefined;
      const text = record.body === undefined ? undefined : JSON.stringify(record.body);
      if (text !== undefined && text.length > INLINE_BODY_MAX) {
        delete record.body;
        record.body_ref = `blobs/${id}.json`;
        blob = this.redactor.redact(text);
      }
      wanted.push({ id, day: localDate(Date.parse(record.ts), tz), line: this.redactor.redact(JSON.stringify(record)), ...(blob !== undefined ? { blob } : {}) });
    }
    const job = this.tail.then(async () => {
      await mkdir(this.p.auditBlobs, { recursive: true });
      const known = new Map<string, Set<string>>();   // day -> ids on file
      const idsOf = async (day: string): Promise<Set<string>> => {
        let ids = known.get(day);
        if (ids) return ids;
        ids = new Set();
        known.set(day, ids);
        for await (const line of linesOf(join(this.p.audit, `${day}.jsonl`))) {
          const lead = LEADING_ID.exec(line)?.[1];
          if (lead !== undefined) { ids.add(lead); continue; }
          try { const id = (JSON.parse(line) as { id?: unknown }).id; if (typeof id === "string") ids.add(id); } catch { /* a damaged line */ }
        }
        return ids;
      };
      const shift = (day: string, by: number): string => new Date(Date.parse(`${day}T12:00:00Z`) + by * DAY_MS).toISOString().slice(0, 10);
      let added = 0;
      let skipped = 0;
      const lines = new Map<string, string[]>();   // day -> new lines
      for (const w of wanted) {
        let seen = false;
        for (const day of [w.day, shift(w.day, -1), shift(w.day, 1)]) if ((await idsOf(day)).has(w.id)) seen = true;
        if (seen) { skipped++; continue; }
        if (w.blob !== undefined) {
          // "wx": nothing is ever overwritten. One already there is this record's own, from a try that stopped before its line.
          try { await put(join(this.p.auditBlobs, `${w.id}.json`), w.blob, "wx", true); }
          catch (e) { if ((e as { code?: unknown }).code !== "EEXIST") throw e; }
        }
        (await idsOf(w.day)).add(w.id);
        const list = lines.get(w.day) ?? [];
        list.push(w.line);
        lines.set(w.day, list);
        added++;
      }
      for (const [day, list] of lines) await this.append(join(this.p.audit, `${day}.jsonl`), `${list.join("\n")}\n`, true);
      return { added, skipped, invalid };
    });
    this.tail = job.catch(() => undefined);
    return job;
  }

  /** One uploaded entry as the record filed here (not yet redacted as a line), or undefined when it is malformed or too old. */
  private imported(r: unknown, node: { id: string; name: string }, prefix: string, now: number, oldest: number): AuditRecord | undefined {
    if (!isRecord(r) || typeof r.id !== "string" || !SAFE_PC_ID.test(r.id) || typeof r.ts !== "string") return undefined;
    const at = Date.parse(r.ts);
    if (!Number.isFinite(at) || at < oldest) return undefined;
    if (typeof r.effect !== "string" || !EFFECTS.has(r.effect)) return undefined;
    const s = r.session;
    if (!isRecord(s) || typeof s.client !== "string" || typeof s.id !== "string" || typeof s.route !== "string") return undefined;
    const fields: Record<string, unknown> = {};
    for (const [k, cap] of Object.entries(IMPORT_STRINGS)) {
      const v = r[k];
      if (v === undefined) continue;
      if (typeof v !== "string") return undefined;
      fields[k] = v.slice(0, cap);
    }
    for (const k of IMPORT_OBJECTS) {
      const v = r[k];
      if (v === undefined) continue;
      if (!isRecord(v)) return undefined;
      fields[k] = v;
    }
    if (r.body !== undefined) fields.body = r.body;
    const future = at > now + FUTURE_SLACK_MS;
    const session = {
      client: s.client.slice(0, SESSION_CAPS.client), id: s.id.slice(0, SESSION_CAPS.id), route: s.route.slice(0, SESSION_CAPS.route), node: node.id,
    };
    return {
      ts: new Date(future ? now : at).toISOString(), id: `${prefix}${r.id}`,
      ...(this.deep({ session, effect: r.effect, ...fields }) as Omit<AuditRecord, "ts" | "id">),
      origin: this.redactor.redact(node.name), pc_id: r.id, ...(future ? { pc_ts: new Date(at).toISOString() } : {}),
    };
  }

  /**
   * This daemon's records from `since` (epoch ms) on, oldest first, with large bodies (body_ref blobs) loaded inline,
   * for the upload to the hub after a standalone period. Every day file from the day before `since` on is read, so a
   * period across local midnight, or a timezone change since, misses nothing.
   */
  async recordsSince(since: number): Promise<AuditRecord[]> {
    const first = localDate(since - DAY_MS, this.config().timezone);
    const out: AuditRecord[] = [];
    for (const name of (await this.dayFiles()).reverse()) {
      if (name.slice(0, 10) < first) continue;
      for await (const line of linesOf(join(this.p.audit, name))) {
        let rec: AuditRecord;
        try { rec = JSON.parse(line) as AuditRecord; } catch { continue; }
        const at = Date.parse(rec.ts);
        if (!(at >= since)) continue;
        if (rec.body_ref !== undefined) {
          const ref = rec.body_ref;
          delete rec.body_ref;
          try {
            rec.body = JSON.parse(this.redactor.redact(await readFile(join(this.p.auditBlobs, `${rec.id}.json`), "utf8"))) as AuditRecord["body"];
          } catch { rec.body = { received: `The stored body (${ref}) could not be read (removed or damaged).` }; }
        }
        out.push(rec);
      }
    }
    return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  }

  private async dayFiles(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.p.audit);
    } catch {
      return [];
    }
    return names.filter((n) => DAY_FILE.test(n)).sort().reverse();
  }

  async query(q: AuditQuery): Promise<AuditRecord[]> {
    const limit = q.limit ?? 50;
    const text = q.text?.toLowerCase();
    const out: AuditRecord[] = [];
    // Two days of room for time zones: a file is named by its local day.
    const from = q.since !== undefined && Number.isFinite(Date.parse(q.since)) ? new Date(Date.parse(q.since) - 2 * DAY_MS).toISOString().slice(0, 10) : undefined;
    // Parsing is most of the cost: a line without the connector's or the effect's own field text is not parsed.
    const needs = [...(q.connector ? [`"connector":${JSON.stringify(q.connector)}`] : []), ...(q.effect ? [`"effect":${JSON.stringify(q.effect)}`] : []), ...(q.tool ? [`"tool":${JSON.stringify(q.tool)}`] : [])];
    for (const name of await this.dayFiles()) {
      if (out.length >= limit || (from !== undefined && name.slice(0, 10) < from)) break;
      // A day file is in write order, and records a PC uploaded come later than their time: newest first by ts.
      const day: AuditRecord[] = [];
      for await (const line of linesOf(join(this.p.audit, name))) {
        // Nearly every line of a busy day is outside the hours asked for: its time is read without parsing it.
        const ts = line.startsWith(TS_FIRST) ? line.slice(TS_FIRST.length, line.indexOf('"', TS_FIRST.length)) : undefined;
        if (ts !== undefined && ((q.since && ts < q.since) || (q.until && ts > q.until))) continue;
        if (needs.some((n) => !line.includes(n))) continue;
        if (text && !line.toLowerCase().includes(text)) continue;
        let rec: AuditRecord;
        try {
          rec = JSON.parse(line) as AuditRecord;
        } catch {
          continue;
        }
        if (q.connector && rec.connector !== q.connector) continue;
        if (q.effect && rec.effect !== q.effect) continue;
        if (q.tool && rec.tool !== q.tool) continue;
        if (q.since && rec.ts < q.since) continue;
        if (q.until && rec.ts > q.until) continue;
        if (text && q.seen !== undefined && !JSON.stringify(q.seen(rec)).toLowerCase().includes(text)) continue;
        if (q.keep !== undefined && !q.keep(rec)) continue;
        day.push(rec);
      }
      // Stable: records of the same instant keep their newest-written-first order.
      day.reverse().sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
      // One by one: a day of 130,000 records handed to push in one call is more arguments than the stack holds.
      for (let i = 0; i < day.length && out.length < limit; i++) out.push(day[i]!);
    }
    return out;
  }

  /** One record by id with its large body (body_ref blob) loaded, redacted again with the current secrets. */
  async get(id: string): Promise<AuditRecord | undefined> {
    if (!/^[A-Za-z0-9_]+$/.test(id)) return undefined;
    const needle = `"id":"${id}"`;
    for (const name of await this.dayFiles()) {
      for await (const line of linesOf(join(this.p.audit, name))) {
        if (!line.includes(needle)) continue;
        let rec: AuditRecord;
        try { rec = JSON.parse(line) as AuditRecord; } catch { continue; }
        if (rec.id !== id) continue;
        if (rec.body_ref === `blobs/${id}.json`) {
          try {
            const blob = this.redactor.redact(await readFile(join(this.p.auditBlobs, `${id}.json`), "utf8"));
            rec.body = JSON.parse(blob) as AuditRecord["body"];
          } catch { rec.body = { received: "The stored body could not be read (removed or damaged)." }; }
        }
        return rec;
      }
    }
    return undefined;
  }

  async prune(): Promise<number> {
    const days = this.config().audit.retention_days;
    if (days <= 0) return 0;
    const cutoff = localDate(this.clock.now() - days * DAY_MS, this.config().timezone);
    let removed = 0;
    for (const name of await this.dayFiles()) {
      if (name.slice(0, 10) >= cutoff) continue;
      const file = join(this.p.audit, name);
      try {
        for await (const line of linesOf(file)) {
          const ref = /"body_ref":"blobs\/([^"\/\\]+)\.json"/.exec(line)?.[1];
          if (ref) await unlink(join(this.p.auditBlobs, `${ref}.json`)).catch(() => undefined);
        }
        await unlink(file);
        removed++;
      } catch {
        // A file that cannot be removed now is retried on the next prune.
      }
    }
    return removed;
  }
}
