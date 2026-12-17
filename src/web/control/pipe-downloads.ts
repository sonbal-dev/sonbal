// The dedicated window's downloads (B2 Task 14b, design 5 7.5, S8, P25). The daemon's pipe is the one owner of the
// browser's download behaviour for the browser's whole run: at launch it sets `allowAndName` into a temp folder of its own
// with events on, once, on its own root session, and never toggles it. Clients never set it (a read's Playwright is
// answered `{}` by the reader scope, which remembers the folder it asked for; a control client's is `{}` in emulate.ts):
// F3 measured that every browser session that sets it gets every event, and only one folder can be in force.
//
// Each download is given to its owner, by the target its `frameId` names, else by the tab session that reported its
// Page.downloadWillBegin (a frame's download names a frame, not a target; the two events' order is not measured, so the
// browser's waits up to `hintMs` for the tab's):
// - a control tab's (browser control's sink, PipeBackend): a `download` backend event, with the file where it landed
//   (SessionDownloads moves it into Sonbal's file folder);
// - a read's tab (a tab a reader connection opened, or a pop-up of one): its browser-level events are sent to that
//   connection as the browser would have, with the file moved by guid into the folder its Playwright asked for, so the
//   read's download handling is unchanged;
// - anything else (a tab the user opened in a visible window): the file is moved to the user's Downloads folder under its
//   suggested name, numbered " (1)" on a clash as the browser does, never replacing a file (P25). Only in a window the
//   user works in: a headless browser has no user, so such a file stays in the owner's folder.
import { lstat, mkdir, rm, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { BRAND } from "../../brand.js";
import { makePrivateDir } from "../../core/private-dir.js";
import { safeFileName } from "../../core/save.js";
import type { CdpPipe, PipeEvent, TargetClaims } from "../browser/cdp-pipe.js";
import { openChecked, placeOpened } from "./safe-move.js";
import type { BackendEvent } from "./types.js";

/** How long a download whose frameId names no target waits for its tab session's Page.downloadWillBegin. */
export const DOWNLOAD_HINT_MS = 1_000;
/** At most this many tab-session hints are kept for downloads not begun yet. */
const HINTS_MAX = 200;

type DownloadEvent = Extract<BackendEvent, { kind: "download" }>;

/** Browser control's side (PipeBackend): which of its tabs a frame or session is, and its download events. */
export interface ControlDownloads {
  /** The tab of a target or of a tab session (root or child) browser control holds, if it is one. */
  downloadTab(o: { targetId?: string; sessionId?: string }): number | undefined;
  /** Tells the backend's listeners. */
  downloadEvent(e: DownloadEvent): void;
}

/** A read's connection (the reader scope): its own tabs and sessions, the folder it asked for, and its browser level. */
export interface ReaderDownloads {
  /** The connection is still open (a closed one's finished file is removed, nobody would take it). */
  open(): boolean;
  ownsTarget(targetId: string): boolean;
  ownsSession(sessionId: string): boolean;
  /** The behaviour its client asked for (answered `{}`, never sent). */
  behavior(): { behavior: string; downloadPath?: string } | undefined;
  /** Sends a browser-level event to the client, as the browser would have. */
  deliver(method: string, params: Record<string, unknown>): void;
}

export interface PipeDownloadsOptions {
  pipe: CdpPipe;
  claims: TargetClaims;
  /**
   * Where the owner makes its folder for this browser run (`<parent>/<brand>-downloads-XXXXXX`, mkdtemp: new and its own,
   * 0700, this user's, never a link; removed at close). Every download lands there first, named by its guid.
   */
  parent: string;
  /** The folder's mode (default 0700): 2770 when the browser runs as another user of the folder's group (run-as.ts). */
  mode?: number;
  /** The user's Downloads folder (web.browser.downloads_dir, else the system's). */
  userDownloads: () => Promise<string>;
  /** A user's download was saved there (a notice for the user). */
  onUserFile?: (path: string) => void;
  log?: { warn(message: string): void };
  /** Tests: DOWNLOAD_HINT_MS. */
  hintMs?: number;
  /**
   * Whether the browser has a window the user works in (browser_open's). Without one (headless or off-screen reads) only
   * a read or a control tab downloads: a file of neither stays in `dir` (logged), never in the user's Downloads.
   */
  visible?: () => boolean;
}

type Owner = { kind: "control"; tab: number } | { kind: "reader"; r: ReaderDownloads } | { kind: "user" };

interface Rec {
  guid: string;
  url: string;
  name: string;
  frameId?: string;
  owner?: Owner;
  /** Events heard before the owner was known, in order. */
  held: Record<string, unknown>[];
  timer?: NodeJS.Timeout;
  /** The file was taken care of (moved, or handed on): the record ends. */
  ended?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
/** A download guid as Chrome makes them (a UUID): it names the file in the folder, so it is never a path. */
const GUID = /^[A-Za-z0-9_-]{1,64}$/;
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A checked download file (checkedFile): its path and the lstat that checked it (the move opens it and compares). */
interface Checked { path: string; seen: { dev: number; ino: number } }

/**
 * Moves a checked file: opened without following a link and compared with the check (safe-move.ts), then a rename, else
 * (another volume) a copy from the open file that never replaces one, and the source's removal.
 */
async function moveFile(src: Checked, dest: string): Promise<void> {
  const f = await openChecked(src.path, { seen: src.seen, single: true });
  try {
    await placeOpened(f, src.path, dest, "rename");
  } finally {
    await f.fh.close().catch(() => undefined);
  }
  await unlink(src.path).catch(() => undefined);
}

/**
 * Moves a checked file into `dir` as `name`, or `<stem> (1)<ext>`, `<stem> (2)<ext>`... as the browser names a clash, never
 * replacing a file: a hard link (fails on a name that exists), else a copy from the open file that fails on one; then the
 * source's removal. Where it went.
 */
async function moveNumbered(src: Checked, dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const f = await openChecked(src.path, { seen: src.seen, single: true });
  try {
    for (let n = 0; n < 10_000; n++) {
      const dest = join(dir, n === 0 ? name : `${stem} (${n})${ext}`);
      try {
        await placeOpened(f, src.path, dest, "link");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      await unlink(src.path).catch(() => undefined);
      return dest;
    }
  } finally {
    await f.fh.close().catch(() => undefined);
  }
  throw new Error(`no free name for ${name} in ${dir}`);
}

export class PipeDownloads {
  private started: Promise<void> | undefined;
  private control: ControlDownloads | undefined;
  private readonly readers = new Set<ReaderDownloads>();
  private readonly recs = new Map<string, Rec>();
  /** guid → the tab session that reported its Page.downloadWillBegin. */
  private readonly hints = new Map<string, string>();
  private readonly offPipe: () => void;
  private readonly hintMs: number;
  private folder: string | undefined;
  private isClosed = false;
  /** The folder's removal, once close() ran (callers need not wait for it). */
  private closing: Promise<void> = Promise.resolve();
  /** The user's files are moved one after another (toUser never rejects). */
  private userMoves: Promise<void> = Promise.resolve();

  constructor(private readonly o: PipeDownloadsOptions) {
    this.hintMs = o.hintMs ?? DOWNLOAD_HINT_MS;
    this.offPipe = o.pipe.on((m) => this.onPipe(m));
  }

  /** Sets the browser's download behaviour, once for the browser's run (later calls share the first). */
  start(): Promise<void> {
    this.started ??= (async () => {
      // New and its own: mkdtemp, 0o700, then the lstat owner and not-a-link check (a folder that fails it is removed).
      const dir = await makePrivateDir(this.o.parent, `${BRAND.cli}-downloads-`, this.o.mode);
      this.folder = dir;
      if (this.isClosed) { await rm(dir, { recursive: true, force: true }).catch(() => undefined); return; }
      await this.o.pipe.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: true });
    })();
    return this.started;
  }

  /** The owner's folder for this browser run, once start() made it. */
  get dir(): string | undefined { return this.folder; }

  /** Browser control's side, while a backend follows the browser (none: control tabs' downloads are left where they land). */
  setControl(c: ControlDownloads | undefined): void { this.control = c; }
  /** Undoes setControl for `c` only (a newer backend may have taken its place). */
  dropControl(c: ControlDownloads): void { if (this.control === c) this.control = undefined; }

  /** A read's connection; the function returned removes it. */
  addReader(r: ReaderDownloads): () => void {
    this.readers.add(r);
    return () => { this.readers.delete(r); };
  }

  /** Stops following the browser (it ended), and removes the owner's folder with whatever is left in it. */
  close(): Promise<void> {
    if (this.isClosed) return this.closing;
    this.isClosed = true;
    this.offPipe();
    for (const r of this.recs.values()) clearTimeout(r.timer);
    this.recs.clear();
    const dir = this.folder;
    // After the moves in flight (the user's go one by one); a control tab's file not yet moved goes with the browser.
    if (dir !== undefined) this.closing = this.userMoves.then(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })).catch((e: unknown) => this.o.log?.warn(`removing the download folder ${dir} failed (${errorText(e)})`));
    return this.closing;
  }

  /**
   * Where a download's file is: `<dir>/<guid>`, always. The browser's own `filePath` is never used: a browser running as
   * another user (run-as) could name any file of the daemon's, which would then be moved, linked or deleted.
   */
  private fileOf(guid: string): string { return join(this.folder ?? this.o.parent, guid); }

  /**
   * The download's file, checked before it is moved: a plain file (not a link) with one name (nlink 1), right in this run's
   * folder. Undefined (with the reason logged) otherwise: the file stays where it is and its path is not passed on.
   */
  private async checkedFile(guid: string): Promise<Checked | undefined> {
    const src = this.fileOf(guid);
    let why: string | undefined;
    let seen: Checked["seen"] | undefined;
    try {
      const st = await lstat(src);
      if (st.isSymbolicLink() || !st.isFile()) why = "it is not a plain file";
      else if (st.nlink !== 1) why = "it has another name (a hard link)";
      else if (this.folder === undefined || dirname(src) !== this.folder) why = "it is not in this run's download folder";
      else seen = { dev: st.dev, ino: st.ino };
    } catch (e) {
      why = errorText(e);
    }
    if (why === undefined && seen !== undefined) return { path: src, seen };
    this.o.log?.warn(`a download's file was not taken (${why}); nothing was moved`);
    return undefined;
  }

  private onPipe(m: PipeEvent): void {
    const p = isObj(m.params) ? m.params : {};
    if (m.sessionId !== undefined) {
      if (m.method !== "Page.downloadWillBegin") return;
      const guid = str(p.guid);
      if (guid === undefined) return;
      this.hints.set(guid, m.sessionId);
      if (this.hints.size > HINTS_MAX) this.hints.delete(this.hints.keys().next().value!);
      const rec = this.recs.get(guid);
      if (rec && !rec.owner) this.decide(rec, false);
      return;
    }
    const guid = str(p.guid);
    if (guid === undefined || !GUID.test(guid)) return;   // a guid names the file in the folder: never a path
    if (m.method === "Browser.downloadWillBegin") {
      if (this.recs.has(guid)) return;
      const rec: Rec = { guid, url: str(p.url) ?? "", name: str(p.suggestedFilename) ?? "", ...(str(p.frameId) ? { frameId: str(p.frameId)! } : {}), held: [{ method: m.method, params: p }] };
      this.recs.set(guid, rec);
      this.decide(rec, false);
      if (!rec.owner) {
        rec.timer = setTimeout(() => this.decide(rec, true), this.hintMs);
        rec.timer.unref?.();
      }
    } else if (m.method === "Browser.downloadProgress") {
      const rec = this.recs.get(guid);
      if (!rec) return;   // begun before this owner (or already ended)
      if (!rec.owner) rec.held.push({ method: m.method, params: p });
      else this.handle(rec, m.method, p);
    }
  }

  /**
   * The owner of a download: the target its frameId names, else the tab session that reported it. A tab session nobody owns
   * (a user's tab a read's connection is attached to), or no tab session within `hintMs` (`force`), makes it the user's.
   * A control tab's while no backend follows the browser is nobody's: its file stays where it landed.
   */
  private decide(rec: Rec, force: boolean): void {
    if (rec.owner) return;
    const hint = this.hints.get(rec.guid);
    const owner = (rec.frameId !== undefined ? this.ownerOf({ targetId: rec.frameId }) : undefined) ?? (hint !== undefined ? this.ownerOf({ sessionId: hint }) : undefined);
    // Nobody's yet: the wait runs out first (a read's tab or a control child session may be told a moment later).
    if (!owner && !force) return;
    clearTimeout(rec.timer);
    if (!owner && rec.frameId !== undefined && this.o.claims.has(rec.frameId)) {
      this.o.log?.warn(`a download of a browser control tab came while no backend followed the dedicated window; it stays at ${this.fileOf(rec.guid)}`);
      this.end(rec);
      return;
    }
    rec.owner = owner ?? { kind: "user" };
    for (const e of rec.held.splice(0)) this.handle(rec, e.method as string, e.params as Record<string, unknown>);
  }

  private ownerOf(q: { targetId: string } | { sessionId: string }): Owner | undefined {
    const tab = this.control?.downloadTab(q);
    if (tab !== undefined) return { kind: "control", tab };
    for (const r of this.readers) {
      if ("targetId" in q ? r.ownsTarget(q.targetId) : r.ownsSession(q.sessionId)) return { kind: "reader", r };
    }
    return undefined;
  }

  private handle(rec: Rec, method: string, p: Record<string, unknown>): void {
    if (rec.ended || !rec.owner) return;
    const state = str(p.state);
    switch (rec.owner.kind) {
      case "control": {
        const base = { kind: "download" as const, tabId: rec.owner.tab, id: rec.guid, url: rec.url, name: rec.name };
        if (method === "Browser.downloadWillBegin") this.control?.downloadEvent({ ...base, state: "started" });
        else if (state === "completed") {
          this.end(rec);
          const size = int(p.receivedBytes) ?? int(p.totalBytes);
          void this.checkedFile(rec.guid).then((file) => {
            // SessionDownloads opens it the same way again before its move (safe-move.ts).
            if (file !== undefined) this.control?.downloadEvent({ ...base, state: "done", ...(size !== undefined ? { size } : {}), path: file.path });
            else this.control?.downloadEvent({ ...base, state: "failed", error: "the browser's file is not in its download folder" });
          });
        } else if (state === "canceled") {
          this.control?.downloadEvent({ ...base, state: "failed", error: "canceled" });
          this.end(rec);
        }
        return;
      }
      case "reader": {
        const r = rec.owner.r;
        const asked = r.behavior();
        if (asked?.behavior === "deny") {
          // The read asked for no downloads: the browser cancels it, and the read hears nothing of it.
          if (method === "Browser.downloadWillBegin") void this.o.pipe.send("Browser.cancelDownload", { guid: rec.guid }).catch(() => undefined);
          if (state === "completed" || state === "canceled") this.end(rec);
          return;
        }
        if (state === "completed") { this.end(rec); void this.handOn(rec, r, p, asked?.downloadPath); return; }
        if (state === "canceled") this.end(rec);
        const { filePath: _ignored, ...shown } = p;
        r.deliver(method, shown);
        return;
      }
      case "user":
        // One move at a time, in the order the downloads finished: a clash's numbers follow that order.
        if (state === "completed") { this.end(rec); this.userMoves = this.userMoves.then(() => this.toUser(rec)); }
        else if (state === "canceled") this.end(rec);
        return;
    }
  }

  /** The read's finished file, moved by guid into the folder its client asked for, then its completed event. */
  private async handOn(rec: Rec, r: ReaderDownloads, p: Record<string, unknown>, path: string | undefined): Promise<void> {
    const { filePath: _ignored, ...shown } = p;
    const src = await this.checkedFile(rec.guid);
    if (src === undefined) {
      if (r.open()) r.deliver("Browser.downloadProgress", { ...shown, state: "canceled" });
      return;
    }
    if (!r.open()) {
      // The read is over (its connection closed): nobody takes the file.
      await unlink(src.path).catch(() => undefined);
      return;
    }
    let at = src.path;
    if (path !== undefined && path !== "") {
      const dest = join(path, rec.guid);
      try {
        await mkdir(path, { recursive: true });
        await moveFile(src, dest);
        at = dest;
      } catch (e) {
        this.o.log?.warn(`a read's download could not be moved into its folder (${errorText(e)}); it stays at ${src.path}`);
      }
    }
    r.deliver("Browser.downloadProgress", { ...shown, filePath: at });
  }

  /** P25: a download of neither a control tab nor a read goes to the user's Downloads under its suggested name. */
  private async toUser(rec: Rec): Promise<void> {
    if (this.o.visible?.() === false) {
      const src = this.fileOf(rec.guid);
      this.o.log?.warn(`a download of neither a read nor a browser control tab in a browser without the user's window; it stays at ${src}`);
      return;
    }
    const src = await this.checkedFile(rec.guid);
    if (src === undefined) return;
    try {
      const dest = await moveNumbered(src, await this.o.userDownloads(), safeFileName(rec.name || rec.guid));
      this.o.onUserFile?.(dest);
    } catch (e) {
      this.o.log?.warn(`a download of the dedicated window could not be moved to the Downloads folder (${errorText(e)}); it stays at ${src.path}`);
    }
  }

  private end(rec: Rec): void {
    rec.ended = true;
    clearTimeout(rec.timer);
    this.recs.delete(rec.guid);
    this.hints.delete(rec.guid);
  }
}
