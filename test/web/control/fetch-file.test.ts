// sonbal.fetchFile's daemon side (B2 Task 21, F7, P28): Network.loadNetworkResource on the tab's main frame through
// ControlSession.command (one path for both backends), IO.read to eof, IO.close, the bytes saved into the file folder,
// web.max_bytes, the browser's refusal of a file: address, and the cross-site sign-in advice. A FakeBackend plays the
// browser.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { Toolset } from "../../../src/mcp/toolset.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CROSS_SITE_ADVICE, fetchTabFile } from "../../../src/web/control/fetch-file.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { CdpError, INVALID_PARAMS } from "../../../src/web/control/cdp.js";
import { FakeBackend } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let ts: ToolSession;
let tab: number;

/** The browser's resource: its status and headers, and the body read in chunks (strings as they are, buffers base64). */
function serve(o: { status?: number; success?: boolean; headers?: Record<string, string>; chunks?: (string | Buffer)[]; netErrorName?: string; noStream?: boolean } = {}): void {
  const chunks = [...(o.chunks ?? ["hello"])];
  backend.answer("Network.loadNetworkResource", () => ({
    resource: {
      success: o.success ?? true, httpStatusCode: o.status ?? 200, headers: o.headers ?? { "content-type": "text/plain" },
      ...(o.netErrorName ? { netError: -105, netErrorName: o.netErrorName } : {}), ...(o.noStream ? {} : { stream: "STREAM-1" }),
    },
  }));
  backend.answer("IO.read", () => {
    const c = chunks.shift();
    if (c === undefined) return { data: "", eof: true };
    return typeof c === "string" ? { data: c, base64Encoded: false, eof: chunks.length === 0 } : { data: c.toString("base64"), base64Encoded: true, eof: chunks.length === 0 };
  });
}
const sent = (m: string): Record<string, unknown>[] => backend.sent.filter((s) => s.method === m).map((s) => s.params as Record<string, unknown>);
const fetchIt = (url: string, maxBytes = 1_000_000): ReturnType<typeof fetchTabFile> => fetchTabFile(ts, tab, url, maxBytes, { core });
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  try { await p; } catch (e) { return e as SonbalError; }
  throw new Error("it did not fail");
};

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  const toolset = new Toolset(core);
  const tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://work.example/list")).tabId;
  backend.sent.length = 0;
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("fetchTabFile", () => {
  it("sends loadNetworkResource with the tab's frame id, reads the stream to eof, closes it and saves the bytes", async () => {
    const bin = Buffer.from([0, 1, 2, 250, 251, 252]);
    serve({ headers: { "Content-Type": "application/octet-stream" }, chunks: ["ab", bin, "cd"] });
    const r = await fetchIt("https://work.example/files/report.bin");
    expect(sent("Network.loadNetworkResource")).toEqual([{ frameId: `T${tab}`, url: "https://work.example/files/report.bin", options: { disableCache: false, includeCredentials: true } }]);
    expect(backend.sent.filter((s) => s.method.startsWith("IO.")).map((s) => [s.method, (s.params as { handle: string }).handle])).toEqual([
      ["IO.read", "STREAM-1"], ["IO.read", "STREAM-1"], ["IO.read", "STREAM-1"], ["IO.close", "STREAM-1"],
    ]);
    expect(backend.sent.every((s) => s.tabId === tab)).toBe(true);
    expect(r).toEqual({ path: expect.any(String), name: "report.bin", size: 10, mime: "application/octet-stream" });
    expect(readFileSync(r.path)).toEqual(Buffer.concat([Buffer.from("ab"), bin, Buffer.from("cd")]));
    expect(r.path.startsWith(core.paths.workspace)).toBe(true);
    // A second fetch of the same name is numbered, never replacing the first.
    serve({ chunks: ["again"] });
    const second = await fetchIt("https://work.example/files/report.bin");
    expect(second.name).toBe("report-1.bin");
    expect(readFileSync(r.path, "latin1")).toBe(Buffer.concat([Buffer.from("ab"), bin, Buffer.from("cd")]).toString("latin1"));
  });

  it("the name comes from Content-Disposition, else the address; a relative address is the tab's page's; the mime type drops its parameters", async () => {
    serve({ headers: { "Content-Disposition": 'attachment; filename="rates 2026.csv"', "Content-Type": "text/csv; charset=utf-8" }, chunks: ["a,b\n"] });
    expect(await fetchIt("https://work.example/export?id=7")).toMatchObject({ name: "rates 2026.csv", mime: "text/csv", size: 4 });
    serve({ chunks: ["x"] });
    await fetchIt("files/a.txt");
    expect(sent("Network.loadNetworkResource").at(-1)!.url).toBe("https://work.example/files/a.txt");
    serve({ headers: {}, chunks: ["x"] });
    expect(await fetchIt("https://work.example/")).toMatchObject({ name: "download", mime: "application/octet-stream" });
  });

  it("a relative address and the cross-site check use the page's current address (the browser's navigation history), not the recorded tab address", async () => {
    backend.answer("Page.getNavigationHistory", () => ({ currentIndex: 1, entries: [{ url: "https://work.example/list" }, { url: "https://moved.example/area/page" }] }));
    serve({ chunks: ["x"] });
    await fetchIt("files/b.txt");
    expect(sent("Network.loadNetworkResource").at(-1)!.url).toBe("https://moved.example/area/files/b.txt");
    // work.example was the recorded address; the page now is moved.example, so work.example is the other site.
    serve({ status: 401, success: false });
    const other = await failure(fetchIt("https://work.example/secret.pdf"));
    expect(other.message).toContain(CROSS_SITE_ADVICE);
    serve({ status: 401, success: false });
    const own = await failure(fetchIt("https://cdn.moved.example/secret.pdf"));
    expect(own.message).not.toContain(CROSS_SITE_ADVICE);
  });

  it("when the navigation history fails, says nothing, or names a page that is not a web address (about:blank, an error page), the recorded tab address is used", async () => {
    const cases: (() => unknown)[] = [
      () => { throw new CdpError(INVALID_PARAMS, "no history"); },
      () => undefined,
      () => ({ currentIndex: 0, entries: [{ url: "about:blank" }] }),
      () => ({ currentIndex: 0, entries: [{ url: "chrome-error://chromewebdata/" }] }),
    ];
    for (const c of cases) {
      backend.answer("Page.getNavigationHistory", c);
      serve({ chunks: ["x"] });
      await fetchIt("files/c.txt");
      expect(sent("Network.loadNetworkResource").at(-1)!.url).toBe("https://work.example/files/c.txt");
    }
  });

  it("refuses past web.max_bytes: a declared length at once, a stream while it is read; the stream is closed and nothing is saved", async () => {
    serve({ headers: { "Content-Length": "5000" }, chunks: ["x"] });
    const declared = await failure(fetchIt("https://work.example/big.bin", 1000));
    expect(declared).toMatchObject({ cause: "bad_request", message: expect.stringContaining("web.max_bytes"), extra: { setting: "web.max_bytes" } });
    expect(sent("IO.read")).toEqual([]);
    expect(sent("IO.close")).toEqual([{ handle: "STREAM-1" }]);
    backend.sent.length = 0;
    serve({ chunks: ["a".repeat(600), "b".repeat(600), "c"] });
    const streamed = await failure(fetchIt("https://work.example/big.bin", 1000));
    expect(streamed).toMatchObject({ cause: "bad_request", extra: { setting: "web.max_bytes" } });
    expect(sent("IO.read")).toHaveLength(2);
    expect(sent("IO.close")).toEqual([{ handle: "STREAM-1" }]);
    expect(existsSync(core.paths.workspace) ? readdirSync(core.paths.workspace).filter((f) => f.startsWith("big")) : []).toEqual([]);
  });

  it("a file: address is bad_request (the browser refuses it), and so is any scheme the browser calls unsupported", async () => {
    serve();
    const file = await failure(fetchIt("file:///C:/Users/x/a.txt"));
    expect(file).toMatchObject({ cause: "bad_request", message: expect.stringContaining("Unsupported URL scheme") });
    expect(sent("Network.loadNetworkResource")).toEqual([]);
    backend.answer("Network.loadNetworkResource", () => { throw new CdpError(INVALID_PARAMS, "Unsupported URL scheme"); });
    expect(await failure(fetchIt("ftp://work.example/a.txt"))).toMatchObject({ cause: "bad_request", message: expect.stringContaining("Unsupported URL scheme") });
    expect(await failure(fetchIt("http://[bad"))).toMatchObject({ cause: "bad_request" });
  });

  it("a 401 from another site carries the cross-site cookie advice; one from the tab's own site does not; the stream is closed", async () => {
    serve({ status: 401, success: false, chunks: ["denied"] });
    const other = await failure(fetchIt("https://files.other.example/report.pdf"));
    expect(other).toMatchObject({ cause: "upstream_error", extra: { http_status: 401 } });
    expect(other.message).toContain("401");
    expect(other.message).toContain(CROSS_SITE_ADVICE);
    expect(sent("IO.close")).toEqual([{ handle: "STREAM-1" }]);
    serve({ status: 401, success: false });
    const own = await failure(fetchIt("https://cdn.work.example/report.pdf"));
    expect(own).toMatchObject({ cause: "upstream_error", extra: { http_status: 401 } });
    expect(own.message).not.toContain(CROSS_SITE_ADVICE);
    serve({ status: 404, success: false });
    expect((await failure(fetchIt("https://files.other.example/gone.pdf"))).message).not.toContain(CROSS_SITE_ADVICE);
  });

  it("a network error is unreachable with the browser's name for it", async () => {
    serve({ success: false, status: 0, netErrorName: "net::ERR_NAME_NOT_RESOLVED", noStream: true });
    expect(await failure(fetchIt("https://nowhere.example/a"))).toMatchObject({ cause: "unreachable", message: expect.stringContaining("net::ERR_NAME_NOT_RESOLVED") });
    expect(sent("IO.read")).toEqual([]);
  });

  it("the call's signal ends the read", async () => {
    serve({ chunks: ["a", "b"] });
    backend.answer("IO.read", () => new Promise(() => {}));
    const ac = new AbortController();
    const p = fetchTabFile(ts, tab, "https://work.example/slow", 1000, { core, signal: ac.signal });
    setTimeout(() => ac.abort(new SonbalError("unreachable", "stopped by the test")), 50);
    expect(await failure(p)).toMatchObject({ message: "stopped by the test" });
  });
});
