// browser_shot (B2 Task 8): captureTab's size guards (layout metrics first, the 2000 px long side, the 5 MB PNG), the 15 s
// bound of one capture (P20), the guards of Sonbal's own path, and the tool's answer and audit. FakeBackend scripts the
// CDP answers; nothing touches a real browser.
import { createHash } from "node:crypto";
import { PNG } from "pngjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "../../../src/mcp/session.js";
import { Toolset } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { captureTab, SHOT_JPEG_QUALITY, SHOT_PNG_MAX, SHOT_TIMEOUT_MS } from "../../../src/web/control/shot.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { withCommandTimeout, type Backend } from "../../../src/web/control/types.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

/** A PNG with a real header of the given size, padded to `bytes`. */
function png(width: number, height: number, bytes = 80): Buffer {
  const b = Buffer.alloc(Math.max(bytes, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
/** A JPEG with a SOF0 header of the given size. */
function jpeg(width: number, height: number): Buffer {
  const b = Buffer.alloc(40);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0;
  b.writeUInt16BE(17, 4); b[6] = 8;
  b.writeUInt16BE(height, 7); b.writeUInt16BE(width, 9);
  return b;
}

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let toolset: Toolset;
let ts: ToolSession;
let tab: number;
/** How often a session asked for a backend (a browser start, when the extension is away). */
let picks = 0;

/**
 * What the page looks like: the viewport, the whole page (CSS px) and the device pixel ratio. Its screenshots are drawn
 * as a browser draws them: the clip (else the viewport) × the clip's scale × the ratio.
 */
function page(o: { vw?: number; vh?: number; cw?: number; ch?: number; dpr?: number } = {}): void {
  const vw = o.vw ?? 1280, vh = o.vh ?? 900;
  const ratio = o.dpr ?? 1;
  backend.answer("Page.captureScreenshot", (_t, _s, p) => {
    const clip = (p as { clip?: { width: number; height: number; scale?: number } } | undefined)?.clip;
    const s = clip?.scale ?? 1;
    return { data: png(Math.round((clip?.width ?? vw) * s * ratio), Math.round((clip?.height ?? vh) * s * ratio)).toString("base64") };
  });
  backend.answer("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: vw, clientHeight: vh, scale: 1 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: vw, clientHeight: vh },
    cssContentSize: { x: 0, y: 0, width: o.cw ?? vw, height: o.ch ?? vh },
  }));
  backend.answer("Runtime.evaluate", () => ({ result: { type: "number", value: o.dpr ?? 1 } }));
}
const shots = (): { params: Record<string, unknown> }[] => backend.sent.filter((s) => s.method === "Page.captureScreenshot").map((s) => ({ params: s.params as Record<string, unknown> }));

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock, config: "browser:\n  popups: chrome_default\n" });
  picks = 0;
  sessions = new ControlSessions(core, () => { picks++; return backend; });
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://work.example/")).tabId;
  page();
  backend.sent.length = 0;
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("captureTab", () => {
  it("a 1280x900 page is one PNG at scale 1; the layout metrics come first", async () => {
    const r = await captureTab(ts, tab, {});
    expect(backend.sent.map((s) => s.method)[0]).toBe("Page.getLayoutMetrics");
    expect(shots()).toHaveLength(1);
    expect(shots()[0]!.params).toEqual({ format: "png" });
    expect(r).toMatchObject({ mime: "image/png", width: 1280, height: 900, scale: 1, dpr: 1, notes: [] });
    const raw = png(1280, 900);
    expect(r.bytes).toBe(raw.length);
    expect(r.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
  });

  it("a page 3000 px wide is scaled to fit 2000 px, with the note", async () => {
    page({ vw: 3000, vh: 900 });
    backend.answer("Page.captureScreenshot", () => ({ data: png(1998, 599).toString("base64") }));
    const r = await captureTab(ts, tab, {});
    expect(r.scale).toBe(0.666);
    expect(r.notes).toEqual(["scaled to 0.666"]);
    // What cannot be shrunk here (this picture is only a header) is scaled by the browser.
    expect(shots().at(-1)!.params.clip).toEqual({ x: 0, y: 0, width: 3000, height: 900, scale: 0.666 });
  });

  it("a scaled picture is taken whole and shrunk here, so a line one px thin stays", async () => {
    page({ vw: 3000, vh: 60 });
    const whole = new PNG({ width: 3000, height: 60 });
    whole.data.fill(255);
    for (let x = 0; x < 3000; x++) whole.data.fill(0, (31 * 3000 + x) * 4, (31 * 3000 + x) * 4 + 3);
    backend.answer("Page.captureScreenshot", () => ({ data: PNG.sync.write(whole).toString("base64") }));
    const r = await captureTab(ts, tab, { scale: 0.5 });
    expect(shots()).toHaveLength(1);
    expect(shots()[0]!.params.clip).toEqual({ x: 0, y: 0, width: 3000, height: 60, scale: 1 });
    expect(r).toMatchObject({ scale: 0.5, width: 1500, height: 30, mime: "image/png" });
    const got = PNG.sync.read(Buffer.from(r.base64, "base64"));
    expect(Math.min(...Array.from({ length: 30 }, (_, y) => got.data[y * 1500 * 4]!))).toBeLessThan(140);
    expect((await captureTab(ts, tab, { scale: 0.5, format: "jpeg" })).mime).toBe("image/jpeg");
  });

  it("the device pixel ratio counts toward the long side", async () => {
    page({ vw: 1500, vh: 800, dpr: 2 });
    const r = await captureTab(ts, tab, {});
    expect(r).toMatchObject({ scale: 0.666, dpr: 2 });
  });

  it("full_page on a 60,907 px page captures the viewport only, once, with the note", async () => {
    page({ cw: 1280, ch: 60_907 });
    const r = await captureTab(ts, tab, { fullPage: true });
    expect(shots()).toHaveLength(1);
    expect(shots()[0]!.params).toEqual({ format: "png" });
    expect(r.notes).toEqual(["the page is 1280×60907 px; only the visible part was captured; capture it in parts with clip"]);
  });

  it("full_page on a page that fits captures all of it beyond the viewport", async () => {
    page({ cw: 1280, ch: 1800 });
    await captureTab(ts, tab, { fullPage: true });
    expect(shots()[0]!.params).toEqual({ format: "png", clip: { x: 0, y: 0, width: 1280, height: 1800, scale: 1 }, captureBeyondViewport: true });
  });

  it("clip captures that region, and jpeg asks for quality 60", async () => {
    backend.answer("Page.captureScreenshot", () => ({ data: jpeg(300, 200).toString("base64") }));
    const r = await captureTab(ts, tab, { clip: { x: 10, y: 20, width: 300, height: 200 }, format: "jpeg" });
    expect(shots()[0]!.params).toEqual({ format: "jpeg", quality: SHOT_JPEG_QUALITY, clip: { x: 10, y: 20, width: 300, height: 200, scale: 1 }, captureBeyondViewport: true });
    expect(r).toMatchObject({ mime: "image/jpeg", width: 300, height: 200 });
  });

  it("a 6 MB PNG is captured once more as a JPEG at quality 60, with a note", async () => {
    backend.answer("Page.captureScreenshot", (_t, _s, p) => ({
      data: ((p as { format: string }).format === "png" ? png(1280, 900, 6 * 1024 * 1024) : jpeg(1280, 900)).toString("base64"),
    }));
    const r = await captureTab(ts, tab, {});
    expect(shots().map((s) => s.params.format)).toEqual(["png", "jpeg"]);
    expect(shots()[1]!.params.quality).toBe(60);
    expect(r.mime).toBe("image/jpeg");
    expect(r.bytes).toBeLessThan(SHOT_PNG_MAX);
    expect(r.notes).toEqual([`the PNG was 6.0 MB, over 5.0 MB; captured again as JPEG (quality ${SHOT_JPEG_QUALITY})`]);
  });

  it("a capture that never answers fails at 15 s with unreachable; the next capture works", async () => {
    // The backend honours the bound as the extension and the pipe do (withCommandTimeout), on a fake clock.
    const send = backend.send.bind(backend);
    let hang = true;
    vi.spyOn(backend as Backend, "send").mockImplementation((tabId, sessionId, method, params, o) => {
      if (method === "Page.captureScreenshot" && hang) {
        const never = new Promise<never>(() => {});
        return o?.timeoutMs !== undefined ? withCommandTimeout(never, o.timeoutMs, method, tabId) : never;
      }
      return send(tabId, sessionId, method, params);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = captureTab(ts, tab, {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(SHOT_TIMEOUT_MS);
    const e = await first;
    expect(e).toMatchObject({ cause: "unreachable", message: "the capture did not finish within 15 s" });
    vi.useRealTimers();
    expect(ts.session.unresponsiveCause(tab)).toBeUndefined();
    hang = false;
    expect((await captureTab(ts, tab, {})).mime).toBe("image/png");
  });

  it("a tab with nothing new to draw is made to draw a frame, by a screencast that is stopped again", async () => {
    let drawn: (v: unknown) => void = () => {};
    backend.answer("Page.captureScreenshot", () => new Promise((r) => { drawn = r; }));
    backend.answer("Page.startScreencast", () => { drawn({ data: png(1280, 900).toString("base64") }); return {}; });
    expect(await captureTab(ts, tab, {})).toMatchObject({ width: 1280, height: 900 });
    await vi.waitFor(() => expect(backend.sent.map((s) => s.method).filter((m) => m.startsWith("Page.") && m !== "Page.getLayoutMetrics"))
      .toEqual(["Page.captureScreenshot", "Page.startScreencast", "Page.stopScreencast"]));
  });

  it("a capture that answers in time starts no screencast; one that cannot start does not fail the capture", async () => {
    await captureTab(ts, tab, {});
    expect(backend.sent.some((s) => s.method.includes("Screencast"))).toBe(false);
    backend.answer("Page.captureScreenshot", async () => { await new Promise((r) => setTimeout(r, 500)); return { data: png(1280, 900).toString("base64") }; });
    backend.answer("Page.startScreencast", () => { throw new Error("not here"); });
    expect((await captureTab(ts, tab, {})).width).toBe(1280);
  });

  it("a capture that Chrome dropped is asked for again; one that failed is not", async () => {
    let asked = 0;
    backend.answer("Page.captureScreenshot", () => (++asked === 1 ? new Promise(() => undefined) : { data: png(1280, 900).toString("base64") }));
    expect((await captureTab(ts, tab, {})).width).toBe(1280);
    expect(asked).toBe(2);
    asked = 0;
    backend.answer("Page.captureScreenshot", () => { asked++; throw new Error("no such tab"); });
    await expect(captureTab(ts, tab, {})).rejects.toThrow("no such tab");
    expect(asked).toBe(1);
  }, 10_000);

  it("two captures at once share the screencast; a tab that is being recorded keeps its own", async () => {
    const wait: Array<(v: unknown) => void> = [];
    const casts = (): string[] => backend.sent.map((s) => s.method).filter((m) => m.includes("Screencast"));
    backend.answer("Page.captureScreenshot", () => new Promise((r) => { wait.push(r); }));
    const image = { data: png(1280, 900).toString("base64") };
    const both = [captureTab(ts, tab, {}), captureTab(ts, tab, {})];
    await new Promise((r) => setTimeout(r, 450));
    wait[0]!(image); await both[0];
    expect(casts()).toEqual(["Page.startScreencast"]);
    wait[1]!(image); await both[1];
    await vi.waitFor(() => expect(casts()).toEqual(["Page.startScreencast", "Page.stopScreencast"]));

    await ts.session.command(tab, "Page.startScreencast", {});
    backend.sent.length = 0;
    const third = captureTab(ts, tab, {});
    await new Promise((r) => setTimeout(r, 450));
    wait[2]!(image); await third;
    expect(casts()).toEqual([]);
  });

  it("a JPEG still over 5 MB, asked for or retried, gets a note", async () => {
    backend.answer("Page.captureScreenshot", () => ({ data: Buffer.concat([jpeg(1280, 900), Buffer.alloc(6 * 1024 * 1024)]).toString("base64") }));
    const r = await captureTab(ts, tab, { format: "jpeg" });
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatch(/^the JPEG is \d+\.\d MB, over 5\.0 MB; capture a smaller part/);
  });

  it("dpr comes from the layout metrics when they give it; unreadable dpr is assumed 1 with a hint", async () => {
    backend.answer("Page.getLayoutMetrics", () => ({
      visualViewport: { clientWidth: 2560 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900 },
      cssContentSize: { width: 1280, height: 900 },
    }));
    backend.answer("Page.captureScreenshot", (_t, _s, p) => {
      const sc = (p as { clip?: { scale?: number } }).clip?.scale ?? 1;
      return { data: png(Math.round(1280 * sc * 2), Math.round(900 * sc * 2)).toString("base64") };
    });
    expect((await captureTab(ts, tab, {})).dpr).toBe(2);
    expect(backend.sent.map((s) => s.method)).not.toContain("Runtime.evaluate");
    page();
    backend.answer("Runtime.evaluate", () => ({ result: { type: "undefined" } }));
    const r = await captureTab(ts, tab, {});
    expect(r.dpr).toBe(1);
    expect(r.notes[0]).toMatch(/device pixel ratio could not be read and 1 is assumed/);
  });

  it("an emulated device scale factor the layout metrics do not show is read from the image (Chrome 158, Task 28 e2e)", async () => {
    // Emulation.setDeviceMetricsOverride {640x480, deviceScaleFactor 2} on a 1.5 screen: the metrics keep 1.5, the image is 2x.
    backend.answer("Page.getLayoutMetrics", () => ({
      visualViewport: { clientWidth: 960 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 640, clientHeight: 480 },
      cssContentSize: { width: 640, height: 480 },
    }));
    backend.answer("Page.captureScreenshot", () => ({ data: png(1280, 960).toString("base64") }));
    backend.answer("Runtime.evaluate", () => ({ result: { type: "number", value: 2 } }));
    const r = await captureTab(ts, tab, {});
    expect(r).toMatchObject({ width: 1280, height: 960, scale: 1, dpr: 2 });
    expect(shots()).toHaveLength(1);
  });

  it("an image off by a scrollbar's width keeps the metrics' ratio and asks the page nothing; a page that agrees with the metrics keeps it too", async () => {
    backend.answer("Page.getLayoutMetrics", () => ({
      visualViewport: { clientWidth: 1250 * 1.5 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1250, clientHeight: 800 },
      cssContentSize: { width: 1250, height: 800 },
    }));
    // The viewport's width leaves out a 15 px scrollbar; the image has it.
    backend.answer("Page.captureScreenshot", () => ({ data: png(Math.round(1265 * 1.5), 1200).toString("base64") }));
    expect((await captureTab(ts, tab, {})).dpr).toBe(1.5);
    expect(backend.sent.map((s) => s.method)).not.toContain("Runtime.evaluate");
    backend.answer("Page.captureScreenshot", () => ({ data: png(2500, 1600).toString("base64") }));
    backend.answer("Runtime.evaluate", () => ({ result: { type: "number", value: 1.5 } }));
    expect((await captureTab(ts, tab, {})).dpr).toBe(1.5);
  });

  it("a measured ratio that takes the long side past 2000 px captures again, scaled to fit, with the note", async () => {
    backend.answer("Page.getLayoutMetrics", () => ({
      visualViewport: { clientWidth: 1200 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1200, clientHeight: 800 },
      cssContentSize: { width: 1200, height: 800 },
    }));
    backend.answer("Page.captureScreenshot", (_t, _s, p) => {
      const s = ((p as { clip?: { scale?: number } }).clip?.scale) ?? 1;
      return { data: png(Math.round(1200 * 2 * s), Math.round(800 * 2 * s)).toString("base64") };
    });
    backend.answer("Runtime.evaluate", () => ({ result: { type: "number", value: 2 } }));
    const r = await captureTab(ts, tab, {});
    expect(shots()).toHaveLength(3);
    expect(r).toMatchObject({ dpr: 2, scale: 0.833, width: 1999 });
    expect(r.notes.join(" ")).toMatch(/scaled to 0\.833/);
  });

  it("a tab on a blocked local file is refused with local_file_blocked, and nothing is captured", async () => {
    const file = pathToFileURL(join(core.paths.home, "vault", "x")).href;
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: "F", loaderId: "L", url: file }, type: "Navigation" } });
    await expect(captureTab(ts, tab, {})).rejects.toMatchObject({ cause: "local_file_blocked" });
    expect(shots()).toEqual([]);
  });
});

describe("browser_shot", () => {
  const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
  const call = (args: Record<string, unknown>): Promise<CallToolResult> =>
    toolset.call("browser_shot", args, { session: new Session({ id: "s1", client: "claude-code", route: "local", capabilities: {} }), requestId: 1, resent: false });

  it("answers an image block and the coordinate note; the audit keeps bytes and the hash, never the image", async () => {
    page({ dpr: 2 });
    backend.answer("Page.captureScreenshot", () => ({ data: png(1999, 1406, 4000).toString("base64") }));
    const r = await call({ tab });
    const env = parsed(r);
    expect(env.ok).toBe(true);
    expect(env.data).toMatchObject({ tab, url: "https://work.example/", width: 1999, height: 1406, scale: 0.781, dpr: 2, css_px: "CSS px = image px ÷ 0.781 ÷ 2" });
    expect(r.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    const raw = png(1999, 1406, 4000);
    const rec = readAll(core.paths.audit).split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>).find((x) => x.tool === "browser_shot")!;
    const body = rec.body as { received: { summary: unknown } };
    expect(body.received.summary).toEqual({ bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex") });
    expect(readAll(core.paths.audit)).not.toContain(raw.toString("base64").slice(0, 40));
  });

  it("is registered through browserSpec as a read-only tool", () => {
    const t = toolset.list(new Session({ id: "s1", client: "claude-code", route: "local", capabilities: {} })).find((x) => x.name === "browser_shot");
    // tools.exposure all lists the browser tools whether or not this computer has a browser (P23 hides them otherwise).
    expect(t?.annotations?.readOnlyHint).toBe(true);
  });

  it("refuses bad arguments with bad_request", async () => {
    expect(parsed(await call({ tab, scale: 3 }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parsed(await call({ tab, clip: { x: 0, y: 0, width: 0, height: 5 } }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("without a session it starts no browser: the answer says how to start one, and bad arguments are refused first (I1)", async () => {
    const fresh: SessionKey = { client: "local|claude-code", name: "fresh" };
    const before = picks;
    const none = parsed(await call({ session: "fresh" }));
    expect(none).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no browser session") });
    expect((none.next_steps as string[]).at(-1)).toContain("browser_tabs new <url>");   // before it, the open sessions of the same app
    const badScale = parsed(await call({ session: "fresh", scale: 3 }));
    expect(badScale).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("scale must be") });
    expect(tools.get(fresh)).toBeUndefined();
    expect(picks).toBe(before);
  });

  it("a bad argument on an open session is refused before the line: nothing is sent to the tab (I1)", async () => {
    const r = parsed(await call({ tab, scale: 3 }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("nothing was done") });
    expect(backend.sent).toEqual([]);
  });

  it("the layout metrics request is bound by the call's timeout_ms (m1)", async () => {
    vi.spyOn(backend as Backend, "send").mockImplementation((_tabId, _sid, method) => (method === "Page.getLayoutMetrics" ? new Promise<never>(() => {}) : Promise.resolve({})));
    const started = Date.now();
    const r = parsed(await call({ tab, timeout_ms: 150 }));
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("time limit") });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ts.session.unresponsiveCause(tab)).toBeUndefined();
  });
});
