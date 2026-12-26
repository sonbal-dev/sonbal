// Format dispatch. Conversions run in a worker thread so a time limit can stop synchronous parsing.
// Up to MAX_WORKERS warm workers per worker file serve conversions, the rest wait in a FIFO queue: the
// worker bundle is several MB and loading it for every page would cost more than most conversions, and
// two let a short page through while a big document converts. A conversion that waits longer than
// QUEUE_MS for a worker fails as busy (its bytes are let go). A worker is terminated and replaced on
// timeout, crash or out-of-memory, and exits by itself after 5 minutes idle. Its old-space heap is capped so
// a hostile document cannot eat the daemon's memory budget.
import { fitImage, shrinkPng, type Fitted } from "../image-fit.js";
import { Worker } from "node:worker_threads";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { timed } from "../../core/phases.js";
import { SonbalError, type Cause } from "../../core/types.js";
import type { WebFormat } from "../sniff.js";
import type { HtmlFrame, HtmlSelect } from "./html-types.js";

/**
 * What an HTML conversion found about the page, computed next to the conversion (in the worker) so the caller never
 * parses the page a second time: the inputs of needsRender and of a site rule's min_text check.
 */
export interface PageSignals {
  /** Visible text length of the whole page. */
  visibleChars: number;
  /** <img>s that are content (width and height attributes over 100 px, or an alt), inlined frames included. */
  meaningfulImages: number;
  /** The start of the visible text (enough for the placeholder check in needsRender). */
  textHead: string;
  /** Visible text length of the part converted (the rule's main element, the article, or the page). */
  contentChars: number;
  /** Visible text length outside the header, menus and footer (HtmlResult.bodyChars). */
  bodyChars?: number;
  /** The first MEMBERS_ONLY_MAX_CHARS characters of that text (the members-only notice is looked for here). */
  bodyHead?: string;
  /** What the page's scripts are still to fill in (HtmlResult.toFill). */
  toFill?: string;
  /** A main selector was given and matched nothing. */
  mainMissed: boolean;
  botCheck: boolean;
  login: boolean;
  /** A short page that is the site's "page not found" page although it came with status 200. */
  notFound: boolean;
  /** The address of a <meta refresh> with a delay of at most 5 s (absolute, http(s)). */
  refresh?: string;
}
export interface Converted {
  markdown: string; title?: string; notes: string[]; pages?: number;
  /** What to do instead, when the text was read but is of no use (a PDF whose text is all garbled). */
  next_steps?: string[];
  /** HTML only: the absolute image addresses in the converted part, in order. */
  images?: string[];
  /** HTML only. */
  page?: PageSignals;
  /** XLSX with ConvertOptions.sheet: that sheet in full (markdown is then empty). */
  sheet?: XlsxSheet;
}
/** One worksheet as a grid of display strings (dates YYYY-MM-DD, numbers as written). */
export interface XlsxSheet { name: string; names: string[]; rows: string[][] }
export interface ConvertOptions {
  baseUrl: string; mode: "article" | "full"; select?: HtmlSelect; contentType: string;
  /** HTML only: the child frames the user's own browser read, put in place of their iframes (they go to the worker with the options). */
  frames?: HtmlFrame[];
  /** HTML only: it is a browser snapshot whose hidden-element marks are honoured (HtmlOptions.hiddenMarks). */
  hiddenMarks?: boolean;
  /** HTML only, with hiddenMarks: a form's steps not shown now are left out (HtmlOptions.asShown). */
  asShown?: boolean;
  /**
   * XLSX only: read the first sheet whose name contains this text (spaces ignored) in full, as rows (Converted.sheet),
   * instead of Markdown. For connector code that needs every row; it runs in the worker like any conversion.
   */
  sheet?: string;
}
export interface ConvertLimits {
  htmlMs?: number;
  documentMs?: number;
  /** Worker script to run; the default is convert-worker.mjs next to the bundle. Tests point it elsewhere. */
  workerFile?: string;
  /** Convert in this thread, without a time limit (tests). Running from source does this implicitly. */
  inThread?: boolean;
  /** How long a conversion may wait for a free worker (default QUEUE_MS). */
  queueMs?: number;
}

/** next_steps of a conversion that ran out of time. */
export const CONVERT_TIMEOUT_ADVICE = 'Try again later; if it runs out of time again, call with save_original: "name" to keep the file as is (or mode: "full" for a page).';
/** next_steps of a conversion that found every worker busy for too long. */
export const CONVERT_BUSY_ADVICE = "Try again in a minute: other documents were being converted (two at a time).";

