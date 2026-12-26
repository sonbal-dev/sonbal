// A Backend for the control layer's tests: scripted tabs, a record of every CDP command sent, `emit` for browser events
// and `answer` to script a method's result. Every daemon task of B1 after ExtensionBackend uses it.
import { SonbalError } from "../../src/core/types.js";
import type { AttachResult, TabInfo, WindowInfo } from "../../src/web/extension/protocol.js";
import type { Snapshot } from "../../src/web/page-snapshot.js";
import type { ClipboardContent } from "../../src/core/clipboard.js";
import type { Backend, BackendCaps, BackendEvent, BackendVersion, LinkInfo, SendOptions, SessionTabs } from "../../src/web/control/types.js";
import type { DialogAnswers } from "../../src/web/extension/protocol.js";

export interface SentCommand { tabId: number; sessionId: string | undefined; method: string; params: object | undefined }

export const tabOf = (tabId: number, o: Partial<TabInfo> = {}): TabInfo =>
  ({ tabId, windowId: 1, targetId: `T${tabId}`, url: "about:blank", title: "", muted: false, active: false, attachable: true, ...o });

export class FakeBackend implements Backend {
  kind: "extension" | "pipe" = "extension";
  label = "Chrome 157 (your browser)";
  /** The browser's id (a pairing id): per-browser state is kept under it. */
  browserId = "fake-browser";
  caps: BackendCaps = { mute: true, popups: "per_site", pageHook: true, userTabs: true };
  up = true;
  /** The tabs the browser has; tabs.list, createTab, updateTab and closeTab work on them. */
  tabList: TabInfo[] = [];
  windows = new Map<number, WindowInfo>();
  /** Every `send`, in order. */
  sent: SentCommand[] = [];
  attached = new Set<number>();
  /** What attach answers (default: armed); a function may throw. */
  attachAnswer: (tabId: number) => AttachResult | Promise<AttachResult> = (tabId) => ({ targetId: `T${tabId}`, armed: true });
  /** Every call of every op in order, "op(arg, ...)" with JSON arguments (send included), for one uniform assertion. */
  calls: string[] = [];
  sessions: { list: SessionTabs[]; answers?: DialogAnswers }[] = [];
  popups = new Set<string>();
  hooked: string[] = [];
  private nextWorld = 9_000;
  private nextTab = 100;
  private nextWindow = 500;
  private readonly answers = new Map<string, (tabId: number, sessionId: string | undefined, params: object | undefined) => unknown>();
  private readonly listeners = new Set<(e: BackendEvent) => void>();
  /** How many times the extension was told to reload; `reloadAnswers` false: it never comes back. */
  reloaded = 0;
  reloadAnswers = true;
  /**
   * The clipboard: every write and read is a line in `calls` ("writeClipboard("text")", "readClipboard()") so its order against
   * the `send`s is one list. `onWrite` scripts a write (it may throw); `readClipboard` is left out (like a backend without one)
   * until a test sets it.
   */
  onWrite?: (text: string, o: { timeoutMs: number; secret?: true }) => void | Promise<void>;
  writeClipboard: NonNullable<Backend["writeClipboard"]> = async (text, o) => { this.calls.push(`writeClipboard(${JSON.stringify(text)})`); await this.onWrite?.(text, o); };
  readClipboard?: (o: { timeoutMs: number }) => Promise<ClipboardContent>;
  passWarning?: Backend["passWarning"];
  passesOff?: Backend["passesOff"];

  /** Scripts the result of CDP `method` (a function of the command; it may throw). The default result is `{}`. */
  answer(method: string, fn: (tabId: number, sessionId: string | undefined, params: object | undefined) => unknown): this {
    this.answers.set(method, fn);
    return this;
  }
  /** Tells every listener of `on`. */
  emit(e: BackendEvent): void { for (const l of [...this.listeners]) l(e); }
  /** Sets the link up or down and tells the listeners. */
  link(up: boolean): void { this.up = up; this.emit({ kind: "link", up }); }

