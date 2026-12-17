// The extension's warning pass flow (pass.ts, B1 Task 17a) for control tabs: the `ev warning` a control tab's warning
// sends, `pass.start` behind CONTROL_PASS_ENABLED (on since 17b; off through the tests' override), the tab put back into its own window, a restarted service worker,
// and the one passTurn that a read's pass and control passes share (F8, Review Focus 6). The Reader's own passes through
// the same flow are covered by reader.test.ts, unchanged.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkWelcome } from "../../extension/src/connection.js";
import { CONTROL_PASS_ENABLED, CONTROL_PASS_OFF, ControlOps } from "../../extension/src/control.js";
import { answerControlRequest } from "../../extension/src/control-requests.js";
import { DebuggerOps } from "../../extension/src/debugger.js";
import { Openers } from "../../extension/src/openers.js";
import { PASS_WINDOWS_KEY, PassFlow } from "../../extension/src/pass.js";
import { Reader } from "../../extension/src/reader.js";
import { NO_DIALOG, type Answer } from "../../src/web/extension/wire.js";
import { EXTENSION_BASE, installFakeBrowser, settle, type FakeBrowser } from "./fake-browser.js";

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

const HTTP = "http://plain.example.com/a";
const HTTP_HTML = `<html><head><title>Plain</title></head><body><p>A page served over plain http. ${"It has enough words to read. ".repeat(10)}</p></body></html>`;
const HTML = `<html><head><title>A</title></head><body><p>An article about something. ${"It goes on for a while. ".repeat(10)}</p></body></html>`;
const CERT = "https://shop.example.org/item";

let b: FakeBrowser;
let sent: Msg[];
let passes: PassFlow;
let control: ControlOps;
let reader: Reader;
let rlink: { welcome: LinkWelcome; answers: Answer[]; sent: Msg[]; answer(a: Answer): boolean; send(m: unknown): boolean };
/** How the fake daemon answers an assist; undefined: not at once (the test answers it). */
let daemon: (m: Msg) => { ok: boolean; why?: string } | undefined;

async function runUntil(done: () => boolean, maxMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!done() && Date.now() - start < maxMs) await vi.advanceTimersByTimeAsync(10);
  await settle();
}
const events = (kind: string): Msg[] => sent.filter((m) => m.op === "ev" && m.kind === kind);
const assists = (): Msg[] => [...sent, ...rlink.sent].filter((m) => m.op === "assist");
/** The daemon passes it: the host is remembered (its tabs load again). An HTTPS-First ask that only proves the window answers NO_DIALOG. */
const passesIt = (m: Msg): { ok: boolean; why?: string } => { if (m.prove) return { ok: false, why: NO_DIALOG }; b.passWarning(m.host); return { ok: true }; };

/** The extension as background.ts wires it: one Openers, one PassFlow for the Reader and the control tabs. */
function setup(o: { passEnabled?: boolean } = {}): void {
  const out: Msg[] = [];
  sent = out;
  const answerAssist = (m: Msg): void => {
    if (m.op !== "assist") return;
    const a = daemon(m);
    if (a) queueMicrotask(() => passes.assistDone({ id: m.id, op: "assist_done", ...a }));
  };
  const link = { sendLarge: (m: unknown): boolean => { out.push(m as Msg); answerAssist(m as Msg); return true; } };
  passes = new PassFlow({ send: (m) => link.sendLarge(m) });
  const dbg = new DebuggerOps(link, () => undefined);
  const openers = new Openers();
  control = new ControlOps(link, dbg, openers, { owns: (id) => reader?.owns(id) ?? false, ownsWindow: (id) => reader?.ownsWindow(id) ?? false }, { passes, ...(o.passEnabled !== undefined ? { passEnabled: o.passEnabled } : {}) });
  rlink = {
    welcome: { op: "welcome", admin_origins: [], build: "0.1.0", tabs: 4 } as LinkWelcome,
    answers: [] as Answer[], sent: [] as Msg[],
    answer(a: Answer): boolean { rlink.answers.push(a); return true; },
    send(m: unknown): boolean { rlink.sent.push(m as Msg); answerAssist(m as Msg); return true; },
  };
  reader = new Reader(rlink, { openers, control, passes });
}