const HTML_MS = 20_000;
/** More time for each megabyte past the second: a page of 10 MB is long, not stuck. */
const HTML_MS_PER_MB = 3_000;
export const htmlTime = (bytes: number): number => HTML_MS + Math.max(0, Math.ceil(bytes / 1e6) - 2) * HTML_MS_PER_MB;
const DOCUMENT_MS = 60_000;
const IDLE_MS = 300_000;
const QUEUE_MS = 60_000;
const MAX_WORKERS = 2;
const MAX_HEAP_MB = 1024;

type Reply = { ok: true; result: Converted } | { ok: false; error: { cause: Cause; message: string } };
interface Job {
  format: WebFormat; bytes: Uint8Array; options: ConvertOptions; ms: number; queueMs: number;
  /** An image to shrink (image-fit.ts) instead of a document to convert: its MIME type. The result is then a Fitted. */
  fit?: string;
  /** With fit: a PNG drawn at this part of its size (shrinkPng), as a JPEG of this quality when `jpeg` is given. */
  by?: number; jpeg?: number;
  resolve(c: Converted): void; reject(e: unknown): void;
  /** The queue deadline, while the job waits. */
  wait?: ReturnType<typeof setTimeout>;
}

/** The workers of one worker file and the conversions waiting for them. */
class WorkerPool {
  private slots: WorkerSlot[];
  private queue: Job[] = [];
  constructor(file: string) { this.slots = Array.from({ length: MAX_WORKERS }, () => new WorkerSlot(file)); }

  run(job: Omit<Job, "resolve" | "reject" | "wait">): Promise<Converted> {
    return new Promise((resolve, reject) => {
      const j: Job = { ...job, resolve, reject };
      j.wait = setTimeout(() => {
        const at = this.queue.indexOf(j);
        if (at < 0) return;
        this.queue.splice(at, 1);   // the job and its bytes are let go
        reject(new SonbalError("upstream_error", "the converter is busy with other documents; try again", { next_steps: [CONVERT_BUSY_ADVICE] }));
      }, job.queueMs);
      j.wait.unref();
      this.queue.push(j);
      this.pump();
    });
  }

  private pump(): void {
    for (;;) {
      // A free slot with a warm worker first, so an idle worker can time out and leave.
      const slot = this.slots.find((s) => !s.busy && s.warm) ?? this.slots.find((s) => !s.busy);
      if (!slot) return;
      const job = this.queue.shift();
      if (!job) return;
      clearTimeout(job.wait);
      slot.busy = true;
      slot.exec(job).then(job.resolve, job.reject).finally(() => { slot.busy = false; this.pump(); });
    }
  }
}

class WorkerSlot {
  private worker?: Worker;
  private idle?: ReturnType<typeof setTimeout>;
  busy = false;
  constructor(private file: string) {}

  get warm(): boolean { return this.worker !== undefined; }

  private discard(): void {
    const w = this.worker;
    this.worker = undefined;
    if (w) void w.terminate();
  }

  exec(job: Job): Promise<Converted> {
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      const worker = this.worker ??= this.spawn();
      let done = false;
      const settle = (kill: boolean, fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (kill) { if (this.worker === worker) this.discard(); else void worker.terminate(); }
        else {
          this.idle = setTimeout(() => this.discard(), IDLE_MS);
          this.idle.unref();
        }
        fn();
      };
      const onMessage = (m: Reply) => settle(false, () => (m.ok ? resolve(m.result) : reject(new SonbalError(m.error.cause, m.error.message))));
      const onError = (e: Error & { code?: string }) => settle(true, () => reject(new SonbalError("upstream_error",
        e.code === "ERR_WORKER_OUT_OF_MEMORY" ? `the ${job.format} document needed more than ${MAX_HEAP_MB} MB to convert` : `the ${job.format} converter failed: ${e.message}`)));
      const onExit = (code: number) => settle(true, () => reject(new SonbalError("upstream_error", `the ${job.format} converter stopped unexpectedly (exit ${code})`)));
      const timer = setTimeout(
        () => settle(true, () => reject(new SonbalError("upstream_error", `converting the ${job.format} took longer than ${job.ms / 1000} s`, { next_steps: [CONVERT_TIMEOUT_ADVICE] }))),
        job.ms,
      );
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      // The caller keeps its bytes; a copy of its own is transferred. Not bytes.slice(): on a Node Buffer that is a view
      // of the same memory, which for a small Buffer is Node's shared pool and cannot be transferred.
      const copy = new Uint8Array(job.bytes);
      worker.postMessage({ format: job.format, bytes: copy, options: job.options, ...(job.fit ? { fit: job.fit } : {}), ...(job.by !== undefined ? { by: job.by } : {}), ...(job.jpeg !== undefined ? { jpeg: job.jpeg } : {}) }, [copy.buffer]);
    });
  }

  private spawn(): Worker {
    const w = new Worker(this.file, { resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB } });
    w.unref(); // an idle worker never keeps the daemon alive
    // Permanent handlers, registered before any job's: an error while idle is never an unhandled 'error' event (which
    // would crash the daemon), and a worker that died while idle leaves the slot at once, so the next job spawns anew.
    const forget = (): void => {
      if (this.worker !== w) return;
      this.worker = undefined;
      clearTimeout(this.idle);
      void w.terminate();
    };
    w.on("error", forget);
    w.on("exit", forget);
    return w;
  }
}

