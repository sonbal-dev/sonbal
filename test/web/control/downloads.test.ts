// Downloads of session tabs (B2 Task 14a, design 5 7.5): the backend's `download` events of a session's own tabs, the file
// moved into Sonbal's file folder under the save rules (numbered on a clash), the session's download.started and
// download.done, and waitFor with its deadline. The browser is a FakeBackend; the finished files are real files in a temp
// "Downloads" folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import { MULTIPLE_FILES_NOTE } from "../../../src/web/control/downloads.js";
import { condense } from "../../../src/web/control/events.js";
import { SessionQueue } from "../../../src/web/control/queue.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSession } from "../../../src/web/control/tool-session.js";
import type { BackendEvent } from "../../../src/web/control/types.js";
import { FakeBackend } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type DownloadEvent = Extract<BackendEvent, { kind: "download" }>;

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };
const URL_A = "https://files.example/export/report.csv";

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let queue: CallQueue;
let downloadsDir: string;
const opened: ToolSession[] = [];

beforeEach(async () => {
  core = await testCore();
  backend = new FakeBackend();
  sessions = new ControlSessions(core, () => backend);
  queue = new CallQueue();
  downloadsDir = tmpDir("downloads-");
});
afterEach(async () => {
  for (const ts of opened.splice(0)) await ts.close();
  await sessions.close();
  await core.close();
});

async function toolSession(key: SessionKey): Promise<{ ts: ToolSession; s: ControlSession; tab: number }> {
  const s = await sessions.open(key);
  const tab = (await s.openTab("https://work.example/")).tabId;
  const ts = new ToolSession(s, new SessionQueue(s, { queue, unreceived: () => [] }), { core });
  opened.push(ts);
  return { ts, s, tab };
}

