import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { BRAND } from "../../../src/brand.js";
import { CallQueue } from "../../../src/core/calls.js";
import { DEFAULT_CONFIG, type Config } from "../../../src/core/config.js";
import { createCore } from "../../../src/core/index.js";
import { SonbalError } from "../../../src/core/types.js";
import { startHttp } from "../../../src/daemon/http.js";
import { VERSION } from "../../../src/version.js";
import { serveExtension, type Connection } from "../../../src/web/extension/hub.js";
import type { Pairing } from "../../../src/web/extension/pairings.js";
import { EXTENSION_IDS } from "../../../src/web/extension/protocol.js";
import {
  ExtensionRenderer, MISS_MEMORY_MS, SKIP_DETAIL, isExcludedHost, type ExtensionHubLike, type ExtensionRendererCore, type LaunchIfNeeded,
} from "../../../src/web/extension/renderer.js";
import { CONNECT_WAIT_MS } from "../../../src/web/waits.js";
import { userBrowserLauncher } from "../../../src/web/extension/launch.js";
import { SAME_SITE_BUSY } from "../../../src/web/extension/wire.js";
import { MIN_RENDER_MS, NOTE_MAX_CHARS, NOTES_MAX, type RenderRequest } from "../../../src/web/render-types.js";
import { fakeClock } from "../../helpers/clock.js";
import { handshake } from "../../helpers/fake-extension.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";
import { tmpHome } from "../../helpers/tmp-home.js";
import { blockAdminRequests } from "../../helpers/admin-block.js";

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

const REQ: RenderRequest = { url: "https://news.example.com/a?b=1", timeout_ms: 30_000, max_bytes: 1_000_000, denyPrivate: false };
const CHROME = { name: "chrome", version: "157.0.7000.12" } as const;
const EDGE = { name: "edge", version: "140.0.3000.1" } as const;
const OK_RESULT = { final_url: REQ.url, status: 200, title: "A", challenge: "none", kind: "html", html: "<p>hi</p>" };

const DETAIL = {
  notInstalled: "not installed",
  dedicated: "skipped (web.browser.use is dedicated)",
  deny: "skipped (private addresses are denied; your own browser cannot be filtered)",
  excluded: "skipped (host in web.browser.exclude)",
  pending: `waiting for you to accept the extension (admin page or ${BRAND.cli} browser status)`,
  waitedNo: "not connected after 35 s (browser started: no)",
  waitedYes: "not connected after 35 s (browser started: yes)",
  notLaunched: "not connected (browser not running; web.browser.launch is false)",
  recentMiss: "not connected (no wait: a 35 s wait less than 2 min ago failed)",
};

const pairing = (id: string, browser: Pairing["browser"], last_seen: number): Pairing =>
  ({ id, name: browser.name, browser: { ...browser }, created: 0, last_seen });
const connection = (p: Pairing, since: number): Connection => ({ pairing: p, browser: { ...p.browser }, build: VERSION, since, lastSignal: since });

/** A hub without sockets: pairings, connections and pending ones set by the test; waits and requests recorded. */
function fakeHub() {
  const state = {
    pairings: [] as Pairing[],
    pinned: undefined as string | undefined,
    connected: [] as Connection[],
    pending: [] as { key: string; browser: Pairing["browser"]; at: number }[],
    waits: [] as number[],
    /** What a wait gives (default: nothing connects). */
    onWait: async (_ms: number, _signal?: AbortSignal): Promise<Connection | undefined> => undefined,
    requests: [] as { conn: Connection; op: string; payload: Record<string, unknown>; timeoutMs: number }[],
    cancels: [] as string[],
    /** The extension's answer (default: OK_RESULT). */
    answer: async (_payload: Record<string, unknown>, _signal?: AbortSignal): Promise<unknown> => OK_RESULT,
  };
  const hub: ExtensionHubLike = {
    pairings: { list: () => state.pairings, pinned: () => state.pinned },
    pick: () => state.connected.reduce<Connection | undefined>((b, c) => (b === undefined || c.since > b.since ? c : b), undefined),
    pending: () => state.pending,
    waitForConnection: (ms, signal) => { state.waits.push(ms); return state.onWait(ms, signal); },
    request: (conn, op, payload, o) => {
      state.requests.push({ conn, op, payload, timeoutMs: o.timeoutMs });
      const id = `r${state.requests.length}`;
      return new Promise((resolve, reject) => {
        o.signal?.addEventListener("abort", () => { state.cancels.push(id); reject(new SonbalError("unreachable", "the request was cancelled by the caller")); }, { once: true });
        state.answer(payload, o.signal).then(resolve, reject);
      });
    },
  };
  return { hub, state };
}

