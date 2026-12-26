// The web jobs a hub hands this PC (W4): `browser.read` renders an address with this PC's own browsers (the user's
// browser through its extension, then the dedicated window), `browser.open` shows an address for a sign-in, and
// `web.fetch` fetches an address from this PC's network. The answers are JSON for the hub: files and bodies travel as
// base64. A refusal is a SonbalError, whose message, cause and listed extra (JobFailure) the job client sends back; no
// cookie, key or file content is put in it.
import { PC_FILE_MAX_BYTES, BROWSER_READ_TIMEOUT_MAX_MS, PC_JOB_GRACE_MS } from "../node-link.js";
import type { Core } from "../core/index.js";
import { SonbalError } from "../core/types.js";
import { DedicatedWindow } from "../web/browser/window.js";
import { blockFailure, BlockRests, SELF_NETWORK } from "../web/block-rest.js";
import { fetchRaw, WEB_TIMEOUT_MS } from "../web/fetch.js";
import { convertForHub } from "../web/pc-convert.js";
import { SAME_SITE_BUSY } from "../web/extension/wire.js";
import { extensionReserve, parseAddress, refuseAdminPage, SITE_REFUSED, warningPassFor } from "../web/read.js";
import { NAME_NOT_RESOLVED } from "../web/read/base.js";
import type { CertKind, PageDialog, Renderer, RenderRequest, RenderResult, StageTiming, WarningPassed } from "../web/render-types.js";
import { localFileTarget, openLocalFile, ownBrowserRoute, shownAddress, type BrowserOpenHub, type LocalOpenDeps } from "../mcp/tools/browser-open.js";
import type { JobHandler } from "./handlers.js";
import { isRecord } from "../core/util.js";

const MB = 1024 * 1024;
/** The answer of a `browser.read` job. */
export interface BrowserReadAnswer {
  /** The PC renderer that gave the page: `extension` or `local`. */
  via: string; final_url: string; status: number; title?: string;
  challenge: "none" | "waited" | "unresolved"; kind: "html" | "file";
  html?: string; frames?: { url: string; html: string }[];
  /** Content images of the page and its frames (see RenderResult.meaningfulImages); absent from an older PC. */
  meaningfulImages?: number;
  /** Windows the page opened (closed with the read); see RenderResult.popups. */
  popups?: number;
  dialogs?: PageDialog[];
  /** What the renderer noticed (frames that did not answer); see RenderResult.notes. */
  notes?: string[];
  /** The page is a static refusal; see RenderResult.refused. */
  refused?: boolean;
  blocked?: string[];
  /** The read passed a certificate warning of this kind. */
  certificate?: CertKind;
  /** The user's own browser on the PC passed Chrome's warning; see RenderResult.warningPassed. */
  warningPassed?: WarningPassed;
  /** How long each stage of the read took on this PC (see RenderResult.stages); absent from an older PC. */
  stages?: StageTiming[];
  file?: { name: string; mime: string; base64: string };
  /** The renderers that failed before `via`, with why. */
  tried?: { via: string; detail: string }[];
}

/** The answer of a `web.fetch` job. */
export interface WebFetchAnswer {
  final_url: string; status: number; content_type_header: string; filename?: string;
  redirects: string[]; retry_in_s?: number;
  /** The seconds of the site's own Retry-After header, when it sent one (the hub's block rest follows it). */
  retry_after_s?: number;
  /** The site said how long to wait (Retry-After or a rate-limit reset header): its 429 starts no block rest. */
  site_wait?: boolean;
  body_base64: string;
}

/** What a web.fetch leaves of the hub's job grace for the answer to travel back. */
const JOB_MARGIN_MS = 2_000;

/**
 * Refuses a job to a host that blocked this PC's network (its own rest, web/block-rest.ts): nothing is requested or
 * rendered. The failure carries the reason and the time left (extra.block_rest, retry_in_s), so the hub keeps the
 * same rest for this PC's network and fails its read as it would its own.
 */
function refuseResting(core: Core, u: URL): void {
  const rest = BlockRests.of(core).active(SELF_NETWORK, u.hostname.replace(/^\[(.*)\]$/, "$1"));
  if (!rest) return;
  const b = blockFailure(rest, core.config.get().timezone);
  throw new SonbalError("rate_limited", b.message, { retry_in_s: b.retry_in_s, next_steps: b.next_steps, block_rest: { why: rest.why, host: rest.host } });
}

