// sonbal.fetchFile's daemon side (B2 Task 21, F7, P28): a file fetched as the tab's own page would fetch it, one code
// path for both backends. Network.loadNetworkResource on the tab's main frame (its target id) through
// ControlSession.command (the page-route rules and the guards apply), the body read with IO.read to eof, the stream
// closed, and the bytes saved into the file folder under the save rules (never replacing a file), at most web.max_bytes.
//
// The cookies follow the frame's site rules (F7): the site's own are sent (includeCredentials cannot turn them off, so
// there is no "without cookies" option); another site's SameSite=Lax cookies are not. The extension's worker
// fetch(credentials: "include") is not used: it could send cookies the page itself would not, and the two backends would
// answer differently (a recorded deviation from design 7.2's text, P28).
import type { Core } from "../../core/index.js";
import { dispositionFilename } from "../../core/http.js";
import { safeFileName, saveFile } from "../../core/save.js";
import { SonbalError } from "../../core/types.js";
import { registrableDomain } from "../login-hosts.js";
import { CdpError } from "./cdp.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

/** What a failed fetch of another site's file adds: its Lax cookies were not sent. */
export const CROSS_SITE_ADVICE = "a file on another site is fetched without that site's Lax cookies; open it with sonbal.goto in a tab of that site, or download it there (browser download)";
/** The browser's words for a scheme loadNetworkResource does not fetch (a file: address among them). */
const UNSUPPORTED = /Unsupported URL scheme/i;
/** One IO.read asks for at most this much. */
const READ_CHUNK = 512 * 1024;
/** A command of the fetch without a deadline of its own waits this long at most. */
const COMMAND_MS = 30_000;
const NO_MIME = "application/octet-stream";

export interface FetchedFile { path: string; name: string; size: number; mime: string }

export interface FetchFileOptions {
  core: Pick<Core, "paths" | "config">;
  /** The running call's signal: it ends every command of the fetch. */
  signal?: AbortSignal;
  /** Epoch ms (the session's clock): every command of the fetch ends by then. */
  deadline?: number;
}

interface Resource { success?: boolean; netError?: number; netErrorName?: string; httpStatusCode?: number; stream?: string; headers?: Record<string, unknown> }

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const mb = (n: number): number => +(n / 1048576).toFixed(2);

function header(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const v = key === undefined ? undefined : headers[key];
  return typeof v === "string" ? v : undefined;
}

function tooLarge(maxBytes: number, bytes?: number): SonbalError {
  return new SonbalError("bad_request", `the file is larger than the limit (${mb(maxBytes)} MB, web.max_bytes); set web.max_bytes to fetch it`, {
    setting: "web.max_bytes", ...(bytes !== undefined ? { body: { bytes } } : {}),
  });
}

const unsupported = (url: string): SonbalError => new SonbalError("bad_request", `the browser does not fetch ${url}: Unsupported URL scheme`, {
  next_steps: ["sonbal.fetchFile takes http and https addresses; a file on this computer goes in browser_run's files, or read_url reads it."],
});

/**
 * Fetches `url` (absolute, or relative to the tab's page) as tab `tab`'s main frame and saves it into the file folder (see
 * the file head). An HTTP error is upstream_error with http_status (for a sign-in answer of another site, with
 * CROSS_SITE_ADVICE), a network error unreachable, a body past `maxBytes` bad_request (nothing is saved).
 */
export async function fetchTabFile(ts: ToolSession, tab: number, url: string, maxBytes: number, o: FetchFileOptions): Promise<FetchedFile> {
  const f = await fetchTabBytes(ts, tab, url, maxBytes, o);
  const saved = saveFile({ name: safeFileName(f.name), paths: o.core.paths, config: o.core.config.get(), route: "local", bytes: f.bytes });
  return { path: saved.saved, name: saved.saved.split(/[\\/]/).pop()!, size: f.bytes.length, mime: f.mime };
}