function fakeCore(browser: Partial<Config["web"]["browser"]> = {}, selfOrigins?: Set<string>) {
  const clock = fakeClock();
  const warnings: string[] = [];
  const config: Config = { ...DEFAULT_CONFIG, web: { ...DEFAULT_CONFIG.web, browser: { ...DEFAULT_CONFIG.web.browser, ...browser } }, ...(selfOrigins ? { admin: { ...DEFAULT_CONFIG.admin, block_requests: true } } : {}) };
  const queue = new CallQueue();
  const core = {
    config: { get: () => config }, clock, log: { info() {}, warn: (m: string) => warnings.push(m), error() {} }, queue,
    ...(selfOrigins ? { selfOrigins } : {}),
  } as unknown as ExtensionRendererCore;
  return { core, clock, config, warnings, queue };
}

/** The SonbalError a render failed with. */
async function failure(p: Promise<unknown>): Promise<SonbalError> {
  try { await p; } catch (e) { if (e instanceof SonbalError) return e; throw e; }
  throw new Error("the render did not fail");
}

describe("ExtensionRenderer: when the user's browser cannot read, it skips with the step detail", () => {
  it("is the extension renderer, authoritative", () => {
    const { core } = fakeCore();
    const r = new ExtensionRenderer(core, { hub: fakeHub().hub });
    expect([r.id, r.authoritative, r.label]).toEqual(["extension", true, "your browser"]);
  });

  it("not installed: no pairing and none pending, at once and without a wait", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const e = await failure(new ExtensionRenderer(core, { hub }).render(REQ));
    expect(e.cause).toBe("unreachable");
    expect(e.message).toBe(DETAIL.notInstalled);
    expect(e.extra).toMatchObject({ skip: true, extension: "not_installed" });
    expect(state.waits).toEqual([]);
  });

  it("web.browser.use: dedicated skips even a connected extension", async () => {
    const { core } = fakeCore({ use: "dedicated" });
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const e = await failure(new ExtensionRenderer(core, { hub }).render(REQ));
    expect([e.message, e.extra.skip, e.extra.extension]).toEqual([DETAIL.dedicated, true, "dedicated"]);
    expect(state.requests).toEqual([]);
  });

  it("network.private_addresses: deny skips it (the user's browser cannot be filtered)", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const e = await failure(new ExtensionRenderer(core, { hub }).render({ ...REQ, denyPrivate: true }));
    expect([e.message, e.extra.skip, e.extra.extension]).toEqual([DETAIL.deny, true, "deny"]);
    expect(state.requests).toEqual([]);
  });

  it("an excluded host and its subdomains are skipped; a host that only ends in the same letters is not", async () => {
    const { core } = fakeCore({ exclude: ["example.com"] });
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    for (const url of ["https://example.com/", "https://news.example.com/a", "https://NEWS.Example.com./x"]) {
      const e = await failure(r.render({ ...REQ, url }));
      expect([e.message, e.extra.skip, e.extra.extension], url).toEqual([DETAIL.excluded, true, "excluded"]);
    }
    expect(state.requests).toEqual([]);
    state.answer = async () => ({ ...OK_RESULT, final_url: "https://notexample.com/" });
    await r.render({ ...REQ, url: "https://notexample.com/" });
    expect(state.requests).toHaveLength(1);
  });

  it("isExcludedHost matches the host and its subdomains only", () => {
    expect(isExcludedHost("example.com", ["example.com"])).toBe(true);
    expect(isExcludedHost("a.b.example.com", ["example.com"])).toBe(true);
    expect(isExcludedHost("badexample.com", ["example.com"])).toBe(false);
    expect(isExcludedHost("example.com", ["mail.example.com"])).toBe(false);
    expect(isExcludedHost("example.com", [])).toBe(false);
  });

  it("an extension waiting for the user to accept it gives the pending detail", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pending.push({ key: "k1", browser: { ...EDGE }, at: 1 });
    const e = await failure(new ExtensionRenderer(core, { hub }).render(REQ));
    expect([e.message, e.extra.skip, e.extra.extension]).toEqual([DETAIL.pending, true, "pending"]);
    expect(state.waits).toEqual([]);
  });

  it("a paired one that does not connect while another waits to be accepted: the pending detail after the wait", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    state.pending.push({ key: "k1", browser: { ...EDGE }, at: 1 });
    const e = await failure(new ExtensionRenderer(core, { hub }).render(REQ));
    expect([e.message, e.extra.extension]).toEqual([DETAIL.pending, "pending"]);
    expect(state.waits).toEqual([CONNECT_WAIT_MS]);
  });
});