/** A finished file in the browser's Downloads folder (under Sonbal/<session>/ as the extension puts it). */
function finished(session: string, name: string, body: string): string {
  const dir = join(downloadsDir, "Sonbal", session);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

const started = (tab: number, id: string, name = "report.csv"): DownloadEvent => ({ kind: "download", tabId: tab, id, state: "started", url: URL_A, name, mime: "text/csv" });
const done = (tab: number, id: string, path: string, name = "report.csv"): DownloadEvent => ({ ...started(tab, id, name), state: "done", path, size: 0 });
/** Long enough for a move that had started to end (it is a link or a small copy on the test's disk). */
const moveTime = (): Promise<void> => new Promise((r) => setTimeout(r, 200));
const kinds = (s: ControlSession): string[] => s.events.since(0).map((e) => e.kind).filter((k) => k.startsWith("download."));

describe("SessionDownloads (7.5): a session tab's download lands in Sonbal's file folder", () => {
  it("done moves the file into the file folder and logs download.done", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const src = finished(s.id, "report.csv", "a,b\n1,2\n");
    const since = core.clock.now();
    backend.emit(started(tab, "7"));
    backend.emit(done(tab, "7", src));
    const got = await ts.downloads.waitFor(tab, { since, deadline: core.clock.now() + 5_000 });
    const dest = join(core.paths.workspace, "report.csv");
    expect(got).toEqual({ path: dest, name: "report.csv", size: 8, mime: "text/csv" });
    expect(readFileSync(dest, "utf8")).toBe("a,b\n1,2\n");
    expect(existsSync(src)).toBe(false);   // moved, not copied
    // The session's own folder in Downloads goes once it is empty; "Sonbal" itself and other folders stay.
    expect(existsSync(join(downloadsDir, "Sonbal", s.id))).toBe(false);
    expect(existsSync(join(downloadsDir, "Sonbal"))).toBe(true);
    expect(kinds(s)).toEqual(["download.started", "download.done"]);
    const logged = s.events.since(0).filter((e) => e.kind.startsWith("download."));
    expect(logged[0]).toMatchObject({ kind: "download.started", tab, url: URL_A, name: "report.csv" });
    expect(logged[1]).toMatchObject({ kind: "download.done", tab, path: dest, name: "report.csv", size: 8, mime: "text/csv" });
    // The condensed form a tool result carries (design 6.6).
    expect(condense(logged)).toEqual([{ "download.started": URL_A, name: "report.csv", tab }, { download: "report.csv", path: dest, size: 8, tab }]);
  });

  it("waitFor also answers a download that ends after it was called (the event wakes it)", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    const waiting = ts.downloads.waitFor(tab, { since, deadline: since + 5_000 });
    backend.emit(started(tab, "8", "late.bin"));
    backend.emit(done(tab, "8", finished(s.id, "late.bin", "xyz"), "late.bin"));
    await expect(waiting).resolves.toMatchObject({ path: join(core.paths.workspace, "late.bin"), size: 3 });
  });

  it("a name clash is numbered; the file already there is kept as it was", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    writeFileSync(join(core.paths.workspace, "report.csv"), "older");
    const since = core.clock.now();
    backend.emit(started(tab, "9"));
    backend.emit(done(tab, "9", finished(s.id, "report.csv", "newer")));
    const got = await ts.downloads.waitFor(tab, { since, deadline: since + 5_000 });
    expect(got.path).toBe(join(core.paths.workspace, "report-1.csv"));
    expect(got.name).toBe("report-1.csv");
    expect(readFileSync(join(core.paths.workspace, "report.csv"), "utf8")).toBe("older");
    expect(readFileSync(got.path, "utf8")).toBe("newer");
  });

  it("the session's folder in Downloads stays while another file is in it, and a folder of another name is never removed", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    finished(s.id, "still-coming.crdownload", "partial");
    backend.emit(done(tab, "20", finished(s.id, "one.csv", "1"), "one.csv"));
    await ts.downloads.waitFor(tab, { since, deadline: since + 5_000 });
    expect(existsSync(join(downloadsDir, "Sonbal", s.id, "still-coming.crdownload"))).toBe(true);
    // A file the browser put elsewhere (the item came before the tab's Page.downloadWillBegin): its folder is the user's.
    const own = join(downloadsDir, "mine");
    mkdirSync(own);
    writeFileSync(join(own, "two.csv"), "2");
    backend.emit(done(tab, "21", join(own, "two.csv"), "two.csv"));
    await ts.downloads.waitFor(tab, { since, deadline: since + 5_000 });
    expect(existsSync(own)).toBe(true);
  });

  it("a file name from the page is made safe (no folder of its own, no device name)", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    backend.emit(done(tab, "10", finished(s.id, "x.txt", "1"), "../../evil:name.txt"));
    const got = await ts.downloads.waitFor(tab, { since, deadline: since + 5_000 });
    expect(got.path).toBe(join(core.paths.workspace, "evil_name.txt"));
  });

  it("waitFor fails at the deadline, naming the tab and Chrome's hold on a second automatic download", async () => {
    const { ts, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    const e = await ts.downloads.waitFor(tab, { since, deadline: since + 3_000 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).cause).toBe("unreachable");
    expect((e as SonbalError).message).toContain(`tab ${tab}`);
    expect((e as SonbalError).message).toContain(MULTIPLE_FILES_NOTE);
    expect((e as SonbalError).extra.next_steps).toEqual([expect.stringContaining("multiple")]);
  });

  it("a download that started but did not end by the deadline says so; it is still moved when it ends", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    backend.emit(started(tab, "11", "big.zip"));
    await expect(ts.downloads.waitFor(tab, { since, deadline: since + 1_000 })).rejects.toMatchObject({
      cause: "unreachable", message: expect.stringContaining(`the download of big.zip in tab ${tab} did not finish within 1 s`),
    });
    backend.emit(done(tab, "11", finished(s.id, "big.zip", "zip"), "big.zip"));
    await expect.poll(() => existsSync(join(core.paths.workspace, "big.zip"))).toBe(true);
  });

  it("a failed download fails the wait with the browser's reason and logs download.failed", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    backend.emit(started(tab, "12"));
    backend.emit({ ...started(tab, "12"), state: "failed", error: "NETWORK_FAILED" });
    await expect(ts.downloads.waitFor(tab, { since, deadline: since + 5_000 })).rejects.toMatchObject({
      cause: "upstream_error", message: expect.stringContaining("NETWORK_FAILED"),
    });
    expect(kinds(s)).toEqual(["download.started", "download.failed"]);
  });

  it("a download that began before `since` is not the one waited for", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    backend.emit(done(tab, "13", finished(s.id, "old.csv", "old"), "old.csv"));
    await expect.poll(() => existsSync(join(core.paths.workspace, "old.csv"))).toBe(true);
    (core.clock as unknown as { advance(ms: number): void }).advance(1_000);
    const since = core.clock.now();
    await expect(ts.downloads.waitFor(tab, { since, deadline: since + 1_000 })).rejects.toMatchObject({ cause: "unreachable" });
  });

  it("a download of another session's tab is not this session's: its owner moves it, once", async () => {
    const a = await toolSession(KEY_A);
    const b = await toolSession(KEY_B);
    const since = core.clock.now();
    const src = finished(b.s.id, "theirs.csv", "b");
    backend.emit(started(b.tab, "14", "theirs.csv"));
    backend.emit(done(b.tab, "14", src, "theirs.csv"));
    await expect(b.ts.downloads.waitFor(b.tab, { since, deadline: since + 5_000 })).resolves.toMatchObject({ path: join(core.paths.workspace, "theirs.csv") });
    expect(kinds(a.s)).toEqual([]);
    expect(kinds(b.s)).toEqual(["download.started", "download.done"]);
    await expect(a.ts.downloads.waitFor(a.tab, { since, deadline: since + 1_000 })).rejects.toMatchObject({ cause: "unreachable" });
    // A user's download (a tab no session holds) is nobody's: nothing moves it.
    const user = finished("user", "mine.txt", "u");
    backend.emit({ ...done(999, "15", user, "mine.txt") });
    await moveTime();
    expect(existsSync(user)).toBe(true);
    expect(existsSync(join(core.paths.workspace, "mine.txt"))).toBe(false);
  });

  it("the session an event names decides whose it is: a pop-up that downloads before the session holds it, a tab taken meanwhile", async () => {
    const a = await toolSession(KEY_A);
    const b = await toolSession(KEY_B);
    const since = core.clock.now();
    // A tab no session holds yet (a pop-up the session adopts a moment later) whose download the extension tied to A.
    backend.emit({ ...started(321, "17", "popup.csv"), sessionId: a.s.id });
    backend.emit({ ...done(321, "17", finished(a.s.id, "popup.csv", "p"), "popup.csv"), sessionId: a.s.id });
    await expect(a.ts.downloads.waitFor(321, { since, deadline: since + 5_000 })).resolves.toMatchObject({ path: join(core.paths.workspace, "popup.csv") });
    // B's tab, but the download began while the tab was A's (its file is in A's folder): A's, not B's.
    const src = finished(a.s.id, "taken.csv", "t");
    backend.emit({ ...started(b.tab, "18", "taken.csv"), sessionId: a.s.id });
    backend.emit({ ...done(b.tab, "18", src, "taken.csv"), sessionId: a.s.id });
    await expect(a.ts.downloads.waitFor(b.tab, { since, deadline: since + 5_000 })).resolves.toMatchObject({ path: join(core.paths.workspace, "taken.csv") });
    expect(kinds(b.s)).toEqual([]);
  });

  it("without a session in the event, a download not held at its start is decided again at its end (the tab was adopted meanwhile)", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    backend.emit(started(555, "19", "early.csv"));
    // The session takes tab 555 over (as a pop-up it adopts); the end of the download is heard then.
    const owns = s.owns.bind(s);
    s.owns = (t: number): boolean => t === 555 || owns(t);
    backend.emit(done(555, "19", finished(s.id, "early.csv", "e"), "early.csv"));
    await expect(ts.downloads.waitFor(555, { since, deadline: since + 5_000 })).resolves.toMatchObject({ path: join(core.paths.workspace, "early.csv") });
    void tab;
  });

  it("a wait ends with its call's abort (the reason is the answer), well before its deadline", async () => {
    const { ts, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    const abort = new AbortController();
    const waiting = ts.downloads.waitFor(tab, { since, deadline: since + 600_000, signal: abort.signal }).catch((x: unknown) => x);
    abort.abort(new SonbalError("not_executed", "the call was cancelled"));
    expect(await waiting).toMatchObject({ cause: "not_executed", message: "the call was cancelled" });
    expect(core.clock.now() - since).toBeLessThan(600_000);
  });

  it("the session's end fails a wait, and its downloads are not heard any more", async () => {
    const { ts, s, tab } = await toolSession(KEY_A);
    const since = core.clock.now();
    const waiting = ts.downloads.waitFor(tab, { since, deadline: since + 60_000 }).catch((x: unknown) => x);
    await ts.close();
    expect(await waiting).toMatchObject({ message: expect.stringContaining("ended") });
    const src = finished(s.id, "after.csv", "x");
    backend.emit(done(tab, "16", src, "after.csv"));
    await moveTime();
    expect(existsSync(src)).toBe(true);
    expect(existsSync(join(core.paths.workspace, "after.csv"))).toBe(false);
  });
});