export interface WebJobDeps {
  /** What `browser.open` asks of the extension hub (a stub in tests); the core's by default. */
  hub?: BrowserOpenHub;
  /** The dedicated window (a stub in tests); the core's by default. */
  window?: Pick<DedicatedWindow, "open">;
  /** How `browser.open` of a local file starts the user's browser, and finds it (stubs in tests). */
  launchFile?: LocalOpenDeps["launchFile"];
  findBrowser?: LocalOpenDeps["findBrowser"];
  /** What `browser.open` may take in all (tests shorten it); it must end before the hub's own deadline for the job. */
  openBudgetMs?: number;
}

/** The hub gives `browser.open` 15 s; the PC stops at 13 s so that nothing opens after the hub has given up. */
export const BROWSER_OPEN_BUDGET_MS = 13_000;

const bad = (message: string): SonbalError => new SonbalError("bad_request", message);
const sizeOf = (r: RenderResult): number =>
  Buffer.byteLength(r.html ?? "") + (r.frames ?? []).reduce((n, f) => n + Buffer.byteLength(f.html), 0);

function argsOf(raw: unknown, kind: string): Record<string, unknown> {
  if (!isRecord(raw)) throw bad(`${kind}: the arguments must be an object.`);
  return raw;
}

function limit(v: unknown, field: string, kind: string, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) throw bad(`${kind}: ${field} must be a whole number from 1 to ${max}.`);
  return v;
}

function waitOf(v: unknown): RenderRequest["wait"] {
  if (v === undefined) return undefined;
  if (!isRecord(v) || (v.until !== "load" && v.until !== "domcontentloaded" && v.until !== "networkidle")) throw bad("browser.read: wait.until must be load, domcontentloaded or networkidle.");
  if (v.extra_ms !== undefined && (typeof v.extra_ms !== "number" || !Number.isFinite(v.extra_ms) || v.extra_ms < 0 || v.extra_ms > BROWSER_READ_TIMEOUT_MAX_MS)) {
    throw bad("browser.read: wait.extra_ms must be a number of milliseconds up to 60000.");
  }
  return { until: v.until, ...(v.extra_ms !== undefined ? { extra_ms: v.extra_ms } : {}) };
}

/** The address of a job, checked as a read checks it (http(s), no credentials, not this PC's admin page). */
function addressOf(core: Core, raw: unknown, kind: string): URL {
  if (typeof raw !== "string" || raw === "") throw bad(`${kind}: url must be a non-empty string.`);
  const u = parseAddress(raw);
  refuseAdminPage(core, u.href, []);
  return u;
}