describe("ExtensionRenderer: waiting for a paired extension that is not connected", () => {
  it("waits 35 s once; a second render within 2 min skips without waiting; after 2 min it waits again", async () => {
    const { core, clock } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    const launched: string[] = [];
    const launchIfNeeded: LaunchIfNeeded = async (p) => { launched.push(p.id); return { started: false, running: true }; };
    const r = new ExtensionRenderer(core, { hub, launchIfNeeded });

    const first = await failure(r.render(REQ));
    expect([first.message, first.extra.skip, first.extra.extension]).toEqual([DETAIL.waitedNo, true, "not_connected"]);
    expect(state.waits).toEqual([35_000]);
    expect(launched).toEqual(["p1"]);

    clock.advance(MISS_MEMORY_MS - 1);
    const second = await failure(r.render(REQ));
    expect([second.message, second.extra.skip, second.extra.extension]).toEqual([DETAIL.recentMiss, true, "not_connected"]);
    expect(state.waits).toHaveLength(1);
    expect(launched).toHaveLength(1);   // not started again either

    clock.advance(1);
    expect((await failure(r.render(REQ))).message).toBe(DETAIL.waitedNo);
    expect(state.waits).toHaveLength(2);
  });

  it("says the browser was started when the launcher started it", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("old", CHROME, 1), pairing("new", EDGE, 5));
    const launched: string[] = [];
    const r = new ExtensionRenderer(core, { hub, launchIfNeeded: async (p) => { launched.push(p.id); return { started: true, running: true }; } });
    expect((await failure(r.render(REQ))).message).toBe(DETAIL.waitedYes);
    expect(launched).toEqual(["new"]);   // the most recent pairing
    state.pinned = "old";
    const r2 = new ExtensionRenderer(core, { hub, launchIfNeeded: async (p) => { launched.push(p.id); return { started: true, running: true }; } });
    await failure(r2.render(REQ));
    expect(launched).toEqual(["new", "old"]);   // the pinned one wins
  });

  it("tells the hub how each wait ended (browser status shows a start that did not connect)", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const notes: Array<[string, boolean, boolean]> = [];
    hub.noteWait = (id, started, connected) => { notes.push([id, started, connected]); };
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    await failure(new ExtensionRenderer(core, { hub, launchIfNeeded: async () => ({ started: true, running: true }) }).render(REQ));
    state.onWait = async () => connection(p, 2);
    await new ExtensionRenderer(core, { hub, launchIfNeeded: async () => ({ started: false, running: true }) }).render(REQ);
    expect(notes).toEqual([["p1", true, false], ["p1", false, true]]);
  });

  it("does not wait when the browser is not running and web.browser.launch is false", async () => {
    const { core } = fakeCore({ launch: false });
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    const r = new ExtensionRenderer(core, { hub, launchIfNeeded: async () => ({ started: false, running: false }) });
    const e = await failure(r.render(REQ));
    expect([e.message, e.extra.skip, e.extra.extension]).toEqual([DETAIL.notLaunched, true, "not_connected"]);
    expect(state.waits).toEqual([]);
  });

  it("still waits when the browser runs (its extension reconnects on its own), with launch false", async () => {
    const { core } = fakeCore({ launch: false });
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    const r = new ExtensionRenderer(core, { hub, launchIfNeeded: async () => ({ started: false, running: true }) });
    expect((await failure(r.render(REQ))).message).toBe(DETAIL.waitedNo);
    expect(state.waits).toEqual([35_000]);
  });

  it("hands the read's signal to the launcher; a read cancelled while the browser starts ends cancelled, without a wait", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    const ac = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const r = new ExtensionRenderer(core, { hub, launchIfNeeded: async (_p, signal) => { signals.push(signal); ac.abort(); return { started: false, running: false }; } });
    const e = await failure(r.render(REQ, ac.signal));
    expect(signals).toEqual([ac.signal]);
    expect(e.message).toBe("the read was cancelled by the caller");
    expect(state.waits).toEqual([]);
  });

  it("with the user browser launcher (launch true): started without a process check, and the step says so", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push({ ...pairing("p1", CHROME, 1), profile: "Profile 1" });
    const launches: string[] = [];
    const checks: string[] = [];
    const launchIfNeeded = userBrowserLauncher(core, {
      isRunning: async (kind) => { checks.push(kind); return true; },
      find: (kind) => ({ path: "/opt/chrome", kind }),
      launch: (found, profile) => { launches.push(`${found.path} ${profile ?? ""}`); },
    });
    const e = await failure(new ExtensionRenderer(core, { hub, launchIfNeeded }).render(REQ));
    expect(e.message).toBe(DETAIL.waitedYes);
    expect(launches).toEqual(["/opt/chrome Profile 1"]);
    expect(checks).toEqual([]);
    expect(state.waits).toEqual([35_000]);
  });

  it("the default launcher assumes the browser runs, so the wait happens", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    expect((await failure(new ExtensionRenderer(core, { hub }).render(REQ))).message).toBe(DETAIL.waitedNo);
    expect(state.waits).toEqual([35_000]);
  });

  it("reads in the extension that connects during the wait, and forgets an earlier miss", async () => {
    const { core, clock } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    const r = new ExtensionRenderer(core, { hub });
    await failure(r.render(REQ));
    clock.advance(MISS_MEMORY_MS);
    const conn = connection(p, 2);
    state.onWait = async () => conn;
    const res = await r.render(REQ);
    expect(res.html).toBe("<p>hi</p>");
    expect(state.requests.map((q) => q.conn)).toEqual([conn]);
    state.onWait = async () => undefined;
    clock.advance(1000);
    expect((await failure(r.render(REQ))).message).toBe(DETAIL.waitedNo);   // waited again: the success cleared the miss
    expect(state.waits).toHaveLength(3);
  });

  it("an abort during the wait ends the render as cancelled (not a skip) and is not remembered as a miss", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    state.pairings.push(pairing("p1", CHROME, 1));
    const ac = new AbortController();
    state.onWait = (_ms, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
    const r = new ExtensionRenderer(core, { hub });
    const p = failure(r.render(REQ, ac.signal));
    ac.abort();
    const e = await p;
    expect(e.cause).toBe("unreachable");
    expect(e.extra.skip).toBeUndefined();
    state.onWait = async () => undefined;
    expect((await failure(r.render(REQ))).message).toBe(DETAIL.waitedNo);   // a real wait, not the recent-miss skip
  });
});