/** The same fetch, its bytes given back instead of saved. */
export async function fetchTabBytes(ts: ToolSession, tab: number, url: string, maxBytes: number, o: FetchFileOptions): Promise<{ bytes: Buffer; name: string; mime: string }> {
  const s = ts.session;
  const own = s.ownedTabs().find((t) => t.tabId === tab);
  if (own === undefined) throw new SonbalError("tab_not_owned", `tab ${tab} is not held by the browser session "${s.label}"`);
  // The recorded address can lag behind a navigation the run code made itself, so the page's own is asked first.
  const left = (): number => Math.max(1, o.deadline !== undefined ? o.deadline - s.clock.now() : COMMAND_MS);
  const command = (method: string, params: Record<string, unknown>, timeoutMs = COMMAND_MS): Promise<unknown> =>
    untilAborted(s.command(tab, method, params, { timeoutMs: Math.min(timeoutMs, left()) }), o.signal);
  const pageUrl = (await currentUrl(command, o.signal)) ?? s.owned().find((t) => t.tabId === tab)?.url;
  let target: URL;
  try { target = new URL(url, pageUrl); } catch {
    throw new SonbalError("bad_request", `${url} is not an address`, { next_steps: ["Give a full address (https://...), or one relative to the tab's page."] });
  }
  if (target.protocol === "file:") throw unsupported(target.href);
  let frameId = own.targetId;
  if (frameId === undefined || frameId === "") {
    const tree = (await command("Page.getFrameTree", {})) as { frameTree?: { frame?: { id?: unknown } } } | undefined;
    const id = tree?.frameTree?.frame?.id;
    if (typeof id !== "string" || id === "") throw new SonbalError("unreachable", `the main frame of tab ${tab} is not known, so nothing was fetched`);
    frameId = id;
  }

  let r: { resource?: Resource } | undefined;
  try {
    r = (await command("Network.loadNetworkResource", { frameId, url: target.href, options: { disableCache: false, includeCredentials: true } })) as typeof r;
  } catch (e) {
    if (UNSUPPORTED.test(errorText(e))) throw unsupported(target.href);
    if (e instanceof CdpError && e.data?.cause !== undefined) throw new SonbalError(e.data.cause, e.message);
    throw e;
  }
  const res = r?.resource ?? {};
  const stream = typeof res.stream === "string" && res.stream !== "" ? res.stream : undefined;
  const close = (): Promise<void> => (stream === undefined ? Promise.resolve() : s.command(tab, "IO.close", { handle: stream }, { timeoutMs: 5_000 }).then(() => {}, () => {}));

  try {
    const status = typeof res.httpStatusCode === "number" ? res.httpStatusCode : 0;
    if (status >= 400) {
      const cross = pageUrl !== undefined && otherSite(pageUrl, target);
      const signIn = status === 401 || status === 403;
      throw new SonbalError("upstream_error", `${target.href} answered HTTP ${status}${cross && signIn ? `; ${CROSS_SITE_ADVICE}` : ""}`, { http_status: status });
    }
    if (res.success === false || stream === undefined) {
      const why = res.netErrorName ?? (res.netError !== undefined ? `net error ${res.netError}` : "the browser gave no reason");
      throw new SonbalError("unreachable", `the browser could not fetch ${target.href}: ${why}`);
    }
    const declared = Number(header(res.headers, "content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge(maxBytes, declared);

    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const c = (await command("IO.read", { handle: stream, size: READ_CHUNK })) as { data?: unknown; base64Encoded?: unknown; eof?: unknown } | undefined;
      const data = typeof c?.data === "string" ? c.data : "";
      const b = c?.base64Encoded === true ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
      total += b.length;
      if (total > maxBytes) throw tooLarge(maxBytes);
      chunks.push(b);
      if (c?.eof === true) break;
      if (data === "" && c?.eof !== false) break;   // a browser that ends with an empty read and no eof flag
    }
    const bytes = Buffer.concat(chunks);
    const named = dispositionFilename(header(res.headers, "content-disposition") ?? null) ?? lastSegment(target);
    const mime = (header(res.headers, "content-type") ?? "").split(";")[0]!.trim().toLowerCase() || NO_MIME;
    return { bytes, name: named, mime };
  } finally {
    await close();
  }
}

/** The tab's current address from the browser's navigation history; undefined when the browser does not say. */
async function currentUrl(command: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>, signal: AbortSignal | undefined): Promise<string | undefined> {
  try {
    const h = (await command("Page.getNavigationHistory", {}, 5_000)) as { currentIndex?: unknown; entries?: { url?: unknown }[] } | undefined;
    const u = typeof h?.currentIndex === "number" ? h.entries?.[h.currentIndex]?.url : undefined;
    // Only a web address can resolve a relative one or tell the sites apart (not about:blank or an error page).
    return typeof u === "string" && /^https?:/i.test(u) ? u : undefined;
  } catch (e) {
    if (signal?.aborted) throw e;
    return undefined;
  }
}

/** The address's last path segment, decoded (as it is when it is not valid percent-encoding). */
function lastSegment(u: URL): string {
  const seg = u.pathname.split("/").pop() ?? "";
  try { return decodeURIComponent(seg); } catch { return seg; }
}

/** Whether `target` is on another site than the page at `pageUrl` (registrable domain, as SameSite counts sites). */
function otherSite(pageUrl: string, target: URL): boolean {
  try {
    return registrableDomain(new URL(pageUrl).hostname) !== registrableDomain(target.hostname);
  } catch {
    return true;
  }
}
