// A hub's renderers (W4; design 3 6.3, design 4 section 7): a page that needs a browser is rendered on an attached PC
// through a `browser.read` job. The PC reads it with its own browsers (its user's browser through the extension, else
// its dedicated window) on its own network and sends the page or file back; the hub converts, judges, caches and audits
// it. The PC's browser has that person's sign-ins, so the PC renderer has the last word as the extension has on a PC.
//
// The order of a read on the hub (hubRenderers): the PC that recorded the page's sign-in domain, the attached session's
// own PC, the hub's own browser, then for any other session the PC a person used last (one with its own browser first).
// Each PC appears once. A PC that cannot render (no browser, or none online) is a failed `pc` step, not a silent gap.
import { hasScreen, onThisComputer } from "../core/screen.js";
import type { BrowserReadAnswer } from "../attach/web-jobs.js";
import { BRAND } from "../brand.js";
import { adminPageRefusal, requestBlockedOrigins } from "../core/admin-origin.js";
import type { Core } from "../core/index.js";
import { SonbalError, type SessionInfo } from "../core/types.js";
import { BROWSER_READ_TIMEOUT_MAX_MS, OWN_BROWSER_CAPABILITY, PC_FILE_MAX_BYTES, PC_JOB_GRACE_MS } from "../node-link.js";
import type { NodeRecord } from "../server/nodes.js";
import type { FoundBrowser } from "./browser/find.js";
import { isPcSideAddress } from "./pc-address.js";
import { CERT_TEXT, DIALOGS_MAX, NOTE_MAX_CHARS, NOTES_MAX, asStages, asWarningPassed, type CertKind, type PageDialog, type Renderer, type RenderRequest, type RenderResult } from "./render-types.js";

export const NO_PC_ONLINE = "no attached PC is online to render this page";
export const PC_NO_BROWSER = "your PC has no browser to render with (install Chrome or Edge, or the extension)";
/** What to do when no PC could take the read. */
export const NO_PC_ADVICE = `start ${BRAND.product} on a PC attached to this hub (with Chrome or Edge, or the ${BRAND.product} extension in its browser), then read again`;
/**
 * A hub's own local or private address (localhost, a private IP, a name without a dot, .local, ...) asked for by a session
 * that is not an attached PC's: a PC would read its own network under that address, a different machine.
 */
export const HUB_SIDE_ADDRESS = "this address is on the hub's own network (localhost, a private IP or a local name); it is not rendered on an attached PC, which would read its own network instead";
export const PC_BROWSER_ADVICE = `install Chrome or Edge on your PC, or the ${BRAND.product} extension in its browser (\`${BRAND.cli} browser extension install\` on that PC), then read again`;

const BROWSER_READ = "browser.read";
/** The PC's earlier renderers that failed, in the step: at most this many characters. */
const TRIED_CHARS = 300;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The decoded size of a base64 text (its padding left out). */
export function base64Bytes(s: string): number {
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}