describe("ExtensionRenderer: reading through a connected extension (fake hub)", () => {
  it("carries the extension's content image count; absent or malformed is unknown, not zero", async () => {
    const { core } = fakeCore({});
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    state.answer = async () => ({ ...OK_RESULT, meaningfulImages: 3 });
    expect((await r.render(REQ)).meaningfulImages).toBe(3);
    state.answer = async () => ({ ...OK_RESULT });
    expect((await r.render(REQ)).meaningfulImages).toBeUndefined();
    state.answer = async () => ({ ...OK_RESULT, meaningfulImages: "many" });
    expect((await r.render(REQ)).meaningfulImages).toBeUndefined();
  });

  it("carries the extension's notes (frames that did not answer), and nothing malformed", async () => {
    const { core } = fakeCore({});
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    state.answer = async () => ({ ...OK_RESULT, notes: ["2 frames did not answer in 3 s", 7] });
    expect((await r.render(REQ)).notes).toEqual(["2 frames did not answer in 3 s"]);
    state.answer = async () => ({ ...OK_RESULT, notes: "x" });
    expect((await r.render(REQ)).notes).toBeUndefined();
    state.answer = async () => ({ ...OK_RESULT, notes: Array.from({ length: 40 }, () => "n".repeat(900)) });
    const capped = (await r.render(REQ)).notes!;
    expect(capped).toHaveLength(NOTES_MAX);
    expect(capped.every((n) => n.length === NOTE_MAX_CHARS)).toBe(true);
  });

  it("the renderer turns the extension's SAME_SITE_BUSY answer into a busy skip, and leaves other failures as they are", async () => {
    const { core } = fakeCore({});
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    state.answer = async () => { throw new SonbalError("unreachable", SAME_SITE_BUSY); };
    const e = await failure(r.render(REQ));
    expect(e).toMatchObject({ cause: "unreachable", message: SAME_SITE_BUSY, extra: { skip: true, extension: "busy" } });
    state.answer = async () => { throw new SonbalError("unreachable", "the read did not finish within 30 s"); };
    expect((await failure(r.render(REQ))).extra.skip).toBeUndefined();
  });

  it("carries refused only with an unresolved challenge", async () => {
    const { core } = fakeCore({});
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    state.answer = async () => ({ ...OK_RESULT, challenge: "unresolved", refused: true });
    expect((await r.render(REQ)).refused).toBe(true);
    state.answer = async () => ({ ...OK_RESULT, challenge: "none", refused: true });
    expect((await r.render(REQ)).refused).toBeUndefined();
  });

  it("sends only the read's url, wait, timeout, size cap and exclude list; maps the result with its frames", async () => {
    const { core } = fakeCore({ exclude: ["mail.example.org"] });
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    state.answer = async () => ({
      ...OK_RESULT, final_url: "https://news.example.com/b", frames: [{ url: "https://news.example.com/f", html: "<p>f</p>" }, { url: 3 }],
      extra_field: "dropped",
    });
    const r = new ExtensionRenderer(core, { hub });
    expect(r.label).toBe("your Chrome");
    const res = await r.render({ ...REQ, wait: { until: "networkidle", extra_ms: 500 }, onProgress: () => {}, visible: true });
    expect(res).toEqual({
      final_url: "https://news.example.com/b", status: 200, title: "A", challenge: "none", kind: "html", html: "<p>hi</p>",
      frames: [{ url: "https://news.example.com/f", html: "<p>f</p>" }],
    });
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]!.op).toBe("read");
    expect(state.requests[0]!.payload).toEqual({
      req: { url: REQ.url, wait: { until: "networkidle", extra_ms: 500 }, timeout_ms: 30_000, max_bytes: 1_000_000, exclude: ["mail.example.org"] },
    });
    // The navigation, the extra wait, a bot check's 30 s, the 15 s a list may take to load and a margin.
    expect(state.requests[0]!.timeoutMs).toBe(30_000 + 500 + 30_000 + 15_000 + 2_000 + 10_000);
  });

  it("the request's timeout follows the deadline", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    const deadline = Date.now() + 20_000;
    await r.render({ ...REQ, deadline });
    expect((state.requests[0]!.payload.req as Msg).deadline_ms).toBe(deadline);
    expect(state.requests[0]!.timeoutMs).toBeGreaterThan(19_000);
    expect(state.requests[0]!.timeoutMs).toBeLessThanOrEqual(20_000);
    // A deadline further away than today's sum changes nothing; none sends no deadline_ms.
    await r.render({ ...REQ, deadline: Date.now() + 10 * 60_000 });
    expect(state.requests[1]!.timeoutMs).toBe(30_000 + 30_000 + 15_000 + 2_000 + 10_000);
    await r.render(REQ);
    expect(state.requests[2]!.payload.req).not.toHaveProperty("deadline_ms");
  });

  it("a deadline that is already past (or within the extension's 2 s) is a skip: nothing is sent", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    for (const deadline of [Date.now() - 1_000, Date.now() + 1_500]) {
      const e = await r.render({ ...REQ, deadline }).catch((x: unknown) => x);
      expect(e).toMatchObject({ cause: "unreachable", message: SKIP_DETAIL.noTime, extra: { skip: true } });
    }
    expect(state.requests).toHaveLength(0);
  });

  it("carries the extension's stage timings with the result, and drops malformed ones", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    state.answer = async () => ({ ...OK_RESULT, stages: [{ stage: "load", ms: 1200 }, { stage: "wait_text", ms: 3400, chars: 812 }, { stage: "nope", ms: 1 }, { stage: "scroll", ms: -1 }] });
    expect((await r.render(REQ)).stages).toEqual([{ stage: "load", ms: 1200 }, { stage: "wait_text", ms: 3400, chars: 812 }]);
    state.answer = async () => ({ ...OK_RESULT });
    expect((await r.render(REQ)).stages).toBeUndefined();
  });

  it("a read that a redirect ended on an excluded host is skipped, its page not handed back", async () => {
    const { core } = fakeCore({ exclude: ["mail.example.org"] });
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    state.answer = async () => ({ ...OK_RESULT, final_url: "https://box.MAIL.example.org./inbox", html: "<p>signed-in mail</p>" });
    const e = await failure(new ExtensionRenderer(core, { hub }).render({ ...REQ, url: "https://a.example/r?to=https://mail.example.org/" }));
    expect([e.message, e.extra.skip, e.extra.extension]).toEqual([DETAIL.excluded, true, "excluded"]);
    expect(e.message).not.toContain("signed-in");
    expect(state.requests).toHaveLength(1);   // the request host itself was not excluded
  });

  it("drops frames of an excluded host or of the admin page", async () => {
    const admin = "http://127.0.0.1:7662";
    const { core, warnings } = fakeCore({ exclude: ["bank.example"] }, new Set([admin]));
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const kept = { url: "https://news.example.com/f", html: "<p>f</p>" };
    state.answer = async () => ({
      ...OK_RESULT,
      frames: [kept, { url: "https://login.bank.example/w", html: "<p>balance</p>" }, { url: `${admin}/approvals`, html: "<p>queue</p>" }],
    });
    const r = new ExtensionRenderer(core, { hub });
    expect((await r.render(REQ)).frames).toEqual([kept]);
    expect(warnings).toEqual([]);   // a dropped frame is not a refused read

    state.answer = async () => ({ ...OK_RESULT, frames: [{ url: `${admin}/`, html: "<p>queue</p>" }] });
    expect(await r.render(REQ)).not.toHaveProperty("frames");
  });

  it("a malformed result is an upstream error", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    for (const bad of [null, { ...OK_RESULT, final_url: 1 }, { ...OK_RESULT, challenge: "maybe" }, { ...OK_RESULT, kind: "html", html: undefined }, { ...OK_RESULT, kind: "file" }]) {
      state.answer = async () => bad;
      const e = await failure(r.render(REQ));
      expect(e.cause, JSON.stringify(bad)).toBe("upstream_error");
      expect(e.extra.skip).toBeUndefined();
    }
  });

  it("refuses an address that is not http or https without sending it to the browser", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const r = new ExtensionRenderer(core, { hub });
    for (const url of ["file:///etc/hosts", "chrome://settings", "not a url"]) {
      expect((await failure(r.render({ ...REQ, url }))).cause, url).toBe("bad_request");
    }
    expect(state.requests).toEqual([]);
  });

  it("an abort while reading tells the extension to cancel", async () => {
    const { core } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    state.answer = () => new Promise(() => {});
    const ac = new AbortController();
    const pending = failure(new ExtensionRenderer(core, { hub }).render(REQ, ac.signal));
    await new Promise((r) => setImmediate(r));
    ac.abort();
    expect((await pending).cause).toBe("unreachable");
    expect(state.cancels).toEqual(["r1"]);
  });
});

