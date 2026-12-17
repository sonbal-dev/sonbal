// Downloads of a session's tabs (B2 Task 14, design 5 7.5). The backend reports a download a session tab began (`download`
// events: the extension ties a chrome.downloads item to the tab by the tab's own Page.downloadWillBegin, F3); the file a
// finished one left is moved into Sonbal's file folder under the `save` rules (`checkSaveTarget`, numbered on a clash,
// never replacing a file), and the session logs download.started, download.done {path, name, size, mime} or
// download.failed. A download is this session's only when the event names it, or, naming none, when it holds the tab
// (design 4's rule: the user's downloads are left alone). `waitFor` gives the next finished download of a tab to whoever waits for it (a navigation
// that turned out to be a file, Task 9b; the engines' `download` command, Task 15).
import type { Stats } from "node:fs";
import { lstat, mkdir, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { checkSaveTarget, safeFileName } from "../../core/save.js";
import { SonbalError } from "../../core/types.js";
import { openChecked, placeOpened } from "./safe-move.js";
import type { ToolSession } from "./tool-session.js";
import type { BackendEvent, DownloadDone } from "./types.js";

type DownloadEvent = Extract<BackendEvent, { kind: "download" }>;

/** Why no download may come (F3): what a wait that ended without one says. */
export const MULTIPLE_FILES_NOTE =
  "Chrome holds a second automatic download from the same page (without a navigation in between) until the user allows the site to download multiple files, and then no download begins";
/** The mime type of a finished download the browser named none for. */
const NO_MIME = "application/octet-stream";
/** The session keeps this many downloads (the newest) for its waits. */
const RECORDS_MAX = 100;
/** And remembers whose this many download ids were (isMine: each id is decided once). */
const DECIDED_MAX = 500;
/** The longest a wait sleeps before it looks again (an event wakes it sooner). */
const SLICE_MS = 250;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const seconds = (ms: number): number => Math.max(1, Math.round(ms / 1000));

function inside(dir: string, target: string): boolean {
  const rel = relative(resolve(dir), resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pulse(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** One download of the session's tabs. `at`: when the session first heard of it (its clock). */
interface Rec {
  id: string;
  tab: number;
  at: number;
  name: string;
  state: "running" | "moving" | "done" | "failed";
  /** The move in progress (state moving). */
  moving?: Promise<void>;
  done?: DownloadDone;
  error?: SonbalError;
  /** A wait took it: no other wait gets the same download. */
  claimed: boolean;
}

/**
 * Moves `src` (checked by `seen`, its lstat) to `target`, or to `<name>-1<ext>`, `<name>-2<ext>`, ... when that is taken, and
 * never replaces a file: the file is opened without following a link and compared with `seen` (safe-move.ts: a browser
 * running as another user could swap it for a link after the check), then a hard link and the source's removal (a rename
 * that fails on a name that exists), else a copy from the open file that fails on one and the source's removal (another
 * volume, or a file system without links). Where it landed.
 */
async function moveNew(src: string, seen: Stats, target: string, warn: (m: string) => void): Promise<string> {
  await mkdir(dirname(target), { recursive: true });
  const ext = extname(target);
  const stem = target.slice(0, target.length - ext.length);
  const f = await openChecked(src, { seen });
  try {
    for (let n = 0; ; n++) {
      const dest = n === 0 ? target : `${stem}-${n}${ext}`;
      try {
        await placeOpened(f, src, dest, "link");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      // The browser may still hold the source a moment: the copy is in place either way.
      await unlink(src).catch((e: unknown) => warn(`removing the downloaded file after its move failed (${errorText(e)}); it stays at ${src}`));
      return dest;
    }
  } finally {
    await f.fh.close().catch(() => undefined);
  }
}

/** The downloads of one tool session's tabs: heard from the backend from the tool session's start until it closes. */
export class SessionDownloads {
  private readonly records: Rec[] = [];
  /** Whose each download id is, decided at its first event: the session holding its tab then (true) or not (false). */
  private readonly decided = new Map<string, boolean>();
  private readonly off: () => void;
  private isClosed = false;
  /** Settled (and replaced) at each change a wait looks at. */
  private pulse = pulse();

  constructor(private readonly ts: ToolSession, private readonly o: { core: Pick<Core, "paths" | "config" | "clock" | "log"> }) {
    this.off = ts.session.backend.on((e) => { if (e.kind === "download") this.onDownload(e); });
  }

  /**
   * The next finished download of tab `tab` that the session heard of at or after `since` (epoch ms, the session's clock)
   * and no other wait took. A download that failed (in the browser, or its move) fails the wait with why. Once a
   * download's file is being moved the wait sees the move through; before that the wait ends at `deadline` (epoch ms),
   * as `unreachable` naming the tab and why no download may have come (MULTIPLE_FILES_NOTE), or that the download is
   * still going on. The session's end fails it too, and so does `o.signal` (the running call's: its reason is the answer).
   */
  async waitFor(tab: number, o: { since: number; deadline: number; signal?: AbortSignal }): Promise<DownloadDone> {
    const clock = this.o.core.clock;
    const onAbort = (): void => this.wake();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.waitLoop(tab, o, clock);
    } finally {
      o.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async waitLoop(tab: number, o: { since: number; deadline: number; signal?: AbortSignal }, clock: Pick<Core, "clock">["clock"]): Promise<DownloadDone> {
    let rec: Rec | undefined;
    for (;;) {
      o.signal?.throwIfAborted();
      if (this.isClosed) throw this.ended();
      rec ??= this.claim(tab, o.since);
      if (rec?.state === "moving") await rec.moving;
      if (rec?.state === "done") return { ...rec.done! };
      if (rec?.state === "failed") throw rec.error!;
      const left = o.deadline - clock.now();
      if (left <= 0) throw this.late(tab, rec, o);
      await Promise.race([this.pulse.promise, clock.sleep(Math.min(SLICE_MS, left))]);
    }
  }

  /** Stops hearing downloads (the tool session closed): a wait fails, and a download that ends later stays in the browser's folder. */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.off();
    this.wake();
  }

  private ended(): SonbalError {
    return new SonbalError("unreachable", `the browser session "${this.ts.session.label}" ended before the download finished`);
  }

  private late(tab: number, rec: Rec | undefined, o: { since: number; deadline: number }): SonbalError {
    const s = seconds(o.deadline - o.since);
    if (rec) {
      return new SonbalError("unreachable", `the download of ${rec.name} in tab ${tab} did not finish within ${s} s; it goes on in the browser`, {
        next_steps: ["Its file is moved into the file folder when it ends: browser_tabs events shows its download.done with the path."],
      });
    }
    return new SonbalError("unreachable", `no download of tab ${tab} finished within ${s} s. ${MULTIPLE_FILES_NOTE}.`, {
      next_steps: ["If the page downloads several files at once, the user allows multiple downloads for the site in the browser (the icon at the end of the address bar), then call again."],
    });
  }

  /** The first download of `tab` heard at or after `since` that no wait took yet (taken now). */
  private claim(tab: number, since: number): Rec | undefined {
    const r = this.records.find((x) => x.tab === tab && x.at >= since && !x.claimed);
    if (r) r.claimed = true;
    return r;
  }

  private wake(): void {
    const p = this.pulse;
    this.pulse = pulse();
    p.resolve();
  }

  /**
   * Whether a download is this session's. The session the event names (the extension's: the one its tab was listed in
   * when the download began, whose folder the file is in) decides, once. Without one (a tab no list named yet, the
   * dedicated window) the session holding the tab does: once it holds it, the download stays its own; before that each
   * event asks again (a pop-up that downloads at once is adopted a moment after).
   */
  private isMine(e: DownloadEvent): boolean {
    const known = this.decided.get(e.id);
    if (known !== undefined) return known;
    const mine = e.sessionId !== undefined ? e.sessionId === this.ts.session.id : this.ts.session.owns(e.tabId);
    if (mine || e.sessionId !== undefined) {
      this.decided.set(e.id, mine);
      if (this.decided.size > DECIDED_MAX) this.decided.delete(this.decided.keys().next().value!);
    }
    return mine;
  }

  private onDownload(e: DownloadEvent): void {
    if (this.isClosed || !this.ts.session.live || !this.isMine(e)) return;
    let rec = this.records.find((x) => x.id === e.id);
    if (!rec) {
      rec = { id: e.id, tab: e.tabId, at: this.o.core.clock.now(), name: e.name, state: "running", claimed: false };
      this.records.push(rec);
      if (this.records.length > RECORDS_MAX) this.records.shift();
      this.ts.session.report("download.started", { tabId: e.tabId, url: e.url, name: e.name });
    }
    if (rec.state !== "running") return;   // an end heard twice is one end
    if (e.name) rec.name = e.name;
    if (e.state === "done") {
      rec.state = "moving";
      rec.moving = this.move(rec, e);
    } else if (e.state === "failed") {
      this.fail(rec, e.url, new SonbalError("upstream_error", `the download of ${rec.name} in tab ${rec.tab} failed in the browser: ${e.error ?? "no reason given"}`));
    }
    this.wake();
  }

  private fail(rec: Rec, url: string, error: SonbalError): void {
    rec.state = "failed";
    rec.error = error;
    this.ts.session.report("download.failed", { tabId: rec.tab, url, name: rec.name, error: error.message });
  }

  /** Moves a finished download's file into the file folder (save rules), then logs download.done; a refusal or failure is download.failed. */
  private async move(rec: Rec, e: DownloadEvent): Promise<void> {
    const { paths, config, log } = this.o.core;
    const src = e.path ?? "";
    try {
      // The browser names the file: only an absolute path of a plain file outside Sonbal's home is moved.
      if (!isAbsolute(src)) throw new SonbalError("upstream_error", `the browser named no absolute path for the file (${src || "none"})`);
      if (inside(paths.home, src)) throw new SonbalError("blocked_by_policy", "the browser named a file inside Sonbal's home folder; it is not moved");
      const st = await lstat(src).catch(() => undefined);
      if (!st?.isFile()) throw new SonbalError("upstream_error", `the finished file is not there (${src})`);
      const target = checkSaveTarget({ name: safeFileName(e.name || basename(src)), paths, config: config.get(), route: "local" });
      const dest = await moveNew(src, st, target, (m) => log.warn(`browser session ${this.ts.session.id}: ${m}`));
      // The session's own folder the extension made (<Downloads>/Sonbal/<session id>/) goes once it is empty.
      const folder = dirname(src);
      if (basename(folder) === this.ts.session.id && basename(dirname(folder)) === BRAND.product) await rmdir(folder).catch(() => undefined);
      const size = (await stat(dest)).size;
      rec.done = { path: dest, name: basename(dest), size, mime: e.mime || NO_MIME };
      rec.state = "done";
      this.ts.session.report("download.done", { tabId: rec.tab, ...rec.done });
    } catch (x) {
      const why = x instanceof SonbalError ? x : new SonbalError("upstream_error", errorText(x));
      this.fail(rec, e.url, new SonbalError(why.cause, `the file of the download of ${rec.name} in tab ${rec.tab} was not moved into the file folder: ${why.message}${src ? `; it stays at ${src}` : ""}`, why.extra));
    } finally {
      this.wake();
    }
  }
}