/** A control tab of a new session window, sent to `url` (its warning, if any, shows). */
async function controlTab(url: string): Promise<{ tabId: number; windowId: number }> {
  const t = await control.tabsCreate({ url, newWindow: { focused: false } });
  control.sessions([{ sessionId: "0123456789ab", label: "agent / default", tabs: [t.tabId] }]);
  return { tabId: t.tabId, windowId: t.windowId };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  b = installFakeBrowser();
  b.userWindow();
  daemon = passesIt;
  setup({ passEnabled: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a control tab's warning: ev warning, with the shared classification", () => {
  it("HTTPS-First sends nav_error and one ev warning naming the tab's navigation, the warning's host and its title", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const { tabId } = await controlTab(HTTP);
    await runUntil(() => events("warning").length > 0, 5_000);
    expect(events("nav_error")).toMatchObject([{ tabId, frameId: 0, url: HTTP, error: "net::ERR_BLOCKED_BY_CLIENT" }]);
    expect(events("warning")).toEqual([{ op: "ev", kind: "warning", tabId, type: "https_first", host: "plain.example.com", title: "plain.example.com", url: HTTP, redirects: [] }]);
  });

  it("a passable certificate warning sends ev warning with its kind; a revoked one and Safe Browsing's go as nav_error only", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    b.web.set("https://revoked.example.org/", { certError: "net::ERR_CERT_REVOKED", html: HTML });
    b.web.set("http://bad.example.net/", { blockedByBrowser: { title: "Security error" } });
    const a = await controlTab(CERT);
    const r = await controlTab("https://revoked.example.org/");
    const s = await controlTab("http://bad.example.net/");
    await runUntil(() => false, 4_000);
    expect(events("warning")).toEqual([{ op: "ev", kind: "warning", tabId: a.tabId, type: "certificate", cert: "expired", host: "shop.example.org", title: "Privacy error", url: CERT, redirects: [] }]);
    expect(events("nav_error").map((e) => e.tabId).sort()).toEqual([a.tabId, r.tabId, s.tabId].sort());
  });

  it("a server redirect's host is named in redirects", async () => {
    b.web.set("http://start.example.com/", { redirect: "http://moved.example.org/x" });
    b.web.set("http://moved.example.org/x", { httpsFirst: true, html: HTTP_HTML });
    const { tabId } = await controlTab("http://start.example.com/");
    await runUntil(() => events("warning").length > 0, 5_000);
    expect(events("warning")).toMatchObject([{ tabId, type: "https_first", host: "moved.example.org", url: "http://start.example.com/", redirects: ["moved.example.org"] }]);
  });

  it("a tab no session owns (the user's) sends no ev warning", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    const t = await b.chrome.tabs.create({ url: HTTP });
    await runUntil(() => false, 4_000);
    expect(b.tabs.has(t.id)).toBe(true);
    expect(events("warning")).toEqual([]);
  });
});