describe("ExtensionRenderer: the same-site line is the daemon's (core.queue extension|<pairing>|<host>)", () => {
  const A = "https://news.example.com/a";
  const B = "https://news.example.com/b";
  const C = "https://news.example.com/c";
  const KEY = "extension|p1|news.example.com";
  const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

  /** A connected Chrome (pairing p1) whose answers the test releases by url. */
  function held() {
    const { core, queue } = fakeCore();
    const { hub, state } = fakeHub();
    const p = pairing("p1", CHROME, 1);
    state.pairings.push(p);
    state.connected.push(connection(p, 1));
    const release = new Map<string, () => void>();
    state.answer = (payload) => {
      const url = (payload.req as Msg).url as string;
      return new Promise((ok) => { release.set(url, () => ok({ ...OK_RESULT, final_url: url })); });
    };
    const sent = (): string[] => state.requests.map((q) => (q.payload.req as Msg).url as string);
    return { r: new ExtensionRenderer(core, { hub }), state, queue, release, sent, p };
  }

  it("two reads of one host: the second waits in the daemon line, and nothing is sent for it until the first answers", async () => {
    const { r, queue, release, sent } = held();
    const first = r.render({ ...REQ, url: A });
    const second = r.render({ ...REQ, url: B });
    await tick();
    expect(sent()).toEqual([A]);
    expect(queue.pending(KEY)).toMatchObject({ running: { label: "news.example.com" }, waiting: 1 });
    release.get(A)!();
    expect((await first).final_url).toBe(A);
    await tick();
    expect(sent()).toEqual([A, B]);
    release.get(B)!();
    expect((await second).final_url).toBe(B);
    expect(queue.pending(KEY)).toEqual({ waiting: 0, waiters: [] });
  });

  it("reads of one host take the line in the order they came, none refused", async () => {
    const { r, release, sent } = held();
    const reads = [A, B, C].map((url) => r.render({ ...REQ, url }));
    for (const [i, url] of [A, B, C].entries()) {
      await tick();
      expect(sent()).toEqual([A, B, C].slice(0, i + 1));
      release.get(url)!();
    }
    expect((await Promise.all(reads)).map((x) => x.final_url)).toEqual([A, B, C]);
  });

  it("a waiter past deadline − 10 s leaves as a busy skip and never reaches the extension", async () => {
    const { r, release, sent } = held();
    const first = r.render({ ...REQ, url: A });
    await tick();
    const t0 = Date.now();
    const e = await failure(r.render({ ...REQ, url: B, deadline: Date.now() + MIN_RENDER_MS + 300 }));
    expect(e).toMatchObject({ cause: "unreachable", message: SAME_SITE_BUSY, extra: { skip: true, extension: "busy" } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // A waiter already past that point (but with more than the extension's 2 s) leaves at once; on a free host it reads.
    const t1 = Date.now();
    expect(await failure(r.render({ ...REQ, url: C, deadline: Date.now() + 5_000 }))).toMatchObject({ message: SAME_SITE_BUSY, extra: { skip: true, extension: "busy" } });
    expect(Date.now() - t1).toBeLessThan(200);
    expect(sent()).toEqual([A]);
    release.get(A)!();
    await first;
    const free = r.render({ ...REQ, url: C, deadline: Date.now() + 5_000 });
    await tick();
    release.get(C)!();
    expect((await free).final_url).toBe(C);
  });

  it("the request timeout is counted from the turn, not from the call", async () => {
    const { r, state, release } = held();
    const first = r.render({ ...REQ, url: A });
    await tick();
    const deadline = Date.now() + 20_000;
    const second = r.render({ ...REQ, url: B, deadline });
    await tick(400);
    release.get(A)!();
    await first;
    await tick();
    expect(state.requests).toHaveLength(2);
    expect((state.requests[1]!.payload.req as Msg).deadline_ms).toBe(deadline);
    expect(state.requests[1]!.timeoutMs).toBeLessThanOrEqual(20_000 - 400);
    expect(state.requests[1]!.timeoutMs).toBeGreaterThan(20_000 - 2_000);
    release.get(B)!();
    await second;
  });

  it("another host, or another pairing, is not held up", async () => {
    const { r, state, release, sent } = held();
    const first = r.render({ ...REQ, url: A });
    const other = r.render({ ...REQ, url: "https://other.example.org/x" });
    await tick();
    expect(sent()).toEqual([A, "https://other.example.org/x"]);
    // Edge connects later (pick takes the newest): the same host there is another line.
    const e = pairing("p2", EDGE, 2);
    state.pairings.push(e);
    state.connected.push(connection(e, 2));
    const there = r.render({ ...REQ, url: B });
    await tick();
    expect(sent()).toEqual([A, "https://other.example.org/x", B]);
    expect(state.requests[2]!.conn.pairing.id).toBe("p2");
    for (const u of [A, "https://other.example.org/x", B]) release.get(u)!();
    await Promise.all([first, other, there]);
  });

  it("a cancelled waiter leaves the line at once, is never sent, and the next one gets the turn", async () => {
    const { r, queue, release, sent } = held();
    const first = r.render({ ...REQ, url: A });
    const ac = new AbortController();
    const gone = failure(r.render({ ...REQ, url: B }, ac.signal));
    const next = r.render({ ...REQ, url: C });
    await tick();
    ac.abort();
    expect(await gone).toMatchObject({ cause: "unreachable" });
    expect(queue.pending(KEY).waiting).toBe(1);
    release.get(A)!();
    await first;
    await tick();
    expect(sent()).toEqual([A, C]);
    release.get(C)!();
    await next;
  });

  it("the turn is given back when the read holding it fails or is cancelled", async () => {
    const { r, state, release, sent } = held();
    const ac = new AbortController();
    const hung = failure(r.render({ ...REQ, url: A }, ac.signal));
    const next = r.render({ ...REQ, url: B });
    await tick();
    ac.abort();
    await hung;
    await tick();
    expect(sent()).toEqual([A, B]);
    release.get(B)!();
    await next;
    state.answer = async () => { throw new SonbalError("unreachable", "boom"); };
    expect(await failure(r.render({ ...REQ, url: C }))).toMatchObject({ message: "boom" });
    expect(await failure(r.render({ ...REQ, url: C }))).toMatchObject({ message: "boom" });
  });
});

describe("ExtensionRenderer with the real hub and a fake extension", () => {
  const ORIGIN = `chrome-extension://${EXTENSION_IDS[0]}`;
  const sockets: WebSocket[] = [];
  let core: Awaited<ReturnType<typeof testCore>>;
  let server: Server;
  let url: string;
  let adminOrigin: string;

  interface Fake { ws: WebSocket; send(m: unknown): void; next(): Promise<Msg> }
  function open(): Promise<Fake> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { origin: ORIGIN });
      sockets.push(ws);
      const queue: Msg[] = [];
      const waiting: ((m: Msg) => void)[] = [];
      ws.on("message", (data) => {
        const m = JSON.parse(String(data)) as Msg;
        const w = waiting.shift();
        if (w) w(m); else queue.push(m);
      });
      ws.on("error", reject);
      ws.on("open", () => resolve({
        ws, send: (m) => ws.send(JSON.stringify(m)),
        next: () => {
          const m = queue.shift();
          if (m) return Promise.resolve(m);
          return new Promise((r, j) => {
            const t = setTimeout(() => j(new Error("no message within 3 s")), 3000);
            waiting.push((x) => { clearTimeout(t); r(x); });
          });
        },
      }));
    });
  }
  async function hello(browser: object): Promise<Fake & { first: Msg }> {
    const f = await open();
    return Object.assign(f, { first: await handshake(f, core.extension.secret, { build: VERSION, browser }) });
  }

  beforeEach(async () => {
    core = await testCore({ clock: fakeClock() });
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_req, res) => { res.statusCode = 404; res.end(); });
    server = started.server;
    serveExtension(server, core.extension);
    url = `ws://127.0.0.1:${started.port}/extension`;
    adminOrigin = `http://127.0.0.1:${started.port}`;
    core.selfOrigins = new Set([adminOrigin, `http://localhost:${started.port}`]);
    blockAdminRequests(core);
  });

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await core.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  /** Chrome and Edge both paired; Chrome's connection then ends, so only Edge is connected. */
  async function edgeOnly(): Promise<Fake> {
    core.extension.pairings.openAutoAccept();
    const chrome = await hello(CHROME);
    expect(chrome.first.op).toBe("welcome");
    const edge = await hello(EDGE);
    expect(edge.first.op).toBe("welcome");
    const gone = new Promise<void>((r) => { const off = core.extension.onStatus((e) => { if (e.type === "disconnected") { off(); r(); } }); });
    chrome.ws.close();
    await gone;
    expect(core.extension.pairings.list().map((p) => p.browser.name).sort()).toEqual(["chrome", "edge"]);
    return edge;
  }

  it("Chrome and Edge paired, only Edge connected: the read goes to Edge and its result comes back", async () => {
    const edge = await edgeOnly();
    const r = new ExtensionRenderer(core);
    expect(r.label).toBe("your Edge");
    const reading = r.render(REQ);
    const m = await edge.next();
    expect(m).toEqual({ id: expect.any(String), op: "read", req: { url: REQ.url, timeout_ms: 30_000, max_bytes: 1_000_000, exclude: [] } });
    edge.send({ id: m.id, ok: true, result: { ...OK_RESULT, frames: [{ url: "https://news.example.com/f", html: "<p>f</p>" }] } });
    const res = await reading;
    expect(res).toMatchObject({ kind: "html", html: "<p>hi</p>", frames: [{ url: "https://news.example.com/f", html: "<p>f</p>" }] });
  });

  it("a file comes back with the bytes of its chunks", async () => {
    const edge = await edgeOnly();
    const reading = new ExtensionRenderer(core).render({ ...REQ, url: "https://news.example.com/a.pdf" });
    const m = await edge.next();
    const bytes = Buffer.from("%PDF-1.7 hello");
    edge.send({ id: m.id, op: "chunk", seq: 0, data: bytes.toString("base64") });
    edge.send({ id: m.id, ok: true, result: { final_url: "https://news.example.com/a.pdf", status: 200, challenge: "none", kind: "file", file: { name: "a.pdf", mime: "application/pdf", size: bytes.length, chunks: 1 } } });
    const res = await reading;
    expect(res.kind).toBe("file");
    expect(res.file?.name).toBe("a.pdf");
    expect(Buffer.from(res.file!.bytes).toString()).toBe("%PDF-1.7 hello");
  });

  it("refuses the admin page before sending, and a read that ended on it (blocked_by_policy)", async () => {
    const edge = await edgeOnly();
    const r = new ExtensionRenderer(core);
    const before = await failure(r.render({ ...REQ, url: `${adminOrigin}/approvals` }));
    expect(before.cause).toBe("blocked_by_policy");
    expect(before.extra.skip).toBeUndefined();

    const reading = failure(r.render(REQ));
    const m = await edge.next();
    expect(m.req.url).toBe(REQ.url);   // the admin-page read above sent nothing
    edge.send({ id: m.id, ok: true, result: { ...OK_RESULT, final_url: `${adminOrigin}/approvals?id=1` } });
    const after = await reading;
    expect(after.cause).toBe("blocked_by_policy");
    expect(after.message).toContain(adminOrigin);
    expect(after.message).not.toContain("approvals");
  });

  it("an abort sends cancel to the extension", async () => {
    const edge = await edgeOnly();
    const ac = new AbortController();
    const reading = failure(new ExtensionRenderer(core).render(REQ, ac.signal));
    const m = await edge.next();
    ac.abort();
    expect((await reading).cause).toBe("unreachable");
    expect(await edge.next()).toEqual({ id: expect.any(String), op: "cancel", target: m.id });
  });
});

describe("the default renderers", () => {
  it("are the user's own browser, then the dedicated window; without a pairing the first skips at once", async () => {
    const key = Buffer.alloc(32, 7);
    const core = await createCore({
      paths: tmpHome(), clock: fakeClock(), masterKey: { kind: "env", load: async () => key, create: async () => key }, notifier: async () => {},
      builtinDir: tmpDir("builtin-"), builtinModules: {},
    });
    try {
      expect(core.renderers.map((r) => r.id)).toEqual(["extension", "local"]);
      const t = Date.now();
      const e = await failure(core.renderers[0]!.render(REQ));
      expect([e.message, e.extra.skip]).toEqual([DETAIL.notInstalled, true]);
      expect(Date.now() - t).toBeLessThan(1000);
    } finally {
      await core.close();
    }
  });
});