/** The PC's `browser.read` answer as a RenderResult; a SonbalError when it is malformed or larger than allowed. */
function asRenderResult(v: unknown, maxBytes: number): { res: RenderResult; via: string; tried: { via: string; detail: string }[] } {
  const bad = (what: string): SonbalError => new SonbalError("upstream_error", `the PC sent a malformed read result (${what})`);
  if (!isObj(v)) throw bad("not an object");
  const a = v as Partial<Record<keyof BrowserReadAnswer, unknown>>;
  if (typeof a.via !== "string") throw bad("via");
  if (typeof a.final_url !== "string") throw bad("final_url");
  if (a.challenge !== "none" && a.challenge !== "waited" && a.challenge !== "unresolved") throw bad("challenge");
  const status = typeof a.status === "number" && Number.isInteger(a.status) && a.status >= 0 ? a.status : 0;
  const res: RenderResult = { final_url: a.final_url, status, challenge: a.challenge, kind: "html" };
  if (typeof a.title === "string") res.title = a.title;
  if (a.kind === "html") {
    if (typeof a.html !== "string") throw bad("html");
    res.html = a.html;
    if (Array.isArray(a.frames)) {
      const frames = a.frames.filter((x): x is { url: string; html: string } => isObj(x) && typeof x.url === "string" && typeof x.html === "string");
      if (frames.length > 0) res.frames = frames.map((x) => ({ url: x.url, html: x.html }));
    }
    const size = Buffer.byteLength(res.html) + (res.frames ?? []).reduce((n, f) => n + Buffer.byteLength(f.html), 0);
    if (size > maxBytes) throw new SonbalError("bad_request", `the page the PC read (with its frames) is larger than the limit (${maxBytes} bytes)`);
    if (typeof a.meaningfulImages === "number" && Number.isInteger(a.meaningfulImages) && a.meaningfulImages >= 0) res.meaningfulImages = a.meaningfulImages;
  } else if (a.kind === "file") {
    const f = a.file;
    if (!isObj(f) || typeof f.name !== "string" || typeof f.mime !== "string" || typeof f.base64 !== "string") throw bad("file");
    // Sized before it is decoded: the PC refuses a larger file itself, so this is the hub's own line, not the first one.
    if (base64Bytes(f.base64) > Math.min(maxBytes, PC_FILE_MAX_BYTES)) {
      throw new SonbalError("bad_request", `the file the PC got is larger than the limit (${Math.min(maxBytes, PC_FILE_MAX_BYTES)} bytes)`);
    }
    if (!BASE64.test(f.base64)) throw bad("file.base64");
    res.kind = "file";
    res.file = { name: f.name, mime: f.mime, bytes: new Uint8Array(Buffer.from(f.base64, "base64")) };
  } else throw bad("kind");
  if (typeof a.popups === "number" && Number.isInteger(a.popups) && a.popups > 0) res.popups = a.popups;
  if (Array.isArray(a.dialogs)) {
    const dialogs = a.dialogs.filter((x): x is PageDialog => isObj(x) && (x.type === "alert" || x.type === "confirm" || x.type === "prompt") && typeof x.message === "string");
    if (dialogs.length > 0) res.dialogs = dialogs.slice(0, DIALOGS_MAX).map((x) => ({ type: x.type, message: x.message }));
  }
  if (Array.isArray(a.notes)) {
    const notes = a.notes.filter((x): x is string => typeof x === "string").slice(0, NOTES_MAX).map((x) => x.slice(0, NOTE_MAX_CHARS));
    if (notes.length > 0) res.notes = notes;
  }
  if (a.refused === true && a.challenge === "unresolved") res.refused = true;
  if (Array.isArray(a.blocked)) {
    const blocked = a.blocked.filter((x): x is string => typeof x === "string");
    if (blocked.length > 0) res.blocked = blocked;
  }
  if (typeof a.certificate === "string" && Object.hasOwn(CERT_TEXT, a.certificate)) res.certificate = a.certificate as CertKind;
  const passed = asWarningPassed(a.warningPassed);
  if (passed) res.warningPassed = passed;
  const stages = asStages(a.stages);
  if (stages) res.stages = stages;
  const tried = Array.isArray(a.tried)
    ? a.tried.filter((x): x is { via: string; detail: string } => isObj(x) && typeof x.via === "string" && typeof x.detail === "string")
    : [];
  return { res, via: a.via, tried };
}

/** Rejects when `signal` aborts (as an AbortError), else settles as `p` does. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  const aborted = (): Error => Object.assign(new Error("the read was cancelled"), { name: "AbortError" });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** Renders on one attached PC through a `browser.read` job. */
export class PcRenderer implements Renderer {
  readonly id = "pc";
  readonly authoritative = true;
  readonly announcesRead = false;
  readonly label: string;

  constructor(private readonly core: Core, readonly node: NodeRecord) {
    this.label = `your PC (${node.name})`;
  }

  /** The PC's own browser (its extension) has its person's sign-ins: every site may be one they are signed in to. */
  get ownBrowser(): boolean {
    return this.node.capabilities.includes(OWN_BROWSER_CAPABILITY);
  }

  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    const jobs = this.core.nodeJobs;
    if (!jobs) throw new SonbalError("unreachable", NO_PC_ONLINE);
    const timeoutMs = Math.max(1, Math.min(Math.floor(req.timeout_ms), BROWSER_READ_TIMEOUT_MAX_MS));
    const maxBytes = Math.max(1, Math.min(req.max_bytes, PC_FILE_MAX_BYTES));
    const wait = req.wait
      ? { until: req.wait.until, ...(req.wait.extra_ms !== undefined ? { extra_ms: Math.min(req.wait.extra_ms, BROWSER_READ_TIMEOUT_MAX_MS) } : {}) }
      : undefined;
    // The deadline goes as the time left now, not as an epoch: the PC's clock is not this one's. The PC adds it to its own.
    const args = {
      url: req.url, ...(wait ? { wait } : {}), timeout_ms: timeoutMs, max_bytes: maxBytes, deny_private: req.denyPrivate,
      // A signed-in site for the hub: the PC's own browser may pass its warnings (warning_pass on the PC).
      ...(req.signedIn ? { login: true } : {}),
      ...(req.deadline !== undefined ? { deadline_in_ms: Math.max(1, Math.floor(req.deadline - Date.now())) } : {}),
    };
    // The job's deadline is its navigation limit plus a grace (design 3 6.8); a stop of the read (its budget) comes first.
    const answer = await untilAborted(jobs.send(this.node.id, BROWSER_READ, args, timeoutMs + PC_JOB_GRACE_MS), signal);
    const { res, via, tried } = asRenderResult(answer, maxBytes);
    // The hub's admin page (its public address included) is refused as the extension refuses it: the PC's own browser
    // may hold the admin sign-in, and the PC does not know the hub's addresses. Frames on it are dropped.
    const admin = adminPageRefusal(requestBlockedOrigins(this.core), res.final_url, "the web reader");
    if (admin) {
      this.core.log.warn(`pc renderer: a read on ${this.node.name} that went to the admin page (${admin.origin}) was refused`);
      throw new SonbalError("blocked_by_policy",
        `${admin.origin} is the hub's ${BRAND.product} admin page; the page being read went there on ${this.node.name} and the read was stopped (the request may have reached it).`,
        { setting: "admin_page", next_steps: admin.next_steps });
    }
    if (res.frames) {
      const frames = res.frames.filter((f) => adminPageRefusal(requestBlockedOrigins(this.core), f.url, "the web reader") === undefined);
      if (frames.length > 0) res.frames = frames; else delete res.frames;
    }
    const before = tried.length > 0 ? ` (after ${tried.map((t) => `${t.via}: ${t.detail}`).join("; ")})` : "";
    res.on = `on ${this.node.name} with ${via === "extension" ? "extension" : "dedicated window"}${before.length > TRIED_CHARS ? `${before.slice(0, TRIED_CHARS - 4)}...)` : before}`;
    return res;
  }
}

