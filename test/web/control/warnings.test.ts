// The daemon's warning passes on control tabs (B1 Task 17a, design 5 6.2, RB1, RB2): WarningPasser on Task 16's pass
// hook, run on a FakeBackend whose passWarning stands for the extension's pass.start. The extension half is in
// test/extension/pass.test.ts; the hub's pass.start and PASS_LINE in test/web/extension/hub.test.ts.
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { CallQueue, type CallHandle } from "../../../src/core/calls.js";
import { HSTS_REFUSAL, HSTS_UNCHECKED_HINT, HSTS_UNCHECKED_REFUSAL, type HstsResult } from "../../../src/web/browser/cert-pass.js";
import { condense, hintsFor } from "../../../src/web/control/events.js";
import { OVERRIDE_GONE } from "../../../src/web/control/pipe-backend.js";
import { SessionQueue, type StepRecord } from "../../../src/web/control/queue.js";
import { ClientConn } from "../../../src/web/control/relay.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions, controlHsts } from "../../../src/web/control/sessions.js";
import { PASS_REQUEST_MS, RECLAIM_PROBE_MS, WarningPasser } from "../../../src/web/control/warnings.js";
import { CONTROL_PASS_ADVICE, DANGER, PASS_WHY, type TabInfo } from "../../../src/web/extension/protocol.js";
import { UIA_WHY } from "../../../src/web/extension/uia-pass.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: string; sonbal?: { cause?: string } } };

class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void { this.onMessage(JSON.parse(data) as Msg); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

class TestClient {
  readonly ws = new FakeWs();
  /** The events the relay sent this client (frames without an id). */
  readonly events: Msg[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: ControlSession) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") { this.events.push(m); return; }
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })), false);
    return p;
  }
  async attach(t: Pick<TabInfo, "targetId">): Promise<string> {
    const m = await this.call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    if (m.error) throw new Error(m.error.message);
    return (m.result as { sessionId: string }).sessionId;
  }
}

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|other-agent", name: "default" };
const clock = { now: (): number => Date.now(), sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const HTTP = "http://plain.example/";
const CERT = "https://old.example/";

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
/** The pass.start calls the backend got, and how it answers them. */
let passCalls: { tabId: number; kind: string; host: string }[];
let passAnswer: (tabId: number) => Promise<{ passed: boolean; why?: string; pressed?: true }>;
let hstsHosts: Set<string>;
/** Hosts whose HSTS probe failed (default: not counted as HSTS, unchecked), and those it counted as HSTS under strict. */
let uncheckedHosts: Set<string>;
let strictHosts: Set<string>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "user" }));
  passCalls = [];
  hstsHosts = new Set();
  uncheckedHosts = new Set();
  strictHosts = new Set();
  passAnswer = async () => ({ passed: true });
  backend.passWarning = async (tabId, kind, host) => { passCalls.push({ tabId, kind, host }); return passAnswer(tabId); };
  // A blocked tab keeps its block (browser.interstitial report), so a later command shows the guard.
  core = await testCore({ clock, config: "browser:\n  interstitial: report\n" });
  sessions = new ControlSessions(core, () => backend);
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
  await core.close();
});

/** A session with one opened tab, its WarningPasser plugged in, and a client on the tab's root. */
async function opened(key: SessionKey = KEY_A, url = HTTP): Promise<{ s: ControlSession; tab: TabInfo; c: TestClient; root: string; passer: WarningPasser }> {
  const s = await sessions.open(key);
  const passer = new WarningPasser(s, {
    hsts: async (u): Promise<HstsResult> => strictHosts.has(u.hostname) ? { hsts: true, unchecked: true }
      : uncheckedHosts.has(u.hostname) ? { hsts: false, unchecked: true } : { hsts: hstsHosts.has(u.hostname) },
  });
  s.warningPass = passer;
  const tab = await s.openTab(url);
  const c = new TestClient(s);
  const root = await c.attach(tab);
  return { s, tab, c, root, passer };
}

