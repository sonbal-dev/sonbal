// Gate-owned dialogs (B1 Task 13, design 5 6.4): policy layers, the 3 s timeout, ask, the loop guard, pre-attach detection
// and the page hook's reports. The browser is a FakeBackend; clients are ClientConns on a fake socket (no network), so
// fake timers drive every deadline.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { SonbalError } from "../../../src/core/types.js";
import { DialogTracker, EARLY_DIALOG_MS, LOOP_COUNT, LOOP_WINDOW_MS, UNANSWERED_RECHECK_MS, type OpenDialog } from "../../../src/web/control/dialogs.js";
import { ClientConn, relayOf } from "../../../src/web/control/relay.js";
import type { ControlSession, SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import type { AttachResult, HookDialog, TabInfo } from "../../../src/web/extension/protocol.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { code: number; message: string; data?: string; sonbal?: { cause?: string } } };

/** A client's socket as the relay sees it: `send` is synchronous. */
class FakeWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Msg[] = [];
  onMessage: (m: Msg) => void = () => {};
  send(data: string): void { const m = JSON.parse(data) as Msg; this.sent.push(m); this.onMessage(m); }
  close(): void { this.readyState = 3; }
  terminate(): void { this.readyState = 3; }
}

/** A raw CDP client of a session that never listens for dialogs (as Playwright with no `dialog` listener, or a plain client). */
class TestClient {
  readonly ws = new FakeWs();
  readonly conn: ClientConn;
  private nextId = 1;
  private readonly pending = new Map<number, (m: Msg) => void>();
  constructor(scope: ControlSession) {
    this.ws.onMessage = (m) => {
      if (typeof m.id !== "number") return;
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      p?.(m);
    };
    this.conn = new ClientConn(scope, this.ws as unknown as WebSocket);
  }
  call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Msg> {
    const id = this.nextId++;
    const p = new Promise<Msg>((resolve) => this.pending.set(id, resolve));
    this.ws.emit("message", Buffer.from(JSON.stringify({ id, method, params, ...(sessionId !== undefined ? { sessionId } : {}) })), false);
    return p;
  }
  async attach(t: TabInfo): Promise<string> {
    const m = await this.call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
    if (m.error) throw new Error(m.error.message);
    return (m.result as { sessionId: string }).sessionId;
  }
}

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|other-agent", name: "default" };
/** The clock follows the faked Date, so event times and afterMs move with the fake timers. */
const clock = { now: (): number => Date.now(), sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;

async function start(config?: string): Promise<void> {
  core = await testCore({ clock, ...(config !== undefined ? { config } : {}) });
  sessions = new ControlSessions(core, () => backend);
}

const fake = (): void => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); };

function opening(tabId: number, o: { type?: string; message?: string; url?: string; defaultPrompt?: string; sessionId?: string } = {}): void {
  backend.emit({
    kind: "cdp", tabId, ...(o.sessionId !== undefined ? { sessionId: o.sessionId } : {}), method: "Page.javascriptDialogOpening",
    params: { url: o.url ?? "https://work.example/", message: o.message ?? "Hello", type: o.type ?? "alert", hasBrowserHandler: false, defaultPrompt: o.defaultPrompt ?? "" },
  });
}
function closing(tabId: number, result: boolean, sessionId?: string): void {
  backend.emit({ kind: "cdp", tabId, ...(sessionId !== undefined ? { sessionId } : {}), method: "Page.javascriptDialogClosed", params: { result, userInput: "" } });
}
const answers = (tabId?: number): { tabId: number; sessionId: string | undefined; params: object | undefined }[] =>
  backend.sent.filter((s) => s.method === "Page.handleJavaScriptDialog" && (tabId === undefined || s.tabId === tabId)).map(({ tabId: t, sessionId, params }) => ({ tabId: t, sessionId, params }));
const kinds = (s: ControlSession): string[] => s.events.since(0).map((e) => e.kind);
const eventsOf = (s: ControlSession, kind: string): Record<string, unknown>[] => s.events.since(0).filter((e) => e.kind === kind);
const hookDialog = (message = "Install the security program to continue."): HookDialog => ({ type: "alert", message, frameUrl: "https://work.example/" });
const blockedBy = (targetId: string, dialog?: HookDialog): AttachResult => ({ targetId, blocked: dialog ? { dialog } : {} });
const stage = (s: ControlSession, tabId: number, method = "Runtime.evaluate"): unknown => s.beforeSend({ tabId, clientId: "c1", method, params: {} });

beforeEach(async () => {
  backend = new FakeBackend();
  // 5 and 6 are the user's own tabs.
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }), tabOf(6, { windowId: 7, url: "https://other.example/" }));
  await start();
});
afterEach(async () => {
  vi.useRealTimers();
  await sessions.close();
  await core.close();
});