export function createWebJobHandlers(core: Core, deps: WebJobDeps = {}): { "browser.read": JobHandler; "browser.open": JobHandler; "web.fetch": JobHandler; "web.convert": JobHandler } {
  return {
    async "browser.read"(raw) {
      const a = argsOf(raw, "browser.read");
      const u = addressOf(core, a.url, "browser.read");
      refuseResting(core, u);
      const timeoutMs = limit(a.timeout_ms, "timeout_ms", "browser.read", BROWSER_READ_TIMEOUT_MAX_MS);
      const maxBytes = limit(a.max_bytes, "max_bytes", "browser.read", PC_FILE_MAX_BYTES);
      const wait = waitOf(a.wait);
      const cfg = core.config.get();
      // The stricter of the hub's policy and this PC's own.
      const denyPrivate = a.deny_private === true || cfg.network.private_addresses === "deny";
      const use = cfg.web.browser.use;
      const renderers: Renderer[] = core.renderers.filter((r) => (use === "extension" ? r.id === "extension" : use === "dedicated" ? r.id !== "extension" : true));
      // The hub sends the time left for the browser step (deadline_in_ms), never its own epoch: this PC's clock may differ.
      const left = typeof a.deadline_in_ms === "number" && Number.isFinite(a.deadline_in_ms) && a.deadline_in_ms > 0 ? a.deadline_in_ms : undefined;
      const req: RenderRequest = {
        url: u.href, timeout_ms: timeoutMs, max_bytes: maxBytes, denyPrivate, ...(wait ? { wait } : {}),
        ...(left !== undefined ? { deadline: Date.now() + left } : {}),
      };
      // The hub waits timeout_ms plus a grace for the answer; a renderer that outlasts it is stopped.
      const signal = AbortSignal.timeout(timeoutMs + PC_JOB_GRACE_MS - 2_000);
      const tried: { via: string; detail: string }[] = [];
      let busy = 0;
      // The same rule as read.ts: this PC's own browser passes a warning for a signed-in site (the hub says so, or this
      // PC recorded the host), or when no dedicated window of this PC could read next.
      const signedIn = a.login === true || core.loginHosts.has(u.hostname.toLowerCase());
      for (const [at, r] of renderers.entries()) {
        let res: RenderResult;
        try {
          // The extension leaves the renderer after it its minimum, as on the hub (extensionReserve).
          const base = r.id === "extension" ? { ...req, warningPass: warningPassFor(signedIn, renderers.slice(at + 1)) } : req;
          const own = base.deadline === undefined ? base : { ...base, deadline: base.deadline - extensionReserve(r.id === "extension", at < renderers.length - 1) };
          res = await r.render(own, signal);
        } catch (e) {
          const se = e instanceof SonbalError ? e : new SonbalError("unreachable", e instanceof Error ? e.message : String(e));
          // A final failure (Safe Browsing's warning) ends the job as it is, also when it came as the time ran out (as read.ts).
          if (se.extra.final) throw se;
          if (signal.aborted) throw new SonbalError("unreachable", `${r.label} did not finish within ${Math.round(timeoutMs / 1000)} s`);
          // A browser that kept the read waiting in the same-site line until its time ran short skipped it: the next one goes on.
          if (se.extra.skip && se.extra.extension === "busy") busy++;
          tried.push({ via: r.id, detail: se.message });
          // The next browser of this PC asks the same name server.
          if (NAME_NOT_RESOLVED.test(se.message)) break;
          continue;
        }
        // An error page or an unresolved check of a renderer that is not the user's own browser makes way for the next.
        const failedPage = res.kind === "html" && res.status >= 400 ? `the site answered ${res.status} in ${r.label}`
          : res.challenge === "unresolved" ? (res.refused ? `${r.label}: ${SITE_REFUSED}` : `${r.label} could not pass the site's bot check`) : undefined;
        if (failedPage !== undefined && !r.authoritative) { tried.push({ via: r.id, detail: failedPage }); continue; }
        if (res.kind === "file" ? res.file === undefined : res.html === undefined) { tried.push({ via: r.id, detail: "the renderer gave neither a page nor a file" }); continue; }
        if (res.kind === "file") {
          if (res.file!.bytes.byteLength > PC_FILE_MAX_BYTES) throw bad(`the file is larger than ${PC_FILE_MAX_BYTES / MB} MB, which a PC does not send to the hub`);
          if (res.file!.bytes.byteLength > maxBytes) throw bad(`the file is larger than the ${Math.floor(maxBytes / MB)} MB asked for`);
        } else if (sizeOf(res) > maxBytes) {
          throw bad(`the page (with its frames) is larger than the ${Math.floor(maxBytes / MB)} MB asked for`);
        }
        const answer: BrowserReadAnswer = {
          via: r.id, final_url: res.final_url, status: res.status, challenge: res.challenge, kind: res.kind,
          ...(res.title !== undefined ? { title: res.title } : {}),
          ...(res.html !== undefined ? { html: res.html } : {}),
          ...(res.frames?.length ? { frames: res.frames } : {}),
          ...(res.meaningfulImages !== undefined ? { meaningfulImages: res.meaningfulImages } : {}),
          ...(res.popups ? { popups: res.popups } : {}),
          ...(res.dialogs?.length ? { dialogs: res.dialogs } : {}),
          ...(res.notes?.length ? { notes: res.notes } : {}),
          ...(res.refused ? { refused: true } : {}),
          ...(res.blocked?.length ? { blocked: res.blocked } : {}),
          ...(res.certificate ? { certificate: res.certificate } : {}),
          ...(res.warningPassed ? { warningPassed: res.warningPassed } : {}),
          ...(res.stages?.length ? { stages: res.stages } : {}),
          ...(res.file ? { file: { name: res.file.name, mime: res.file.mime, base64: Buffer.from(res.file.bytes).toString("base64") } } : {}),
          ...(tried.length > 0 ? { tried } : {}),
        };
        return answer;
      }
      // Every renderer here only waited in the same-site line: the hub is told it is a skip, as for its own browser.
      if (tried.length > 0 && busy === tried.length) throw new SonbalError("unreachable", SAME_SITE_BUSY, { skip: true, extension: "busy" });
      throw new SonbalError("unreachable", renderers.length === 0
        ? "this PC has no browser reader to read with"
        : `no browser on this PC could read the address: ${tried.map((t) => `${t.via}: ${t.detail}`).join("; ")}`);
    },

    async "browser.open"(raw) {
      const a = argsOf(raw, "browser.open");
      // A file on this PC (design 2026-12-20-show-pdf): checked and opened here, where the file is.
      const file = typeof a.url === "string" ? localFileTarget(a.url) : undefined;
      if (file) {
        openLocalFile(core, file, {
          ...(deps.hub ? { hub: deps.hub } : {}),
          ...(deps.launchFile ? { launchFile: deps.launchFile } : {}),
          ...(deps.findBrowser ? { findBrowser: deps.findBrowser } : {}),
        });
        return { opened: "file" };
      }
      const u = shownAddress(a.url);
      refuseAdminPage(core, u.href, []);
      const budget = deps.openBudgetMs ?? BROWSER_OPEN_BUDGET_MS;
      const started = Date.now();
      const signal = AbortSignal.timeout(budget);
      const outOfTime = (): SonbalError => new SonbalError("unreachable", `the browser did not open the address within ${Math.max(1, Math.round(budget / 1000))} s (its extension is not connected); nothing was opened`);
      // A connection that never comes is waited for only as long as the budget (ownBrowserRoute stops on the signal; the
      // race covers a stub or a wait that ignores it), and what comes after the budget is dropped, never opened.
      const over = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(outOfTime()), { once: true }));
      over.catch(() => undefined);
      const route = await Promise.race([ownBrowserRoute(core, deps.hub ?? core.extension, u, { signal }), over]);
      if (signal.aborted) throw outOfTime();
      if (route.to === "fail") throw new SonbalError(route.cause, route.error, { next_steps: route.next_steps });
      if (route.to === "own") {
        try {
          const left = budget - (Date.now() - started);
          if (left < 500) throw outOfTime();
          await (deps.hub ?? core.extension).request(route.conn, "open", { url: u.href }, { timeoutMs: Math.min(15_000, left) });
        } catch (e) {
          if (e instanceof SonbalError) throw new SonbalError(e.cause, `the browser did not open the address: ${e.message}`, e.extra);
          throw e;
        }
        return { opened: "extension" };
      }
      await (deps.window ?? DedicatedWindow.shared(core)).open(u.href);
      return { opened: "dedicated" };
    },

    "web.convert": convertForHub,

    async "web.fetch"(raw) {
      const a = argsOf(raw, "web.fetch");
      const u = addressOf(core, a.url, "web.fetch");
      const maxBytes = limit(a.max_bytes, "max_bytes", "web.fetch", PC_FILE_MAX_BYTES);
      refuseResting(core, u);
      // The PC sends the request, so it waits its turn on its own same-site line (fetchRaw). The line wait plus the
      // request (at most WEB_TIMEOUT_MS) fit in the hub's job deadline; past it the hub stopped waiting, and nothing
      // still queued here goes out.
      const signal = AbortSignal.timeout(WEB_TIMEOUT_MS + PC_JOB_GRACE_MS - JOB_MARGIN_MS);
      // Every redirect is checked like the address, before it is followed: never this PC's admin page.
      const r = await fetchRaw(core, u.href, {
        maxBytes, denyPrivate: a.deny_private === true, hop: (next) => { refuseAdminPage(core, next, []); refuseResting(core, new URL(next)); },
        deadline: core.clock.now() + PC_JOB_GRACE_MS - JOB_MARGIN_MS, signal,
      });
      const answer: WebFetchAnswer = {
        final_url: r.finalUrl, status: r.status, content_type_header: r.contentTypeHeader,
        ...(r.filename !== undefined ? { filename: r.filename } : {}),
        redirects: r.redirects, ...(r.retryInS !== undefined ? { retry_in_s: r.retryInS } : {}),
        ...(r.retryAfterS !== undefined ? { retry_after_s: r.retryAfterS } : {}),
        ...(r.siteWait ? { site_wait: true } : {}),
        body_base64: Buffer.from(r.bytes).toString("base64"),
      };
      return answer;
    },
  };
}
