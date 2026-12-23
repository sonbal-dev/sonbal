// PC side of the job stream (design 6.5, "PC jobs"). The PC keeps GET /node/jobs open (server-sent events): `job`
// events carry work to do, answered with POST /node/jobs/<id>; `mirror` events carry the hub's settings; `ping` events
// show the link is alive. Silence for more than 45 s means the link is dead and the stream is opened again, after a
// pause that grows 1, 2, 4 ... up to 60 s (with jitter; at most 30 s while the PC is standalone) and starts over once a
// connection comes up.
// While the stream is up the PC also posts /node/ping about every 15 s, so the hub sees it even when no job runs.
// Before every connection attempt `check` may refuse the hub (design 6.10: a version this PC cannot work with, or a
// transport key other than the one pinned at pairing): the stream is then reported down with that cause, marked
// refused, and tried again after the usual pause (an update on either side may fix it).
// Timers and the random source are injectable so tests need no waiting.
import { SonbalError } from "../core/types.js";
import { jobFailureExtra, NODE_PREFIX, type JobFailure } from "../node-link.js";
import type { JobHandlers } from "./handlers.js";
import { notAcceptedCause } from "./relay.js";
import { errorText } from "../core/util.js";

export type JobClientState = "up" | "down";

export interface JobTimers {
  /** Runs `fn` once after `ms`; returns the function that cancels it. */
  after(fn: () => void, ms: number): () => void;
  /** Runs `fn` about every `ms`; returns the function that stops it. */
  every(fn: () => void, ms: number): () => void;
}

const realTimers: JobTimers = {
  after(fn, ms) { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
  every(fn, ms) { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t); },
};

export interface JobClientOptions {
  /** The hub's base URL (origin form, see hubUrl). */
  hubBase: string;
  /** The device token, read on every request (it may be replaced while the daemon runs). */
  token: () => string;
  handlers: JobHandlers;
  /** The hub's settings copy (a `mirror` event). Rejections are logged, not fatal. */
  onMirror(data: unknown): Promise<void>;
  /**
   * Called when the stream comes up or goes down (not on every attempt); `cause` says why it went down, `refused` when
   * `check` refused the hub (it may well be reachable).
   */
  onState(state: JobClientState, cause?: string, refused?: boolean): void;
  /** Called each time the stream opens (including after a reconnect), e.g. to refresh what this PC advertises. */
  onConnected?: () => void;
  /** Runs before every connection attempt; a cause refuses the hub for this attempt (no stream is opened). */
  check?: () => Promise<string | undefined>;
  /**
   * The longest pause right now, in seconds, when it should be shorter than the 60 s cap: a standalone PC passes
   * 5 for the first five minutes and STANDALONE_RETRY_S (30) after that (design 6.5). Undefined: the normal cap.
   */
  retryCapS?: () => number | undefined;
  timers?: JobTimers;
  /** 0 <= x < 1, for jitter. */
  random?: () => number;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

export interface JobClient {
  /** Takes no more jobs (the hub sees the PC go and keeps new ones back); those running go on and are answered. stop() ends it. */
  quiesce(): void;
  stop(): void;
  /**
   * Opens the stream again at once (the relay found the hub unreachable while the stream still looked up); the next
   * up or down is reported even if it is the state reported last. Calls while one is under way are ignored.
   */
  reconnect(): void;
  readonly state: JobClientState;
  /** Jobs of the hub running here right now. */
  readonly running: number;
  /** When the hub last sent anything on the stream (epoch ms), or undefined when nothing came yet. */
  readonly lastSignal: number | undefined;
}

/** Pauses before each next attempt, in seconds; the last one repeats. */
export const BACKOFF_SECONDS = [1, 2, 4, 8, 16, 32, 60] as const;
/** The pause is the nominal delay times a factor between 1 - JITTER and 1, so it never passes the 60 s cap. */
export const JITTER = 0.2;
export const SILENT_LIMIT_MS = 45_000;
export const HEARTBEAT_MS = 15_000;
const POST_TIMEOUT_MS = 10_000;
/** Pauses before answering a job again after a transient failure (three more tries, about 5 s in all). */
export const ANSWER_RETRY_MS = [500, 1500, 3000] as const;

/** A handler's error as the answer: a SonbalError also sends its cause and the extra the hub takes (see JobFailure). */
function failure(e: unknown): JobFailure {
  if (!(e instanceof SonbalError)) return { ok: false, error: errorText(e) };
  const extra = jobFailureExtra(e.extra);
  return { ok: false, error: e.message, cause: e.cause, ...(Object.keys(extra).length > 0 ? { extra } : {}) };
}

function causeOf(e: unknown): string {
  const code = (e as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" ? code : errorText(e);
}

export function startJobClient(o: JobClientOptions): JobClient {
  const timers = o.timers ?? realTimers;
  const random = o.random ?? Math.random;
  const doFetch = o.fetch ?? fetch;
  const log = o.log ?? (() => {});
  let stopped = false;
  let quiet = false;
  let state: JobClientState = "down";
  let reported: JobClientState | undefined;
  let attempt = 0;          // failed attempts in a row (0 once a connection came up)
  let generation = 0;       // told apart from callbacks of an earlier connection
  let abort: AbortController | undefined;
  let cancelWatchdog = (): void => {};
  let stopHeartbeat = (): void => {};
  let cancelRetry = (): void => {};
  const stopping = new AbortController();   // ends requests still in flight when stop() is called
  let lastCause: string | undefined;
  /** The cause and the refusal flag of the last report. */
  let lastReported: string | undefined;
  let lastSignal: number | undefined;
  /** A reconnect() is under way until the next state report: further calls (several relays going down) are ignored. */
  let reconnecting = false;
  let lastRefused = false;

  const report = (s: JobClientState, cause?: string, refused = false): void => {
    state = s;
    reconnecting = false;
    // Down again is reported only when a refusal (by `check`) starts, ends or changes its cause: that cause is what the
    // standalone notice and `hub status` show. Plain failures are reported once, whatever their cause.
    if (reported === s && (s === "up" || (!refused && !lastRefused) || cause === lastReported)) return;
    reported = s;
    lastReported = cause;
    lastRefused = refused;
    try { o.onState(s, cause, refused); } catch (e) { log(`job client: onState failed: ${errorText(e)}`); }
  };

  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ authorization: `Bearer ${o.token()}`, ...extra });
  const url = (path: string): string => `${o.hubBase}${path}`;

