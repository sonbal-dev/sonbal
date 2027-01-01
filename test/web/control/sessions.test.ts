import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions, ExtensionBackends, GRANT_KEEP_MS, LAUNCHED_IN_FRONT_NOTE, LAUNCHED_MAYBE_IN_FRONT_NOTE, startControl, type ExtensionPoolHub } from "../../../src/web/control/sessions.js";
import { DEDICATED_GONE, dedicatedBrowserId } from "../../../src/web/control/pipe-backend.js";
import { CERT_COMMAND_REFUSED } from "../../../src/web/control/cdp.js";
import { userBrowserLauncher } from "../../../src/web/extension/launch.js";
import { ExtensionRenderer } from "../../../src/web/extension/renderer.js";
import { CONNECT_WAIT_MS } from "../../../src/web/waits.js";
import type { ExtensionBackend } from "../../../src/web/control/ext-backend.js";
import type { Pairing } from "../../../src/web/extension/pairings.js";
import { KV_NS, SESSION_IDLE_MS, sessionId, type ControlSession, type SessionKey } from "../../../src/web/control/session.js";
import type { Connection } from "../../../src/web/extension/hub.js";
import { CdpClient, type CdpEvent } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Raw = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: string; sonbal?: { cause?: string } } };

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
const clients: CdpClient[] = [];

async function start(o: { config?: string; home?: Core["paths"] } = {}): Promise<void> {
  core = await testCore({ clock, ...(o.config !== undefined ? { config: o.config } : {}), ...(o.home ? { home: o.home } : {}) });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
}

/** A daemon restart: the sessions and the core go (the browser and its tabs stay), and a new core opens the same home. */
async function restart(): Promise<void> {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  const home = core.paths;
  await core.close();
  await start({ home });
}

async function connect(s: ControlSession): Promise<CdpClient & { raw: Raw[] }> {
  const c = await CdpClient.connect(gate.endpoint(s.secret).ws);
  const raw: Raw[] = [];
  c.ws.on("message", (d) => raw.push(JSON.parse(String(d)) as Raw));
  clients.push(c);
  return Object.assign(c, { raw });
}

/** A raw command whose answer (result or error) is returned as the frame. */
async function rawCall(c: CdpClient & { raw: Raw[] }, id: number, method: string, params: object, sessionId?: string): Promise<Raw> {
  c.ws.send(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) }));
  return vi.waitFor(() => { const m = c.raw.find((x) => x.id === id); if (!m) throw new Error("no answer yet"); return m; });
}

const record = (id: string): { client: string; name: string; windowId?: number; tabs: { tabId: number; targetId: string; how: string }[] } | undefined => {
  const v = core.kv.get(KV_NS, `session:${id}`);
  return v === undefined ? undefined : JSON.parse(v);
};

const kvFile = (): string => join(core.paths.state, "kv", `${KV_NS}.json`);