/** A PC that cannot take the read: the reader records its failure as the `pc` step and sends no job. */
export class PcUnavailable implements Renderer {
  readonly id = "pc";
  /** Nothing is read, so nothing is announced. */
  readonly announcesRead = true;
  constructor(readonly label: string, readonly error: SonbalError) {}
  async render(): Promise<RenderResult> {
    throw this.error;
  }
}

/** The connected PC `id` when it can take a `browser.read` job now (connected, advertising it, heard from within 45 s). */
function usablePc(core: Core, id: string): NodeRecord | undefined {
  const n = core.nodeJobs?.pick(BROWSER_READ, id);
  return n?.id === id ? n : undefined;
}

/** Whether a host (as hostOf gives it: IPv6 without brackets) is a local or private address. */
function localHost(host: string): boolean {
  try { return isPcSideAddress(new URL(`http://${host.includes(":") ? `[${host}]` : host}/`)); } catch { return false; }
}

/** The hub's own renderers: LocalRenderer stays only when the hub has a browser (the :browser image, or web.browser.path). */
export function hubOwnRenderers(renderers: Renderer[], browser: FoundBrowser | undefined): Renderer[] {
  return browser ? renderers : renderers.filter((r) => r.id !== "local");
}

/** The renderers of one read on a hub, in order (see the top of this file). `host`: the page's host. */
export function hubRenderers(core: Core, session: SessionInfo, host: string): Renderer[] {
  const attached = session.route === "attached";
  // This machine's browsers: the user's own where a person may have one (its sign-ins are not lent to another PC's
  // session), then the dedicated one when there is one.
  const own = core.renderers.filter((r) => r.id !== "extension" || (!attached && (hasScreen() || core.extension.paired())));
  // Another session's local or private address is the hub's own: only the hub's own browser renders it.
  if (!attached && localHost(host)) {
    return [...own, new PcUnavailable("your PC", new SonbalError("blocked_by_policy", HUB_SIDE_ADDRESS))];
  }
  const out: Renderer[] = [];
  const pcs = new Set<string>();
  const addPc = (n: NodeRecord): void => {
    if (pcs.has(n.id)) return;
    pcs.add(n.id);
    out.push(new PcRenderer(core, n));
  };
  // A client on this machine reads with the browser in front of it first, as on a PC that is no hub.
  const ownFirst = onThisComputer(session.route) && (hasScreen() || core.extension.paired());
  if (ownFirst) out.push(...own);
  // 1. The PC whose browser recorded a sign-in to this site.
  const where = core.loginHosts.whereOf(host);
  if (where?.startsWith("node:")) {
    const n = usablePc(core, where.slice("node:".length));
    if (n) addPc(n);
  }
  // 2. An attached session's own PC; one that cannot render says why (a refusal, no job sent).
  if (attached) {
    const n = session.node === undefined ? undefined : usablePc(core, session.node);
    if (n) addPc(n);
    else {
      const rec = session.node === undefined ? undefined : core.nodeJobs?.node(session.node);
      const noBrowser = rec !== undefined && !rec.capabilities.includes(BROWSER_READ);
      out.push(new PcUnavailable(rec ? `your PC (${rec.name})` : "your PC", noBrowser
        ? new SonbalError("unreachable", PC_NO_BROWSER, { next_steps: [PC_BROWSER_ADVICE] })
        : new SonbalError("unreachable", NO_PC_ONLINE, { next_steps: [NO_PC_ADVICE] })));
    }
  }
  // 3. This machine's own browsers.
  if (!ownFirst) out.push(...own);
  // 4. Any other session: the PC a person used last, one whose own browser has all the sign-ins first.
  if (!attached) {
    const n = core.nodeJobs?.pick(BROWSER_READ, undefined, { favor: OWN_BROWSER_CAPABILITY });
    if (n) addPc(n);
    else if (pcs.size === 0 && !own.some((r) => r.id === "extension")) out.push(new PcUnavailable("your PC", new SonbalError("unreachable", NO_PC_ONLINE, { next_steps: [NO_PC_ADVICE] })));
  }
  return out;
}