const titled = (tabId: number, title: string, url?: string): void => {
  const t = backend.tabList.find((x) => x.tabId === tabId)!;
  t.title = title;
  if (url !== undefined) t.url = url;
};
/** The browser shows the warning in `tabId`: its nav_error, then the extension's ev warning (unless `report: false`). */
function warn(tabId: number, o: { type: "https_first" | "certificate"; url: string; error: string; title: string; nav?: string; redirects?: string[]; cert?: string; report?: boolean }): void {
  titled(tabId, o.title, o.url);
  backend.emit({ kind: "nav_error", tabId, frameId: 0, url: o.url, error: o.error });
  if (o.report === false) return;
  const host = new URL(o.url).hostname;
  backend.emit({ kind: "warning", tabId, type: o.type, host, title: o.title, url: o.nav ?? o.url, redirects: o.redirects ?? [], ...(o.cert ? { cert: o.cert as "expired" } : {}) });
}
const httpsFirst = (tabId: number, more: Partial<Parameters<typeof warn>[1]> = {}): void =>
  warn(tabId, { type: "https_first", url: HTTP, error: "net::ERR_BLOCKED_BY_CLIENT", title: "plain.example", ...more });
const certWarning = (tabId: number, more: Partial<Parameters<typeof warn>[1]> = {}): void =>
  warn(tabId, { type: "certificate", url: CERT, error: "net::ERR_CERT_DATE_INVALID", title: "Privacy error", cert: "expired", ...more });
const committed = (tabId: number, url: string): void =>
  backend.emit({ kind: "cdp", tabId, method: "Page.frameNavigated", params: { frame: { id: `F${tabId}`, loaderId: "L", url }, type: "Navigation" } });
const kinds = (s: ControlSession): string[] => s.events.since(0).map((e) => e.kind);