/** The calls that matter for a session's end and its ownership, in order. */
const ownership = (): string[] => backend.calls.filter((c) => /^(beforeDetach|closeTab|detach|attach)\(/.test(c));

beforeEach(async () => {
  clock = fakeClock();
  backend = new FakeBackend();
  // The user's own tab in a window of their own.
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "user" }), tabOf(6, { windowId: 7, url: "https://other.example/" }));
  await start();
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("ControlSessions", () => {
  it("the same key returns the same session and secret; a client reconnecting gets its tabs back", async () => {
    const a = await sessions.open(KEY_A);
    const again = await sessions.open(KEY_A);
    expect(again).toBe(a);
    expect(again.secret).toBe(a.secret);
    expect(a.id).toMatch(/^[0-9a-f]{12}$/);
    expect(a.id).toBe(sessionId(KEY_A));
    expect(sessionId({ client: KEY_A.client, name: KEY_A.name })).toBe(a.id);
    const b = await sessions.open(KEY_B);
    expect(b.id).not.toBe(a.id);
    expect(b.secret).not.toBe(a.secret);
    expect(sessions.get(KEY_A)).toBe(a);
    expect(sessions.list()).toEqual([a, b]);
    // Two opens at once make one session.
    const [x, y] = await Promise.all([sessions.open({ client: "c|x", name: "n" }), sessions.open({ client: "c|x", name: "n" })]);
    expect(x).toBe(y);

    const tab = await a.openTab("https://work.example/");
    const first = await connect(a);
    expect(((await first.send("Target.getTargets")) as { targetInfos: { targetId: string }[] }).targetInfos.map((t) => t.targetId)).toEqual([tab.targetId]);
    first.close();
    await vi.waitFor(() => expect(first.ws.readyState).toBe(3));
    const second = await connect(await sessions.open(KEY_A));
    expect(((await second.send("Target.getTargets")) as { targetInfos: { targetId: string }[] }).targetInfos.map((t) => t.targetId)).toEqual([tab.targetId]);
  });

  it("a daemon start removes gate trace files older than 7 days and keeps newer ones", async () => {
    const dir = join(core.paths.logs, "browser-trace");
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "old.ndjson"), fresh = join(dir, "fresh.ndjson");
    writeFileSync(old, "x"); writeFileSync(fresh, "x");
    const t = new Date(core.clock.now() - 8 * 86_400_000);
    utimesSync(old, t, t);
    const again = new ControlSessions(core, () => undefined);
    await again.close();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("an unknown or empty key part is refused, and without a browser open fails no_browser with next steps", async () => {
    await expect(sessions.open({ client: "", name: "default" })).rejects.toMatchObject({ cause: "bad_request" });
    await expect(sessions.open({ client: "c|x", name: "" })).rejects.toMatchObject({ cause: "bad_request" });
    const none = new ControlSessions(core, () => undefined);
    const e = await none.open(KEY_A).catch((x: unknown) => x) as { cause: string; extra: { next_steps?: string[] } };
    expect(e.cause).toBe("no_browser");
    expect(e.extra.next_steps?.length).toBeGreaterThan(0);
    expect(none.list()).toEqual([]);
    await none.close();
  });

  it("end (F22 order): answer dialogs, close opened tabs while attached, detach taken tabs; drop the secret from the gate and the redactor", async () => {
    const a = await sessions.open(KEY_A);
    const order: string[] = [];
    a.beforeDetach = async (tabId) => { backend.calls.push(`beforeDetach(${tabId})`); order.push(`dialogs ${tabId}`); };
    const opened = await a.openTab("https://work.example/");
    await a.take(5);
    expect(a.sessionWindows()).toEqual([opened.windowId]);
    const client = await connect(a);
    const secret = a.secret;
    expect(core.redactor.redact(`x ${secret} y`)).not.toContain(secret);
    backend.calls.length = 0;

    await a.end();

    expect(ownership()).toEqual([`beforeDetach(${opened.tabId})`, "beforeDetach(5)", `closeTab(${opened.tabId})`, "detach(5)"]);
    // The opened tab was still attached when it closed; the taken tab stays open.
    expect(backend.calls).not.toContain(`detach(${opened.tabId})`);
    expect(backend.tabList.map((t) => t.tabId)).toEqual([5, 6]);
    expect(sessions.get(KEY_A)).toBeUndefined();
    expect(sessions.bySecret(secret)).toBeUndefined();
    expect(core.redactor.redact(`x ${secret} y`)).toContain(secret);
    expect(record(a.id)).toBeUndefined();
    await vi.waitFor(() => expect(client.ws.readyState).toBe(3));
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: gate.port, path: `/cdp/${secret}/json/version`, headers: { Host: `127.0.0.1:${gate.port}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject); r.end();
    });
    expect(status).toBe(404);
    expect(backend.sessions.at(-1)?.list).toEqual([]);
    // Ending twice is one end.
    await a.end();
    expect(ownership().filter((c) => c.startsWith("closeTab"))).toHaveLength(1);
  });

  it("30 min without work ends a session (fake clock); work in between keeps it", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    clock.advance(SESSION_IDLE_MS - 1);
    await sessions.sweep();
    expect(sessions.get(KEY_A)).toBe(a);
    a.touch();
    clock.advance(SESSION_IDLE_MS - 1);
    await sessions.sweep();
    expect(sessions.get(KEY_A)).toBe(a);
    clock.advance(1);
    await sessions.sweep();
    expect(sessions.get(KEY_A)).toBeUndefined();
    expect(backend.calls).toContain(`closeTab(${tab.tabId})`);
  });

  it("a command through the gate counts as work", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    const c = await connect(a);
    clock.advance(SESSION_IDLE_MS - 1);
    await c.send("Target.getTargets");
    clock.advance(SESSION_IDLE_MS - 1);
    await sessions.sweep();
    expect(sessions.get(KEY_A)).toBe(a);
  });

  describe("idle with a connected client (m3, B2 Task 4)", () => {
    const MIN = 60_000;

    it("an external client connected for 31 min keeps the session", async () => {
      const a = await sessions.open(KEY_A);
      await a.openTab("https://work.example/");
      const c = await connect(a);
      await c.send("Target.getTargets");
      expect(a.idleSince()).toBeUndefined();
      clock.advance(31 * MIN);
      await sessions.sweep();
      expect(sessions.get(KEY_A)).toBe(a);
    });

    it("an engine-alias client alone does not, even sending commands", async () => {
      const a = await sessions.open(KEY_A);
      await a.openTab("https://work.example/");
      const since = a.idleSince();
      const alias = gate.alias(a, "agent-browser");
      const c = await CdpClient.connect(alias.ws);
      clients.push(c);
      for (let i = 0; i < 6; i++) {
        clock.advance(5 * MIN);
        await c.send("Target.getTargets");
        await c.send("Target.setDiscoverTargets", { discover: true });
      }
      // Its traffic never refreshed the idle clock.
      expect(a.idleSince()).toBe(since);
      await sessions.sweep();
      expect(sessions.get(KEY_A)).toBeUndefined();
      // The alias went with the session.
      await expect(CdpClient.connect(alias.ws)).rejects.toThrow("404");
    });

    it("after the external client leaves, 30 min idle ends the session", async () => {
      const a = await sessions.open(KEY_A);
      await a.openTab("https://work.example/");
      const c = await connect(a);
      clock.advance(31 * MIN);
      c.close();
      await vi.waitFor(() => expect(a.idleSince()).toBe(clock.now()));
      clock.advance(SESSION_IDLE_MS - 1);
      await sessions.sweep();
      expect(sessions.get(KEY_A)).toBe(a);
      clock.advance(1);
      await sessions.sweep();
      expect(sessions.get(KEY_A)).toBeUndefined();
    });

    it("a tool call's touch() counts as work while only an engine is connected", async () => {
      const a = await sessions.open(KEY_A);
      await a.openTab("https://work.example/");
      const alias = gate.alias(a, "browser_run");
      clients.push(await CdpClient.connect(alias.ws));
      clock.advance(29 * MIN);
      a.touch();
      clock.advance(29 * MIN);
      await sessions.sweep();
      expect(sessions.get(KEY_A)).toBe(a);
      expect(a.idleSince()).toBe(clock.now() - 29 * MIN);
    });
  });

  it("take of another session's tab without force fails tab_not_owned; with force it moves and the old session logs tab.taken", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    const ca = await connect(a);
    await ca.send("Target.setDiscoverTargets", { discover: true });
    await ca.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
    const root = (await ca.waitFor("Target.attachedToTarget")).params as { sessionId: string };

    await expect(b.take(tab.tabId)).rejects.toMatchObject({ cause: "tab_not_owned" });
    expect(a.owns(tab.tabId)).toBe(true);
    expect(b.owns(tab.tabId)).toBe(false);

    await b.take(tab.tabId, { force: true });
    expect(a.owns(tab.tabId)).toBe(false);
    expect(b.owns(tab.tabId)).toBe(true);
    expect(sessions.ownerOf(tab.tabId, backend)).toBe(b);
    expect(a.events.since(0).map((r) => r.kind)).toContain("tab.taken");
    expect(a.events.since(0).find((r) => r.kind === "tab.taken")).toMatchObject({ tab: tab.tabId, by: b.label });
    // A's client is told the target left (the relay forgot the tab), and its root session no longer works.
    const detached = await ca.waitFor("Target.detachedFromTarget");
    expect(detached.params).toMatchObject({ sessionId: root.sessionId });
    await ca.waitFor("Target.targetDestroyed");
    const r = await rawCall(ca, 900, "Runtime.evaluate", { expression: "1" }, root.sessionId);
    expect(r.error).toMatchObject({ code: -32001, data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(record(a.id)?.tabs).toEqual([]);
    expect(record(b.id)?.tabs).toEqual([{ tabId: tab.tabId, targetId: tab.targetId, how: "taken" }]);
    const pushed = backend.sessions.at(-1)!;
    expect(pushed.list).toEqual(expect.arrayContaining([
      { sessionId: a.id, label: "claude-code / default", tabs: [] },
      { sessionId: b.id, label: "claude-code / helper", tabs: [tab.tabId] },
    ]));
  });

  it("take of a user tab attaches it and owns it as taken; a tab the browser does not have is refused", async () => {
    const a = await sessions.open(KEY_A);
    backend.calls.length = 0;
    await a.take(5);
    expect(ownership()).toEqual(["attach(5)"]);
    expect(a.owned().map((t) => [t.tabId, t.url])).toEqual([[5, "https://user.example/"]]);
    expect(record(a.id)?.tabs).toEqual([{ tabId: 5, targetId: "T5", how: "taken" }]);
    // The window of a taken tab is the user's.
    expect(a.sessionWindows()).toEqual([]);
    await a.take(5);
    expect(ownership()).toEqual(["attach(5)"]);
    await expect(a.take(999)).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("a take that loses to the session's end lets go of the tab it attached", async () => {
    const a = await sessions.open(KEY_A);
    let attached!: () => void;
    backend.attachAnswer = (tabId) => new Promise((resolve) => { attached = () => resolve({ targetId: `T${tabId}`, armed: true }); });
    const taking = a.take(5);
    await vi.waitFor(() => expect(attached).toBeTypeOf("function"));
    await a.end();
    attached();
    await expect(taking).rejects.toMatchObject({ cause: "bad_request" });
    expect(backend.attached.has(5)).toBe(false);
    expect(sessions.ownerOf(5, backend)).toBeUndefined();
  });

  it("on link up after a browser restart, an owned tab id now held by another target is not attached, owned, kept or pushed (Review Focus 3)", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    await a.take(5);
    await a.take(6);
    const c = await connect(a);
    await c.send("Target.setDiscoverTargets", { discover: true });
    backend.calls.length = 0;
    backend.sessions.length = 0;
    backend.link(false);
    // The browser restarted: id 5 is a new tab of the user's, tab 6 is gone, the opened tab came back as it was.
    backend.tabList.find((t) => t.tabId === 5)!.targetId = "T5-new";
    backend.tabList = backend.tabList.filter((t) => t.tabId !== 6);
    backend.link(true);
    await vi.waitFor(() => expect(backend.sessions).toHaveLength(1));
    expect(ownership()).toEqual([`attach(${tab.tabId})`]);
    expect(a.owns(5)).toBe(false);
    expect(a.owns(6)).toBe(false);
    expect(a.owns(tab.tabId)).toBe(true);
    expect(record(a.id)?.tabs.map((t) => t.tabId)).toEqual([tab.tabId]);
    expect(backend.sessions[0]!.list).toEqual([{ sessionId: a.id, label: "claude-code / default", tabs: [tab.tabId] }]);
    expect(a.events.since(0).filter((r) => r.kind === "tab.replaced" || r.kind === "tab.gone").map((r) => [r.kind, r.tab])).toEqual([
      ["tab.replaced", 5], ["tab.gone", 6],
    ]);
    // The session's clients are told those targets left.
    await vi.waitFor(() => expect(c.events.filter((e) => e.method === "Target.targetDestroyed").map((e) => (e.params as { targetId: string }).targetId)).toEqual(["T5", "T6"]));
  });

  it("on link up, no list goes out while another session of the browser still checks its tabs", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.take(5);
    const opened = await b.openTab("https://work.example/");
    await b.take(6);
    backend.sessions.length = 0;
    let slow!: () => void;
    backend.attachAnswer = (tabId) => (tabId === opened.tabId
      ? new Promise((resolve) => { slow = () => resolve({ targetId: `T${tabId}`, armed: true }); })
      : { targetId: `T${tabId}`, armed: true });
    // A's tab 5 is checked at once; B waits on its opened tab before it reaches tab 6, which the browser gave away.
    backend.tabList.find((t) => t.tabId === 6)!.targetId = "T6-new";
    backend.link(true);
    await vi.waitFor(() => expect(slow).toBeTypeOf("function"));
    await vi.waitFor(() => expect(a.verifying).toBe(false));
    expect(backend.sessions).toEqual([]);
    slow();
    await vi.waitFor(() => expect(backend.sessions.length).toBeGreaterThan(0));
    for (const p of backend.sessions) expect(p.list.flatMap((x) => x.tabs)).not.toContain(6);
    expect(backend.sessions.at(-1)!.list).toEqual(expect.arrayContaining([
      { sessionId: a.id, label: "claude-code / default", tabs: [5] },
      { sessionId: b.id, label: "claude-code / helper", tabs: [opened.tabId] },
    ]));
  });

  it("a tab whose attach answers another target is let go and reported", async () => {
    const a = await sessions.open(KEY_A);
    await a.take(5);
    backend.calls.length = 0;
    backend.attachAnswer = (tabId) => ({ targetId: tabId === 5 ? "T5-other" : `T${tabId}`, armed: true });
    backend.link(true);
    await vi.waitFor(() => expect(a.owns(5)).toBe(false));
    expect(ownership()).toEqual(["attach(5)", "detach(5)"]);
    expect(a.events.since(0).map((r) => r.kind)).toContain("tab.replaced");
  });

  it("every grant is tried at end; the ones that fail stay in kv and are restored once a browser is there again", async () => {
    const a = await sessions.open(KEY_A);
    a.grants.record({ origin: "https://one.example", permission: "geolocation", previous: "block" });
    a.grants.record({ origin: "https://two.example", permission: "notifications", previous: "allow" });
    const id = a.id;
    const set = backend.setPermissions.bind(backend);
    backend.setPermissions = async (origin, permissions, setting) => {
      if (!backend.up || origin === "https://one.example") { backend.calls.push(`failed setPermissions(${origin})`); throw new Error("the browser did not answer"); }
      return set(origin, permissions, setting);
    };
    await a.end();
    expect(backend.calls).toEqual(expect.arrayContaining(["failed setPermissions(https://one.example)", "setPermissions(https://two.example, notifications, default)"]));
    expect(JSON.parse(core.kv.get(KV_NS, `grants:${id}`)!)).toEqual([{ origin: "https://one.example", permission: "geolocation", previous: "block", browserId: "fake-browser" }]);
    // Still failing: kept.
    await sessions.sweep();
    expect(core.kv.get(KV_NS, `grants:${id}`)).toBeDefined();
    // The browser answers again.
    backend.setPermissions = set;
    backend.link(true);
    await sessions.sweep();
    expect(backend.calls).toContain("setPermissions(https://one.example, geolocation, default)");
    expect(core.kv.get(KV_NS, `grants:${id}`)).toBeUndefined();
  });

  it("P1: a client's certificate commands are refused on the extension backend too (every backend, in the session's pipeline); none reaches the browser", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    const c = await connect(a);
    await c.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
    const tabRoot = (await c.waitFor("Target.attachedToTarget")).params as { sessionId: string };
    let id = 950;
    for (const method of ["Security.setIgnoreCertificateErrors", "Security.setOverrideCertificateErrors", "Security.handleCertificateError", "Security.disable"]) {
      const r = await rawCall(c, ++id, method, method === "Security.handleCertificateError" ? { eventId: 1, action: "continue" } : { ignore: true, override: true }, tabRoot.sessionId);
      expect(r.error, method).toMatchObject({ code: -32000, message: CERT_COMMAND_REFUSED, data: "blocked_by_policy", sonbal: { cause: "blocked_by_policy" } });
    }
    expect(backend.sent.some((x) => x.method.startsWith("Security."))).toBe(false);
    // Other Security commands still go through.
    await rawCall(c, ++id, "Security.enable", {}, tabRoot.sessionId);
    expect(backend.sent.some((x) => x.method === "Security.enable")).toBe(true);
  });

  it("P2: a grant names its browser; it is put back in that browser only, and never through another one", async () => {
    // A grant another browser recorded for this session's key (kept in kv from a session on that browser).
    await core.kv.set(KV_NS, `grants:${sessionId(KEY_A)}`, JSON.stringify([{ origin: "https://two.example", permission: "notifications", previous: "allow", browserId: "other-browser" }]));
    const a = await sessions.open(KEY_A);
    a.grants.record({ origin: "https://one.example", permission: "geolocation", previous: "block" });
    expect(a.grants.list().map((g) => g.origin)).toEqual(["https://one.example"]);   // the emulation sees its own browser's only
    await a.end();
    // Its own browser got its own grant back; the other browser's grant was not put back here and stays for that browser.
    expect(backend.calls).toContain("setPermissions(https://one.example, geolocation, default)");
    expect(backend.calls.some((x) => x.includes("two.example"))).toBe(false);
    const left = JSON.parse(core.kv.get(KV_NS, `grants:${a.id}`) ?? "[]") as { browserId?: string }[];
    expect(left.map((g) => g.browserId)).toEqual(["other-browser"]);
    // The sweep does not put it back through the browser in use either (that one is not "other-browser").
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();
    expect(backend.calls.some((x) => x.includes("two.example"))).toBe(false);
    expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeDefined();
  });

  it("N1: kv keeps every browser's grants after a record and after a reset, and the other browser's grant is put back there after a restart", async () => {
    await core.kv.set(KV_NS, `grants:${sessionId(KEY_A)}`, JSON.stringify([{ origin: "https://two.example", permission: "notifications", previous: "allow", browserId: "other-browser" }]));
    const a = await sessions.open(KEY_A);
    a.grants.record({ origin: "https://one.example", permission: "geolocation", previous: "block" });
    const stored = (): { origin: string; browserId?: string }[] => JSON.parse(core.kv.get(KV_NS, `grants:${a.id}`) ?? "[]");
    await vi.waitFor(() => expect(stored().map((g) => g.origin)).toEqual(["https://two.example", "https://one.example"]));
    // The emulation's reset is this browser's only; the other browser's grant stays stored.
    a.grants.clear();
    await vi.waitFor(() => expect(stored().map((g) => [g.origin, g.browserId])).toEqual([["https://two.example", "other-browser"]]));
    // A daemon restart: the next daemon has the other browser's grant, and puts it back once a session runs on that browser.
    await restart();
    backend.browserId = "other-browser";
    const again = await sessions.open(KEY_A);
    expect(again.grants.list().map((g) => g.origin)).toEqual(["https://two.example"]);
    backend.calls.length = 0;
    await again.end();
    expect(backend.calls).toContain("setPermissions(https://two.example, notifications, default)");
    expect(core.kv.get(KV_NS, `grants:${again.id}`)).toBeUndefined();
  });

  it("N4: a grant whose browser has not come back in 7 days is dropped, with a log line", async () => {
    await core.kv.set(KV_NS, `grants:${sessionId(KEY_A)}`, JSON.stringify([{ origin: "https://two.example", permission: "notifications", previous: "allow", browserId: "gone-browser" }]));
    const a = await sessions.open(KEY_A);
    await a.end();
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();   // first found away: kept, with when
    const kept = JSON.parse(core.kv.get(KV_NS, `grants:${a.id}`)!) as { awaySince?: number }[];
    expect(kept[0]!.awaySince).toBe(clock.now());
    clock.advance(GRANT_KEEP_MS - 1);
    await sessions.sweep();
    expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeDefined();
    clock.advance(1);
    await sessions.sweep();
    expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeUndefined();
    expect(backend.calls.some((x) => x.includes("two.example"))).toBe(false);
    expect(readAll(core.paths.logs)).toMatch(/1 permission grant\(s\) of a browser that has not come back in 7 days were dropped/);
  });

  it("P2: a dedicated browser's grants are dropped once it has ended (its profile is Sonbal's): nothing is set in any browser", async () => {
    // A grant of a dedicated browser kept for this session's key.
    await core.kv.set(KV_NS, `grants:${sessionId(KEY_A)}`, JSON.stringify([{ origin: "https://one.example", permission: "geolocation", previous: "ask", browserId: dedicatedBrowserId("/p") }]));
    const a = await sessions.open(KEY_A);
    await a.end();
    expect(backend.calls.some((x) => x.includes("one.example"))).toBe(false);
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();
    expect(backend.calls.some((x) => x.startsWith("setPermissions"))).toBe(false);
    expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeUndefined();
  });

  it("the backend is down at end: the grants stay, and after link up they are restored", async () => {
    const a = await sessions.open(KEY_A);
    a.grants.record({ origin: "https://one.example", permission: "geolocation", previous: "ask" });
    const id = a.id;
    const set = backend.setPermissions.bind(backend);
    backend.setPermissions = async (origin, permissions, setting) => { if (!backend.up) throw new Error("not connected"); return set(origin, permissions, setting); };
    backend.link(false);
    await a.end();
    expect(core.kv.get(KV_NS, `grants:${id}`)).toBeDefined();
    backend.link(true);
    await sessions.sweep();
    expect(backend.calls).toContain("setPermissions(https://one.example, geolocation, default)");
    expect(core.kv.get(KV_NS, `grants:${id}`)).toBeUndefined();
  });

  it("an ending session's tabs are still owned: a forced take is refused while it ends, and end closes only its own tabs", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    let go!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; });
    a.beforeDetach = () => held;
    const ending = a.end();
    expect(sessions.ownerOf(tab.tabId, backend)).toBe(a);
    const e = await b.take(tab.tabId, { force: true }).catch((x: unknown) => x) as { cause: string; message: string };
    expect(e.cause).toBe("tab_not_owned");
    expect(e.message).toMatch(/ending/);
    go();
    await ending;
    expect(backend.calls).toContain(`closeTab(${tab.tabId})`);
    expect(b.owns(tab.tabId)).toBe(false);
  });

  it("a forced take of the last opened tab clears the old session's window", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    expect(a.windowId).toBe(tab.windowId);
    await b.take(tab.tabId, { force: true });
    expect(a.windowId).toBeUndefined();
    expect(record(a.id)?.windowId).toBeUndefined();
  });

  it("after close (daemon stop), end does nothing", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    await sessions.close();
    backend.calls.length = 0;
    await a.end();
    expect(backend.calls).toEqual([]);
  });

  it("release detaches the tab and drops it from kv", async () => {
    const a = await sessions.open(KEY_A);
    await a.take(5);
    const c = await connect(a);
    await c.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
    const root = (await c.waitFor("Target.attachedToTarget")).params as { sessionId: string };
    const order: string[] = [];
    a.beforeDetach = async (tabId) => { backend.calls.push(`beforeDetach(${tabId})`); order.push(String(tabId)); };
    backend.calls.length = 0;

    await a.release(5);
    expect(ownership()).toEqual(["beforeDetach(5)", "detach(5)"]);
    expect(a.owns(5)).toBe(false);
    expect(record(a.id)?.tabs).toEqual([]);
    expect(backend.tabList.some((t) => t.tabId === 5)).toBe(true);
    expect((await c.waitFor("Target.detachedFromTarget")).params).toMatchObject({ sessionId: root.sessionId });
    expect(backend.sessions.at(-1)?.list).toEqual([{ sessionId: a.id, label: "claude-code / default", tabs: [] }]);
    await expect(a.release(5)).rejects.toMatchObject({ cause: "tab_not_owned" });
  });

  it("restore after a daemon restart reclaims tabs whose targetId still matches; a tab id now held by another target is not reclaimed and shows unowned in tabs({all: true})", async () => {
    const a = await sessions.open(KEY_A);
    const opened = await a.openTab("https://work.example/");
    await a.take(5);
    const id = a.id;
    // The browser restarted meanwhile and gave id 5 to a new tab of the user's.
    backend.tabList.find((t) => t.tabId === 5)!.targetId = "T5-new";
    await restart();
    backend.calls.length = 0;

    await sessions.restore();
    expect(sessions.list()).toEqual([]);
    const again = await sessions.open(KEY_A);
    expect(again.id).toBe(id);
    expect(again.owned().map((t) => t.tabId)).toEqual([opened.tabId]);
    expect(again.windowId).toBe(opened.windowId);
    expect(ownership()).toEqual([`attach(${opened.tabId})`]);
    expect(again.owns(5)).toBe(false);
    expect(again.events.since(0).filter((r) => r.kind === "tab.replaced").map((r) => r.tab)).toEqual([5]);
    const all = await again.tabs({ all: true });
    expect(all.find((t) => t.tabId === 5)).toMatchObject({ tabId: 5, targetId: "T5-new" });
    expect(all.find((t) => t.tabId === 5)?.owner).toBeUndefined();
    expect(all.find((t) => t.tabId === opened.tabId)?.owner).toEqual({ sessionId: id, label: "claude-code / default" });
    expect(record(id)?.tabs).toEqual([{ tabId: opened.tabId, targetId: opened.targetId, how: "opened" }]);
    expect(backend.sessions.at(-1)?.list).toEqual([{ sessionId: id, label: "claude-code / default", tabs: [opened.tabId] }]);
  });

  it("a session record nobody opens again within 30 min of the restore is dropped", async () => {
    const a = await sessions.open(KEY_A);
    const made = await a.openTab("https://work.example/");
    const other = await a.openTab("https://work.example/2");
    await a.take(5);
    const id = a.id;
    await restart();
    await sessions.restore();
    // The browser gave this id to another tab meanwhile: not the session's to close.
    backend.tabList.find((t) => t.tabId === other.tabId)!.targetId = "someone-else";
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();
    expect(record(id)).toBeUndefined();
    // The tab it had opened goes, as at its own end: each restart left a window behind. The user's own (5) stays.
    const left = backend.tabList.map((t) => t.tabId);
    expect(left).not.toContain(made.tabId);
    expect(left).toEqual(expect.arrayContaining([5, other.tabId]));
  });

  it("on link up, owned tabs are attached and armed again (F27); a blocked one is reported", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    await a.take(5);
    backend.calls.length = 0;
    backend.attachAnswer = (tabId) => (tabId === 5 ? { targetId: "T5", blocked: { dialog: { type: "alert", message: "hi", frameUrl: "https://user.example/" } } } : { targetId: `T${tabId}`, armed: true });
    backend.link(false);
    backend.link(true);
    await vi.waitFor(() => expect(ownership()).toEqual([`attach(${tab.tabId})`, "attach(5)"]));
    await vi.waitFor(() => expect(a.events.since(0).map((r) => r.kind)).toContain("tab.blocked"));
    // The user's other tab is never attached.
    expect(backend.calls).not.toContain("attach(6)");
  });

  it("a damaged ownership file restored from .bak gives the tabs back, and the repair notice names the file", async () => {
    const a = await sessions.open(KEY_A);
    const opened = await a.openTab("https://work.example/");
    await a.take(5);   // the .bak now holds the record with the opened tab only
    const file = kvFile();
    expect(existsSync(`${file}.bak`)).toBe(true);
    writeFileSync(file, "{ torn");
    await restart();
    backend.calls.length = 0;
    await sessions.restore();
    const again = await sessions.open(KEY_A);
    expect(again.owned().map((t) => t.tabId)).toEqual([opened.tabId]);
    await vi.waitFor(() => expect(core.notices.list().some((n) => n.kind === "state_repaired" && n.message.includes(file) && /restored/.test(n.message))).toBe(true));
  });

  it("a damaged ownership file without a good .bak is reset: no tab is claimed, and the repair notice names the file", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    await a.take(5);
    const file = kvFile();
    writeFileSync(file, Buffer.alloc(64));
    rmSync(`${file}.bak`);
    await restart();
    backend.calls.length = 0;
    await sessions.restore();
    const again = await sessions.open(KEY_A);
    expect(again.owned()).toEqual([]);
    expect(ownership()).toEqual([]);
    await vi.waitFor(() => expect(core.notices.list().some((n) => n.kind === "state_repaired" && n.message.includes(file) && /starts empty/.test(n.message))).toBe(true));
  });

  it("a client sees only its own session's tabs; B's command on A's root sessionId is refused -32001 tab_not_owned and reaches no backend (F21)", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const ta = await a.openTab("https://a.example/");
    const tb = await b.openTab("https://b.example/");
    const ca = await connect(a);
    await ca.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
    const rootA = ((await ca.waitFor("Target.attachedToTarget")).params as { sessionId: string }).sessionId;

    const cb = await connect(b);
    const targets = (await cb.send("Target.getTargets")) as { targetInfos: { targetId: string }[] };
    expect(targets.targetInfos.map((t) => t.targetId)).toEqual([tb.targetId]);
    await cb.send("Target.setDiscoverTargets", { discover: true });
    await cb.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
    await cb.waitFor("Target.attachedToTarget");
    const seen = cb.events.filter((e: CdpEvent) => e.method === "Target.targetCreated" || e.method === "Target.attachedToTarget")
      .map((e) => (e.params as { targetInfo: { targetId: string } }).targetInfo.targetId);
    expect(seen).not.toContain(ta.targetId);

    backend.sent.length = 0;
    const r = await rawCall(cb, 901, "Page.handleJavaScriptDialog", { accept: false }, rootA);
    expect(r.error).toEqual({ code: -32001, message: "Session with given id not found", data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    const attach = await rawCall(cb, 902, "Target.attachToTarget", { targetId: ta.targetId, flatten: true });
    expect(attach.error).toMatchObject({ code: -32602, data: "tab_not_owned", sonbal: { cause: "tab_not_owned" } });
    expect(backend.sent).toEqual([]);
  });

  it("every ownership change pushes the sessions with dialog answers from browser.dialogs (F23/F24)", async () => {
    await sessions.close();
    await gate.close();
    await core.close();
    await start({ config: "browser:\n  dialogs:\n    confirm: dismiss\n    prompt: ask\n" });
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    expect(backend.sessions.at(-1)).toEqual({
      list: [{ sessionId: a.id, label: "claude-code / default", tabs: [tab.tabId] }],
      answers: { alert: "accept", confirm: "dismiss", prompt: "default", beforeunload: "accept" },
    });
  });

  it("a closed tab is dropped from ownership only after the relay told a discovering client targetDestroyed; the window goes with its last tab", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    expect(a.windowId).toBe(tab.windowId);
    const c = await connect(a);
    await c.send("Target.setDiscoverTargets", { discover: true });
    backend.tabList = backend.tabList.filter((t) => t.tabId !== tab.tabId);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(tab.tabId, { targetId: tab.targetId }) });
    expect((await c.waitFor("Target.targetDestroyed")).params).toEqual({ targetId: tab.targetId });
    await vi.waitFor(() => expect(a.owns(tab.tabId)).toBe(false));
    expect(a.windowId).toBeUndefined();
    await vi.waitFor(() => expect(record(a.id)?.tabs).toEqual([]));
  });

  it("a main-frame navigation updates an owned tab's address", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: "F", url: "https://work.example/next" } } });
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: "C", parentId: "F", url: "https://ads.example/" } } });
    expect(a.owned()[0]?.url).toBe("https://work.example/next");
    // A page that sets its own address (pushState); a frame's does not count.
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.navigatedWithinDocument", params: { frameId: "C", url: "https://ads.example/2" } });
    expect(a.owned()[0]?.url).toBe("https://work.example/next");
    backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.navigatedWithinDocument", params: { frameId: tab.targetId, url: "https://work.example/item/3" } });
    expect(a.owned()[0]?.url).toBe("https://work.example/item/3");
    Object.assign(backend.tabList.find((t) => t.tabId === tab.tabId)!, { url: "https://work.example/item/3", title: "Item 3" });
    expect(await a.refreshed(tab.tabId)).toMatchObject({ url: "https://work.example/item/3", title: "Item 3" });
  });

  it("I2: a grant two sessions of one browser hold is given back by the last one only; no rule of Sonbal's is left after it", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    backend.permissionValues.set("https://work.example|geolocation", "allow");
    for (const s of [a, b]) {
      await s.openTab("https://work.example/");
      const c = await connect(s);
      await c.send("Browser.grantPermissions", { permissions: ["geolocation"] });
    }
    backend.calls.length = 0;
    await a.end();
    expect(backend.calls.filter((x) => x.startsWith("setPermissions"))).toEqual([]);
    expect(backend.sonbalRules()).toEqual(["https://work.example|geolocation"]);
    await b.end();
    expect(backend.calls.filter((x) => x.startsWith("setPermissions"))).toEqual(["setPermissions(https://work.example, geolocation, default)"]);
    expect(backend.sonbalRules()).toEqual([]);
    expect(backend.permissionValues.get("https://work.example|geolocation")).toBe("allow");
  });

  it("permission grants are kept in kv per session and restored when the session ends", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    backend.permissionValues.set("https://work.example|geolocation", "block");
    const c = await connect(a);
    await c.send("Browser.grantPermissions", { permissions: ["geolocation"] });
    expect(a.grants.list()).toEqual([{ origin: "https://work.example", permission: "geolocation", previous: "block", browserId: "fake-browser" }]);
    await vi.waitFor(() => expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeDefined());
    // They survive a restart with the session.
    await restart();
    const again = await sessions.open(KEY_A);
    expect(again.grants.list()).toEqual([{ origin: "https://work.example", permission: "geolocation", previous: "block", browserId: "fake-browser" }]);
    backend.calls.length = 0;
    await again.end();
    expect(backend.calls).toContain("setPermissions(https://work.example, geolocation, default)");
    expect(backend.permissionValues.get("https://work.example|geolocation")).toBe("block");
    expect(core.kv.get(KV_NS, `grants:${again.id}`)).toBeUndefined();
  });

  it("report writes into the event log (tabId becomes the tab); the secret never reaches it", async () => {
    const a = await sessions.open(KEY_A);
    a.report("cookies.cleared", { count: 2 });
    a.report("tab.blocked", { tabId: 5, dialog: "alert" });
    expect(a.events.since(0)).toMatchObject([{ seq: 1, kind: "cookies.cleared", count: 2 }, { seq: 2, kind: "tab.blocked", tab: 5, dialog: "alert" }]);
    expect(a.events.since(0)[0]).not.toHaveProperty("tab");
    expect((a as unknown as { reports?: unknown }).reports).toBeUndefined();
    a.report("tab.taken", { tabId: 5, by: `x ${a.secret}` });
    expect(JSON.stringify(a.events.since(0))).not.toContain(a.secret);
  });

  it("the log line carries the kind and the tab only, never a url or a message", async () => {
    const a = await sessions.open(KEY_A);
    a.report("navigation", { tabId: 5, url: "https://private.example/path?q=needle-1", error: "needle-2" });
    a.report("dialog.opened", { tabId: 5, message: "needle-3" });
    a.report("cookies.cleared", { count: 2 });
    const text = readAll(core.paths.logs);
    expect(text).toContain(`browser session ${a.id}: navigation (tab 5)`);
    expect(text).toContain(`browser session ${a.id}: cookies.cleared`);
    expect(text).not.toMatch(/needle|private\.example/);
  });

  describe("navigation errors of an owned tab", () => {
    const nav = (tabId: number, error: string, url = "https://work.example/x"): void => backend.emit({ kind: "nav_error", tabId, frameId: 0, url, error });

    it("an ordinary failure is a navigation event with its error (F2), not an interstitial", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      nav(tab.tabId, "net::ERR_NAME_NOT_RESOLVED", "https://nope.example/");
      nav(tab.tabId, "net::ERR_ABORTED");
      expect(a.events.since(0)).toMatchObject([
        { kind: "navigation", tab: tab.tabId, url: "https://nope.example/", error: "net::ERR_NAME_NOT_RESOLVED" },
        { kind: "navigation", tab: tab.tabId, error: "net::ERR_ABORTED" },
      ]);
      expect(a.events.since(0).some((e) => e.kind === "interstitial")).toBe(false);
    });

    it("a cancelled HTTP authentication is auth.cancelled", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      nav(tab.tabId, "net::ERR_INVALID_AUTH_CREDENTIALS");
      expect(a.events.since(0)).toMatchObject([{ kind: "auth.cancelled", tab: tab.tabId, url: "https://work.example/x" }]);
    });

    it("a tab the session does not hold is not logged, and the secret is redacted in the url", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      nav(5, "net::ERR_ABORTED");
      expect(a.events.since(0)).toEqual([]);
      nav(tab.tabId, "net::ERR_ABORTED", `https://work.example/?k=${a.secret}`);
      expect(JSON.stringify(a.events.since(0))).not.toContain(a.secret);
    });
  });

  it("a backend is closed once no session uses it, after its last push", async () => {
    const close = vi.fn();
    (backend as unknown as { close: () => void }).close = close;
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.end();
    expect(close).not.toHaveBeenCalled();
    await b.end();
    expect(close).toHaveBeenCalledTimes(1);
    expect(backend.sessions.at(-1)?.list).toEqual([]);
  });

  describe("I1 (Task 14 a): a pop-up sync or reset never closes a backend a session start is choosing or has just picked", () => {
    /** A browser that connects while a session start waits for it: its link-up sync settles within `hops` turns of the start's answer. */
    async function race(hops: number, settle: "before" | "after"): Promise<{ s: ControlSessions; b: FakeBackend & { closed: boolean }; opened: ControlSession }> {
      const b = Object.assign(new FakeBackend(), { closed: false, close() { this.closed = true; } });
      let fire!: (x: FakeBackend) => void;
      let picked: FakeBackend | undefined;
      const s = new ControlSessions(core, () => picked, {
        startBrowser: async () => {
          // The browser came: its onConnect link-up runs (pop-up sync, then letGo) while this start's answer travels back.
          if (settle === "before") fire(b);
          for (let i = 0; i < hops; i++) await null;
          if (settle === "after") fire(b);
          picked = b;
          return { backend: b };
        },
        connections: (fn) => { fire = fn; return () => {}; },
      });
      const opened = await s.open(KEY_A);
      for (let i = 0; i < 50; i++) await null;
      return { s, b, opened };
    }

    for (const settle of ["before", "after"] as const) {
      for (const hops of [0, 3, 30]) {
        it(`the sync settles ${settle} the start picked the backend (${hops} turns): the session's backend stays open`, async () => {
          const { s, b, opened } = await race(hops, settle);
          try {
            expect(opened.backend).toBe(b);
            expect(b.closed).toBe(false);
            // Still followed: a link-up after an outage reaches the session (it rearms its tabs).
            const tab = await opened.openTab("https://work.example/");
            b.calls.length = 0;
            b.link(false); b.link(true);
            await vi.waitFor(() => expect(b.calls).toContain(`attach(${tab.tabId})`));
          } finally { await s.close(); }
        });
      }
    }

    it("a reset during a start lets go of a backend only once no start is in progress (nobody uses it then)", async () => {
      const b = Object.assign(new FakeBackend(), { closed: false, close() { this.closed = true; } });
      let answer: ((r: { backend: FakeBackend }) => void) | undefined;
      // Away until the start waits for it; then connected (the reset finds it).
      const s = new ControlSessions(core, () => (answer ? b : undefined), {
        startBrowser: () => new Promise((r) => { answer = r; }),
        backendOf: () => b,
      });
      try {
        await core.kv.set(KV_NS, `popups:${b.browserId}`, JSON.stringify({ sites: [{ site: "example.net" }] }));
        const opening = s.open(KEY_A);
        await vi.waitFor(() => expect(answer).toBeDefined());
        await s.resetPopups();
        expect(b.closed).toBe(false);
        answer!({ backend: b });
        const opened = await opening;
        expect(opened.backend).toBe(b);
        expect(b.closed).toBe(false);
        await opened.end();
        expect(b.closed).toBe(true);
      } finally { await s.close(); }
    });

    it("a live session whose backend was closed anyway is started anew by the next open (never kept dead)", async () => {
      const b = Object.assign(new FakeBackend(), { closed: false, close() { this.closed = true; } });
      const fresh = Object.assign(new FakeBackend(), { closed: false, close() { this.closed = true; } });
      let next: FakeBackend = b;
      const s = new ControlSessions(core, () => next);
      try {
        const first = await s.open(KEY_A);
        expect(first.backend).toBe(b);
        b.closed = true;
        next = fresh;
        const again = await s.open(KEY_A);
        expect(again).not.toBe(first);
        expect(again.backend).toBe(fresh);
        expect(first.live).toBe(false);
      } finally { await s.close(); }
    });
  });

  it("m1: a client's root session ids go with it (a session whose clients reconnect often does not grow)", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const roots = (a as unknown as { roots: Map<string, string> }).roots;
    for (let i = 0; i < 3; i++) {
      const c = await connect(a);
      await c.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
      expect(roots.size).toBe(1);
      c.close();
      await vi.waitFor(() => expect(roots.size).toBe(0));
    }
  });

  it("close (daemon stop) keeps ownership in kv and touches no tab", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const c = await connect(a);
    backend.calls.length = 0;
    await sessions.close();
    expect(ownership()).toEqual([]);
    expect(record(a.id)?.tabs.map((t) => t.tabId)).toEqual([tab.tabId]);
    expect(sessions.bySecret(a.secret)).toBeUndefined();
    await vi.waitFor(() => expect(c.ws.readyState).toBe(3));
  });
});