describe("DialogTracker", () => {
  it("exports the loop guard's values", () => {
    expect(LOOP_COUNT).toBe(5);
    expect(LOOP_WINDOW_MS).toBe(5_000);
  });

  it("no answer within 3000 ms: the gate answers by policy and records it", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    fake();
    opening(tab.tabId, { type: "alert", message: "Saved." });
    expect(a.dialogs.open()).toMatchObject([{ tab: tab.tabId, type: "alert", message: "Saved.", frameUrl: "https://work.example/", via: "cdp" }]);
    expect(eventsOf(a, "dialog.opened")).toMatchObject([{ tab: tab.tabId, dialog: "alert", message: "Saved.", via: "cdp" }]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(answers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: true } }]);
    expect(a.dialogs.open()).toEqual([]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: tab.tabId, dialog: "alert", answeredBy: "automatically", result: true, afterMs: 3000 }]);
    expect(eventsOf(a, "dialog.closed")[0]!.answered).toMatch(/^automatically \(accept\) after 3\.0 s/);
    expect(eventsOf(a, "dialog.closed")[0]!.decision).toBeUndefined();

    // A prompt is accepted with the page's own default text (as the extension's offline answers do).
    opening(tab.tabId, { type: "prompt", message: "Code?", defaultPrompt: "000000" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers().at(-1)).toEqual({ tabId: tab.tabId, sessionId: undefined, params: { accept: true, promptText: "000000" } });

    opening(tab.tabId, { type: "beforeunload", message: "" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers().at(-1)?.params).toEqual({ accept: true });

    // A confirm the gate accepted says so: "Cancel this payment?" accepted is a cancelled payment.
    opening(tab.tabId, { type: "confirm", message: "Cancel this payment?" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers().at(-1)?.params).toEqual({ accept: true });
    expect(eventsOf(a, "dialog.closed").at(-1)).toMatchObject({ dialog: "confirm", answeredBy: "automatically", result: true, decision: "accepted confirm automatically" });
  });

  it("a pop-up's dialog whose event came before the pop-up joined the session is tracked when it joins and answered by policy", async () => {
    const a = await sessions.open(KEY_A);
    const opener = await a.openTab("https://shop.example/");
    fake();
    // The arm saw the load alert first (its event reaches the daemon before the tab's own report): not the session's yet.
    opening(400, { type: "alert", message: "Install the security program to continue.", url: "https://card.example/" });
    expect(a.dialogs.open()).toEqual([]);
    await vi.advanceTimersByTimeAsync(30);
    backend.emit({ kind: "tab", what: "created", tab: tabOf(400, { url: "https://card.example/", openerTabId: opener.tabId }), via: "tabs.onCreated", armed: { targetId: "T400", armed: true }, armedInMs: 30 });
    await vi.waitFor(() => expect(a.dialogs.open()).toMatchObject([{ tab: 400, type: "alert", message: "Install the security program to continue.", via: "cdp" }]));
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers(400)).toEqual([{ tabId: 400, sessionId: undefined, params: { accept: true } }]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: 400, answeredBy: "automatically", result: true }]);
  });

  it("an early dialog is not taken up when it closed first, when it is older than EARLY_DIALOG_MS, or when the tab joins blocked", async () => {
    const a = await sessions.open(KEY_A);
    const opener = await a.openTab("https://shop.example/");
    fake();
    const join = (id: number, armed: AttachResult): void => {
      backend.emit({ kind: "tab", what: "created", tab: tabOf(id, { url: "https://card.example/", openerTabId: opener.tabId }), via: "tabs.onCreated", armed, armedInMs: 30 });
    };
    opening(401);
    closing(401, true);
    join(401, { targetId: "T401", armed: true });
    opening(402);
    await vi.advanceTimersByTimeAsync(EARLY_DIALOG_MS + 1);
    join(402, { targetId: "T402", armed: true });
    opening(403);
    join(403, blockedBy("T403"));
    await vi.advanceTimersByTimeAsync(10);
    expect(a.dialogs.open().filter((d) => d.via === "cdp")).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toEqual([]);
  });

  it("a command that fails blocked_by_dialog in the backend (its attachment was gone) records the block with the hook's dialog; later commands fail at once", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const client = new TestClient(a);
    const sid = await client.attach(tab);
    backend.answer("Runtime.evaluate", () => { throw new SonbalError("blocked_by_dialog", "a dialog stands open in the tab: close it, or reload the tab"); });
    backend.attachAnswer = (tabId) => (tabId === tab.tabId ? blockedBy(`T${tabId}`, hookDialog("Opened while detached.")) : { targetId: `T${tabId}`, armed: true });
    const first = await client.call("Runtime.evaluate", { expression: "1" }, sid);
    expect(first.error).toBeDefined();
    await vi.waitFor(() => expect(eventsOf(a, "tab.blocked")).toMatchObject([{ tab: tab.tabId, message: "Opened while detached.", via: "pre-attach" }]));
    const sent = backend.sent.length;
    const second = await client.call("Runtime.evaluate", { expression: "1" }, sid);
    expect(second.error?.sonbal?.cause).toBe("blocked_by_dialog");
    expect(backend.sent.length).toBe(sent);   // refused by the gate, not sent
  });

  it("a client answer within 3000 ms cancels the timer; answeredBy is that client", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const client = new TestClient(a);
    const root = await client.attach(tab);
    fake();
    opening(tab.tabId, { type: "confirm", message: "Delete?" });
    await vi.advanceTimersByTimeAsync(1000);
    const r = await client.call("Page.handleJavaScriptDialog", { accept: false }, root);
    expect(r.error).toBeUndefined();
    // Chrome tells the dialog closed.
    closing(tab.tabId, false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: false } }]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ dialog: "confirm", answeredBy: client.conn.id, result: false, afterMs: 1000 }]);
    expect(a.dialogs.open()).toEqual([]);
  });

  it("a client answer that never closes the dialog: the gate answers at min(deadline, answer + 1 s), never later", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const client = new TestClient(a);
    const root = await client.attach(tab);
    fake();
    // Late in the window: the deadline stays at 3000 ms.
    opening(tab.tabId, { message: "late" });
    await vi.advanceTimersByTimeAsync(2900);
    await client.call("Page.handleJavaScriptDialog", { accept: true }, root);
    await client.call("Page.handleJavaScriptDialog", { accept: true }, root);
    await vi.advanceTimersByTimeAsync(99);
    expect(answers()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toHaveLength(3);
    // Early: the deadline moves to answer + 1 s, once; a second client answer does not move it again.
    opening(tab.tabId, { message: "early" });
    await vi.advanceTimersByTimeAsync(500);
    await client.call("Page.handleJavaScriptDialog", { accept: true }, root);
    await vi.advanceTimersByTimeAsync(400);
    await client.call("Page.handleJavaScriptDialog", { accept: true }, root);
    await vi.advanceTimersByTimeAsync(599);
    expect(answers()).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toHaveLength(6);
  });

  it("a gate answer that fails is retried with backoff; after 3 failed tries the tab is blocked, and a later success unblocks it", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    let fail = 3;
    backend.answer("Page.handleJavaScriptDialog", () => { if (fail-- > 0) throw new Error("the extension did not answer"); return {}; });
    // The dialog stands: the renderer answers nothing (the recheck's probe times out).
    backend.answer("Runtime.evaluate", () => new Promise(() => {}));
    fake();
    opening(tab.tabId, { message: "Stuck" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(answers()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toHaveLength(2);
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(answers()).toHaveLength(3);
    // Three failed tries: commands fail at once instead of hanging behind the dialog.
    expect(a.dialogs.blockFor(tab.tabId)).toMatchObject({ kind: "blocked_by_dialog", tab: tab.tabId, dialog: { type: "alert", message: "Stuck" } });
    expect(() => stage(a, tab.tabId)).toThrow(expect.objectContaining({ data: { cause: "blocked_by_dialog" } }));
    expect(a.dialogs.open()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(answers()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toHaveLength(4);
    expect(a.dialogs.open()).toEqual([]);
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ answeredBy: "automatically", afterMs: 6500 }]);
  });

  it("one dialog reported on the root and a child session is one record", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    fake();
    opening(tab.tabId, { message: "From the payment frame", url: "https://pay.example/frame" });
    opening(tab.tabId, { message: "From the payment frame", url: "https://pay.example/frame", sessionId: "CHILD1" });
    expect(a.dialogs.open()).toHaveLength(1);
    expect(eventsOf(a, "dialog.opened")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    // Answered once, on the root (Chrome reports an OOPIF dialog there).
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: true } }]);
    closing(tab.tabId, true);
    closing(tab.tabId, true, "CHILD1");
    expect(eventsOf(a, "dialog.closed")).toHaveLength(1);
  });

  it("policy layers: a site override beats the type default, the session policy beats the site, the call beats the session", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    confirm: dismiss\n    sites:\n      shop.example:\n        confirm: accept\n");
    const a = await sessions.open(KEY_A);
    const d = a.dialogs;
    expect(d.policyFor("confirm", "https://news.example/")).toBe("dismiss");
    expect(d.policyFor("alert", "https://news.example/")).toBe("accept");
    // The host itself and its subdomains.
    expect(d.policyFor("confirm", "https://shop.example/cart")).toBe("accept");
    expect(d.policyFor("confirm", "https://pay.shop.example/")).toBe("accept");
    expect(d.policyFor("confirm", "https://notshop.example/")).toBe("dismiss");
    d.setSessionPolicy({ confirm: "dismiss" });
    expect(d.policyFor("confirm", "https://shop.example/")).toBe("dismiss");
    expect(d.policyFor("confirm", "https://shop.example/", { text: "yes" })).toEqual({ text: "yes" });
    expect(d.policyFor("confirm", "https://shop.example/", "accept")).toBe("accept");

    // The gate answers with the layered policy: the session's dismiss on the shop's confirm.
    const tab = await a.openTab("https://shop.example/");
    fake();
    opening(tab.tabId, { type: "confirm", url: "https://shop.example/" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers().at(-1)?.params).toEqual({ accept: false });
    expect(eventsOf(a, "dialog.closed").at(-1)).toMatchObject({ answeredBy: "automatically", result: false });
    // A {text} policy answers a prompt with that text.
    d.setSessionPolicy({ prompt: { text: "1234" } });
    opening(tab.tabId, { type: "prompt", url: "https://shop.example/", defaultPrompt: "0000" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers().at(-1)?.params).toEqual({ accept: true, promptText: "1234" });
  });

  it("a site rule's browser.dialogs sits between the config site and the session policy (Task 22)", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    confirm: accept\n    sites:\n      shop.example:\n        confirm: accept\n");
    core.webRules.add("shop_rule", "id: shop_rule\nmatch:\n  hosts: [shop.example]\nbrowser:\n  dialogs: { confirm: dismiss }\n");
    const a = await sessions.open(KEY_A);
    const d = a.dialogs;
    // The rule beats the config site (accept); other kinds, subdomains' siblings and other hosts are unaffected.
    expect(d.policyFor("confirm", "https://shop.example/cart")).toBe("dismiss");
    expect(d.policyFor("alert", "https://shop.example/cart")).toBe("accept");
    expect(d.policyFor("confirm", "https://other.example/")).toBe("accept");
    // The session policy beats the rule, and the call beats the session.
    d.setSessionPolicy({ confirm: "accept" });
    expect(d.policyFor("confirm", "https://shop.example/cart")).toBe("accept");
    expect(d.policyFor("confirm", "https://shop.example/cart", "ask")).toBe("ask");
    d.setSessionPolicy({ confirm: undefined });
    expect(d.policyFor("confirm", "https://shop.example/cart")).toBe("dismiss");
  });

  it("withCallPolicy: a running call's policy is the top layer for dialogs that open while it runs, kept by them after it ends", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "accept" });
    const asked: OpenDialog[] = [];
    a.dialogs.onAsk((d) => { asked.push(d); });
    fake();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const running = a.dialogs.withCallPolicy("dismiss", async () => {
      expect(a.dialogs.policyFor("confirm", "https://work.example/")).toBe("dismiss");
      opening(tab.tabId, { type: "confirm", message: "During the call" });
      await held;
      return "value";
    });
    await vi.advanceTimersByTimeAsync(0);
    release();
    await expect(running).resolves.toBe("value");
    // The call ended: new dialogs are the session's again, and the one opened during it keeps the call's dismiss.
    expect(a.dialogs.policyFor("confirm", "https://work.example/")).toBe("accept");
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: false } }]);
    // An ask from the call reaches the ask listeners; a call that throws still restores the layer below.
    await expect(a.dialogs.withCallPolicy("ask", async () => {
      opening(tab.tabId, { type: "alert", message: "Ask me" });
      throw new Error("call failed");
    })).rejects.toThrow("call failed");
    expect(asked).toMatchObject([{ type: "alert", message: "Ask me" }]);
    expect(a.dialogs.policyFor("alert", "https://work.example/")).toBe("accept");
    // No policy given: nothing changes.
    await expect(a.dialogs.withCallPolicy(undefined, async () => a.dialogs.policyFor("confirm", "https://work.example/"))).resolves.toBe("accept");
  });

  it("ask: onAsk fires at once; with no answer in 60 s the type default answers it", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "ask" });
    const asked: { d: OpenDialog; closed: Promise<unknown> }[] = [];
    // A listener that throws harms no one.
    a.dialogs.onAsk(() => { throw new Error("listener bug"); });
    const off = a.dialogs.onAsk((d, closed) => { asked.push({ d, closed }); });
    fake();
    opening(tab.tabId, { type: "confirm", message: "Pay now?" });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.d).toMatchObject({ tab: tab.tabId, type: "confirm", message: "Pay now?", via: "cdp" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(56_999);
    expect(answers()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // The type default (browser.dialogs.confirm: accept).
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: true } }]);
    await expect(asked[0]!.closed).resolves.toMatchObject({ answeredBy: "automatically", result: true, afterMs: 60_000 });
    off();
    opening(tab.tabId, { type: "confirm" });
    expect(asked).toHaveLength(1);
  });

  it("ask: an answer through answer() closes it; a dialog left when the session ends rejects without an unhandled rejection (F30)", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ alert: "ask" });
    const closed: Promise<unknown>[] = [];
    a.dialogs.onAsk((_d, c) => { closed.push(c); });
    fake();
    opening(tab.tabId, { type: "alert" });
    const [d] = a.dialogs.open();
    await a.dialogs.answer(d!.id, { accept: false });
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: false } }]);
    await expect(closed[0]).resolves.toMatchObject({ answeredBy: "browser_dialog", result: false });

    // The browser fails every answer: the dialog is still open when the session ends.
    backend.answer("Page.handleJavaScriptDialog", () => { throw new Error("the extension did not answer"); });
    opening(tab.tabId, { type: "alert" });
    const rejected = closed[1]!;
    vi.useRealTimers();
    await a.end();
    await expect(rejected).rejects.toThrow(/ended/);
  });

  it("5 dialogs in 5 s stop auto-answers and log dialog.loop; loop: blank sends the tab to about:blank", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    fake();
    for (let i = 0; i < 4; i++) {
      opening(tab.tabId, { message: `devtools check ${i}` });
      closing(tab.tabId, true);   // the page answered (another script)
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(kinds(a)).not.toContain("dialog.loop");
    opening(tab.tabId, { message: "devtools check 4" });
    expect(eventsOf(a, "dialog.loop")).toMatchObject([{ tab: tab.tabId, dialog: "alert", message: "devtools check 4", count: 5, then: "blank" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.calls).toContain(`updateTab(${tab.tabId}, {"url":"about:blank"})`);
    await vi.advanceTimersByTimeAsync(5000);
    // The fifth was not answered automatically.
    expect(answers()).toEqual([]);
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
    expect(eventsOf(a, "dialog.closed").at(-1)).toMatchObject({ tab: tab.tabId, answeredBy: "automatically", result: "blanked" });
    expect(a.dialogs.open()).toEqual([]);
  });

  it("loop: blank that fails blocks the tab with dialog_loop instead", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const update = backend.updateTab.bind(backend);
    backend.updateTab = async (id, o) => { if (o.url === "about:blank") throw new Error("the tab did not navigate"); return update(id, o); };
    fake();
    for (let i = 0; i < 5; i++) { opening(tab.tabId, { message: `loop ${i}` }); await vi.advanceTimersByTimeAsync(100); }
    expect(a.dialogs.blockFor(tab.tabId)).toMatchObject({ kind: "dialog_loop", message: "loop 4", tab: tab.tabId });
    expect(() => stage(a, tab.tabId)).toThrow(expect.objectContaining({ data: { cause: "dialog_loop" } }));
  });

  it("loop: blank on a taken tab falls back to report (the user's tab is never blanked)", async () => {
    const a = await sessions.open(KEY_A);
    await a.take(5);
    fake();
    for (let i = 0; i < 5; i++) { opening(5, { message: `loop ${i}`, url: "https://user.example/" }); await vi.advanceTimersByTimeAsync(100); }
    expect(eventsOf(a, "dialog.loop")).toMatchObject([{ tab: 5, then: "report" }]);
    expect(backend.calls.filter((c) => c.includes("about:blank"))).toEqual([]);
    expect(a.dialogs.blockFor(5)).toMatchObject({ kind: "dialog_loop", tab: 5 });
  });

  it("loop: report blocks the tab: blockFor says dialog_loop and a command to it fails with that cause", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    loop: report\n");
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const client = new TestClient(a);
    const root = await client.attach(tab);
    fake();
    for (let i = 0; i < 5; i++) {
      opening(tab.tabId, { message: `again ${i}` });
      await vi.advanceTimersByTimeAsync(900);
    }
    expect(a.dialogs.blockFor(tab.tabId)).toMatchObject({ kind: "dialog_loop", message: "again 4", tab: tab.tabId });
    expect(backend.calls.filter((c) => c.includes("about:blank"))).toEqual([]);
    const before = backend.sent.length;
    const r = await client.call("Runtime.evaluate", { expression: "1" }, root);
    expect(r.error?.sonbal?.cause).toBe("dialog_loop");
    expect(backend.sent.length).toBe(before);
    // No auto-answer for the looping tab from here on.
    await vi.advanceTimersByTimeAsync(10_000);
    // Only the first, answered at 3000 ms before the loop began.
    expect(answers().filter((x) => x.tabId === tab.tabId)).toHaveLength(1);
    const after = answers().length;
    opening(tab.tabId, { message: "again 5" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(answers().length).toBe(after);
  });

  it("5 dialogs in 5.1 s is not a loop", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    fake();
    for (let i = 0; i < 5; i++) {
      opening(tab.tabId, { message: `slow ${i}` });
      closing(tab.tabId, true);
      if (i < 4) await vi.advanceTimersByTimeAsync(1275);
    }
    expect(kinds(a)).not.toContain("dialog.loop");
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
  });

  it("an attach that comes back blocked logs tab.blocked with the hook's message; commands to the tab fail at once with blocked_by_dialog", async () => {
    const a = await sessions.open(KEY_A);
    backend.attachAnswer = (tabId) => (tabId === 5 ? blockedBy("T5", hookDialog()) : { targetId: `T${tabId}`, armed: true });
    await a.take(5);
    expect(eventsOf(a, "tab.blocked")).toMatchObject([{ tab: 5, dialog: "alert", message: "Install the security program to continue." }]);
    expect(a.dialogs.open()).toMatchObject([{ tab: 5, type: "alert", via: "pre-attach" }]);
    expect(a.dialogs.blockFor(5)).toMatchObject({ kind: "blocked_by_dialog", dialog: hookDialog(), tab: 5 });
    const before = backend.sent.length;
    expect(() => stage(a, 5)).toThrow(expect.objectContaining({ data: { cause: "blocked_by_dialog" } }));
    expect(backend.sent.length).toBe(before);
    // Closing the tab, or showing it to the user, still passes.
    expect(() => stage(a, 5, "Target.closeTarget")).not.toThrow();
    expect(() => stage(a, 5, "Target.activateTarget")).not.toThrow();
  });

  it("an attach that answered nothing (unanswered, G3 round 1) blocks the tab with its own cause, then a refused command checks it again and the block lifts once the page answers", async () => {
    const a = await sessions.open(KEY_A);
    backend.attachAnswer = (tabId) => (tabId === 5 ? { targetId: "T5", blocked: { unanswered: true } } : { targetId: `T${tabId}`, armed: true });
    await a.take(5);
    expect(eventsOf(a, "tab.blocked")).toMatchObject([{ tab: 5, via: "pre-attach", unanswered: true }]);
    expect(a.dialogs.blockFor(5)).toMatchObject({ kind: "blocked_by_dialog", tab: 5, unanswered: true });
    // The page answers now: the check the next refused command starts lifts the block.
    backend.attachAnswer = (tabId) => ({ targetId: `T${tabId}`, armed: true });
    let err: unknown;
    try { stage(a, 5); } catch (e) { err = e; }
    expect(err).toMatchObject({ data: { cause: "blocked_by_dialog" }, message: expect.stringContaining("did not answer while it was being attached, so a JavaScript dialog may be open") });
    await vi.waitFor(() => expect(a.dialogs.blockFor(5)).toBeUndefined());
    expect(() => stage(a, 5)).not.toThrow();
  });

  it("an unanswered block is also checked on a timer, without any command, and lifts once the page answers; a confirmed block is not", async () => {
    const a = await sessions.open(KEY_A);
    fake();
    backend.attachAnswer = (tabId) => (tabId === 5 ? { targetId: "T5", blocked: { unanswered: true } } : { targetId: `T${tabId}`, armed: true });
    await a.take(5);
    const attaches = (): number => backend.calls.filter((c) => c === "attach(5)").length;
    const first = attaches();
    await vi.advanceTimersByTimeAsync(UNANSWERED_RECHECK_MS - 1);
    expect(attaches()).toBe(first);
    await vi.advanceTimersByTimeAsync(1);
    expect(attaches()).toBe(first + 1);
    expect(a.dialogs.blockFor(5)?.kind).toBe("blocked_by_dialog");
    // Still silent on the next check, then the page answers.
    await vi.advanceTimersByTimeAsync(UNANSWERED_RECHECK_MS);
    expect(attaches()).toBe(first + 2);
    backend.attachAnswer = (tabId) => ({ targetId: `T${tabId}`, armed: true });
    await vi.advanceTimersByTimeAsync(UNANSWERED_RECHECK_MS);
    expect(a.dialogs.blockFor(5)).toBeUndefined();
    const lifted = attaches();
    await vi.advanceTimersByTimeAsync(UNANSWERED_RECHECK_MS * 3);
    expect(attaches()).toBe(lifted);
    // A block a dialog confirmed is not checked on a timer (only on a refused command).
    backend.tabList.push(tabOf(8, { windowId: 7, url: "https://user.example/8" }));
    backend.attachAnswer = (tabId) => (tabId === 8 ? blockedBy("T8", hookDialog()) : { targetId: `T${tabId}`, armed: true });
    await a.take(8);
    const eight = backend.calls.filter((c) => c === "attach(8)").length;
    await vi.advanceTimersByTimeAsync(UNANSWERED_RECHECK_MS * 3);
    expect(backend.calls.filter((c) => c === "attach(8)").length).toBe(eight);
  });

  it("a taken tab that came back blocked is only reported, even with pre_attach: reload; the user closing it lets commands through again", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    pre_attach: reload\n");
    const a = await sessions.open(KEY_A);
    backend.attachAnswer = (tabId) => (tabId === 5 ? blockedBy("T5", hookDialog()) : { targetId: `T${tabId}`, armed: true });
    await a.take(5);
    fake();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backend.calls).not.toContain("reloadTab(5)");
    expect(a.dialogs.blockFor(5)?.kind).toBe("blocked_by_dialog");
    // The user closed the dialog: a refused command checks the tab again (at most once a second).
    backend.attachAnswer = (tabId) => ({ targetId: `T${tabId}`, armed: true });
    expect(() => stage(a, 5)).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.dialogs.blockFor(5)).toBeUndefined();
    expect(() => stage(a, 5)).not.toThrow();
    expect(a.dialogs.open()).toEqual([]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: 5, answeredBy: "page or user" }]);
  });

  it("with pre_attach: reload, a tab Sonbal opened that came up blocked is reloaded after the timeout and attached again", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    pre_attach: reload\n");
    const create = backend.createTab.bind(backend);
    backend.createTab = async (o) => { const t = await create(o); return { ...t, armed: blockedBy(`T${t.tabId}`, hookDialog()) }; };
    const a = await sessions.open(KEY_A);
    fake();
    const tab = await a.openTab("https://work.example/");
    expect(eventsOf(a, "tab.blocked")).toMatchObject([{ tab: tab.tabId, message: "Install the security program to continue." }]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(backend.calls).not.toContain(`reloadTab(${tab.tabId})`);
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.calls).toContain(`reloadTab(${tab.tabId})`);
    const i = backend.calls.indexOf(`reloadTab(${tab.tabId})`);
    expect(backend.calls.slice(i)).toContain(`attach(${tab.tabId})`);
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: tab.tabId, answeredBy: "automatically", result: "reloaded" }]);
  });

  it("a same-site popup blocked by a dialog also blocks its opener's commands, naming the popup's tab", async () => {
    const a = await sessions.open(KEY_A);
    const opener = await a.openTab("https://shop.example/");
    backend.tabList.push(tabOf(300, { url: "https://shop.example/isp" }), tabOf(301, { url: "https://other-pay.example/" }));
    backend.attachAnswer = (tabId) => (tabId >= 300 ? blockedBy(`T${tabId}`, hookDialog("Pop-ups are blocked.")) : { targetId: `T${tabId}`, armed: true });
    await a.reclaim({ client: KEY_A.client, name: KEY_A.name, tabs: [{ tabId: 300, targetId: "T300", how: "popup", openerTabId: opener.tabId }] });
    expect(a.owns(300)).toBe(true);
    expect(a.dialogs.blockFor(opener.tabId)).toMatchObject({ kind: "blocked_by_dialog", tab: 300 });
    let err: unknown;
    try { stage(a, opener.tabId); } catch (e) { err = e; }
    expect(err).toMatchObject({ data: { cause: "blocked_by_dialog" } });
    expect((err as Error).message).toContain("tab 300");
  });

  it("a popup on another site blocks only itself", async () => {
    const a = await sessions.open(KEY_A);
    const opener = await a.openTab("https://shop.example/");
    backend.tabList.push(tabOf(301, { url: "https://other-pay.example/" }));
    backend.attachAnswer = (tabId) => (tabId === 301 ? blockedBy("T301", hookDialog()) : { targetId: `T${tabId}`, armed: true });
    await a.reclaim({ client: KEY_A.client, name: KEY_A.name, tabs: [{ tabId: 301, targetId: "T301", how: "popup", openerTabId: opener.tabId }] });
    expect(a.dialogs.blockFor(301)?.kind).toBe("blocked_by_dialog");
    expect(a.dialogs.blockFor(opener.tabId)).toBeUndefined();
  });

  it("an answer of 'No dialog is showing' closes the record", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    backend.answer("Page.handleJavaScriptDialog", () => { throw new Error("No dialog is showing"); });
    fake();
    opening(tab.tabId);
    const [d] = a.dialogs.open();
    await a.dialogs.answer(d!.id, { accept: true });
    expect(a.dialogs.open()).toEqual([]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: tab.tabId, answeredBy: "page or user" }]);
    // The same on the gate's own timeout answer.
    opening(tab.tabId);
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.dialogs.open()).toEqual([]);
    expect(eventsOf(a, "dialog.closed")).toHaveLength(2);
    await expect(a.dialogs.answer("nope", { accept: true })).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("release and end answer open dialogs before detaching", async () => {
    const a = await sessions.open(KEY_A);
    const opened = await a.openTab("https://work.example/");
    await a.take(5);
    fake();
    opening(5, { type: "confirm" });
    backend.calls.length = 0;
    await a.release(5);
    const order = (): string[] => backend.calls.filter((c) => /Page\.handleJavaScriptDialog|^detach\(|^closeTab\(/.test(c)).map((c) => c.replace(/^send\((\d+),.*$/, "answer($1)"));
    expect(order()).toEqual(["answer(5)", "detach(5)"]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: 5, answeredBy: "automatically" }]);

    opening(opened.tabId, { type: "prompt", defaultPrompt: "x" });
    backend.calls.length = 0;
    await a.end();
    expect(order()).toEqual([`answer(${opened.tabId})`, `closeTab(${opened.tabId})`]);
    expect(answers(opened.tabId)).toEqual([{ tabId: opened.tabId, sessionId: undefined, params: { accept: true, promptText: "x" } }]);
  });

  it("an answer that never comes back holds release for the dialog timeout at most", async () => {
    const a = await sessions.open(KEY_A);
    await a.take(5);
    backend.answer("Page.handleJavaScriptDialog", () => new Promise(() => {}));
    fake();
    opening(5);
    let done = false;
    const p = a.release(5).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(backend.calls).toContain("detach(5)");
  });

  it("a beforeunload raised while the session closes its tab is answered at once", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const close = backend.closeTab.bind(backend);
    backend.closeTab = async (id) => {
      opening(id, { type: "beforeunload", message: "" });
      // The tab closes once the beforeunload is answered.
      await vi.waitFor(() => expect(answers(id)).toHaveLength(1));
      await close(id);
    };
    await a.end();
    expect(answers(tab.tabId)).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: true } }]);
  });

  it("RB3: a dialog in a tab no session owns gets no gate answer", async () => {
    const a = await sessions.open(KEY_A);
    await a.openTab("https://work.example/");
    fake();
    opening(6, { message: "user's own page" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answers()).toEqual([]);
    expect(kinds(a)).not.toContain("dialog.opened");
    a.dialogs.noteHook(6, hookDialog());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.dialogs.open()).toEqual([]);
    expect(backend.sent).toEqual([]);
  });

  it("Review Focus 1: a client with no dialog listener is not left hanging: its call returns once the gate answers at 3000 ms", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    const client = new TestClient(a);
    const root = await client.attach(tab);
    expect((await client.call("Page.enable", {}, root)).error).toBeUndefined();
    // The click raises an alert: the renderer answers nothing until the dialog closes.
    let release!: () => void;
    backend.answer("Runtime.evaluate", () => new Promise((r) => { release = () => r({ result: { type: "undefined" } }); }));
    backend.answer("Page.handleJavaScriptDialog", () => { queueMicrotask(() => release()); return {}; });
    fake();
    let answeredAt: number | undefined;
    const t0 = Date.now();
    const call = client.call("Runtime.evaluate", { expression: "document.querySelector('button').click()" }, root).then((m) => { answeredAt = Date.now() - t0; return m; });
    opening(tab.tabId);
    await vi.advanceTimersByTimeAsync(2999);
    expect(answeredAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect((await call).error).toBeUndefined();
    expect(answeredAt).toBe(3000);
  });

  it("Review Focus 1: a dialog in session A's tab while session B's client is connected is answered by A's policy, never by B", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tabA = await a.openTab("https://work.example/");
    const tabB = await b.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "dismiss" });
    b.dialogs.setSessionPolicy({ confirm: "accept" });
    const clientB = new TestClient(b);
    await clientB.attach(tabB);
    fake();
    opening(tabA.tabId, { type: "confirm" });
    expect(b.dialogs.open()).toEqual([]);
    expect(kinds(b)).not.toContain("dialog.opened");
    expect(clientB.ws.sent.some((m) => m.method === "Page.javascriptDialogOpening")).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toEqual([{ tabId: tabA.tabId, sessionId: undefined, params: { accept: false } }]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ answeredBy: "automatically", result: false }]);
    expect(relayOf(b).clients()).toHaveLength(1);
  });

  it("a forced take while A's dialog is open: A answers it by its own policy first, and B's commands go through", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "dismiss" });
    b.dialogs.setSessionPolicy({ confirm: "accept" });
    fake();
    opening(tab.tabId, { type: "confirm" });
    backend.calls.length = 0;
    await b.take(tab.tabId, { force: true });
    expect(answers()).toEqual([{ tabId: tab.tabId, sessionId: undefined, params: { accept: false } }]);
    const i = backend.calls.findIndex((c) => c.includes("Page.handleJavaScriptDialog"));
    expect(i).toBeGreaterThan(-1);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ answeredBy: "automatically", result: false }]);
    expect(b.owns(tab.tabId)).toBe(true);
    expect(a.dialogs.open()).toEqual([]);
    expect(b.dialogs.blockFor(tab.tabId)).toBeUndefined();
    expect(() => stage(b, tab.tabId)).not.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answers()).toHaveLength(1);
  });

  it("two concurrent forced takes leave one owner, and a dialog that opened in the old owner's tab during the wait is answered by its policy", async () => {
    const a = await sessions.open(KEY_A);
    const b = await sessions.open(KEY_B);
    const c = await sessions.open({ client: "local|third-agent", name: "default" });
    const tab = await a.openTab("https://work.example/");
    a.dialogs.setSessionPolicy({ confirm: "dismiss" });
    // Chrome takes half a second to answer each dialog.
    backend.answer("Page.handleJavaScriptDialog", () => new Promise((r) => setTimeout(() => r({}), 500)));
    fake();
    opening(tab.tabId, { type: "confirm", message: "first" });
    const takes = Promise.allSettled([b.take(tab.tabId, { force: true }), c.take(tab.tabId, { force: true })]);
    await vi.advanceTimersByTimeAsync(100);
    // A still holds the tab: this dialog is its to answer too.
    opening(tab.tabId, { type: "confirm", message: "second" });
    await vi.advanceTimersByTimeAsync(3000);
    // The last take to move the tab keeps it; one that lost it before it answered fails tab_not_owned (it never answers
    // success for a tab it no longer holds). The race itself is sessions.test.ts's "two forced takes".
    // The take gives the event loop a turn between rounds (a real setImmediate): the fake clock keeps moving meanwhile.
    let done = false;
    void takes.then(() => { done = true; });
    for (let i = 0; i < 100 && !done; i++) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      await vi.advanceTimersByTimeAsync(100);
    }
    const settled = await takes;
    expect(settled.some((r) => r.status === "fulfilled")).toBe(true);
    for (const r of settled) if (r.status === "rejected") expect(r.reason).toMatchObject({ cause: "tab_not_owned" });
    expect([a, b, c].filter((s) => s.owns(tab.tabId))).toHaveLength(1);
    expect(a.owns(tab.tabId)).toBe(false);
    expect(answers()).toEqual([
      { tabId: tab.tabId, sessionId: undefined, params: { accept: false } },
      { tabId: tab.tabId, sessionId: undefined, params: { accept: false } },
    ]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ answeredBy: "automatically", result: false }, { answeredBy: "automatically", result: false }]);
    const owner = [b, c].find((s) => s.owns(tab.tabId))!;
    expect(() => stage(owner, tab.tabId)).not.toThrow();
  });

  it("a failed answer() never moves the gate's deadline: not later, and not earlier for an ask", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    let fail = 1;
    backend.answer("Page.handleJavaScriptDialog", () => { if (fail-- > 0) throw new Error("the extension did not answer"); return {}; });
    fake();
    opening(tab.tabId, { message: "plain" });
    await vi.advanceTimersByTimeAsync(2500);
    const [d] = a.dialogs.open();
    await expect(a.dialogs.answer(d!.id, { accept: true })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(499);
    expect(answers()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(answers()).toHaveLength(2);
    expect(a.dialogs.open()).toEqual([]);

    // An ask keeps its 60 s window after a failed answer.
    a.dialogs.setSessionPolicy({ alert: "ask" });
    fail = 1;
    opening(tab.tabId, { message: "asked" });
    await vi.advanceTimersByTimeAsync(1000);
    const [q] = a.dialogs.open();
    await expect(a.dialogs.answer(q!.id, { accept: false })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(57_999);
    expect(answers()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1001);
    expect(answers()).toHaveLength(4);
  });

  it("a page-hook block on an armed tab is checked by probing, not by attaching: it lifts only when the renderer answers", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    let alive = false;
    backend.answer("Runtime.evaluate", () => (alive ? {} : new Promise(() => {})));
    fake();
    a.dialogs.noteHook(tab.tabId, hookDialog("Frozen"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.dialogs.blockFor(tab.tabId)?.kind).toBe("blocked_by_dialog");
    const attaches = backend.calls.filter((c) => c.startsWith("attach(")).length;
    expect(() => stage(a, tab.tabId)).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.dialogs.blockFor(tab.tabId)?.kind).toBe("blocked_by_dialog");
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.dialogs.blockFor(tab.tabId)?.kind).toBe("blocked_by_dialog");
    // An armed tab is never re-attached for this (attach would answer armed at once).
    expect(backend.calls.filter((c) => c.startsWith("attach(")).length).toBe(attaches);
    alive = true;
    expect(() => stage(a, tab.tabId)).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
    expect(a.dialogs.open()).toEqual([]);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ tab: tab.tabId, answeredBy: "page or user" }]);
  });

  it("block scope: every same-site tab of the session is blocked, naming the blocked tab; other sites and non-web addresses are not", async () => {
    const a = await sessions.open(KEY_A);
    const opener = await a.openTab("https://shop.example/");
    const sameSite = await a.openTab("https://www.shop.example/other");
    const otherSite = await a.openTab("https://news.example/");
    const blank = await a.openTab("about:blank");
    const data = await a.openTab("data:text/html,hi");
    backend.tabList.push(tabOf(300, { url: "https://shop.example/isp" }), tabOf(302, { url: "https://shop.example/sibling" }));
    backend.attachAnswer = (tabId) => (tabId === 300 ? blockedBy("T300", hookDialog()) : { targetId: `T${tabId}`, armed: true });
    await a.reclaim({ client: KEY_A.client, name: KEY_A.name, tabs: [
      { tabId: 300, targetId: "T300", how: "popup", openerTabId: opener.tabId },
      { tabId: 302, targetId: "T302", how: "popup", openerTabId: opener.tabId },
    ] });
    for (const t of [opener.tabId, sameSite.tabId, 302]) {
      expect(a.dialogs.blockFor(t)).toMatchObject({ kind: "blocked_by_dialog", tab: 300 });
      expect(() => stage(a, t)).toThrow(expect.objectContaining({ message: expect.stringContaining("tab 300") }));
    }
    for (const t of [otherSite.tabId, blank.tabId, data.tabId]) expect(a.dialogs.blockFor(t)).toBeUndefined();
  });

  it("a blocked tab on a non-web address blocks no other tab", async () => {
    const a = await sessions.open(KEY_A);
    const one = await a.openTab("about:blank");
    const two = await a.openTab("about:blank");
    const create = backend.createTab.bind(backend);
    backend.createTab = async (o) => { const t = await create(o); return { ...t, armed: blockedBy(`T${t.tabId}`, hookDialog()) }; };
    const err = await a.openTab("chrome-error://chromewebdata/");
    expect(a.dialogs.blockFor(err.tabId)?.kind).toBe("blocked_by_dialog");
    expect(a.dialogs.blockFor(one.tabId)).toBeUndefined();
    expect(a.dialogs.blockFor(two.tabId)).toBeUndefined();
  });

  it("answer() refuses while the gate's own answer is in flight, and never reports success for an answer it did not send", async () => {
    const a = await sessions.open(KEY_A);
    const tab = await a.openTab("https://work.example/");
    let finish!: () => void;
    backend.answer("Page.handleJavaScriptDialog", () => new Promise((r) => { finish = () => r({}); }));
    fake();
    opening(tab.tabId);
    await vi.advanceTimersByTimeAsync(3000);
    expect(answers()).toHaveLength(1);
    const [d] = a.dialogs.open();
    await expect(a.dialogs.answer(d!.id, { accept: false })).rejects.toMatchObject({ cause: "bad_request" });
    expect(answers()).toHaveLength(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(eventsOf(a, "dialog.closed")).toMatchObject([{ answeredBy: "automatically", result: true }]);
  });

  it("while a pre_attach reload is scheduled, the refusal says so and does not ask the client to reload", async () => {
    await sessions.close();
    await core.close();
    await start("browser:\n  dialogs:\n    pre_attach: reload\n");
    const create = backend.createTab.bind(backend);
    backend.createTab = async (o) => { const t = await create(o); return { ...t, armed: blockedBy(`T${t.tabId}`, hookDialog()) }; };
    const a = await sessions.open(KEY_A);
    fake();
    const tab = await a.openTab("https://work.example/");
    backend.attachAnswer = (tabId) => blockedBy(`T${tabId}`, hookDialog());
    let err: Error | undefined;
    try { stage(a, tab.tabId); } catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/reloads tab \d+ shortly/);
    expect(err?.message).not.toMatch(/browser_tabs reload/);
  });

  describe("page hook reports (F28)", () => {
    it("a dialog.called with a CDP dialog within 500 ms is the same dialog: no page-hook record", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      fake();
      a.dialogs.noteHook(tab.tabId, hookDialog());
      await vi.advanceTimersByTimeAsync(300);
      opening(tab.tabId, { message: hookDialog().message });
      await vi.advanceTimersByTimeAsync(1000);
      expect(a.dialogs.open().filter((d) => d.via === "page-hook")).toEqual([]);
      // And the other order: the CDP dialog first.
      opening(tab.tabId, { message: "second" });
      a.dialogs.noteHook(tab.tabId, hookDialog("second"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(eventsOf(a, "dialog.opened").map((e) => e.via)).toEqual(["cdp", "cdp"]);
      expect(backend.sent.filter((s) => s.method === "Runtime.evaluate")).toEqual([]);
    });

    it("a dialog.called with no CDP dialog in 500 ms and a renderer that does not answer becomes a page-hook record and blocks the tab", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      backend.answer("Runtime.evaluate", () => new Promise(() => {}));
      fake();
      a.dialogs.noteHook(tab.tabId, hookDialog("Raised before the attach"));
      await vi.advanceTimersByTimeAsync(499);
      expect(backend.sent.filter((s) => s.method === "Runtime.evaluate")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const probes = (): number => backend.sent.filter((s) => s.method === "Runtime.evaluate").length;
      expect(backend.sent.filter((s) => s.method === "Runtime.evaluate")).toEqual([{ tabId: tab.tabId, sessionId: undefined, method: "Runtime.evaluate", params: { expression: "1" } }]);
      // The first probe times out at 800 ms; the second goes 300 ms later and times out at 1400 ms.
      await vi.advanceTimersByTimeAsync(300);
      expect(a.dialogs.open()).toEqual([]);
      await vi.advanceTimersByTimeAsync(299);
      expect(probes()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes()).toBe(2);
      await vi.advanceTimersByTimeAsync(299);
      expect(a.dialogs.open()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(a.dialogs.open()).toMatchObject([{ tab: tab.tabId, type: "alert", message: "Raised before the attach", via: "page-hook" }]);
      expect(eventsOf(a, "dialog.opened")).toMatchObject([{ via: "page-hook" }]);
      expect(a.dialogs.blockFor(tab.tabId)?.kind).toBe("blocked_by_dialog");
      expect(kinds(a)).toContain("tab.blocked");
    });

    it("a forged report (the renderer still answers) is dropped and logged with its kind only", async () => {
      const a = await sessions.open(KEY_A);
      const tab = await a.openTab("https://work.example/");
      const info = vi.spyOn(core.log, "info");
      fake();
      a.dialogs.noteHook(tab.tabId, hookDialog("forged-text-1234"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(a.dialogs.open()).toEqual([]);
      expect(a.dialogs.blockFor(tab.tabId)).toBeUndefined();
      expect(kinds(a)).not.toContain("dialog.opened");
      const lines = info.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => /dialog\.called/.test(l) && /dropped/.test(l))).toBe(true);
      expect(lines.join("\n")).not.toContain("forged-text-1234");
    });
  });

  it("the tracker is the session's, built from its config and clock", async () => {
    const a = await sessions.open(KEY_A);
    expect(a.dialogs).toBeInstanceOf(DialogTracker);
  });
});
