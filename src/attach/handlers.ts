// What this PC does for the jobs its hub hands it (design 6.5, "PC jobs"). Each handler gets its side effects as
// injected dependencies, so tests (and the e2e) can record them instead of opening a browser or a notification.
// A handler resolves with the job's answer data, or throws an Error whose message is sent back as the refusal.
// `read_file` is defence in depth against a hub that misbehaves: the PC reads only a path its own relay sent to the hub
// in a connector_add call within the last 60 s (ReadGrants), and never a file under its Sonbal home (vault, state).
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { BRAND } from "../brand.js";
import { READ_FILE_MAX_BYTES } from "../node-link.js";
import type { Notice } from "../core/notices.js";
import type { OriginalSaveResult, SaveResult, TextSaveResult } from "../core/save.js";
import { readUserFile, UserFileError } from "../core/user-file.js";

export { READ_FILE_MAX_BYTES };
const NOTICE_MAX_CHARS = 2000;

/** How long after this PC's relay sent a connector_add(path) the hub may have that path read. */
export const READ_GRANT_MS = 60_000;

const pathKey = (p: string): string => { const r = resolve(p); return process.platform === "win32" ? r.toLowerCase() : r; };
const realOrResolved = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };

/** The paths the hub may have this PC read: those its relay sent in a connector_add tool call, for 60 s each. */
export class ReadGrants {
  private readonly paths = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = READ_GRANT_MS) {}
  /** A path this PC's relay sent to the hub in a connector_add call. */
  grant(path: string): void {
    const now = this.now();
    for (const [k, at] of this.paths) if (now - at > this.ttlMs) this.paths.delete(k);
    this.paths.set(pathKey(path), now);
  }
  allowed(path: string): boolean {
    const at = this.paths.get(pathKey(path));
    return at !== undefined && this.now() - at <= this.ttlMs;
  }
}

/** True when `path` (links followed) is `home` or inside it. */
export function underHome(path: string, home: string): boolean {
  const norm = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const f = norm(realOrResolved(path)), h = norm(realOrResolved(home));
  return f === h || f.startsWith(h.endsWith(sep) ? h : `${h}${sep}`);
}

/** The path of a relayed tools/call that makes the hub read a file on this PC (connector_add, directly or through use). */
export function readPathOf(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined;
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (params.name === "connector_add") return typeof args.path === "string" ? args.path : undefined;
  if (params.name === "use" && args.tool === "connector_add" && isRecord(args.args)) return typeof args.args.path === "string" ? args.args.path : undefined;
  return undefined;
}

export type JobHandler = (args: unknown) => Promise<unknown>;
/** The jobs of a PC: the four basic kinds (always) and the web kinds of createWebJobHandlers (registered when attached). */
export type JobHandlers = Partial<Record<"notify" | "save_file" | "open_url" | "read_file" | "browser.read" | "browser.open" | "browser.control" | "browser.site_fetch" | "site.request" | "web.fetch" | "mcp.call", JobHandler>>;