describe("taken tabs (B2 Task 4a): forced takes, the dialogs met on the way, pop-ups of a taken tab", () => {
  const KEY_C: SessionKey = { client: "local|third-agent", name: "default" };
  /** The page raises a dialog in `tabId` (on the tab's root session). */
  const opening = (tabId: number, o: { type?: string; message?: string } = {}): void => {
    backend.emit({
      kind: "cdp", tabId, method: "Page.javascriptDialogOpening",
      params: { url: "https://work.example/", message: o.message ?? "Hello", type: o.type ?? "alert", hasBrowserHandler: false, defaultPrompt: "" },
    });
  };
  const answers = (tabId: number): unknown[] => backend.sent.filter((s) => s.method === "Page.handleJavaScriptDialog" && s.tabId === tabId).map((s) => s.params);

  it("two forced takes: the loser fails tab_not_owned, the winner owns the tab, kv names the winner", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const c = await sessions.open(KEY_C);
    const tab = await a.openTab("https://work.example/");
    // A's dialog stands open and Chrome is slow to answer it: both takes wait on A's answer, then race for the tab.
    backend.answer("Page.handleJavaScriptDialog", () => new Promise((r) => setTimeout(() => r({}), 50)));
    // Writing ownership takes a moment: the first take is still writing when the second moves the tab on.
    const set = core.kv.set.bind(core.kv);
    core.kv.set = async (...args: Parameters<typeof set>) => { await new Promise((r) => setTimeout(r, 30)); return set(...args); };
    opening(tab.tabId, { type: "confirm" });
    const settled = await Promise.allSettled([b.take(tab.tabId, { force: true }), c.take(tab.tabId, { force: true })]);
    const won = ([b, c] as const).filter((_, i) => settled[i]!.status === "fulfilled");
    const lost = ([b, c] as const).filter((_, i) => settled[i]!.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const winner = won[0]!, loser = lost[0]!;
    const reason = (settled.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as { cause: string; message: string };
    expect(reason).toMatchObject({ cause: "tab_not_owned", message: `tab ${tab.tabId} was taken by session "${winner.label}" meanwhile` });
    expect(sessions.ownerOf(tab.tabId, backend)).toBe(winner);
    expect([a, b, c].filter((s) => s.owns(tab.tabId))).toEqual([winner]);
    expect(answers(tab.tabId)).toEqual([{ accept: true }]);
    await vi.waitFor(() => expect(record(winner.id)?.tabs).toEqual([{ tabId: tab.tabId, targetId: tab.targetId, how: "taken" }]));
    expect(record(loser.id)?.tabs).toEqual([]);
    expect(record(a.id)?.tabs).toEqual([]);
    expect(backend.sessions.at(-1)!.list).toEqual(expect.arrayContaining([
      { sessionId: winner.id, label: winner.label, tabs: [tab.tabId] },
      { sessionId: loser.id, label: loser.label, tabs: [] },
    ]));
    // The loser held the tab for a moment: it was told the tab went to the winner.
    expect(loser.events.since(0).find((r) => r.kind === "tab.taken")).toMatchObject({ tab: tab.tabId, by: winner.label });
  });

  it("four dialog rounds during a take are all answered and recorded", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "dismiss" });
    // Each answer makes the page raise the next confirm, four in all.
    let n = 1;
    backend.answer("Page.handleJavaScriptDialog", (tabId) => { if (n < 4) { n++; opening(tabId, { type: "confirm", message: `round ${n}` }); } return {}; });
    opening(tab.tabId, { type: "confirm", message: "round 1" });
    await b.take(tab.tabId, { force: true });
    // A's policy answered every round (none left behind after the third), and each answer is in A's events.
    expect(answers(tab.tabId)).toEqual([{ accept: false }, { accept: false }, { accept: false }, { accept: false }]);
    expect(a.events.since(0).filter((r) => r.kind === "dialog.closed").map((r) => [r.answeredBy, r.result])).toEqual([
      ["automatically", false], ["automatically", false], ["automatically", false], ["automatically", false],
    ]);
    expect(a.dialogs.open()).toEqual([]);
    expect(b.owns(tab.tabId)).toBe(true);
    expect(b.dialogs.open()).toEqual([]);
  });

  it("a page that raises dialogs without end during a take ends as dialog_loop: the take fails with it, and the owner keeps the tab", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    let n = 1;
    backend.answer("Page.handleJavaScriptDialog", (tabId) => { n++; opening(tabId, { message: `round ${n}` }); return {}; });
    opening(tab.tabId, { message: "round 1" });
    const e = await b.take(tab.tabId, { force: true }).catch((x: unknown) => x) as { cause: string; message: string };
    expect(e).toMatchObject({ cause: "dialog_loop" });
    expect(e.message).toContain(`tab ${tab.tabId}`);
    expect(a.events.since(0).map((r) => r.kind)).toContain("dialog.loop");
    // The fifth dialog in 5 s is the loop: the first four were answered, the fifth is not.
    expect(answers(tab.tabId)).toHaveLength(4);
    expect(a.owns(tab.tabId)).toBe(true);
    expect(b.owns(tab.tabId)).toBe(false);
    // A still holds the tab: the take's attach is not let go under it.
    expect(backend.calls).not.toContain(`detach(${tab.tabId})`);
  });

  it("a dialog answer that fails at once ends the take blocked_by_dialog (no signal needed); the owner keeps the tab", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    backend.answer("Page.handleJavaScriptDialog", () => Promise.reject(new Error("the browser extension is disconnected")));
    opening(tab.tabId, { type: "confirm" });
    const e = await b.take(tab.tabId, { force: true }).catch((x: unknown) => x) as { cause: string; message: string };
    expect(e).toMatchObject({ cause: "blocked_by_dialog" });
    expect(e.message).toContain(`tab ${tab.tabId} was not taken`);
    // One round, one answer: the take stopped as soon as a round answered nothing.
    expect(answers(tab.tabId)).toHaveLength(1);
    expect(a.owns(tab.tabId)).toBe(true);
    expect(b.owns(tab.tabId)).toBe(false);
    expect(backend.calls).not.toContain(`detach(${tab.tabId})`);
  });

  it("a dialog-loop block whose page went quiet does not fail a take; a live loop does", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.take(5);
    // Tab 5 is the user's: a loop there is only reported, and the tab stays blocked until it navigates.
    for (let i = 1; i <= 5; i++) opening(5, { message: `loop ${i}` });
    expect(a.dialogs.blockFor(5)?.kind).toBe("dialog_loop");
    await expect(b.take(5, { force: true })).rejects.toMatchObject({ cause: "dialog_loop" });
    expect(a.owns(5)).toBe(true);
    clock.advance(5_001);
    await b.take(5, { force: true });
    expect(b.owns(5)).toBe(true);
    expect(a.dialogs.open()).toEqual([]);
  });

  it("a throw in the take loop detaches the first try", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.take(5);
    // A is still answering a dialog in tab 5 when B's forced take reaches it.
    let go!: () => void;
    const answered = new Promise<void>((resolve) => { go = resolve; });
    let waiting = false;
    a.dialogs.beforeDetach = async () => { waiting = true; await answered; };
    a.beforeDetach = async () => {};
    backend.calls.length = 0;
    const taking = b.take(5, { force: true });
    await vi.waitFor(() => expect(waiting).toBe(true));
    // Meanwhile A gives the tab back and B ends: the loop throws once A's answer is in, and nobody holds the tab.
    await a.release(5);
    await b.end();
    go();
    await expect(taking).rejects.toMatchObject({ cause: "bad_request" });
    expect(ownership()).toEqual(["attach(5)", "detach(5)", "detach(5)"]);
    expect(backend.attached.has(5)).toBe(false);
    expect(sessions.ownerOf(5, backend)).toBeUndefined();
  });

  it("the take's signal ends its loop: the take fails with the signal's reason and the owner keeps the tab", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    await a.take(5);
    let go!: () => void;
    const answered = new Promise<void>((resolve) => { go = resolve; });
    let waiting = false;
    a.dialogs.beforeDetach = async () => { waiting = true; await answered; };
    const ac = new AbortController();
    const taking = b.take(5, { force: true, signal: ac.signal });
    await vi.waitFor(() => expect(waiting).toBe(true));
    ac.abort(new Error("the take's time is up"));
    go();
    await expect(taking).rejects.toThrow("the take's time is up");
    expect(a.owns(5)).toBe(true);
    expect(b.owns(5)).toBe(false);
    expect(backend.attached.has(5)).toBe(true);
  });

  it("a pop-up of a taken tab is owned as taken with popup: true, is not muted, and is left open at end", async () => {
    const a = await sessions.open(KEY_A);
    await a.take(5);
    backend.calls.length = 0;
    const pop = tabOf(300, { windowId: 7, url: "https://user.example/compose", openerTabId: 5 });
    backend.tabList.push(pop);
    backend.emit({ kind: "tab", what: "created", tab: pop, via: "tabs.onCreated", armed: { targetId: "T300", armed: true }, armedInMs: 20 });
    const owned = { tabId: 300, targetId: "T300", how: "taken", openerTabId: 5, popup: true };
    await vi.waitFor(() => expect(record(a.id)?.tabs).toContainEqual(owned));
    expect(a.ownedTabs().find((t) => t.tabId === 300)).toEqual(owned);
    expect(a.events.since(0).find((r) => r.kind === "target.created")).toMatchObject({ tab: 300, opener: 5 });
    // The user's compose window is theirs: never muted.
    expect(backend.calls.filter((c) => c.startsWith("updateTab("))).toEqual([]);
    // It is kept across a daemon restart as a taken pop-up.
    await restart();
    const again = await sessions.open(KEY_A);
    expect(again.ownedTabs().find((t) => t.tabId === 300)).toEqual(owned);
    backend.calls.length = 0;
    await again.end();
    expect(ownership()).toEqual(["detach(5)", "detach(300)"]);
    expect(backend.tabList.map((t) => t.tabId)).toEqual([5, 6, 300]);
  });
});