describe("pass.start", () => {
  it("CONTROL_PASS_ENABLED is true since 17b (the reclaim order of Task 1's R6 is in the daemon)", () => {
    expect(CONTROL_PASS_ENABLED).toBe(true);
  });

  it("a control tab's pass.start with the default constant (no override) runs the flow: the ask, the tab back, passed", async () => {
    setup();   // the constant, not the tests' override
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const { tabId, windowId } = await controlTab(HTTP);
    await runUntil(() => events("warning").length > 0, 5_000);
    let got: unknown;
    void answerControlRequest(control, { sendLarge: (m) => { sent.push(m as Msg); return true; } }, { id: "p0", op: "pass.start", tabId, kind: "https_first", host: "plain.example.com" }).then(() => { got = sent.find((m) => m.id === "p0" && "ok" in m); });
    await runUntil(() => got !== undefined, 30_000);
    expect(got).toEqual({ id: "p0", ok: true, result: { passed: true } });
    expect(assists().filter((m) => m.id === "p0").length).toBeGreaterThan(0);
    expect(b.passed.size).toBe(1);
    expect(b.tabs.get(tabId)!.windowId).toBe(windowId);
  });

  it(`with the override false: pass.start answers "${CONTROL_PASS_OFF}" and presses nothing`, async () => {
    setup({ passEnabled: false });
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    const { tabId } = await controlTab(HTTP);
    await runUntil(() => events("warning").length > 0, 5_000);
    const windows = b.chrome.windows.create.mock.calls.length;
    await answerControlRequest(control, { sendLarge: (m) => { sent.push(m as Msg); return true; } }, { id: "p1", op: "pass.start", tabId, kind: "https_first", host: "plain.example.com" });
    expect(sent.find((m) => m.id === "p1")).toEqual({ id: "p1", ok: true, result: { passed: false, why: CONTROL_PASS_OFF, off: true } });
    expect(assists()).toEqual([]);
    expect(b.chrome.windows.create.mock.calls.length).toBe(windows);
    expect(b.chrome.tabs.move).not.toHaveBeenCalled();
    expect(b.passed.size).toBe(0);
  });

  it("a control tab's pass puts the tab back into its session window, not the work window, and closes the pass window and its record", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const { tabId, windowId } = await controlTab(HTTP);
    await runUntil(() => events("warning").length > 0, 5_000);
    let recorded: unknown;
    daemon = (m) => { recorded ??= b.session.get(PASS_WINDOWS_KEY); return passesIt(m); };
    const r = control.passStart("p1", tabId, "https_first", "plain.example.com");
    let got: unknown;
    void r.then((x) => { got = x; });
    // While it runs the tab is in the pass window and still listed as a control tab.
    await runUntil(() => assists().length > 0, 10_000);
    expect((await control.tabsList({ all: true })).map((t) => t.tabId)).toContain(tabId);
    await runUntil(() => got !== undefined, 30_000);
    expect(got).toEqual({ passed: true });
    expect(assists().map((m) => ({ id: m.id, host: m.host, prove: m.prove, retry: m.retry }))).toEqual([
      { id: "p1", host: "plain.example.com", prove: true, retry: undefined }, { id: "p1", host: "plain.example.com", prove: undefined, retry: true },
    ]);
    // The record named the tab and where it goes back, for a restarted worker.
    expect(recorded).toEqual([expect.objectContaining({ tabId, back: windowId })]);
    expect(b.tabs.get(tabId)!.windowId).toBe(windowId);
    expect(b.tabs.get(tabId)!.url).toBe(HTTP);
    // The blank tab that held the one-tab session window open is gone; the tab is back where it was, active again.
    expect([...b.tabs.values()].filter((t) => t.windowId === windowId).map((t) => t.id)).toEqual([tabId]);
    expect(b.tabs.get(tabId)!.active).toBe(true);
    expect(b.chrome.tabs.move.mock.calls.at(-1)).toEqual([tabId, { windowId, index: 0 }]);
    expect(recorded).toEqual([expect.objectContaining({ holder: expect.any(Number) })]);
    expect(b.session.get(PASS_WINDOWS_KEY)).toEqual([]);
    expect([...b.windows.values()].filter((w) => [...b.tabs.values()].some((t) => t.windowId === w.id && t.url.startsWith(`${EXTENSION_BASE}work.html?n=`)))).toEqual([]);
    // No read ran: no work window was made for it.
    expect(reader.ownsWindow(windowId)).toBe(false);
  });

  it("no holder tab when the session window has another tab; the tab goes back to its own place, not active when it was not", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    const first = await control.tabsCreate({ url: "https://work.example.net/", newWindow: { focused: false } });
    const t = await control.tabsCreate({ url: CERT, windowId: first.windowId });
    control.sessions([{ sessionId: "0123456789ab", label: "agent / default", tabs: [first.tabId, t.tabId] }]);
    await runUntil(() => events("warning").length > 0, 5_000);
    const creates = b.chrome.tabs.create.mock.calls.length;
    let r: unknown;
    void control.passStart("p7", t.tabId, "certificate", "shop.example.org").then((x) => { r = x; });
    await runUntil(() => r !== undefined, 30_000);
    expect(r).toEqual({ passed: true });
    expect(b.chrome.tabs.create.mock.calls.length).toBe(creates);
    expect(b.tabs.get(t.tabId)!.windowId).toBe(first.windowId);
    expect(b.chrome.tabs.move.mock.calls.at(-1)).toEqual([t.tabId, { windowId: first.windowId, index: 1 }]);
    expect(b.tabs.get(t.tabId)!.active).toBe(false);
  });

  it("a certificate pass of a control tab: one ask, the page loads, the tab is back", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    const { tabId, windowId } = await controlTab(CERT);
    await runUntil(() => events("warning").length > 0, 5_000);
    const r = await (async () => { const p = control.passStart("p2", tabId, "certificate", "shop.example.org"); let x: unknown; void p.then((v) => { x = v; }); await runUntil(() => x !== undefined, 30_000); return x; })();
    expect(r).toEqual({ passed: true });
    expect(assists()).toMatchObject([{ id: "p2", kind: "certificate", host: "shop.example.org", title: "Privacy error" }]);
    expect(b.tabs.get(tabId)!.windowId).toBe(windowId);
  });

  it("not passed: the daemon's cause comes back; a second pass.start of the same navigation is refused", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    const { tabId } = await controlTab(CERT);
    await runUntil(() => events("warning").length > 0, 5_000);
    daemon = () => ({ ok: false, why: "the user was using the computer" });
    let r: unknown;
    void control.passStart("p3", tabId, "certificate", "shop.example.org").then((x) => { r = x; });
    await runUntil(() => r !== undefined, 30_000);
    expect(r).toEqual({ passed: false, why: "the user was using the computer" });
    let again: unknown;
    void control.passStart("p4", tabId, "certificate", "shop.example.org").then((x) => { again = x; });
    await runUntil(() => again !== undefined, 5_000);
    expect(again).toMatchObject({ passed: false });
    expect(assists().filter((m) => m.id === "p4")).toEqual([]);
  });

  it("pass.start for a tab that is not a control tab, or for another host than its warning's, is not passed", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    const { tabId } = await controlTab(CERT);
    await runUntil(() => events("warning").length > 0, 5_000);
    const user = await b.chrome.tabs.create({ url: "https://user.example.net/" });
    expect(await control.passStart("p5", user.id, "certificate", "user.example.net")).toMatchObject({ passed: false });
    expect(await control.passStart("p6", tabId, "certificate", "third.example.net")).toMatchObject({ passed: false });
    expect(assists()).toEqual([]);
  });

  it("a service worker restart during a control pass closes the pass window (PASS_WINDOWS_KEY) and reports the tab unattached", async () => {
    const session = await b.chrome.windows.create({ focused: false, url: "about:blank" });
    const pass = await b.chrome.windows.create({ focused: false, url: `${EXTENSION_BASE}work.html?n=00112233445566778899aabb` });
    const tab = await b.chrome.tabs.create({ windowId: pass.id, url: "about:blank", active: false });
    const holder = [...b.tabs.values()].find((t) => t.windowId === session.id)!;
    await b.chrome.tabs.create({ windowId: session.id, url: "https://user-kept.example.net/", active: false });
    b.session.set(PASS_WINDOWS_KEY, [{ windowId: pass.id, tabId: tab.id, back: session.id, holder: holder.id, index: 0, active: true }]);
    setup({ passEnabled: true });   // the new worker
    await passes.restore();
    expect(b.tabs.get(tab.id)!.windowId).toBe(session.id);
    expect(b.tabs.has(holder.id)).toBe(false);   // the recorded holder goes, wherever it is
    expect(b.windows.has(pass.id!)).toBe(false);
    expect(b.session.has(PASS_WINDOWS_KEY)).toBe(false);
    expect(events("detached")).toEqual([{ op: "ev", kind: "detached", tabId: tab.id, reason: "pass_interrupted" }]);
  });
});