export interface JobHandlerDeps {
  /** The hub's origin (see hubUrl): `open_url` opens only addresses on it, or on `publicOrigin`. */
  hubOrigin: string;
  /** The hub's public address (server.public_url) as its greeting told it, when it has one. */
  publicOrigin?: () => string | undefined;
  /** Notices.add: records the notice and fires the OS notification. */
  notices: { add(n: Omit<Notice, "id" | "ts">): Promise<Notice> };
  /** Opens an address in the default browser; true when it started. */
  openUrl(url: string): Promise<boolean>;
  /** Writes the data to a file under this PC's own save settings (core `saveAnswer`, route local; .md takes a text answer). */
  save(data: unknown, name: string): SaveResult | TextSaveResult;
  /** Writes a received file's bytes as they are under this PC's own save settings (core `saveOriginal`, route local). */
  saveOriginal(bytes: Uint8Array, name: string): OriginalSaveResult;
  /** The paths `read_file` may read (sent by this PC's relay in connector_add calls). */
  readGrants: ReadGrants;
  /** This PC's Sonbal home: `read_file` never reads under it. */
  home: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function argsOf(v: unknown, kind: string): Record<string, unknown> {
  if (!isRecord(v)) throw new Error(`${kind}: the arguments must be an object.`);
  return v;
}

function text(v: unknown, field: string, kind: string, required = true): string | undefined {
  if (v === undefined && !required) return undefined;
  if (typeof v !== "string" || (required && v === "")) throw new Error(`${kind}: ${field} must be ${required ? "a non-empty " : ""}string.`);
  return v;
}

export function createJobHandlers(deps: JobHandlerDeps): Required<Pick<JobHandlers, "notify" | "save_file" | "open_url" | "read_file">> {
  return {
    async notify(raw) {
      const a = argsOf(raw, "notify");
      const title = text(a.title, "title", "notify")!;
      const body = text(a.body, "body", "notify", false) ?? "";
      const url = text(a.url, "url", "notify", false);
      // The OS notifier shows text only and cannot open an address on click, so the address goes in the text.
      const message = [body === "" ? title : `${title}: ${body}`, ...(url ? [url] : [])].join("\n").slice(0, NOTICE_MAX_CHARS);
      await deps.notices.add({ kind: "hub_notify", message });
      return { shown: true };
    },

    async save_file(raw) {
      const a = argsOf(raw, "save_file");
      const stem = text(a.name, "name", "save_file")!;
      const ext = text(a.ext, "ext", "save_file", false);
      const body = text(a.text, "text", "save_file")!;
      const wanted = ext === undefined || ext === "" ? "" : `.${ext.replace(/^\./, "")}`;
      const name = wanted !== "" && !stem.toLowerCase().endsWith(wanted.toLowerCase()) ? `${stem}${wanted}` : stem;
      if (a.encoding !== undefined) {
        // A received file (read_url save_original): its bytes, written as they are.
        if (a.encoding !== "base64") throw new Error(`save_file: unknown encoding ${JSON.stringify(a.encoding)} (only base64).`);
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body)) throw new Error("save_file: text is not base64.");
        return deps.saveOriginal(new Uint8Array(Buffer.from(body, "base64")), name);
      }
      let data: unknown;
      try { data = JSON.parse(body); } catch { throw new Error("save_file: text is not JSON."); }
      return deps.save(data, name);
    },

    async open_url(raw) {
      const a = argsOf(raw, "open_url");
      const given = text(a.url, "url", "open_url")!;
      let url: URL;
      try { url = new URL(given); } catch { throw new Error("open_url: not a valid address."); }
      const pub = deps.publicOrigin?.();
      if ((url.protocol !== "https:" && url.protocol !== "http:") || (url.origin !== deps.hubOrigin && url.origin !== pub)) {
        throw new Error(`open_url: only addresses on the hub (${[deps.hubOrigin, ...(pub !== undefined && pub !== deps.hubOrigin ? [pub] : [])].join(" or ")}) are opened; ${url.origin} is not.`);
      }
      url.username = url.password = "";   // no credentials in the address that is opened
      if (!(await deps.openUrl(url.href))) throw new Error("open_url: the browser did not start.");
      return { opened: true };
    },

    async read_file(raw) {
      const a = argsOf(raw, "read_file");
      const path = text(a.path, "path", "read_file")!;
      if (underHome(path, deps.home)) throw new Error(`read_file: ${path} is in this PC's ${BRAND.product} home folder, which is never read for the hub.`);
      if (!deps.readGrants.allowed(path)) {
        throw new Error(`read_file: ${path} was not named in a connector_add call from this PC in the last ${READ_GRANT_MS / 1000} s; only such a path is read for the hub.`);
      }
      const asked = typeof a.max_bytes === "number" && Number.isFinite(a.max_bytes) && a.max_bytes > 0 ? Math.floor(a.max_bytes) : READ_FILE_MAX_BYTES;
      try {
        return { text: readUserFile(path, "read_file", Math.min(asked, READ_FILE_MAX_BYTES)) };
      } catch (e) {
        if (e instanceof UserFileError) throw new Error(e.message);
        throw e;
      }
    },
  };
}