describe("ExtensionBackends", () => {
  function fakeHub(conn: Connection | undefined): ExtensionPoolHub {
    return {
      request: async () => ({}), onEvent: () => () => {}, onStatus: () => () => {}, connected: () => (conn ? [conn] : []), sendReload: () => false,
      pick: () => conn, pending: () => [], waitForConnection: async () => conn, pairings: { list: () => [], pinned: () => undefined },
    } as unknown as ExtensionPoolHub;
  }
  const conn = { pairing: { id: "p1" }, browser: { name: "chrome", version: "157.0.1" }, build: "b", since: 1, lastSignal: 1 } as unknown as Connection;

  it("one backend per paired browser, shared until it is closed; none without a connected extension", () => {
    const pool = new ExtensionBackends(fakeHub(conn), core);
    const one = pool.pick();
    expect(one?.kind).toBe("extension");
    expect(pool.pick()).toBe(one);
    (one as unknown as { close(): void }).close();
    const two = pool.pick();
    expect(two).not.toBe(one);
    expect(new ExtensionBackends(fakeHub(undefined), core).pick()).toBeUndefined();
  });

  it("a pooled backend leaves the push after a link-up to the sessions (no replay of the last list)", async () => {
    const ops: string[] = [];
    let status: ((e: { type: "connected"; connection: Connection }) => void) | undefined;
    const hub = { ...fakeHub(conn), request: async (_c: Connection, op: string) => { ops.push(op); return {}; }, onStatus: (l: typeof status) => { status = l; return () => {}; } };
    const b = new ExtensionBackends(hub as unknown as ExtensionPoolHub, core).pick()!;
    b.pushSessions([{ sessionId: "0123456789ab", label: "c / n", tabs: [5] }]);
    await vi.waitFor(() => expect(ops).toEqual(["control.sessions"]));
    status!({ type: "connected", connection: conn });
    await new Promise((r) => setTimeout(r, 10));
    expect(ops).toEqual(["control.sessions"]);
    (b as unknown as { close(): void }).close();
  });

  it("onConnect tells of a connection no backend in use follows; backendOf answers a connected browser's backend by its id", async () => {
    const listeners = new Set<(e: { type: string; connection: Connection }) => void>();
    let live: Connection[] = [];
    const hub = {
      ...fakeHub(conn), connected: () => live, pick: () => live[0],
      onStatus: (l: (e: { type: string; connection: Connection }) => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    };
    const pool = new ExtensionBackends(hub as unknown as ExtensionPoolHub, core);
    const told: string[] = [];
    const off = pool.onConnect((b) => told.push(b.browserId));
    expect(pool.backendOf("p1")).toBeUndefined();
    live = [conn];
    for (const l of [...listeners]) l({ type: "connected", connection: conn });
    await Promise.resolve();
    expect(told).toEqual(["p1"]);
    const b = pool.backendOf("p1")!;
    expect(b.browserId).toBe("p1");
    expect(pool.pick()).toBe(b);
    expect(pool.backendOf("p2")).toBeUndefined();
    // A backend that is followed (not closed) hears the reconnect itself: the pool does not tell again.
    for (const l of [...listeners]) l({ type: "connected", connection: conn });
    await Promise.resolve();
    expect(told).toEqual(["p1"]);
    (b as unknown as { close(): void }).close();
    for (const l of [...listeners]) l({ type: "connected", connection: conn });
    await Promise.resolve();
    expect(told).toEqual(["p1", "p1"]);
    off();
    for (const l of [...listeners]) l({ type: "connected", connection: conn });
    await Promise.resolve();
    expect(told).toHaveLength(2);
    (pool.backendOf("p1") as unknown as { close(): void }).close();
  });

  it("startControl wires the gate to the sessions", async () => {
    // No browser for the dedicated window (a path that does not exist): the fallback has nothing to offer.
    await sessions.close(); await gate.close(); await core.close();
    await start({ config: ["web:", "  browser:", "    path: /nowhere/chrome-that-is-not-there", ""].join("\n") });
    const control = (await startControl(core))!;
    expect(control.sessions).toBeInstanceOf(ControlSessions);
    // The start of the user's browser is wired: with no pairing at all, the reason says so.
    await expect(control.sessions.open(KEY_A)).rejects.toMatchObject({ cause: "no_browser", message: expect.stringContaining("not paired") });
    await control.sessions.close();
    await control.gate.close();
  });
});

describe("opening a session starts the user's browser when its extension is away (user decision 2026-11-28)", () => {
  const PAIRING = { id: "p1", name: "Chrome 157", browser: { name: "chrome", version: "157.0.1" }, profile: "Profile 1", created: 1, last_seen: 1 } as unknown as Pairing;
  const LAUNCH_OFF = ["web:", "  browser:", "    launch: false", ""].join("\n");
  const CONN = { pairing: PAIRING, browser: { name: "chrome", version: "157.0.1" }, build: "b", since: 1, lastSignal: 1 } as unknown as Connection;

  /** A hub whose extension is away until `connect()`; `waitForConnection` waits until `connect()` or `timeOut()`. */
  function awayHub() {
    let conn: Connection | undefined;
    const waits: { ms: number; resolve: (c: Connection | undefined) => void }[] = [];
    const notes: unknown[][] = [];
    const hub = {
      request: async () => ({}), onEvent: () => () => {}, onStatus: () => () => {}, sendReload: () => false,
      connected: () => (conn ? [conn] : []), pick: () => conn, pending: () => [],
      pairings: { list: () => [PAIRING], pinned: () => undefined },
      waitForConnection: (ms: number, signal?: AbortSignal) => (conn ? Promise.resolve(conn) : new Promise<Connection | undefined>((resolve) => {
        const w = { ms, resolve };
        waits.push(w);
        signal?.addEventListener("abort", () => { const i = waits.indexOf(w); if (i >= 0) waits.splice(i, 1); resolve(undefined); }, { once: true });
      })),
      noteWait: (...a: unknown[]) => { notes.push(a); },
    };
    return {
      hub: hub as unknown as ExtensionPoolHub, waits, notes,
      connect: () => { conn = CONN; for (const w of waits.splice(0)) w.resolve(conn); },
      timeOut: () => { for (const w of waits.splice(0)) w.resolve(undefined); },
    };
  }

  let away: ReturnType<typeof awayHub>;
  let starts: { path: string; profile?: string }[];
  let checks: number;
  let running: boolean;
  let pool: ExtensionBackends;
  let s2: ControlSessions;
  let dedicated: FakeBackend | undefined;
  /** The dedicated window was launched visible for this open (J7): the fallback answers {backend, front: true}. */
  let launchedInFront = false;
  /** What sending the launched window behind answers (Task 26); undefined: the sessions get no sendBehind. */
  let behind: (() => Promise<{ moved: number; verified: boolean }>) | undefined;
  /** The pids sendBehind was called with. */
  let sentBehind: number[];
  const DEDICATED = ["web:", "  browser:", "    use: dedicated", ""].join("\n");
  /** What the dedicated browser was told, in order: "hold <id>", "asked", "release <id>". */
  let holdLog: string[];
  let launcher: ReturnType<typeof userBrowserLauncher>;

  async function boot(o: { config?: string; connectOnStart?: boolean } = {}): Promise<void> {
    await sessions.close(); await gate.close(); await core.close();
    await start(o.config !== undefined ? { config: o.config } : {});
    away = awayHub();
    starts = []; checks = 0; running = false; dedicated = undefined; holdLog = []; launchedInFront = false; sentBehind = [];
    const launch = userBrowserLauncher(core, {
      find: () => ({ path: "/fake/chrome", kind: "chrome" } as never),
      launch: (found, profile) => { starts.push({ path: found.path, ...(profile ? { profile } : {}) }); if (o.connectOnStart) queueMicrotask(away.connect); },
      isRunning: async () => { checks++; return running; },
    });
    launcher = launch;
    pool = new ExtensionBackends(away.hub, core, { launch });
    s2 = new ControlSessions(core, () => pool.pick(), {
      startBrowser: (step, signal) => pool.connect(step, signal),
      dedicated: () => { holdLog.push("asked"); return dedicated && launchedInFront ? { backend: dedicated, front: true, pid: 4321 } : dedicated; },
      hold: (id) => { holdLog.push(`hold ${id}`); let done = false; return () => { if (!done) { done = true; holdLog.push(`release ${id}`); } }; },
      ...(behind ? { sendBehind: (pid: number) => { sentBehind.push(pid); return behind!(); } } : {}),
    });
  }
  afterEach(async () => { await s2?.close(); });

  it("extension away, then connected after the start: the session gets the extension backend; the wait is reported as progress and the open does not answer before it ends", async () => {
    await boot();
    const steps: string[] = [];
    let answered = false;
    const opening = s2.open(KEY_A, { call: { step: (t: string) => { steps.push(t); } } }).then((x) => { answered = true; return x; });
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    expect(starts).toEqual([{ path: "/fake/chrome", profile: "Profile 1" }]);
    expect(away.waits[0]!.ms).toBe(CONNECT_WAIT_MS);
    expect(steps).toEqual(["starting your browser (up to 35 s)"]);
    await new Promise((r) => setTimeout(r, 5));
    expect(answered).toBe(false);
    away.connect();
    const a = await opening;
    expect(a.backend.kind).toBe("extension");
    expect(away.notes).toEqual([["p1", true, true]]);
  });

  it("two sessions opening at once while the browser is closed: one start and one wait", async () => {
    await boot();
    const both = Promise.all([s2.open(KEY_A), s2.open(KEY_B)]);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.connect();
    const [a, b] = await both;
    expect(starts).toHaveLength(1);
    expect(a.backend).toBe(b.backend);
  });

  it("never connected: no_browser saying why (use: extension), and no dedicated window even when there is one", async () => {
    await boot({ config: "web:\n  browser:\n    use: extension\n" });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    const opening = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    const e = await opening as { cause: string; message: string; extra: { next_steps?: string[] } };
    expect(e.cause).toBe("no_browser");
    expect(e.message).toContain("the browser was started but the extension did not connect within 35 s");
    expect(e.extra.next_steps?.join(" ")).toMatch(/continue running background apps/);
    expect(e.extra.next_steps?.join(" ")).toContain("sonbal browser status");
    expect(s2.list()).toEqual([]);
    // With use: extension the dedicated browser is neither held nor asked for.
    expect(holdLog).toEqual([]);
  });

  it("never connected with use: auto: the first wait opens no other profile, the second goes on in the dedicated window and says so", async () => {
    await boot();
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    const first = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    expect(await first).toMatchObject({ cause: "no_browser", message: expect.stringContaining("No other browser was opened"), extra: { next_steps: expect.arrayContaining([expect.stringContaining("again in 30 seconds")]) } });
    expect(holdLog).toEqual([]);
    const opening = s2.open(KEY_A);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    const s = await opening;
    expect(s.backend).toBe(dedicated);
    expect(JSON.stringify(s.takeNotes())).toContain("NOT the user's own Chrome");
    dedicated = undefined;
    const next = s2.open(KEY_B).catch((x: unknown) => x);
    // Within 35 s of the last start the browser is not started again; the wait is.
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    expect(starts).toHaveLength(1);
    away.timeOut();
    expect(await next).toMatchObject({ cause: "no_browser", message: expect.stringContaining("did not connect within 35 s") });
  });

  it("a start within 35 s of the last one is not repeated; after that it is", async () => {
    await boot();
    const first = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    await first;
    clock.advance(CONNECT_WAIT_MS - 1);
    const second = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    await second;
    expect(starts).toHaveLength(1);
    clock.advance(1);
    const third = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    await third;
    expect(starts).toHaveLength(2);
  });

  it("web.browser.launch false: no start and no wait, only a process check; no_browser says so", async () => {
    await boot({ config: LAUNCH_OFF });
    const e = await s2.open(KEY_A).catch((x: unknown) => x) as { cause: string; message: string };
    expect(starts).toEqual([]);
    expect(checks).toBe(1);
    expect(away.waits).toEqual([]);
    expect(e.cause).toBe("no_browser");
    expect(e.message).toContain("web.browser.launch is false");
  });

  it("web.browser.launch false with the browser running: it waits for the extension to reconnect, as reads do", async () => {
    await boot({ config: LAUNCH_OFF });
    running = true;
    const steps: string[] = [];
    const opening = s2.open(KEY_A, { call: { step: (t: string) => { steps.push(t); } } });
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    expect(away.waits[0]!.ms).toBe(CONNECT_WAIT_MS);
    expect(starts).toEqual([]);
    expect(steps).toEqual(["waiting for your browser's extension to connect (up to 35 s)"]);
    away.connect();
    expect((await opening).backend.kind).toBe("extension");
  });

  it("web.browser.launch false with the browser running and no reconnect: no_browser says the browser runs but the extension did not connect", async () => {
    await boot({ config: LAUNCH_OFF });
    running = true;
    const opening = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    const e = await opening as { cause: string; message: string };
    expect(e.cause).toBe("no_browser");
    expect(e.message).toContain("your browser is running but the extension did not connect within 35 s");
    expect(e.message).not.toContain("not running");
  });

  it("no pairing: no_browser at once, with no progress step", async () => {
    await boot();
    const none = new ExtensionBackends({ ...away.hub, pairings: { list: () => [], pinned: () => undefined } } as unknown as ExtensionPoolHub, core, { launch: launcher });
    const s3 = new ControlSessions(core, () => none.pick(), { startBrowser: (step, signal) => none.connect(step, signal) });
    const steps: string[] = [];
    await expect(s3.open(KEY_A, { call: { step: (t: string) => { steps.push(t); } } })).rejects.toMatchObject({ cause: "no_browser", message: expect.stringContaining("not paired") });
    expect(steps).toEqual([]);
    expect(starts).toEqual([]);
    await s3.close();
  });

  it("a second open of the same key joining the first one's start gets the progress step too", async () => {
    await boot();
    const first: string[] = [];
    const second: string[] = [];
    const one = s2.open(KEY_A, { call: { step: (t: string) => { first.push(t); } } });
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    const two = s2.open(KEY_A, { call: { step: (t: string) => { second.push(t); } } });
    // Another key joining the same wait hears it as well.
    const other: string[] = [];
    const three = s2.open(KEY_B, { call: { step: (t: string) => { other.push(t); } } });
    await vi.waitFor(() => expect(other).toHaveLength(1));
    expect(away.waits).toHaveLength(1);
    away.connect();
    const [a, b] = await Promise.all([one, two, three]);
    expect(a).toBe(b);
    expect(first).toEqual(["starting your browser (up to 35 s)"]);
    expect(second).toEqual(["starting your browser (up to 35 s)"]);
    expect(other).toEqual(["starting your browser (up to 35 s)"]);
    expect(starts).toHaveLength(1);
  });

  it("a daemon stop during the wait ends it at once", async () => {
    await boot();
    const opening = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    const t0 = Date.now();
    await s2.close();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(away.waits).toEqual([]);
    expect(await opening).toMatchObject({ cause: "unreachable" });
  });

  it("a daemon stop just as the extension connects closes the backend that start() got", async () => {
    await boot();
    const opening = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.connect();
    const got = pool.pick() as ExtensionBackend;
    const closing = s2.close();
    expect(await opening).toMatchObject({ cause: "unreachable" });
    await closing;
    expect(got.closed).toBe(true);
    expect(s2.list()).toEqual([]);
  });

  it("a session's start and then a read's connection() within 35 s make one start (one launcher)", async () => {
    await boot();
    const opening = s2.open(KEY_A).catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.timeOut();
    await opening;
    const reader = new ExtensionRenderer(core, { hub: away.hub as never, launchIfNeeded: launcher });
    const reading = reader.connection().catch((x: unknown) => x);
    await vi.waitFor(() => expect(away.waits).toHaveLength(1));
    away.connect();
    await reading;
    expect(starts).toHaveLength(1);
  });

  it("web.browser.use dedicated: the user's browser is not started", async () => {
    await boot({ config: "web:\n  browser:\n    use: dedicated\n" });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    expect((await s2.open(KEY_A)).backend).toBe(dedicated);
    expect(starts).toEqual([]);
    expect(away.waits).toEqual([]);
  });

  it("J7: a dedicated window launched in front for the session is logged as window.launched with front: true, and the first answer gets one note", async () => {
    await boot({ config: DEDICATED });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    launchedInFront = true;
    const a = await s2.open(KEY_A);
    expect(a.backend).toBe(dedicated);
    expect(a.events.since(0)).toEqual([expect.objectContaining({ kind: "window.launched", window: "dedicated", front: true })]);
    expect(a.takeNotes()).toEqual([LAUNCHED_IN_FRONT_NOTE]);
    expect(LAUNCHED_IN_FRONT_NOTE).toBe("The dedicated browser window opened in front of other windows.");
    // Said once: the next answer of the same session has no note, and opening it again launches nothing.
    expect(a.takeNotes()).toEqual([]);
    expect((await s2.open(KEY_A)).takeNotes()).toEqual([]);
    expect(a.events.since(0).filter((e) => e.kind === "window.launched")).toHaveLength(1);
  });

  it("Task 26: a launched window sent behind the user's windows (verified) is logged as window.launched with front: false and sent_behind: true, and no note", async () => {
    behind = async () => ({ moved: 1, verified: true });
    try {
      await boot({ config: DEDICATED });
      dedicated = new FakeBackend();
      dedicated.kind = "pipe";
      launchedInFront = true;
      const a = await s2.open(KEY_A);
      expect(sentBehind).toEqual([4321]);
      expect(a.events.since(0)).toEqual([expect.objectContaining({ kind: "window.launched", window: "dedicated", front: false, sent_behind: true })]);
      expect(a.takeNotes()).toEqual([]);
    } finally { behind = undefined; }
  });

  it("Task 26: a launched window that was not moved (or the move failed) keeps B1's front: true event and note", async () => {
    for (const answer of [
      async () => ({ moved: 0, verified: false }),
      async (): Promise<{ moved: number; verified: boolean }> => { throw new Error("powershell failed"); },
    ]) {
      behind = answer;
      try {
        await boot({ config: DEDICATED });
        dedicated = new FakeBackend();
        dedicated.kind = "pipe";
        launchedInFront = true;
        const a = await s2.open(KEY_A);
        expect(sentBehind).toEqual([4321]);
        const launched = a.events.since(0).filter((e) => e.kind === "window.launched");
        expect(launched).toEqual([expect.objectContaining({ window: "dedicated", front: true })]);
        expect("sent_behind" in launched[0]!).toBe(false);
        expect(a.takeNotes()).toEqual([LAUNCHED_IN_FRONT_NOTE]);
      } finally { behind = undefined; }
    }
  });

  it("Task 26: a launched window that was moved but not verified behind is logged with front: \"unknown\" and a note that it may still be in front", async () => {
    behind = async () => ({ moved: 1, verified: false });
    try {
      await boot({ config: DEDICATED });
      dedicated = new FakeBackend();
      dedicated.kind = "pipe";
      launchedInFront = true;
      const a = await s2.open(KEY_A);
      const launched = a.events.since(0).filter((e) => e.kind === "window.launched");
      expect(launched).toEqual([expect.objectContaining({ window: "dedicated", front: "unknown" })]);
      expect("sent_behind" in launched[0]!).toBe(false);
      expect(a.takeNotes()).toEqual([LAUNCHED_MAYBE_IN_FRONT_NOTE]);
      expect(LAUNCHED_MAYBE_IN_FRONT_NOTE).toBe("The dedicated browser window opened and may still be in front of other windows.");
    } finally { behind = undefined; }
  });

  it("Task 26: a dedicated window that was already open is not sent behind", async () => {
    behind = async () => ({ moved: 1, verified: true });
    try {
      await boot({ config: DEDICATED });
      dedicated = new FakeBackend();
      dedicated.kind = "pipe";
      await s2.open(KEY_A);
      expect(sentBehind).toEqual([]);
    } finally { behind = undefined; }
  });

  it("J7: a dedicated window that was already open (no launch) records no window.launched and no note", async () => {
    await boot({ config: DEDICATED });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    const a = await s2.open(KEY_A);
    expect(a.events.since(0).filter((e) => e.kind === "window.launched")).toEqual([]);
    expect(a.takeNotes()).toEqual([]);
  });

  it("a session on the dedicated window holds the dedicated browser for its life: held before it is asked for, released at its end", async () => {
    await boot({ config: DEDICATED });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    const a = await s2.open(KEY_A);
    expect(holdLog).toEqual([`hold ${a.id}`, "asked"]);
    await s2.open(KEY_A);   // the same session: no second hold
    expect(holdLog).toHaveLength(2);
    await a.end();
    expect(holdLog).toEqual([`hold ${a.id}`, "asked", `release ${a.id}`]);
    // No dedicated window to have: the hold goes at once, and the open says why.
    dedicated = undefined;
    holdLog = [];
    const e = await s2.open(KEY_B).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "no_browser" });
    expect(holdLog).toEqual([`hold ${sessionId(KEY_B)}`, "asked", `release ${sessionId(KEY_B)}`]);
  });

  it("P2: the grants of a session on a dedicated browser that ended are dropped at its end, never put back in the user's browser", async () => {
    await boot({ config: DEDICATED });
    const dead = new FakeBackend();
    dead.kind = "pipe";
    dead.browserId = dedicatedBrowserId("/p");
    dedicated = dead;
    const a = await s2.open(KEY_A);
    a.grants.record({ origin: "https://one.example", permission: "geolocation", previous: "allow" });
    (dead as unknown as { ended: boolean }).ended = true;
    dead.link(false);
    const user = new FakeBackend();   // what a later session (or the sweep) gets: the user's browser
    user.kind = "pipe";
    dedicated = user;
    const b = await s2.open(KEY_A);   // ends the dead one and starts anew
    expect(b).not.toBe(a);
    expect(dead.calls.some((x) => x.startsWith("setPermissions"))).toBe(false);
    expect(core.kv.get(KV_NS, `grants:${a.id}`)).toBeUndefined();
    expect(b.grants.list()).toEqual([]);
    await b.end();
    expect(user.calls.some((x) => x.startsWith("setPermissions"))).toBe(false);
  });

  it("the dedicated browser ending (I1): the session lets go of its hold at once, its calls say why, and the next open starts it anew on a backend chosen again", async () => {
    await boot({ config: DEDICATED });
    const first = new FakeBackend();
    first.kind = "pipe";
    dedicated = first;
    const a = await s2.open(KEY_A);
    expect(holdLog).toEqual([`hold ${a.id}`, "asked"]);
    // The browser ended: the backend says so (ended) and its link goes down.
    (first as unknown as { ended: boolean }).ended = true;
    first.link(false);
    expect(holdLog).toEqual([`hold ${a.id}`, "asked", `release ${a.id}`]);
    expect(a.live).toBe(true);   // still there, failing with why, until the next open
    await expect(Promise.resolve().then(() => a.beforeSend({ clientId: "c", method: "Runtime.evaluate", params: {}, tabId: undefined }))).rejects.toMatchObject({ message: DEDICATED_GONE, data: { cause: "unreachable" } });
    const second = new FakeBackend();
    second.kind = "pipe";
    dedicated = second;
    const b = await s2.open(KEY_A);
    expect(b).not.toBe(a);
    expect(a.live).toBe(false);
    expect(b.backend).toBe(second);
    expect(holdLog).toEqual([`hold ${a.id}`, "asked", `release ${a.id}`, `hold ${a.id}`, "asked"]);
  });

  it("the daemon stopping lets go of every dedicated hold", async () => {
    await boot({ config: DEDICATED });
    dedicated = new FakeBackend();
    dedicated.kind = "pipe";
    const a = await s2.open(KEY_A);
    await s2.close();
    expect(holdLog).toEqual([`hold ${a.id}`, "asked", `release ${a.id}`]);
  });

  it("a connected extension is used at once, without a start", async () => {
    await boot({ connectOnStart: true });
    away.connect();
    const a = await s2.open(KEY_A);
    expect(a.backend.kind).toBe("extension");
    expect(starts).toEqual([]);
  });
});

describe("quiet mode and the page hook (B4 Task 7)", () => {
  it("quiet hosts get no page hook: a quiet_sites host is left out of hookSites", async () => {
    await sessions.close(); await gate.close(); await core.close();
    await start({ config: "browser:\n  quiet_sites:\n    - example.test\n" });
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const nav = (url: string): void => backend.emit({ kind: "cdp", tabId: tab.tabId, method: "Page.frameNavigated", params: { frame: { id: `F${tab.tabId}`, url } } });
    backend.calls.length = 0;
    nav("https://example.test/");
    nav("https://shop.example.net/");
    const hooks = (): string[] => backend.calls.filter((c) => /^hookSites/.test(c));
    await vi.waitFor(() => expect(hooks().at(-1)).toBe('hookSites(["example.net"])'));
    expect(hooks().join("\n")).not.toContain("example.test");
  });
});