describe("WarningPasser", () => {
  it("PASS_REQUEST_MS is 30 s, and the hold of a tab's commands while its warning is passed is that long", () => {
    expect(PASS_REQUEST_MS).toBe(30_000);
  });

  it("an HTTPS-First warning on an owned tab sends one pass.start; passed → http_warning_passed with front: true, and a held command then goes", async () => {
    const { s, tab, c, root, passer } = await opened();
    expect(passer.holdMs).toBe(PASS_REQUEST_MS);
    let release!: () => void;
    passAnswer = () => new Promise((r) => { release = () => { committed(tab.tabId, HTTP); r({ passed: true }); }; });
    const attachesBefore = backend.calls.filter((x) => x === `attach(${tab.tabId})`).length;
    httpsFirst(tab.tabId);
    const held = c.call("Runtime.evaluate", {}, root);
    await tick(2_500);
    expect(passCalls).toEqual([{ tabId: tab.tabId, kind: "https_first", host: "plain.example" }]);
    // Held while the pass runs (longer than CONTROL_TIMEOUT_MS would allow), nothing sent yet.
    await tick(12_000);
    expect(backend.sent.some((x) => x.method === "Runtime.evaluate")).toBe(false);
    release();
    expect((await held).error).toBeUndefined();
    expect(backend.sent.some((x) => x.method === "Runtime.evaluate")).toBe(true);
    const ev = s.events.since(0).find((e) => e.kind === "http_warning_passed");
    expect(ev).toMatchObject({ tab: tab.tabId, host: "plain.example", front: true, held_ms: expect.any(Number) });
    expect(ev!.held_ms as number).toBeGreaterThanOrEqual(12_000);
    // The attachment answered its check after the pass (R6): kept, no detach and no new attach.
    expect(ev).toMatchObject({ reclaim: "kept" });
    expect(backend.calls.filter((x) => x === `attach(${tab.tabId})`).length).toBe(attachesBefore);
    expect(passCalls).toHaveLength(1);
  });

  it("the held time of a command is recorded in its call's steps", async () => {
    const { s, tab, c, root } = await opened();
    let release!: () => void;
    passAnswer = () => new Promise((r) => { release = () => { committed(tab.tabId, HTTP); r({ passed: true }); }; });
    const line = new SessionQueue(s, { queue: new CallQueue(), unreceived: () => [] });
    let extras: () => Record<string, unknown> = () => ({});
    const handle: CallHandle = {
      id: "call_0123456789ab", budget: { waitMs: 20_000, answerMs: 50_000 }, startedAt: Date.now(), signal: new AbortController().signal, answered: false,
      step() {}, extras(fields) { extras = fields; }, child() { return handle; }, answerWith() { return false; },
    };
    let steps: string[] = [];
    await line.run(handle, { label: "browser" }, async () => {
      httpsFirst(tab.tabId);
      const held = c.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 2 }, root);
      await tick(6_000);
      release();
      expect((await held).error).toBeUndefined();
      steps = (extras().steps_started as StepRecord[]).map((x) => x.what);
      return 1;
    });
    // The hold, then the click.
    expect(steps).toEqual([expect.stringMatching(new RegExp(`^held \\d+ ms in tab ${tab.tabId} \\(warning pass\\)$`)), "click 1,2"]);
    expect(Number(/held (\d+) ms/.exec(steps[0]!)![1])).toBeGreaterThanOrEqual(3_000);
  });

  it("a certificate warning with a passable code is passed and logged with its kind; on an HSTS host it is not passed and the tab gets the interstitial guard", async () => {
    const { s, tab, c, root } = await opened(KEY_A, CERT);
    passAnswer = async (tabId) => { committed(tabId, CERT); return { passed: true }; };
    certWarning(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(s.events.since(0).find((e) => e.kind === "certificate_warning_passed")).toMatchObject({ tab: tab.tabId, host: "old.example", cert: "expired", front: true });

    const other = await opened(KEY_B, "https://strict.example/");
    hstsHosts.add("strict.example");
    certWarning(other.tab.tabId, { url: "https://strict.example/" });
    await tick(2_500);
    const r = await other.c.call("Runtime.evaluate", {}, other.root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(HSTS_REFUSAL);
    expect(passCalls.map((p) => p.host)).toEqual(["old.example"]);
    expect(kinds(other.s)).not.toContain("certificate_warning_passed");
  });

  it("RB12: a certificate warning whose HSTS probe failed is passed, the event carries hsts: unchecked, the call gets the hint, and the condensed form the reuse note", async () => {
    const { s, tab, c, root } = await opened(KEY_A, CERT);
    uncheckedHosts.add("old.example");
    passAnswer = async (tabId) => { committed(tabId, CERT); return { passed: true }; };
    certWarning(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    const ev = s.events.since(0).filter((e) => e.kind === "certificate_warning_passed");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ tab: tab.tabId, host: "old.example", cert: "expired", hsts: "unchecked" });
    expect(hintsFor(ev, core.config.get().browser)).toEqual([`old.example: ${HSTS_UNCHECKED_HINT}`]);
    expect(HSTS_UNCHECKED_HINT).toBe("could not check whether the site uses HSTS; the warning was passed");
    expect(condense(ev)).toEqual([expect.objectContaining({ certificate_warning_passed: "old.example", hsts: "unchecked", note: expect.stringContaining("other tabs of this host may reuse this unverified connection") })]);
    // A checked probe states nothing more.
    const other = await opened(KEY_B, "https://checked.example/");
    passAnswer = async (tabId) => { committed(tabId, "https://checked.example/"); return { passed: true }; };
    certWarning(other.tab.tabId, { url: "https://checked.example/" });
    await tick(2_500);
    await other.c.call("Runtime.evaluate", {}, other.root);
    const checked = other.s.events.since(0).filter((e) => e.kind === "certificate_warning_passed");
    expect(checked).toHaveLength(1);
    expect(checked[0]!.hsts).toBeUndefined();
    expect(hintsFor(checked, core.config.get().browser)).toEqual([]);
  });

  it("RB12: a probe that could not check and counted as HSTS (browser.cert_pass strict) is not passed, with its own reason", async () => {
    const { s, tab, c, root } = await opened(KEY_A, CERT);
    strictHosts.add("old.example");
    certWarning(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(HSTS_UNCHECKED_REFUSAL);
    expect(r.error?.message).not.toContain("never passes it");
    expect(passCalls).toEqual([]);
    expect(kinds(s)).not.toContain("certificate_warning_passed");
  });

  it("the dedicated window's Chrome without setOverrideCertificateErrors (passesOff): the certificate warning is an interstitial, not final, with that reason", async () => {
    const { tab, c, root } = await opened(KEY_A, CERT);
    backend.passesOff = () => OVERRIDE_GONE;
    certWarning(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(`it was not passed (${OVERRIDE_GONE})`);
    expect(r.error?.message).not.toContain("never passes it");
    expect(passCalls).toEqual([]);
  });

  it("the control tabs' HSTS probe follows browser.cert_pass: normal (default) passes a failed probe as unchecked, strict counts it as HSTS; a preloaded TLD is HSTS either way", async () => {
    const { createServer } = await import("node:net");
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    await new Promise<void>((r) => srv.close(() => r()));
    vi.useRealTimers();
    const url = new URL(`https://127.0.0.1:${port}/`);
    expect(core.config.get().browser.cert_pass).toBe("normal");
    expect(await controlHsts(core)(url)).toEqual({ hsts: false, unchecked: true });
    expect(await controlHsts(core)(new URL("https://site.dev/"))).toEqual({ hsts: true });
    const strict = await testCore({ config: "browser:\n  cert_pass: strict\n" });
    try {
      expect(strict.config.get().browser.cert_pass).toBe("strict");
      expect(await controlHsts(strict)(url)).toEqual({ hsts: true, unchecked: true });
    } finally { await strict.close(); }
  });

  it("a warning for a host the tab did not navigate to is not passed (otherSite)", async () => {
    const { s, tab, c, root } = await opened();
    httpsFirst(tab.tabId, { nav: "http://elsewhere.example/" });
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(PASS_WHY.otherSite);
    expect(passCalls).toEqual([]);
    expect(kinds(s)).not.toContain("http_warning_passed");
  });

  it("a server redirect's host is passed", async () => {
    const { tab } = await opened(KEY_A, "http://start.example/");
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    httpsFirst(tab.tabId, { nav: "http://start.example/", redirects: ["plain.example"] });
    await tick(2_500);
    expect(passCalls).toEqual([{ tabId: tab.tabId, kind: "https_first", host: "plain.example" }]);
  });

  it("user_busy: not passed, not final; the next steps say to pass it in the browser", async () => {
    const { s, tab, c, root } = await opened();
    passAnswer = async () => ({ passed: false, why: UIA_WHY.userBusy });
    httpsFirst(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(UIA_WHY.userBusy);
    const g = s.guardError(tab.tabId)!;
    expect(g.extra.next_steps?.[0]).toBe(CONTROL_PASS_ADVICE);
    expect(CONTROL_PASS_ADVICE).not.toMatch(/read again/);
    expect(s.events.since(0).filter((e) => e.kind === "interstitial").every((e) => e.final === undefined)).toBe(true);
  });

  it("Safe Browsing never gets a pass.start, also right after a passed HTTPS-First warning of the same host", async () => {
    const { s, tab, c, root } = await opened();
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(passCalls).toHaveLength(1);
    // The page of the passed host: Safe Browsing's warning now (its title), final, never passed.
    titled(tab.tabId, "Security error", HTTP);
    backend.emit({ kind: "nav_error", tabId: tab.tabId, frameId: 0, url: HTTP, error: "net::ERR_BLOCKED_BY_CLIENT" });
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(s.events.since(0).filter((e) => e.kind === "interstitial").at(-1)).toMatchObject({ type: "safe_browsing", final: true });
    expect(passCalls).toHaveLength(1);
  });

  it("a block that follows a passed warning on the same host is final, with no second pass.start", async () => {
    const { s, tab, c, root } = await opened();
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    httpsFirst(tab.tabId);
    await tick(2_500);
    await c.call("Runtime.evaluate", {}, root);
    httpsFirst(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(s.events.since(0).filter((e) => e.kind === "interstitial").at(-1)).toMatchObject({ final: true });
    expect(passCalls).toHaveLength(1);
  });

  it("the pass's DANGER answer makes the warning Safe Browsing's, final", async () => {
    const { s, tab, c, root } = await opened();
    passAnswer = async () => ({ passed: false, why: DANGER });
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error?.sonbal?.cause).toBe("interstitial");
    expect(s.events.since(0).filter((e) => e.kind === "interstitial").at(-1)).toMatchObject({ type: "safe_browsing", final: true });
  });

  it("a warning on a tab no session owns (a read's, the user's) is not the session's business", async () => {
    const { s, passer } = await opened();
    httpsFirst(5);
    await tick(3_000);
    expect(passCalls).toEqual([]);
    expect(await passer.pass({ tabId: 5, type: "https_first", url: HTTP })).toMatchObject({ passed: false });
    expect(passCalls).toEqual([]);
    expect(kinds(s)).not.toContain("interstitial");
  });

  it("once per navigation: one report of the extension gives one pass.start", async () => {
    const { tab, passer } = await opened();
    passAnswer = async () => ({ passed: false, why: UIA_WHY.userBusy });
    backend.emit({ kind: "warning", tabId: tab.tabId, type: "https_first", host: "plain.example", title: "plain.example", url: HTTP, redirects: [] });
    expect(await passer.pass({ tabId: tab.tabId, type: "https_first", url: HTTP })).toMatchObject({ passed: false, why: UIA_WHY.userBusy });
    const second = passer.pass({ tabId: tab.tabId, type: "https_first", url: HTTP });
    await tick(5_000);
    expect(await second).toMatchObject({ passed: false });
    expect(passCalls).toHaveLength(1);
  });

  it("while one tab's warning is passed, commands to the session's other tabs go on", async () => {
    const { s, tab, c, root } = await opened();
    const other = await s.openTab("https://work.example/b");
    const otherRoot = await c.attach(other);
    let release!: () => void;
    passAnswer = () => new Promise((r) => { release = () => { committed(tab.tabId, HTTP); r({ passed: true }); }; });
    httpsFirst(tab.tabId);
    await tick(2_500);
    const held = c.call("Runtime.evaluate", {}, root);
    expect((await c.call("Runtime.evaluate", {}, otherRoot)).error).toBeUndefined();
    release();
    expect((await held).error).toBeUndefined();
  });

  it("a page script's navigation to another host is not the tab's own: its HTTPS-First warning is not passed (otherSite)", async () => {
    const { tab, c, root } = await opened(KEY_A, "https://work.example/");
    // No Page.navigate: the page went to the http host by itself (location = ...); the extension reports that navigation.
    httpsFirst(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(PASS_WHY.otherSite);
    expect(passCalls).toEqual([]);
    // The tab goes on to another page (its block ends), then a Page.navigate of the session's client to the http host
    // makes it the tab's own navigation: passed.
    committed(tab.tabId, "https://work.example/other");
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    expect((await c.call("Page.navigate", { url: HTTP }, root)).error).toBeUndefined();
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(passCalls).toEqual([{ tabId: tab.tabId, kind: "https_first", host: "plain.example" }]);
  });

  it("not passed while the pass's own navigations commit (the park at about:blank): the guard applies with the hook's why", async () => {
    const { tab, c, root } = await opened();
    passAnswer = async (tabId) => {
      committed(tabId, "about:blank");
      committed(tabId, "chrome-error://chromewebdata/");
      return { passed: false, why: UIA_WHY.userBusy };
    };
    httpsFirst(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
    expect(r.error?.message).toContain(UIA_WHY.userBusy);
  });

  it("a navigation the agent starts during the pass is not the pass's own: a late not-passed answer does not block the new page", async () => {
    const { tab, c, root } = await opened();
    let release!: () => void;
    passAnswer = () => new Promise((r) => { release = () => r({ passed: false, why: UIA_WHY.userBusy }); });
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect((await c.call("Page.navigate", { url: "https://work.example/next" }, root)).error).toBeUndefined();
    committed(tab.tabId, "https://work.example/next");
    release();
    await tick(10);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
  });

  it("a not-passed pass is an event too, with its held time", async () => {
    const { s, tab, c, root } = await opened();
    passAnswer = async () => { await new Promise((r) => setTimeout(r, 3_000)); return { passed: false, why: UIA_WHY.userBusy }; };
    httpsFirst(tab.tabId);
    await tick(6_000);
    await c.call("Runtime.evaluate", {}, root);
    expect(s.events.since(0).find((e) => e.kind === "warning.not_passed")).toMatchObject({ tab: tab.tabId, url: HTTP, host: "plain.example", type: "https_first", why: UIA_WHY.userBusy, held_ms: expect.any(Number) });
    expect(s.events.since(0).find((e) => e.kind === "warning.not_passed")!.held_ms as number).toBeGreaterThanOrEqual(3_000);
  });

  it("while the extension says control passes are off: no report wait, no HSTS probe, no pass.start, nothing held beyond the decision", async () => {
    const { tab, c, root, passer } = await opened(KEY_A, CERT);
    backend.passesOff = () => "not yet enabled for control tabs";
    const probed: string[] = [];
    const hsts = passer as unknown as { o: { hsts: (u: URL) => Promise<HstsResult> } };
    hsts.o.hsts = async (u) => { probed.push(u.hostname); return { hsts: false }; };
    const t0 = Date.now();
    expect(await passer.pass({ tabId: tab.tabId, type: "certificate", url: CERT, cert: "expired" })).toEqual({ passed: false, why: "not yet enabled for control tabs" });
    expect(Date.now() - t0).toBe(0);
    expect(probed).toEqual([]);
    expect(passCalls).toEqual([]);
    certWarning(tab.tabId, { report: false });
    const r = c.call("Runtime.evaluate", {}, root);
    await tick(2_100);
    expect((await r).error?.sonbal?.cause).toBe("interstitial");
  });

  it("a new navigation the daemon starts in the tab clears what its passes knew: the same host is passed again", async () => {
    const { tab, c, root } = await opened();
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    httpsFirst(tab.tabId);
    await tick(2_500);
    await c.call("Runtime.evaluate", {}, root);
    expect((await c.call("Page.navigate", { url: HTTP }, root)).error).toBeUndefined();
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(passCalls).toHaveLength(2);
  });

  it("a backend that cannot pass (no passWarning) leaves the warning to the guard, not final", async () => {
    backend.passWarning = undefined;
    const { tab, c, root } = await opened();
    httpsFirst(tab.tabId);
    await tick(2_500);
    const r = await c.call("Runtime.evaluate", {}, root);
    expect(r.error?.sonbal?.cause).toBe("interstitial");
  });
});

describe("reclaimAfterPass: the order Task 1's R6 measured (17b)", () => {
  /** The calls on the tab from the pass's answer on: the check, detach and attach, in order. */
  const after = (tabId: number, from: number): string[] => backend.calls.slice(from).filter((x) => x.startsWith(`send(${tabId}, undefined, "Runtime.evaluate"`) || x === `detach(${tabId})` || x === `attach(${tabId})`);
  const PROBE = (tabId: number): string => `send(${tabId}, undefined, "Runtime.evaluate", {"expression":"1","returnByValue":true})`;
  /** A passed HTTPS-First warning of the opened tab; resolves with the passed event and where the pass's calls start. */
  async function passOnce(): Promise<{ s: ControlSession; tab: TabInfo; c: TestClient; root: string; passer: WarningPasser; ev: () => Record<string, unknown> | undefined; from: () => number }> {
    const o = await opened();
    let from = -1;
    passAnswer = async (tabId) => { committed(tabId, HTTP); from = backend.calls.length; return { passed: true }; };
    httpsFirst(o.tab.tabId);
    return { ...o, ev: () => o.s.events.since(0).find((e) => e.kind === "http_warning_passed") as Record<string, unknown> | undefined, from: () => from };
  }

  it(`RECLAIM_PROBE_MS is 2 s`, () => {
    expect(RECLAIM_PROBE_MS).toBe(2_000);
  });

  it("the check answers: the attachment is kept (no detach, no attach), reclaim: kept on the passed event", async () => {
    const { tab, c, root, ev, from } = await passOnce();
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(after(tab.tabId, from())[0]).toBe(PROBE(tab.tabId));
    expect(after(tab.tabId, from()).filter((x) => !x.startsWith("send("))).toEqual([]);
    expect(ev()).toMatchObject({ tab: tab.tabId, front: true, reclaim: "kept" });
  });

  it("the check fails: detach, then attach (the dialogs armed again), reclaim: reattached", async () => {
    let probes = 0;
    backend.answer("Runtime.evaluate", (_t, _s, p) => { if ((p as { returnByValue?: boolean }).returnByValue === true && probes++ === 0) throw new Error("Cannot attach to this target."); return {}; });
    const { tab, s, c, root, ev, from } = await passOnce();
    const attached = vi.spyOn(s.dialogs, "attached");
    await tick(2_500);
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(after(tab.tabId, from()).slice(0, 3)).toEqual([PROBE(tab.tabId), `detach(${tab.tabId})`, `attach(${tab.tabId})`]);
    expect(attached).toHaveBeenCalledWith(tab.tabId, { targetId: `T${tab.tabId}`, armed: true });
    expect(ev()).toMatchObject({ reclaim: "reattached" });
  });

  it("a reattach tells the relay the old attachment is gone: the clients' child sessions of it are detached; a kept one keeps them", async () => {
    const child = { sessionId: "CHILD1", targetInfo: { targetId: "F-CHILD1", type: "iframe", title: "", url: "https://frame.example/", attached: true, canAccessOpener: false }, waitingForDebugger: false };
    // Kept: nothing is detached.
    const kept = await passOnce();
    backend.emit({ kind: "cdp", tabId: kept.tab.tabId, method: "Target.attachedToTarget", params: child });
    await tick(2_500);
    expect(kept.ev()).toMatchObject({ reclaim: "kept" });
    expect(kept.c.events.filter((m) => m.method === "Target.detachedFromTarget")).toEqual([]);
    // Reattached: the old attachment's child goes, on the client's root session.
    backend.answer("Runtime.evaluate", (_t, _s, p) => { if ((p as { returnByValue?: boolean }).returnByValue === true) throw new Error("Cannot attach to this target."); return {}; });
    const o = await opened(KEY_B);
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    backend.emit({ kind: "cdp", tabId: o.tab.tabId, method: "Target.attachedToTarget", params: { ...child, sessionId: "CHILD2", targetInfo: { ...child.targetInfo, targetId: "F-CHILD2" } } });
    expect(o.c.events.at(-1)).toMatchObject({ method: "Target.attachedToTarget", sessionId: o.root, params: { sessionId: "CHILD2" } });
    httpsFirst(o.tab.tabId);
    await tick(2_500);
    expect(o.s.events.since(0).find((e) => e.kind === "http_warning_passed")).toMatchObject({ reclaim: "reattached" });
    expect(o.c.events.filter((m) => m.method === "Target.detachedFromTarget")).toEqual([{ method: "Target.detachedFromTarget", params: { sessionId: "CHILD2", targetId: "F-CHILD2" }, sessionId: o.root }]);
    // The child's commands are refused for the client now; the root still works.
    expect((await o.c.call("Runtime.evaluate", { expression: "2" }, "CHILD2")).error).toBeDefined();
    expect((await o.c.call("Runtime.evaluate", { expression: "2" }, o.root)).error).toBeUndefined();
  });

  it("an attach answered \"Another debugger is already attached\" counts as attached, the old attachment kept: kept, not failed, and its child sessions stay (17b re-review)", async () => {
    backend.answer("Runtime.evaluate", (_t, _s, p) => { if ((p as { returnByValue?: boolean }).returnByValue === true) throw new Error("not attached"); return {}; });
    const { tab, s, c, ev, from } = await passOnce();
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Target.attachedToTarget", params: { sessionId: "CHILD9", targetInfo: { targetId: "F-CHILD9", type: "iframe", title: "", url: "https://frame.example/", attached: true, canAccessOpener: false }, waitingForDebugger: false } });
    backend.attachAnswer = () => { throw new Error("Another debugger is already attached to the tab with id: 7."); };
    const warned = vi.spyOn(s.log, "warn");
    const attached = vi.spyOn(s.dialogs, "attached");
    await tick(2_500);
    expect(after(tab.tabId, from()).slice(0, 3)).toEqual([PROBE(tab.tabId), `detach(${tab.tabId})`, `attach(${tab.tabId})`]);
    expect(ev()).toMatchObject({ reclaim: "kept" });
    expect(warned.mock.calls.filter(([m]) => /taking tab/.test(String(m)))).toEqual([]);
    // The old attachment may still be live: its child is not detached for the clients, and nothing is armed anew.
    expect(c.events.filter((m) => m.method === "Target.detachedFromTarget")).toEqual([]);
    expect(attached).not.toHaveBeenCalled();
  });

  it("a reattach clears the guards' child sessions of the old attachment: a blocked frame of it no longer refuses the whole page (17b)", async () => {
    let probes = 0;
    backend.answer("Runtime.evaluate", (_t, _s, p) => { if ((p as { returnByValue?: boolean }).returnByValue === true && probes++ === 0) throw new Error("Cannot attach to this target."); return {}; });
    const { s, tab, c, root } = await opened();
    const homeFile = pathToFileURL(join(core.paths.home, "vault", "x")).href;
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Target.attachedToTarget", params: { sessionId: "OLD1", targetInfo: { targetId: "F-OLD1", type: "iframe", title: "", url: homeFile, attached: true, canAccessOpener: false }, waitingForDebugger: false } });
    expect((await c.call("Page.captureScreenshot", {}, root)).error?.sonbal?.cause).toBe("local_file_blocked");
    passAnswer = async (tabId) => { committed(tabId, HTTP); return { passed: true }; };
    httpsFirst(tab.tabId);
    await tick(2_500);
    expect(s.events.since(0).find((e) => e.kind === "http_warning_passed")).toMatchObject({ reclaim: "reattached" });
    expect((await c.call("Page.captureScreenshot", {}, root)).error).toBeUndefined();
  });

  it("detach and attach both fail: reclaim: failed, still passed (no guard for it), with the warn line", async () => {
    backend.answer("Runtime.evaluate", (_t, _s, p) => { if ((p as { returnByValue?: boolean }).returnByValue === true) throw new Error("Cannot attach to this target."); return {}; });
    const { tab, s, c, root, passer, ev } = await passOnce();
    backend.detach = async (tabId) => { backend.calls.push(`detach(${tabId})`); throw new Error("Cannot attach to this target."); };
    backend.attachAnswer = () => { throw new Error("Cannot attach to this target."); };
    const warned = vi.spyOn(s.log, "warn");
    await tick(2_500);
    expect(ev()).toMatchObject({ reclaim: "failed" });
    expect(warned.mock.calls.map(([m]) => String(m))).toContainEqual(`taking tab ${tab.tabId} back after its warning pass failed: Cannot attach to this target.`);
    // The pass answered passed: the tab is not blocked for it (the next command goes to the browser as it is).
    expect((await c.call("Runtime.evaluate", {}, root)).error).toBeUndefined();
    expect(kinds(s)).not.toContain("warning.not_passed");
    expect(await passer.reclaimAfterPass(tab.tabId)).toBe("failed");
  });

  it("a check that does not answer is given up after RECLAIM_PROBE_MS, then detach and attach", async () => {
    backend.answer("Runtime.evaluate", (_t, _s, p) => ((p as { returnByValue?: boolean }).returnByValue === true ? new Promise(() => {}) : {}));
    const { tab, passer, from } = await opened().then(async (o) => ({ ...o, from: backend.calls.length }));
    let how: string | undefined;
    void passer.reclaimAfterPass(tab.tabId).then((x) => { how = x; });
    await tick(RECLAIM_PROBE_MS - 1);
    expect(how).toBeUndefined();
    expect(after(tab.tabId, from)).toEqual([PROBE(tab.tabId)]);
    await tick(1);
    expect(how).toBe("reattached");
    expect(after(tab.tabId, from)).toEqual([PROBE(tab.tabId), `detach(${tab.tabId})`, `attach(${tab.tabId})`]);
  });

  it("held_ms covers the reclaim: the tab's commands are held through it", async () => {
    let release!: () => void;
    backend.answer("Runtime.evaluate", (_t, _s, p) => ((p as { returnByValue?: boolean }).returnByValue === true ? new Promise((r) => setTimeout(() => r({}), 1_500)) : {}));
    const { s, tab, c, root } = await opened();
    passAnswer = () => new Promise((r) => { release = () => { committed(tab.tabId, HTTP); r({ passed: true }); }; });
    httpsFirst(tab.tabId);
    await tick(2_500);
    const held = c.call("Runtime.evaluate", {}, root);
    await tick(3_000);
    const t0 = Date.now();
    release();
    await tick(1_000);
    // The check is still running: the held command has not gone yet, and nothing is reported.
    expect(backend.sent.filter((x) => x.method === "Runtime.evaluate" && (x.params as { returnByValue?: boolean })?.returnByValue !== true)).toEqual([]);
    expect(kinds(s)).not.toContain("http_warning_passed");
    await tick(600);
    expect((await held).error).toBeUndefined();
    const ev = s.events.since(0).find((e) => e.kind === "http_warning_passed")!;
    expect(ev).toMatchObject({ reclaim: "kept" });
    // From the pass's start: the 3 s of the pass and the 1.5 s of the check.
    expect(ev.held_ms as number).toBeGreaterThanOrEqual(3_000 + 1_500);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_500);
  });
});