const pools = new Map<string, WorkerPool>();
let warned = false;

/** The bundled worker next to this bundle, or undefined when running from source (index.ts itself). */
function bundledWorker(): { file: string } | { source: true } {
  if (import.meta.url.endsWith(".ts")) return { source: true };
  const file = fileURLToPath(new URL("./convert-worker.mjs", import.meta.url));
  if (existsSync(file)) return { file };
  if (!warned) { warned = true; process.stderr.write(`sonbal: the converter worker file is missing (${file}); document conversion is disabled until it is reinstalled\n`); }
  throw new SonbalError("upstream_error", `the converter worker file is missing (${file}); reinstall`);
}

/**
 * fitImage (image-fit.ts) in a converter worker: decoding and re-encoding a large photo takes the thread for a second or
 * more (a 4000x3000 JPEG about 1.5 s), which would hold up every other call of the daemon. From source (tests) it runs in
 * this thread.
 */
export async function fitImageInWorker(bytes: Uint8Array, mime: string, limits: ConvertLimits = {}, shot?: { by: number; jpeg?: number }): Promise<Fitted> {
  let file = limits.workerFile;
  if (!file && !limits.inThread) {
    const found = bundledWorker();
    if ("file" in found) file = found.file;
  }
  if (!file) return shot !== undefined ? shrinkPng(bytes, shot.by, shot.jpeg) : fitImage(bytes, mime);
  let pool = pools.get(file);
  if (!pool) pools.set(file, (pool = new WorkerPool(file)));
  return await pool.run({ format: "image", bytes, options: {} as ConvertOptions, fit: mime, ...(shot ?? {}), ms: limits.documentMs ?? DOCUMENT_MS, queueMs: limits.queueMs ?? QUEUE_MS }) as unknown as Fitted;
}

/** Turns a page or document into Markdown; the time, any wait for a free worker included, is the call's `convert` phase. */
export function convert(format: WebFormat, bytes: Uint8Array, o: ConvertOptions, limits: ConvertLimits = {}): Promise<Converted> {
  return timed("convert", () => converted(format, bytes, o, limits));
}

async function converted(format: WebFormat, bytes: Uint8Array, o: ConvertOptions, limits: ConvertLimits): Promise<Converted> {
  // HWP 5 needs the core (its converter is an optional module, run in a sandboxed process): read_url converts it with
  // convert/hwp5.ts, never through the worker.
  if (format === "hwp") throw new SonbalError("bad_request", "HWP 5 files are converted by read_url's HWP converter module, not by the document worker");
  const ms = format === "html" ? (limits.htmlMs ?? htmlTime(bytes.length)) : (limits.documentMs ?? DOCUMENT_MS);
  let file = limits.workerFile;
  if (!file && !limits.inThread) {
    const found = bundledWorker();
    if ("file" in found) file = found.file;
  }
  if (!file) {
    // From source, or inThread: no time limit. Loaded on first use, so the daemon thread never loads the converter
    // libraries (DOM, PDF, DOCX) while the worker does the converting.
    const { runConverter } = await import("./run.js");
    return runConverter(format, bytes, o);
  }
  let pool = pools.get(file);
  if (!pool) pools.set(file, (pool = new WorkerPool(file)));
  return pool.run({ format, bytes, options: o, ms, queueMs: limits.queueMs ?? QUEUE_MS });
}