  connected(): boolean { return this.up; }
  async attach(tabId: number): Promise<AttachResult> { this.calls.push(`attach(${tabId})`); const r = await this.attachAnswer(tabId); this.attached.add(tabId); return r; }
  async detach(tabId: number): Promise<void> { this.calls.push(`detach(${tabId})`); this.attached.delete(tabId); }
  /**
   * The scripted answer arrives when `fn` returns (or throws): `o.onAnswer` runs then, synchronously, as a real backend
   * calls it when the browser's answer is read. An event `fn` emits itself came before the answer; one it queues
   * (queueMicrotask) came after it, in the same read. A promise `fn` returns arrives when it settles.
   */
  async send(tabId: number, sessionId: string | undefined, method: string, params?: object, o: SendOptions = {}): Promise<unknown> {
    this.calls.push(`send(${[tabId, sessionId, method, params].map((a) => JSON.stringify(a) ?? "undefined").join(", ")})`);
    this.sent.push({ tabId, sessionId, method, params });
    const fn = this.answers.get(method);
    let r: unknown;
    // An isolated world gets a context id by default (the secret probes run only in one).
    try { r = fn ? fn(tabId, sessionId, params) : method === "Page.createIsolatedWorld" ? { executionContextId: ++this.nextWorld } : {}; } catch (e) { o.onAnswer?.(); throw e; }
    if (typeof (r as { then?: unknown } | undefined)?.then !== "function") { o.onAnswer?.(); return r; }
    return Promise.resolve(r).then((v) => { o.onAnswer?.(); return v; }, (e: unknown) => { o.onAnswer?.(); throw e; });
  }
  /** What `snapshot` answers for a tab (a function of the tab); every call is recorded in `calls`. */
  snapshotAnswer: (tabId: number, o: { allowFile?: boolean } | undefined) => { main: Snapshot; frames: Snapshot[] } | Promise<{ main: Snapshot; frames: Snapshot[] }> = () => { throw new Error("no snapshot scripted"); };
  async snapshot(tabId: number, o?: { allowFile?: boolean; timeoutMs?: number }): Promise<{ main: Snapshot; frames: Snapshot[] }> {
    this.calls.push(`snapshot(${tabId}, ${JSON.stringify(o ?? {})})`);
    return this.snapshotAnswer(tabId, o);
  }
  async tabs(o: { all?: boolean } = {}): Promise<TabInfo[]> { this.calls.push(`tabs(${JSON.stringify(o)})`); return this.tabList.map((t) => ({ ...t })); }
  async createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: boolean }): Promise<TabInfo & { armed: AttachResult }> {
    this.calls.push(`createTab(${JSON.stringify(o)})`);
    const id = this.nextTab++;
    // A new window gets its own id (and exists from then on), as in a browser; a tab for a given window lands in it.
    const windowId = o.windowId ?? (o.newWindow ? this.nextWindow++ : 1);
    if (!this.windows.has(windowId) && o.newWindow) this.windows.set(windowId, { windowId, left: 0, top: 0, width: 800, height: 600, state: "normal", focused: false });
    const tab = tabOf(id, { url: o.url, windowId });
    this.tabList.push(tab);
    if (o.attach !== false) this.attached.add(id);
    return { ...tab, armed: { targetId: `T${id}`, armed: true } };
  }
  async updateTab(tabId: number, o: { url?: string; active?: boolean; muted?: boolean }): Promise<TabInfo> {
    this.calls.push(`updateTab(${tabId}, ${JSON.stringify(o)})`);
    const t = this.tabList.find((x) => x.tabId === tabId);
    if (!t) throw new SonbalError("bad_request", `no tab ${tabId}`);
    Object.assign(t, o);
    return { ...t };
  }
  async closeTab(tabId: number): Promise<void> { this.calls.push(`closeTab(${tabId})`); this.tabList = this.tabList.filter((t) => t.tabId !== tabId); this.attached.delete(tabId); }
  async reloadTab(tabId: number): Promise<void> { this.calls.push(`reloadTab(${tabId})`); }
  async window(windowId: number): Promise<WindowInfo | undefined> { this.calls.push(`window(${windowId})`); return this.windows.get(windowId); }
  async updateWindow(windowId: number, o: Partial<Pick<WindowInfo, "left" | "top" | "width" | "height">> & { focused?: boolean; attention?: boolean; state?: "normal" }): Promise<WindowInfo> {
    this.calls.push(`updateWindow(${windowId}, ${JSON.stringify(o)})`);
    const w = { ...(this.windows.get(windowId) ?? { windowId, left: 0, top: 0, width: 800, height: 600, state: "normal", focused: false }), ...o };
    this.windows.set(windowId, w);
    return { ...w };
  }
  async allowPopups(patterns: string[]): Promise<void> { this.calls.push(`allowPopups(${JSON.stringify(patterns)})`); for (const p of patterns) this.popups.add(p); }
  /** `all` gives back every pattern this browser's extension set (named or not). */
  async clearPopups(patterns: string[], o: { all?: boolean } = {}): Promise<void> {
    this.calls.push(`clearPopups(${JSON.stringify(patterns)}${o.all ? ", all" : ""})`);
    if (o.all) this.popups.clear();
    for (const p of patterns) this.popups.delete(p);
  }
  /**
   * The permission settings in force, by "origin|permission" (a permission nobody set is "ask"). A test sets the user's
   * own values here; a set of Sonbal's lays its rule over them, and `default` takes that rule away again.
   */
  permissionValues = new Map<string, string>();
  /** The user's own value under each of Sonbal's rules (undefined: the user had none). */
  private readonly underRules = new Map<string, string | undefined>();
  /** The "origin|permission" keys that carry a rule of Sonbal's now (shown as controlled by the extension). */
  sonbalRules(): string[] { return [...this.underRules.keys()]; }
  async setPermissions(origin: string, permissions: string[], setting: "allow" | "block" | "ask" | "default"): Promise<void> {
    this.calls.push(`setPermissions(${origin}, ${permissions.join("+")}, ${setting})`);
    for (const p of permissions) {
      const k = `${origin}|${p}`;
      if (setting === "default") {
        if (!this.underRules.has(k)) continue;
        const user = this.underRules.get(k);
        this.underRules.delete(k);
        if (user === undefined) this.permissionValues.delete(k); else this.permissionValues.set(k, user);
        continue;
      }
      if (!this.underRules.has(k)) this.underRules.set(k, this.permissionValues.get(k));
      this.permissionValues.set(k, setting);
    }
  }
  async getPermissions(origin: string, permissions: string[]): Promise<Record<string, string>> {
    this.calls.push(`getPermissions(${origin}, ${permissions.join("+")})`);
    return Object.fromEntries(permissions.map((p) => [p, this.permissionValues.get(`${origin}|${p}`) ?? "ask"]));
  }
  /** The admin origin lists the daemon sent (browser.block_admin), in order. */
  adminLists: string[][] = [];
  async adminBlock(origins: string[]): Promise<void> { this.adminLists.push([...origins]); }
  async hookSites(sites: string[]): Promise<void> { this.calls.push(`hookSites(${JSON.stringify(sites)})`); this.hooked = [...sites]; }
  pushSessions(list: SessionTabs[], answers?: DialogAnswers): void { this.calls.push(`pushSessions(${JSON.stringify(list)}${answers !== undefined ? `, ${JSON.stringify(answers)}` : ""})`); this.sessions.push({ list, ...(answers !== undefined ? { answers } : {}) }); }
  version(): BackendVersion { return { product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: "FakeAgent/1" }; }
  linkInfo(): LinkInfo { return { connected: this.up, browser: this.label, name: "Fake Chrome", lastSignal: Date.now() }; }
  /** A reload drops the link and brings it back (unless `reloadAnswers` is false). */
  reloadExtension(): boolean {
    this.reloaded++;
    this.calls.push("reloadExtension()");
    if (this.reloadAnswers) setTimeout(() => { this.link(false); setTimeout(() => this.link(true), 5); }, 5);
    return true;
  }
  on(listener: (e: BackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