  const teardown = (): void => {
    cancelWatchdog(); cancelWatchdog = () => {};
    stopHeartbeat(); stopHeartbeat = () => {};
    abort?.abort(); abort = undefined;
  };

  const fail = (gen: number, cause: string, refused = false): void => {
    if (stopped || gen !== generation) return;
    generation++;
    teardown();
    const repeat = reported === "down" && cause === lastCause;
    lastCause = cause;
    report("down", cause, refused);
    const step = BACKOFF_SECONDS[Math.min(attempt, BACKOFF_SECONDS.length - 1)]!;
    const nominal = Math.min(step, o.retryCapS?.() ?? step);
    attempt++;
    const seconds = nominal * (1 - JITTER * random());
    if (!repeat) log(`job client: ${cause}; trying again in ${seconds.toFixed(1)} s (and at growing pauses after that)`);
    cancelRetry = timers.after(connect, Math.round(seconds * 1000));
  };

  const post = async (path: string, body: unknown): Promise<void> => {
    const res = await doFetch(url(path), {
      method: "POST", headers: headers({ "content-type": "application/json" }), body: JSON.stringify(body), redirect: "error",
      signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(POST_TIMEOUT_MS)]),
    });
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  };

  const pause = (ms: number): Promise<void> => new Promise((resolve) => {
    if (stopping.signal.aborted) { resolve(); return; }
    const cancel = timers.after(() => { stopping.signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = (): void => { cancel(); resolve(); };
    stopping.signal.addEventListener("abort", stop, { once: true });
  });

  /**
   * Answers a job, trying again after a network failure, a 5xx (a tunnel's 502 between the PC and the hub) or a 429:
   * the job has run, and a lost answer makes the hub report "the PC did not answer" for work that was done. A 4xx
   * other than 429 is final (404: the hub has already finished the job, so a repeated answer is refused, never doubled).
   */
  const answerJob = async (id: string, answer: unknown): Promise<void> => {
    for (let i = 0; ; i++) {
      try { await post(`${NODE_PREFIX}jobs/${encodeURIComponent(id)}`, answer); return; }
      catch (e) {
        const status = (e as { status?: number }).status;
        const final = status !== undefined && status < 500 && status !== 429;
        if (final || i >= ANSWER_RETRY_MS.length || stopped) throw e;
        log(`job client: answering job ${id} failed: ${errorText(e)}; trying again in ${ANSWER_RETRY_MS[i]! / 1000} s`);
        await pause(ANSWER_RETRY_MS[i]!);
      }
    }
  };

  let running = 0;
  const runJob = async (job: { id: string; kind: string; args: unknown }): Promise<void> => {
    running++;
    try { await doJob(job); } finally { running--; }
  };
  const doJob = async (job: { id: string; kind: string; args: unknown }): Promise<void> => {
    let answer: { ok: true; data: unknown } | JobFailure;
    const handler = Object.hasOwn(o.handlers, job.kind) ? (o.handlers as Record<string, (a: unknown) => Promise<unknown>>)[job.kind] : undefined;
    if (!handler) {
      answer = { ok: false, error: job.kind.startsWith("browser.") ? "not supported by this PC yet" : `this PC does not do jobs of kind ${job.kind}` };
    } else {
      try { answer = { ok: true, data: await handler(job.args) }; } catch (e) { answer = failure(e); }
    }
    try { await answerJob(job.id, answer); }
    catch (e) { log(`job client: answering job ${job.id} failed: ${errorText(e)}`); }
  };

  const onEvent = (event: string, data: string): void => {
    if (event === "ping") return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { log(`job client: unreadable ${event} event ignored`); return; }
    if (event === "job") {
      const j = parsed as { id?: unknown; kind?: unknown; args?: unknown };
      if (typeof j?.id !== "string" || typeof j.kind !== "string") { log("job client: malformed job event ignored"); return; }
      void runJob({ id: j.id, kind: j.kind, args: j.args });
    } else if (event === "mirror") {
      void o.onMirror(parsed).catch((e: unknown) => log(`job client: applying the hub's settings failed: ${errorText(e)}`));
    }
  };

  function connect(): void {
    if (stopped || quiet) return;
    const gen = ++generation;
    const ac = new AbortController();
    abort = ac;
    const armWatchdog = (): void => {
      cancelWatchdog();
      cancelWatchdog = timers.after(() => fail(gen, "no signal from the hub for 45 s"), SILENT_LIMIT_MS);
    };
    armWatchdog();
    void (async () => {
      try {
        if (o.check) {
          let refusal: string | undefined;
          try { refusal = await o.check(); } catch (e) { log(`job client: checking the hub failed: ${errorText(e)}`); }
          if (gen !== generation) return;
          if (refusal !== undefined) return fail(gen, refusal, true);
        }
        const res = await doFetch(url(`${NODE_PREFIX}jobs`), { headers: headers({ accept: "text/event-stream" }), signal: ac.signal, redirect: "error" });
        if (gen !== generation) return;
        const type = res.headers.get("content-type") ?? "";
        if (!res.ok || !res.body || !/^text\/event-stream/i.test(type)) {
          await res.body?.cancel().catch(() => undefined);
          const cause = res.status === 401 || res.status === 403
            ? notAcceptedCause(res.status, o.hubBase)
            : !res.ok ? `the hub answered HTTP ${res.status}` : `the address answered with ${type || "no content type"}, not an event stream (is hub.url the hub?)`;
          return fail(gen, cause);
        }
        let up = false;   // up (and the pauses start over) only once the first event block has arrived, not on a bare 200
        const decoder = new TextDecoder();
        // Linear in the stream size, also for one event of tens of MB (an original sent for saving): the text since the
        // last block end is kept as chunks and joined only once a chunk brings a block end ("\n\n").
        let parts: string[] = [];
        let lastChar = "";
        let heldCr = false;   // a "\r" at the end of a chunk may be the first half of "\r\n"
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (gen !== generation) return;
          lastSignal = Date.now();
          armWatchdog();
          let t = decoder.decode(chunk, { stream: true });
          if (heldCr) { t = `\r${t}`; heldCr = false; }
          if (t.endsWith("\r")) { t = t.slice(0, -1); heldCr = true; }
          t = t.replace(/\r\n/g, "\n");
          if (t === "") continue;
          const ends = t.includes("\n\n") || (lastChar === "\n" && t.startsWith("\n"));
          parts.push(t);
          lastChar = t[t.length - 1]!;
          if (!ends) continue;
          let buf = parts.join("");
          parts = [];
          for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!up) {
              up = true;
              attempt = 0;
              stopHeartbeat = timers.every(() => { void post(`${NODE_PREFIX}ping`, {}).catch(() => {}); }, HEARTBEAT_MS);
              report("up");
              if (gen !== generation) return;   // stop() inside onState
              try { o.onConnected?.(); } catch (e) { log(`job client: onConnected failed: ${errorText(e)}`); }
            }
            let event = "message";
            const data: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) continue;
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            }
            if (data.length > 0) onEvent(event, data.join("\n"));
          }
          if (buf !== "") parts = [buf];
          lastChar = buf === "" ? "" : buf[buf.length - 1]!;
        }
        fail(gen, up ? "the hub closed the stream" : "the hub closed the stream before sending anything");
      } catch (e) {
        fail(gen, causeOf(e));
      }
    })();
  }

  connect();
  return {
    quiesce(): void {
      if (stopped || quiet) return;
      quiet = true;
      generation++;
      cancelRetry();
      teardown();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      generation++;
      stopping.abort();
      cancelRetry();
      teardown();
    },
    reconnect(): void {
      if (stopped || quiet || reconnecting) return;
      reconnecting = true;
      generation++;
      cancelRetry();
      teardown();
      reported = undefined;
      attempt = 0;
      connect();
    },
    get state() { return state; },
    get running() { return running; },
    get lastSignal() { return lastSignal; },
  };
}
