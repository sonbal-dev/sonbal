// browser_read and snapshotTab (B2 Task 18): the guards run before the raw Backend.snapshot (P16), frames on blocked
// files are dropped, and the tool answers read_url's document form with later parts from call_result. FakeBackend
// scripts the snapshot; nothing touches a real browser.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Session } from "../../../src/mcp/session.js";
import { Toolset } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { snapshotTab } from "../../../src/web/control/snapshot.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import type { Snapshot } from "../../../src/web/page-snapshot.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex");
const SENT = "This sentence is long enough to count as text of the page, and it goes on for a while. ";

const snap = (url: string, html: string, over: Partial<Snapshot> = {}): Snapshot => ({
  url, html, shadowRoots: 0, title: "Work page", contentType: "text/html", text: html.replace(/<[^>]*>/g, " "), status: 200, images: 0, ...over,
});
const article = (n: number, extra = ""): string => `<!DOCTYPE html><html><head><title>Work page</title></head><body><article><h1>Work page</h1>${Array.from({ length: n }, (_, i) => `<p>${SENT}${i}</p>`).join("")}${extra}</article></body></html>`;

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let toolset: Toolset;
let ts: ToolSession;
let tab: number;
let toolSession: Session;

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({
    clock, config: "browser:\n  popups: chrome_default\n",
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: async (url) => new Response(url.endsWith(".png") ? PNG : "no", { status: 200, headers: { "content-type": url.endsWith(".png") ? "image/png" : "text/plain" } }),
  });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://work.example/")).tabId;
  backend.snapshotAnswer = () => ({ main: snap("https://work.example/", article(3)), frames: [] });
  backend.calls.length = 0;
  toolSession = new Session({ id: "s1", client: "claude-code", route: "local", capabilities: {} });
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

const snapshots = (): string[] => backend.calls.filter((c) => c.startsWith("snapshot("));
const fileUrl = (name: string): string => pathToFileURL(join(core.paths.home, "vault", name)).href;

describe("snapshotTab", () => {
  it("snapshots an owned tab after the guards: one raw call, with a bound", async () => {
    const r = await snapshotTab(ts, tab);
    expect(r.main.url).toBe("https://work.example/");
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).toMatch(/^snapshot\(\d+, \{"allowFile":true,"timeoutMs":\d+\}\)$/);
  });

  it("a tab the session does not hold is tab_not_owned, and nothing is snapshotted", async () => {
    await expect(snapshotTab(ts, 5)).rejects.toMatchObject({ cause: "tab_not_owned" });
    expect(snapshots()).toEqual([]);
  });

  it("a tab on a blocked local file is refused with local_file_blocked before the snapshot (P16)", async () => {
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: "F", loaderId: "L", url: fileUrl("x") }, type: "Navigation" } });
    await expect(snapshotTab(ts, tab)).rejects.toMatchObject({ cause: "local_file_blocked" });
    expect(snapshots()).toEqual([]);
  });

  it("a main frame the browser reports on a home file is refused with local_file_blocked, though the tab's recorded address was fine (P16)", async () => {
    backend.snapshotAnswer = () => ({ main: snap(fileUrl("secret.html"), "<p>HOME FILE</p>"), frames: [] });
    await expect(snapshotTab(ts, tab)).rejects.toMatchObject({ cause: "local_file_blocked" });
  });

  it("a frame on a blocked file is dropped from the answer, and the tab's other content is kept", async () => {
    backend.snapshotAnswer = () => ({
      main: snap("https://work.example/", article(3)),
      frames: [snap("https://ads.example.org/slot", "<p>ad</p>"), snap(fileUrl("secret.html"), "<p>HOME FILE</p>")],
    });
    const r = await snapshotTab(ts, tab);
    expect(r.frames.map((f) => f.url)).toEqual(["https://ads.example.org/slot"]);
    expect(JSON.stringify(r)).not.toContain("HOME FILE");
    expect(r.notes).toEqual(["left out: 1 frame on local files that are not read"]);
  });
});

describe("browser_read", () => {
  const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
  const call = (name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
    toolset.call(name, args, { session: toolSession, requestId: 1, resent: false });

  it("answers read_url's document form for the tab's snapshot, with the frame in place", async () => {
    backend.snapshotAnswer = () => ({
      main: snap("https://work.example/", article(3, '<iframe src="https://work.example/inner"></iframe>')),
      frames: [snap("https://work.example/inner", `<html><body><p>INNER FRAME ${SENT}</p></body></html>`)],
    });
    const e = parsed(await call("browser_read", { mode: "full" }));
    expect(e).toMatchObject({ ok: true, final_url: "https://work.example/", format: "html", via: "tab", tab });
    expect(e.data).toContain("INNER FRAME");
    expect(e.data).toContain("# Work page");
  });

  it("the second part comes from call_result with the first part's snapshot, not a new one", async () => {
    backend.snapshotAnswer = () => ({ main: snap("https://work.example/", article(1500)), frames: [] });
    const first = parsed(await call("browser_read", { max_chars: 5000 }));
    const page = first.page as { next_offset: number; hint: string; total_chars: number };
    expect(page.next_offset).toBeGreaterThan(1000);
    const id = /call_result \{"call_id": "(call_[0-9a-f]+)"/.exec(page.hint)?.[1];
    expect(id).toBeDefined();
    const next = parsed(await call("call_result", { call_id: id, offset: page.next_offset, max_chars: 5000 }));
    expect(next.ok).toBe(true);
    expect((first.data as string).length).toBe(page.next_offset);
    expect(typeof next.data).toBe("string");
    expect(snapshots()).toHaveLength(1);
    // The page changing meanwhile does not change the later part.
    backend.snapshotAnswer = () => ({ main: snap("https://work.example/", article(3)), frames: [] });
    const again = parsed(await call("call_result", { call_id: id, offset: page.next_offset + 100, max_chars: 5000 }));
    expect(again.page).toMatchObject({ offset: page.next_offset + 100 });
    expect(snapshots()).toHaveLength(1);
  });

  it("images: attach adds the page's images as image blocks", async () => {
    backend.snapshotAnswer = () => ({ main: snap("https://work.example/", article(3, '<p><img src="/a.png" alt="a picture"></p>')), frames: [] });
    const r = await call("browser_read", { images: "attach" });
    const blocks = r.content.filter((c) => c.type === "image");
    expect(blocks).toHaveLength(1);
    expect(parsed(r).images_attached).toEqual(["https://work.example/a.png"]);
  });

  it("is listed as a read-only tool", () => {
    const t = toolset.list(toolSession).find((x) => x.name === "browser_read");
    expect(t).toBeDefined();
    expect((t as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint).toBe(true);
  });

  it("a tab that is not the session's is tab_not_owned; without a session nothing is started", async () => {
    expect(parsed(await call("browser_read", { tab: 5 }))).toMatchObject({ ok: false, cause: "tab_not_owned" });
    const other = new Session({ id: "s2", client: "other-client", route: "local", capabilities: {} });
    const none = parsed(await toolset.call("browser_read", {}, { session: other, requestId: 1, resent: false }));
    expect(none).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