describe("one passTurn for reads and control tabs (F8, Review Focus 6)", () => {
  it("a read's pass and two control tabs' passes run one after the other, each on its own host", async () => {
    const hosts = ["a.example.org", "b.example.org", "c.example.org"];
    for (const h of hosts) b.web.set(`https://${h}/x`, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML, title: "A" });
    const asked: Msg[] = [];
    daemon = (m) => { asked.push(m); return undefined; };   // answered by hand below
    const one = await controlTab(`https://${hosts[0]}/x`);
    const two = await controlTab(`https://${hosts[1]}/x`);
    await runUntil(() => events("warning").length >= 2, 5_000);
    void control.passStart("c1", one.tabId, "certificate", hosts[0]!);
    void control.passStart("c2", two.tabId, "certificate", hosts[1]!);
    reader.handle({ id: "r1", op: "read", req: { url: `https://${hosts[2]}/x`, timeout_ms: 30_000, max_bytes: 10_000_000, exclude: [] } });
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      await runUntil(() => asked.length > i, 30_000);
      await runUntil(() => false, 2_000);
      expect(asked).toHaveLength(i + 1);   // never two asks out at once
      const m = asked[i]!;
      order.push(`${m.id} ${m.host}`);
      b.passWarning(m.host);
      passes.assistDone({ id: m.id, op: "assist_done", ok: true });
    }
    expect(order.map((x) => x.split(" ")[1]).sort()).toEqual([...hosts].sort());
    expect(new Set(order.map((x) => x.split(" ")[0]))).toEqual(new Set(["c1", "c2", "r1"]));
    for (const m of asked) expect(m.host).toBe(hosts[["c1", "c2", "r1"].indexOf(m.id)]);
    await runUntil(() => rlink.answers.length > 0, 30_000);
    expect(rlink.answers[0]).toMatchObject({ id: "r1", ok: true, result: { warningPassed: { kind: "certificate" } } });
  });
});
