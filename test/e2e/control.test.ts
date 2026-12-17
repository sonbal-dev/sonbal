// Browser control end to end (B1): the real daemon (dist/shim.mjs starts dist/daemon.mjs) in a temporary home, branded
// Chrome on a temporary profile with the Sonbal extension (test/e2e/control-chrome.ts), and loopback pages
// (test/fixtures/control-pages.ts). Clients reach a browser session at the address `sonbal browser cdp --session <name>`
// prints: Playwright's connectOverCDP and a raw CDP client that ignores dialogs. What the gate did is read back with
// `sonbal browser events`. Everything is skipped with the reason when no Google Chrome is installed.
//
// The user's own Chrome, its profile and its tabs are never touched: this Chrome runs on its own temporary profile, is
// started here, and is closed in afterAll. The warning passes press buttons with UI Automation on the real desktop
// (Windows only, idle wait off through UIA_IDLE_OVERRIDE_ENV); they are skipped while the desktop is locked. Safe
// Browsing's warning is never passed: the case asserts that.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { OVERRIDE_GONE } from "../../src/web/control/pipe-backend.js";
import { CBOR_STACK_ERROR } from "../../src/web/control/relay.js";
import { LAUNCHED_IN_FRONT_NOTE, LAUNCHED_MAYBE_IN_FRONT_NOTE } from "../../src/web/control/sessions.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { HTTP_NOTE } from "../../src/web/read.js";
import { BIG_CHARS, DEEP_TEXT, startControlPages, TEXT, type ControlPages } from "../fixtures/control-pages.js";
import { CdpClient } from "../helpers/cdp-client.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { loadExtension, startControlChrome, type ControlChrome } from "./control-chrome.js";
import { alive, cleanup, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";
import { packModule } from "./pack-module.js";

const chrome = findBrowser();
const NO_CHROME = chrome?.kind !== "chrome" ? "no Google Chrome on this computer (branded Chrome is what users run)" : "";

/** True while the Windows desktop is locked (LogonUI runs): UI Automation cannot press then. */
function desktopLocked(): boolean {
  if (process.platform !== "win32") return false;
  try {
    return execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], { encoding: "utf8", windowsHide: true }).includes("LogonUI.exe");
  } catch { return false; }
}
const uiaSkip = (): string => (process.platform !== "win32" ? "UI Automation is Windows only" : desktopLocked() ? "the desktop is locked: left for the user" : "");

/** Every line of the home's daemon logs. */
const logText = (home: string): string => {
  const dir = paths(home).logs;
  try { return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n"); } catch { return ""; }
};

// ---- a raw CDP client that ignores dialogs, timing every call ----------------------------------------------------

interface Tab { targetId: string; sessionId: string }

class Raw {
  readonly calls: { method: string; ms: number }[] = [];
  private constructor(readonly c: CdpClient) {}
  static async connect(endpoint: string): Promise<Raw> { return new Raw(await CdpClient.connect(endpoint)); }
  get longest(): number { return Math.max(0, ...this.calls.map((x) => x.ms)); }
  get events(): CdpClient["events"] { return this.c.events; }
  async send(method: string, params?: object, sessionId?: string): Promise<any> {
    const t = Date.now();
    try {
      return await this.c.send(method, params, sessionId);
    } catch (e) {
      throw new Error(`${method}: ${e instanceof Error ? e.message : String(e)}`);
    } finally { this.calls.push({ method, ms: Date.now() - t }); }
  }
  /** A new tab of the session at `url`, attached (flat). */
  async tab(url: string): Promise<Tab> {
    const { targetId } = await this.send("Target.createTarget", { url });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async attach(targetId: string): Promise<Tab> {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async eval(t: Tab, expression: string, o: { gesture?: boolean } = {}): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, ...(o.gesture ? { userGesture: true } : {}) }, t.sessionId);
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value;
  }
  /** Polls `expression` until `ok` holds for its value: the value. */
  async until(t: Tab, expression: string, ok: (v: any) => boolean, ms = 15_000): Promise<any> {
    const end = Date.now() + ms;
    let last: unknown;
    for (;;) {
      try { last = await this.eval(t, expression); if (ok(last)) return last; } catch (e) { last = e instanceof Error ? e.message : e; }
      if (Date.now() > end) throw new Error(`${expression}: still ${JSON.stringify(last)} after ${ms} ms`);
      await sleep(150);
    }
  }
  close(): void { this.c.close(); }
}

const ready = (r: Raw, t: Tab): Promise<unknown> => r.until(t, "document.readyState", (v) => v === "complete");

/** A field number: printed, and appended to CONTROL_E2E_FIELD_OUT when set (vitest keeps a passing test's output to itself). */
function field(line: string): void {
  console.log(`[field] ${line}`);
  const out = process.env.CONTROL_E2E_FIELD_OUT;
  if (out) appendFileSync(out, `${new Date().toISOString()} ${line}\n`);
}

// =====================================================================================================================

describe.skipIf(NO_CHROME !== "")(`browser control in the user's browser through the extension (a temporary Chrome profile)${NO_CHROME ? `: skipped, ${NO_CHROME}` : ""}`, () => {
  const id = randomBytes(5).toString("hex");
  const httpHost = `c-${id}.example.com`;
  const certHost = `cc-${id}.example.com`;
  const lineHost = `cl-${id}.example.com`;
  const sbHost = `cs-${id}.example.com`;
  let pages: ControlPages;
  let home = "";
  let x: Client;
  let c: ControlChrome;
  let env: NodeJS.ProcessEnv = {};
  let base = "";   // the config text the cases add to
  let A = "", B = "", C = "";
  const endpoints = new Map<string, string>();

  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  async function endpoint(session: string): Promise<string> {
    const r = await cli(["browser", "cdp", "--session", session]);
    expect(r.code, r.stderr).toBe(0);
    const ep = r.stdout.trim();
    endpoints.set(session, ep);
    return ep;
  }
  async function events(session: string): Promise<any[]> {
    const r = await cli(["browser", "events", "--session", session, "--json"]);
    expect(r.code, r.stderr || r.stdout).toBe(0);
    return (JSON.parse(r.stdout) as { events: any[] }).events;
  }
  async function eventWhen(session: string, ok: (e: any) => boolean, ms = 10_000): Promise<any> {
    const end = Date.now() + ms;
    for (;;) {
      const found = (await events(session)).find(ok);
      if (found) return found;
      if (Date.now() > end) throw new Error(`no such event in ${session} within ${ms} ms: ${JSON.stringify(await events(session))}`);
      await sleep(250);
    }
  }
  /** The browser's tab id of a target (from the extension's service worker). */
  const tabOf = async (targetId: string): Promise<number> =>
    c.worker(`chrome.debugger.getTargets().then((ts) => ts.find((t) => t.id === ${JSON.stringify(targetId)})?.tabId)`);
  async function setConfig(extra: string): Promise<void> {
    writeFileSync(paths(home).config, `${base}${extra}`);
    await sleep(1_200);   // the daemon reloads config.yaml 200 ms after it changes
  }

  beforeAll(async () => {
    pages = await startControlPages({ certNames: [certHost] });
    ({ A, B, C } = pages);
    const port = await freePort();
    const closed = await freePort();
    // launch: false, so nothing starts the user's own browser; use: extension, so no dedicated window takes a session or
    // a read; the daemon's own admin port, so no other extension finds this daemon.
    base = `admin:\n  port: ${port}\nweb:\n  browser:\n    launch: false\n    use: extension\n`;
    home = freshHome({ config: `${base}browser:\n  popups: chrome_default\n` });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = { LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [MODULE_REGISTRY_ENV]: "http://127.0.0.1:9#sha512-none", [UIA_IDLE_OVERRIDE_ENV]: "0" };
    x = client("CTL", home, undefined, env);
    await x.init();
    const profile = tmpDir(`${BRAND.cli}-e2e-chrome-control-`);
    const httpOnly = [httpHost, lineHost, sbHost];
    const rules = [...httpOnly.flatMap((h) => [`MAP ${h}:80 127.0.0.1:${pages.httpPort}`, `MAP ${h}:443 127.0.0.1:${closed}`]), `MAP ${certHost}:443 127.0.0.1:${pages.certPort}`];
    c = startControlChrome({
      exe: chrome!.path, profile, firstUrl: `${A}/blank?user`,
      args: [`--host-resolver-rules=${rules.join(",")}`, "--lang=en-US", `--mark_as_phishing=http://${sbHost}/`],
      preferences: { https_first_balanced_mode_enabled: true },
    });
    expect((await c.send("Browser.getVersion")).result?.product).toMatch(/^Chrome\//);
    await loadExtension(c, paths(home).extensionDir);
    const statusWhen = async (done: (s: any) => boolean): Promise<any> => {
      const end = Date.now() + 30_000;
      for (;;) {
        const st = JSON.parse((await cli(["browser", "status", "--json"])).stdout).extension;
        if (done(st) || Date.now() > end) return st;
        await sleep(500);
      }
    };
    expect((await statusWhen((st) => st.pending.length > 0)).pending).toHaveLength(1);
    expect((await cli(["browser", "status", "--accept", "1"])).code).toBe(0);
    expect((await statusWhen((st) => st.pairings.some((p: { connected: boolean }) => p.connected))).pairings[0]).toMatchObject({ connected: true });
  }, 120_000);

  afterAll(async () => {
    await c?.close();
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* already stopped by the last case */ }
    await pages?.close();
  }, 60_000);

  it("Playwright connectOverCDP lists no tab of the user (a tab the launcher opened); newPage opens in an unfocused window and is muted", async () => {
    const user = (await c.targets()).filter((t) => t.type === "page" && t.url.startsWith(`${A}/blank?user`));
    expect(user).toHaveLength(1);
    const b = await chromium.connectOverCDP(await endpoint("pw"));
    try {
      const ctx = b.contexts()[0]!;
      expect(ctx.pages()).toEqual([]);
      const page = await ctx.newPage();
      await page.goto(`${A}/form`);
      await page.fill("#name", "e2e");
      await page.click("#send");
      expect(await page.textContent("#status")).toBe("sent:e2e");
      const targetId = (await (await ctx.newCDPSession(page)).send("Target.getTargetInfo")).targetInfo.targetId;
      const tab = await tabOf(targetId);
      const seen = await c.worker(`(async () => {
        const t = await chrome.tabs.get(${tab});
        const w = await chrome.windows.get(t.windowId, { populate: true });
        const userTab = (await chrome.tabs.query({})).find((x) => (x.url || "").includes("/blank?user"));
        return { muted: t.mutedInfo?.muted === true, focused: w.focused, tabs: w.tabs.length, userWindow: userTab?.windowId, window: t.windowId };
      })()`);
      expect(seen).toMatchObject({ muted: true, focused: false, tabs: 1 });
      expect(seen.window).not.toBe(seen.userWindow);
      // Still no user tab among the session's pages.
      expect(ctx.pages().map((p) => p.url())).toEqual([`${A}/form`]);
    } finally { await b.close(); }
  }, 60_000);

  it("Playwright on a tab the session held before it connected: page.evaluate answers within 5 s (Task 1 concern 3)", async () => {
    const raw = await Raw.connect(await endpoint("held"));
    const t = await raw.tab(`${A}/form`);
    await ready(raw, t);
    raw.close();
    const b = await chromium.connectOverCDP(endpoints.get("held")!);
    try {
      const page = b.contexts()[0]!.pages().find((p) => p.url() === `${A}/form`);
      expect(page, "the held tab is listed").toBeDefined();
      const started = Date.now();
      const v = await Promise.race([page!.evaluate("1+1"), sleep(5_000).then(() => "no answer within 5 s")]);
      expect(v).toBe(2);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally { await b.close(); }
  }, 60_000);

  it("s1 and s1n: an alert in a cross-site iframe, and a confirm two levels deep, are answered by the gate at 3.0 s for a raw client; the confirm is logged as a decision", async () => {
    const raw = await Raw.connect(await endpoint("raw"));
    try {
      for (const [path, done, kind, message] of [["/s1", "done:alert", "alert", TEXT.iframeAlert], ["/s1n", "done:confirm=true", "confirm", TEXT.nestedConfirm]] as const) {
        const t = await raw.tab(`${A}${path}`);
        await ready(raw, t);
        const tab = await tabOf(t.targetId);
        const started = Date.now();
        await raw.eval(t, "document.getElementById('pay').click()");
        await raw.until(t, "document.getElementById('status').textContent", (v) => v === done, 10_000);
        const took = Date.now() - started;
        expect(took, path).toBeGreaterThanOrEqual(2_900);
        expect(took, path).toBeLessThan(4_500);
        const opened = await eventWhen("raw", (e) => e.kind === "dialog.opened" && e.tab === tab);
        expect(opened).toMatchObject({ dialog: kind, message });
        expect(opened.frameUrl).not.toContain(A);   // the iframe's, not the shop's
        const closedEv = await eventWhen("raw", (e) => e.kind === "dialog.closed" && e.id === opened.id);
        expect(closedEv).toMatchObject({ answeredBy: "automatically", result: true });
        expect(closedEv.afterMs).toBeGreaterThanOrEqual(2_900);
        expect(closedEv.afterMs).toBeLessThan(3_900);
        if (kind === "confirm") expect(closedEv.decision).toBe("accepted confirm automatically");
      }
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 90_000);

  it("s3 with browser.popups chrome_default: popup.blocked and the alert are logged, no call over 4 s; with work_sites the second popup opens and there is no alert", async () => {
    const raw = await Raw.connect(await endpoint("s3"));
    try {
      await raw.send("Target.setDiscoverTargets", { discover: true });
      const t = await raw.tab(`${A}/s3`);
      await ready(raw, t);
      const shop = await tabOf(t.targetId);
      await raw.eval(t, "document.getElementById('isp').click()", { gesture: true });
      const isp = await eventWhen("s3", (e) => e.kind === "target.created" && e.opener === shop);
      expect(isp.url).toBe(`${A}/isp`);
      const blocked = await eventWhen("s3", (e) => e.kind === "popup.blocked" && e.tab === isp.tab);
      expect(blocked).toMatchObject({ url: `${B}/isp-app`, userGesture: false });
      const alertEv = await eventWhen("s3", (e) => e.kind === "dialog.opened" && e.tab === isp.tab);
      expect(alertEv.message).toBe(TEXT.blockedAlert);
      // Calls to the opener (the same site, so the same renderer) while the alert stands wait for the gate's answer only.
      for (let i = 0; i < 4; i++) { await raw.eval(t, "document.title"); await sleep(300); }
      const closedEv = await eventWhen("s3", (e) => e.kind === "dialog.closed" && e.id === alertEv.id);
      expect(closedEv).toMatchObject({ answeredBy: "automatically" });
      expect(raw.longest).toBeLessThan(4_000);
      // The other way: work_sites lets the session's site open pop-ups once it goes there.
      await setConfig("browser:\n  popups: work_sites\n");
      const before = (await events("s3")).length;
      await raw.send("Page.navigate", { url: `${A}/s3?again` }, t.sessionId);
      await ready(raw, t);
      await raw.eval(t, "document.getElementById('isp').click()", { gesture: true });
      // The page opens its pop-up by name ("isp"), so the first pop-up's window is used again; its page then opens B/isp-app.
      const app = await eventWhen("s3", (e) => e.kind === "target.created" && e.url === `${B}/isp-app`);
      expect(app.opener).toBe(isp.tab);
      await sleep(1_000);
      const later = (await events("s3")).slice(before);
      expect(later.filter((e) => e.kind === "dialog.opened" || e.kind === "popup.blocked")).toEqual([]);
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 90_000);

  it("s2 and s2l: the popup is owned and logged with its opener; its load alert is answered; no call over 4 s", async () => {
    const raw = await Raw.connect(await endpoint("s2"));
    try {
      await raw.send("Target.setDiscoverTargets", { discover: true });
      // The pop-up of s2l alerts as it loads, from the session's unfocused window: Chrome answers its Page.enable only once
      // the alert closes, and the arm counts the alert it saw (not a pre-attach block). Once with a card company that
      // answers at once, once with one that takes 300 ms.
      for (const path of ["/s2", "/s2l", "/s2l?popupDelay=300"]) {
        const t = await raw.tab(`${A}${path}`);
        await ready(raw, t);
        const shop = await tabOf(t.targetId);
        await raw.eval(t, "document.getElementById('open').click()", { gesture: true });
        const created = await eventWhen("s2", (e) => e.kind === "target.created" && e.opener === shop);
        expect(created.url, path).toContain(`${C}/card`);
        // The session owns it: it is among the session's targets, and the client can drive it.
        let popupTarget: string | undefined;
        await waitFor(async () => {
          const infos = (await raw.send("Target.getTargets")).targetInfos as { targetId: string; url: string; openerId?: string }[];
          popupTarget = infos.find((i) => i.url.startsWith(`${C}/card`) && i.openerId === t.targetId)?.targetId;
          return popupTarget !== undefined;
        }, 5_000);
        const p = await raw.attach(popupTarget!).catch(async (e: Error) => { throw new Error(`${e.message}; events ${JSON.stringify(await events("s2"))}`); });
        if (path.startsWith("/s2l")) {
          const alertEv = await eventWhen("s2", (e) => e.kind === "dialog.opened" && e.tab === created.tab);
          expect(alertEv.message).toBe(TEXT.popupAlert);
          await raw.until(p, "document.getElementById('o').textContent", (v) => v === "after load alert", 6_000);
          const closedEv = await eventWhen("s2", (e) => e.kind === "dialog.closed" && e.id === alertEv.id);
          expect(closedEv.answeredBy).toBe("automatically");
          expect(closedEv.afterMs).toBeLessThan(3_900);
        } else {
          await ready(raw, p);
          await raw.eval(p, "document.getElementById('ok').click()");
          expect(await raw.eval(p, "document.getElementById('o').textContent")).toBe("ok clicked");
        }
      }
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 90_000);

  it("bu and pr: beforeunload accepted and the navigation completes; the prompt gets 000000", async () => {
    const raw = await Raw.connect(await endpoint("bu"));
    try {
      const t = await raw.tab(`${A}/bu`);
      await ready(raw, t);
      const tab = await tabOf(t.targetId);
      await raw.eval(t, "document.getElementById('t').value = 'changed'", { gesture: true });
      await raw.send("Page.navigate", { url: `${A}/blank?after-bu` }, t.sessionId);
      await raw.until(t, "location.href", (v) => v === `${A}/blank?after-bu`, 8_000);
      const bu = await eventWhen("bu", (e) => e.kind === "dialog.opened" && e.tab === tab && e.dialog === "beforeunload");
      expect(await eventWhen("bu", (e) => e.kind === "dialog.closed" && e.id === bu.id)).toMatchObject({ answeredBy: "automatically", result: true });
      const p = await raw.tab(`${A}/pr`);
      await ready(raw, p);
      await raw.eval(p, "document.getElementById('ask').click()", { gesture: true });
      expect(await raw.until(p, "document.getElementById('status').textContent", (v) => v !== "idle", 8_000)).toBe(`prompt:${TEXT.promptDefault}`);
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 60_000);

  it("the dialog-loop page goes to about:blank with dialog.loop", async () => {
    const raw = await Raw.connect(await endpoint("loop"));
    try {
      // This client answers every dialog at once, so the page asks again and again: five within five seconds is a loop.
      raw.c.ws.on("message", (data) => {
        const m = JSON.parse(String(data)) as { method?: string; sessionId?: string };
        if (m.method === "Page.javascriptDialogOpening") void raw.c.send("Page.handleJavaScriptDialog", { accept: true }, m.sessionId).catch(() => {});
      });
      const { targetId } = await raw.send("Target.createTarget", { url: "about:blank" });
      const t = await raw.attach(targetId);
      await raw.send("Page.enable", {}, t.sessionId);
      const tab = await tabOf(targetId);
      await raw.send("Page.navigate", { url: `${A}/loop` }, t.sessionId);
      const loop = await eventWhen("loop", (e) => e.kind === "dialog.loop" && e.tab === tab, 15_000);
      expect(loop).toMatchObject({ then: "blank", count: 5 });
      expect(loop.message).toContain(TEXT.loop);
      await waitFor(async () => (await c.worker(`chrome.tabs.get(${tab}).then((x) => x.url)`)) === "about:blank", 10_000);
    } finally { raw.close(); }
  }, 60_000);

  it("deep DOM: DOM.getDocument depth -1 gets the CBOR error; Playwright locators inside depth 120 still work", async () => {
    const raw = await Raw.connect(await endpoint("deep"));
    try {
      const t = await raw.tab(`${A}/deep`);
      await ready(raw, t);
      await expect(raw.send("DOM.getDocument", { depth: -1, pierce: true }, t.sessionId)).rejects.toThrow(CBOR_STACK_ERROR);
    } finally { raw.close(); }
    const b = await chromium.connectOverCDP(endpoints.get("deep")!);
    try {
      const page = b.contexts()[0]!.pages().find((p) => p.url() === `${A}/deep`)!;
      expect(await page.locator("#deepest").textContent()).toBe(DEEP_TEXT);
      expect(await page.locator("span", { hasText: "innermost" }).count()).toBe(1);
    } finally { await b.close(); }
  }, 60_000);

  it("a 5 MB evaluate result arrives whole", async () => {
    const raw = await Raw.connect(await endpoint("big"));
    try {
      const t = await raw.tab(`${A}/big`);
      await ready(raw, t);
      const v = await raw.eval(t, "bigText()");
      expect(typeof v).toBe("string");
      expect(v.length).toBe(BIG_CHARS);
      expect(v.slice(0, 16)).toBe("0123456789abcdef");
      expect(v.slice(-16)).toBe("0123456789abcdef".slice(0, 16));
    } finally { raw.close(); }
  }, 60_000);

  it("two sessions do not see each other's tabs; Browser.close leaves Chrome running", async () => {
    const one = await Raw.connect(await endpoint("one"));
    const two = await Raw.connect(await endpoint("two"));
    try {
      const a = await one.tab(`${A}/blank?one`);
      const b = await two.tab(`${A}/blank?two`);
      const ids = async (r: Raw): Promise<string[]> => ((await r.send("Target.getTargets")).targetInfos as { targetId: string; type: string }[]).filter((i) => i.type === "page").map((i) => i.targetId);
      expect(await ids(one)).toEqual([a.targetId]);
      expect(await ids(two)).toEqual([b.targetId]);
      await expect(one.send("Target.attachToTarget", { targetId: b.targetId, flatten: true })).rejects.toThrow();
      expect(await one.send("Browser.close")).toEqual({});
      await sleep(1_000);
      expect(c.running()).toBe(true);
      expect((await c.send("Browser.getVersion")).result?.product).toMatch(/^Chrome\//);
      expect(await two.eval(b, "location.search")).toBe("?two");
    } finally { one.close(); two.close(); }
  }, 60_000);

  it("final review C1, C2: a page session's cookie wipe leaves another site's cookie; it cannot list or attach other targets (chrome.debugger's own answer recorded)", async () => {
    const raw = await Raw.connect(await endpoint("reach"));
    try {
      const t = await raw.tab(`${A}/blank?reach`);
      await ready(raw, t);
      const other = `other-${id}.example`;
      await raw.send("Network.setCookie", { name: "keep", value: "1", domain: other, path: "/" }, t.sessionId);
      await raw.send("Network.setCookie", { name: "own", value: "1", url: `${A}/` }, t.sessionId);
      expect(await raw.send("Network.clearBrowserCookies", {}, t.sessionId)).toEqual({});
      const names = ((await raw.send("Storage.getCookies")).cookies as { name: string; domain: string }[]).map((x) => `${x.name}@${x.domain}`);
      expect(names).toContain(`keep@${other}`);
      expect(names.some((n) => n.startsWith("own@"))).toBe(false);
      await expect(raw.send("Storage.clearDataForOrigin", { origin: `https://${other}`, storageTypes: "all" }, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      // Other targets: the user's own tab is neither listed nor attached from the page session.
      const user = (await c.targets()).find((x) => x.type === "page" && x.url.startsWith(`${A}/blank?user`))!;
      await expect(raw.send("Target.getTargets", {}, t.sessionId)).rejects.toThrow(/-32000: 'Target.getTargets' is not allowed on a page session/);
      await expect(raw.send("Target.attachToTarget", { targetId: user.targetId, flatten: true }, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      await expect(raw.send("Target.attachToBrowserTarget", {}, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      // What chrome.debugger itself allows on the same tab (the field record for C2: it is not relied on).
      const tab = await tabOf(t.targetId);
      const own = await c.worker(`(async () => {
        const one = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ error: String(e && e.message || e) }));
        const list = await one(chrome.debugger.sendCommand({ tabId: ${tab} }, "Target.getTargets"));
        const attach = await one(chrome.debugger.sendCommand({ tabId: ${tab} }, "Target.attachToTarget", { targetId: ${JSON.stringify(user.targetId)}, flatten: true }));
        if (attach.ok && attach.r && attach.r.sessionId) await chrome.debugger.sendCommand({ tabId: ${tab} }, "Target.detachFromTarget", { sessionId: attach.r.sessionId }).catch(() => {});
        const browserTarget = await one(chrome.debugger.sendCommand({ tabId: ${tab} }, "Target.attachToBrowserTarget"));
        const pages = list.ok ? list.r.targetInfos.filter((x) => x.type === "page").length : undefined;
        return { getTargets: list.ok ? { pages, listsUserTab: list.r.targetInfos.some((x) => x.targetId === ${JSON.stringify(user.targetId)}) } : list.error, attachToTarget: attach.ok ? "attached" : attach.error, attachToBrowserTarget: browserTarget.ok ? "attached" : browserTarget.error };
      })()`);
      field(`C2 chrome.debugger on a session tab: ${JSON.stringify(own)}`);
      // The gate's answers are what the session saw (blocked_by_policy), and the refusals are counted for status.
      const st = JSON.parse((await cli(["browser", "status", "--cdp", "--json"])).stdout);
      field(`C2 refused counts (extension): ${JSON.stringify(st.gate?.refused ?? st.refused)}`);
      expect(JSON.stringify(st)).toContain("Target.getTargets");
    } finally { raw.close(); }
  }, 60_000);

  // ---- Chrome's warnings (Windows, UI Automation) ----------------------------------------------------------------

  /** Starts recording, in the extension's worker, the tabs and windows the browser creates and removes. */
  const record = (): Promise<unknown> => c.worker(`(() => {
    const r = globalThis.__e2e = { created: [], removed: [], winCreated: [], winRemoved: [] };
    if (!globalThis.__e2eOn) {
      globalThis.__e2eOn = true;
      chrome.tabs.onCreated.addListener((t) => globalThis.__e2e.created.push({ id: t.id, windowId: t.windowId, url: t.pendingUrl || t.url, active: t.active }));
      chrome.tabs.onRemoved.addListener((id, info) => globalThis.__e2e.removed.push({ id, windowId: info.windowId }));
      chrome.windows.onCreated.addListener((w) => globalThis.__e2e.winCreated.push(w.id));
      chrome.windows.onRemoved.addListener((id) => globalThis.__e2e.winRemoved.push(id));
    }
    return true;
  })()`);
  const recorded = (): Promise<{ created: { id: number; windowId: number; url: string; active: boolean }[]; removed: { id: number; windowId: number }[]; winCreated: number[]; winRemoved: number[] }> =>
    c.worker("globalThis.__e2e");

  /** The pass of `url` in a new tab of `session` (its window's only tab): the event, after the checks of 17a and 17b. */
  async function passIn(session: string, url: string, kind: "http_warning_passed" | "certificate_warning_passed", text: string): Promise<any> {
    const raw = await Raw.connect(await endpoint(session));
    try {
      const t = await raw.tab(`${A}/blank?${session}`);
      await ready(raw, t);
      const tab = await tabOf(t.targetId);
      const win = await c.worker(`chrome.tabs.get(${tab}).then((x) => x.windowId)`);
      await record();
      await raw.send("Page.navigate", { url }, t.sessionId);
      const ev = await eventWhen(session, (e) => (e.kind === kind || e.kind === "warning.not_passed") && e.tab === tab, 60_000);
      expect(ev.kind, JSON.stringify(ev)).toBe(kind);
      expect(ev).toMatchObject({ front: true });
      // 17b: the session came back by itself (Task 1 measured "kept"), and the next command works.
      expect(["kept", "reattached"]).toContain(ev.reclaim);
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(text), 10_000)).toContain(text);
      // 17a: the holder kept the session window while the tab was in the pass window; then it went, and so did the pass window.
      await waitFor(async () => (await c.worker(`chrome.tabs.query({ windowId: ${win} }).then((ts) => ts.map((x) => x.id))`)).length === 1, 10_000);
      expect(await c.worker(`chrome.tabs.query({ windowId: ${win} }).then((ts) => ts.map((x) => x.id))`)).toEqual([tab]);
      const r = await recorded();
      const holder = r.created.find((h) => h.windowId === win && h.id !== tab && h.url === "about:blank" && h.active === false);
      expect(holder, JSON.stringify(r)).toBeDefined();
      expect(r.removed.map((h) => h.id)).toContain(holder!.id);
      const passWindows = r.winCreated.filter((w) => w !== win);
      expect(passWindows.length, JSON.stringify(r)).toBeGreaterThanOrEqual(1);
      for (const w of passWindows) expect(r.winRemoved, `pass window ${w}`).toContain(w);
      expect(await c.worker(`chrome.windows.getAll().then((ws) => ws.map((w) => w.id))`)).not.toEqual(expect.arrayContaining(passWindows));
      expect(raw.longest).toBeLessThan(60_000);
      return { ...ev, raw: undefined };
    } finally { raw.close(); }
  }

  // The lock check runs in each case, just before it uses the screen (the desktop may lock during the run).
  it("the certificate warning, user's browser, Windows: passed in a pass window, certificate_warning_passed logged with front: true, the next command works (skipped off Windows or while the desktop is locked)", async (t) => {
    const why = uiaSkip();
    if (why) { t.skip(why); return; }
    const ev = await passIn("cert", `https://${certHost}/`, "certificate_warning_passed", TEXT.cert);
    expect(ev).toMatchObject({ host: certHost });
    field(`certificate pass: reclaim ${ev.reclaim}, held ${ev.held_ms} ms`);
  }, 120_000);

  it("the HTTPS-First warning, user's browser, Windows: passed likewise; http_warning_passed logged (skipped off Windows or while the desktop is locked)", async (t) => {
    const why = uiaSkip();
    if (why) { t.skip(why); return; }
    const ev = await passIn("http", `http://${httpHost}/`, "http_warning_passed", TEXT.http);
    expect(ev).toMatchObject({ host: httpHost });
    field(`HTTPS-First pass: reclaim ${ev.reclaim}, held ${ev.held_ms} ms`);
  }, 120_000);

  it("a read of the same HTTPS-First host during a control pass waits in PASS_LINE and passes its own; neither presses for the other (skipped off Windows or while the desktop is locked)", async (t) => {
    const why = uiaSkip();
    if (why) { t.skip(why); return; }
    const raw = await Raw.connect(await endpoint("line"));
    try {
      const t = await raw.tab(`${A}/blank?line`);
      await ready(raw, t);
      const tab = await tabOf(t.targetId);
      const url = `http://${lineHost}/`;
      await raw.send("Page.navigate", { url }, t.sessionId);
      const read = x.tool("read_url", { url, render: "always" });
      const ev = await eventWhen("line", (e) => (e.kind === "http_warning_passed" || e.kind === "warning.not_passed") && e.tab === tab, 90_000);
      expect(ev.kind, JSON.stringify(ev)).toBe("http_warning_passed");
      const e = await read;
      expect(e, JSON.stringify(e.steps)).toMatchObject({ ok: true, via: "extension" });
      expect(e.data).toContain(TEXT.http);
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(TEXT.http), 10_000)).toContain(TEXT.http);
      const log = logText(home);
      const lines = log.split("\n").filter((l) => l.includes(`warning for ${lineHost}`));
      // One pass at a time (PASS_LINE), each for its own tab: the control tab's pass is in the session's events, the read's
      // in its note; no line says a pass pressed in a window that was not its own.
      expect(lines.filter((l) => /did not pass/.test(l)), lines.join("\n")).toEqual([]);
      expect((await events("line")).filter((x2) => x2.kind === "http_warning_passed")).toHaveLength(1);
      field(`PASS_LINE: read notes ${JSON.stringify(e.notes ?? [])}; log lines ${lines.length}`);
      // The read starts while the control pass waits, so its tab meets the warning before Chrome remembers the host:
      // the read passes its own (its note says so, and the log has a pass line of its own beside the control tab's event).
      expect(e.notes ?? []).toContain(HTTP_NOTE);
      expect(lines.filter((l) => l.includes(`passed Chrome's HTTPS-First warning for ${lineHost}`)).length, lines.join("\n")).toBeGreaterThanOrEqual(1);
    } finally { raw.close(); }
  }, 180_000);

  it("Safe Browsing: never passed, interstitial final, the tab goes to about:blank, the other tab works", async () => {
    const raw = await Raw.connect(await endpoint("sb"));
    try {
      const other = await raw.tab(`${A}/form`);
      await ready(raw, other);
      const t = await raw.tab(`${A}/blank?sb`);
      await ready(raw, t);
      const tab = await tabOf(t.targetId);
      await raw.send("Page.navigate", { url: `http://${sbHost}/` }, t.sessionId).catch(() => {});
      // The host is http only, so HTTPS-First's warning may come first and be passed (it is passable); the Safe Browsing
      // warning that follows is never passed (Review Focus 6).
      const ev = await eventWhen("sb", (e) => e.kind === "interstitial" && e.tab === tab && e.final === true, 30_000);
      expect(ev.type).not.toBe("https_first");
      await waitFor(async () => (await c.worker(`chrome.tabs.get(${tab}).then((x) => x.url)`)) === "about:blank", 10_000);
      const all = await events("sb");
      field(`Safe Browsing: events ${JSON.stringify(all.filter((e) => e.tab === tab).map((e) => ({ kind: e.kind, type: e.type, final: e.final, why: e.why })))}`);
      expect(all.filter((e) => e.kind === "certificate_warning_passed")).toEqual([]);
      expect(all.filter((e) => e.kind === "http_warning_passed" && e.host !== sbHost)).toEqual([]);
      expect(all.filter((e) => e.kind === "interstitial" && e.final === true && e.tab === tab)).toHaveLength(1);
      expect(await raw.eval(other, "document.title")).toBe("Form");
    } finally { raw.close(); }
  }, 60_000);

  // Skipped: no way was found to put a dialog the debugger cannot see into a tab the session owns. The product arms its
  // tabs before their first script (and, since Task 21, counts a pop-up's load dialog its arm sees); a dialog raised in an
  // owned tab after its debugger was let go behind the extension's back did not block the renderer (the next command
  // answered in 4 ms); and after a daemon restart the extension of this test Chrome (loaded over the pipe) did not come
  // back from its reload. The tracker's side is unit-tested (dialogs.test.ts, "its attachment was gone"). Task 21 report.
  it.skip("pre: tab.blocked with the hook's message; a command fails blocked_by_dialog in under 1 s; pre_attach reload clears it (skipped: no pre-attach dialog could be made in an owned tab, see the comment)", async () => {
    await setConfig("browser:\n  popups: work_sites\n  dialogs:\n    pre_attach: reload\n");
    const raw = await Raw.connect(await endpoint("pre"));
    try {
      const t = await raw.tab(`${A}/pre`);
      await ready(raw, t);
      const tab = await tabOf(t.targetId);
      // The tab loses its debugger without the extension being told (as when Chrome drops it, or the service worker
      // restarts: Review Focus 2), and a dialog opens meanwhile. Both through the extension's own APIs, not a debugger
      // of the test's: the dialog is raised in the page's world, where the page hook sees it.
      const detached = await c.worker(`chrome.debugger.detach({ tabId: ${tab} }).then(() => true, (e) => e.message)`);
      const raised = await c.worker(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, world: "MAIN", func: (m) => { setTimeout(() => alert(m), 0); return true; }, args: [${JSON.stringify(TEXT.pre)}] }).then((r) => r.map((x) => x.result), (e) => e.message)`);
      const attachedNow = await c.worker(`chrome.debugger.getTargets().then((ts) => ts.find((x) => x.tabId === ${tab})?.attached)`);
      field(`pre: detach ${JSON.stringify(detached)}, attached after ${JSON.stringify(attachedNow)}, dialog raised ${JSON.stringify(raised)}`);
      // The dialog shows in the page (the hook saw it); the extension does not know the tab lost its debugger.
      await sleep(500);
      // The first command finds out: attaching again meets the dialog (the renderer takes no command).
      const firstStarted = Date.now();
      const first = await raw.send("Runtime.evaluate", { expression: "1" }, t.sessionId).then(() => "answered", (e: Error) => e.message);
      field(`pre: the first command after the dialog: ${Date.now() - firstStarted} ms, ${first}; events ${JSON.stringify((await events("pre")).map((e) => ({ kind: e.kind, via: e.via, answeredBy: e.answeredBy })))}`);
      expect(first).toMatch(/dialog/);
      const blocked = await eventWhen("pre", (e) => e.kind === "tab.blocked" && e.tab === tab, 15_000);
      expect(blocked.message).toBe(TEXT.pre);
      field(`pre: tab.blocked ${JSON.stringify({ via: blocked.via, dialog: blocked.dialog })}`);
      const started = Date.now();
      const failure = await raw.send("Runtime.evaluate", { expression: "1" }, t.sessionId).then(() => "answered", (e: Error) => e.message);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(failure).toMatch(/blocked/);
      expect(failure).toMatch(/dialog/);
      // pre_attach: reload: the gate reloads the tab, and it works again (the page's state is lost).
      const reloaded = await eventWhen("pre", (e) => e.kind === "dialog.closed" && e.tab === tab && e.result === "reloaded", 15_000);
      field(`pre: reloaded ${reloaded.afterMs} ms after the block`);
      expect(await raw.until(t, "document.title", (v) => v === "Pre", 10_000)).toBe("Pre");
    } finally { raw.close(); }
  }, 60_000);

  // ---- the gate's own state, then the daemon stops ---------------------------------------------------------------

  it("`browser status --cdp` shows the port, sessions and states, and no secret; the daemon log has no secret", async () => {
    const text = await cli(["browser", "status", "--cdp"]);
    expect(text.code, text.stderr).toBe(0);
    const json = await cli(["browser", "status", "--cdp", "--json"]);
    const data = JSON.parse(json.stdout) as { gate: { port: number; sessions: { name: string }[] }; sessions: { name: string; diagnosis: { tabs: { state: string }[] } }[] };
    expect(text.stdout).toContain(`CDP gate: listening on 127.0.0.1:${data.gate.port}`);
    for (const name of ["raw", "pw", "big"]) expect(text.stdout).toContain(`${name} (`);
    // A working tab is "ok", or "hidden" when other windows cover its unfocused window (the cause says so).
    const big = data.sessions.find((s) => s.name === "big")!.diagnosis.tabs as { state: string; cause?: string }[];
    expect(big).toHaveLength(1);
    expect(["ok", "hidden"]).toContain(big[0]!.state);
    if (big[0]!.state === "hidden") expect(big[0]!.cause).toContain("visibilityState: hidden");
    expect(text.stdout).toMatch(/tab \d+ {2}(ok|hidden) {2}/);
    const secrets = [...endpoints.values()].map((ep) => /\/cdp\/([A-Za-z0-9_-]{43})\//.exec(ep)![1]!);
    expect(secrets.length).toBeGreaterThan(5);
    const log = logText(home);
    for (const s of secrets) {
      expect(text.stdout).not.toContain(s);
      expect(json.stdout).not.toContain(s);
      expect(log).not.toContain(s);
    }
  }, 60_000);

  it("after the daemon stops, the extension detaches every tab within 60 s + 5 s; windows and tabs stay", async () => {
    await x.close();
    // The sessions' own tabs, as their clients see them: these must all stay.
    const owned: string[] = [];
    for (const ep of new Set(endpoints.values())) {
      const r = await Raw.connect(ep).catch(() => undefined);
      if (!r) continue;
      owned.push(...((await r.send("Target.getTargets")).targetInfos as { targetId: string; type: string }[]).filter((i) => i.type === "page").map((i) => i.targetId));
      r.close();
    }
    expect(owned.length).toBeGreaterThan(5);
    await c.leaveWorker();
    const before = (await c.targets()).filter((t) => t.type === "page");
    expect((await c.attachedTargets()).length).toBeGreaterThan(0);
    const pid = daemonPid(home);
    const stopped = Date.now();
    await cli(["stop"]);
    await waitFor(() => !alive(pid), 20_000);
    await waitFor(async () => (await c.attachedTargets()).length === 0, 70_000);
    const took = Date.now() - stopped;
    field(`every tab detached ${took} ms after the stop`);
    expect(took).toBeLessThan(65_000);
    const after = (await c.targets()).filter((t) => t.type === "page");
    const left = new Set(after.map((t) => t.targetId));
    const gone = before.filter((t) => !left.has(t.targetId));
    field(`after the stop: ${owned.length} session tabs, ${before.length} pages before, ${after.length} after; gone: ${JSON.stringify(gone.map((t) => ({ owned: owned.includes(t.targetId), url: t.url.replace(/^https?:\/\/[^/]+/, "") })))}`);
    expect(owned.filter((id) => !left.has(id))).toEqual([]);
  }, 120_000);
});

// =====================================================================================================================

describe.skipIf(NO_CHROME !== "")(`browser control in the dedicated window over its pipe (its own temporary profile)${NO_CHROME ? `: skipped, ${NO_CHROME}` : ""}`, () => {
  let pages: ControlPages;
  let home = "";
  let d: Client;
  let env: NodeJS.ProcessEnv = {};
  let A = "";
  const registry = createServer();
  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  async function events(session: string): Promise<any[]> {
    const r = await cli(["browser", "events", "--session", session, "--json"]);
    expect(r.code, r.stderr || r.stdout).toBe(0);
    return (JSON.parse(r.stdout) as { events: any[] }).events;
  }
  async function eventWhen(session: string, ok: (e: any) => boolean, ms = 10_000): Promise<any> {
    const end = Date.now() + ms;
    for (;;) {
      const found = (await events(session)).find(ok);
      if (found) return found;
      if (Date.now() > end) throw new Error(`no such event in ${session} within ${ms} ms: ${JSON.stringify(await events(session))}`);
      await sleep(250);
    }
  }
  /** The dedicated browser's main process (no --type=) on the home's profile. */
  const browserPid = (): string => {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:E2E_PROFILE) -and -not $_.CommandLine.Contains('--type=') } | ForEach-Object { $_.ProcessId }";
    if (process.platform !== "win32") return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(paths(home).browserProfile) && !l.includes("--type=")).map((l) => l.trim().split(/\s+/)[0]).join(",");
    return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, E2E_PROFILE: paths(home).browserProfile } }).split(/\s+/).filter(Boolean).join(",");
  };

  beforeAll(async () => {
    pages = await startControlPages({ certNames: [] });
    A = pages.A;
    const dir = tmpDir(`${BRAND.cli}-e2e-control-pack-`);
    const { tgz, integrity } = packModule(PLAYWRIGHT_CORE, dir);
    const tarballPath = new URL(PLAYWRIGHT_CORE.tarball).pathname;
    registry.on("request", (q, r) => { if (q.url === tarballPath) { r.writeHead(200, { "content-type": "application/octet-stream" }); r.end(tgz); } else { r.writeHead(404); r.end(); } });
    await new Promise<void>((ok) => registry.listen(0, "127.0.0.1", () => ok()));
    const port = await freePort();
    home = freshHome({ config: `admin:\n  port: ${port}\nweb:\n  browser:\n    launch: false\n    use: dedicated\n` });
    env = { [MODULE_REGISTRY_ENV]: `http://127.0.0.1:${(registry.address() as AddressInfo).port}#${integrity}` };
    d = client("CTLD", home, undefined, env);
    await d.init();
  }, 90_000);

  afterAll(async () => {
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
    await new Promise<void>((ok) => { registry.closeAllConnections(); registry.close(() => ok()); });
    await pages?.close();
  }, 60_000);

  it("the dedicated window over the pipe: a raw client drives a page and its alert is answered at 3.0 s; read_url renders meanwhile without a relaunch", async () => {
    const r = await cli(["browser", "cdp", "--session", "pipe"]);
    expect(r.code, r.stderr).toBe(0);
    // J7: the window was launched for the session, in front of the user's windows: the answer says so once, and the event
    // too. On Windows it is sent behind them at once (Task 26): verified, the event says so and there is no note.
    const launched = await eventWhen("pipe", (e) => e.kind === "window.launched");
    if (launched.sent_behind === true) {
      expect(process.platform).toBe("win32");
      expect(launched).toMatchObject({ window: "dedicated", front: false });
      expect(r.stderr).not.toContain(LAUNCHED_IN_FRONT_NOTE);
    } else if (launched.front === "unknown") {
      // Moved behind them, but that was not verified: the answer says it may still be in front.
      expect(process.platform).toBe("win32");
      expect(r.stderr).toContain(LAUNCHED_MAYBE_IN_FRONT_NOTE);
    } else {
      expect(launched).toMatchObject({ window: "dedicated", front: true });
      expect(r.stderr).toContain(LAUNCHED_IN_FRONT_NOTE);
    }
    const again = await cli(["browser", "cdp", "--session", "pipe"]);
    expect(again.stderr).not.toContain(LAUNCHED_IN_FRONT_NOTE);
    const raw = await Raw.connect(r.stdout.trim());
    try {
      const t = await raw.tab(`${A}/form`);
      await ready(raw, t);
      const pidBefore = browserPid();
      expect(pidBefore).toMatch(/^\d+$/);
      await raw.eval(t, "document.getElementById('name').value = 'pipe'; document.getElementById('send').click()");
      expect(await raw.eval(t, "document.getElementById('status').textContent")).toBe("sent:pipe");
      const started = Date.now();
      const a = await raw.tab(`${A}/card?onload=alert`);
      const reading = d.tool("read_url", { url: `${A}/s1`, render: "always", fresh: true });
      await raw.until(a, "document.getElementById('o').textContent", (v) => v === "after load alert", 8_000);
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(2_900);
      expect(took).toBeLessThan(4_500);
      const opened = await eventWhen("pipe", (e) => e.kind === "dialog.opened" && e.message === TEXT.popupAlert);
      const closedEv = await eventWhen("pipe", (e) => e.kind === "dialog.closed" && e.id === opened.id);
      expect(closedEv).toMatchObject({ answeredBy: "automatically" });
      expect(closedEv.afterMs).toBeGreaterThanOrEqual(2_900);
      expect(closedEv.afterMs).toBeLessThan(3_900);
      const e = await reading;
      expect(e, JSON.stringify(e.steps)).toMatchObject({ ok: true, via: "local", title: "Shop S1" });
      expect(browserPid()).toBe(pidBefore);
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 120_000);

  it("the certificate warning, dedicated window: passed on that tab only", async () => {
    const raw = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe"])).stdout.trim());
    try {
      const url = `https://127.0.0.1:${pages.certPort}/`;
      const t = await raw.tab(`${A}/blank?cert`);
      await ready(raw, t);
      await raw.send("Page.navigate", { url }, t.sessionId).catch(async (e: Error) => {
        const lines = logText(home).split("\n").filter((l) => /certificate|warning|pass/i.test(l)).join("\n");
        throw new Error(`${e.message}\nevents ${JSON.stringify(await events("pipe"))}\n${lines}`);
      });
      // A Chrome that removed Security.setOverrideCertificateErrors stops the passes (no fallback, by design): this case
      // fails at once and says so, rather than timing out on an event that never comes.
      const removed = (): void => {
        if (logText(home).includes(OVERRIDE_GONE)) throw new Error(`Chrome removed Security.setOverrideCertificateErrors: ${OVERRIDE_GONE}. The dedicated window's certificate passes need a new route before this Chrome ships.`);
      };
      removed();
      const ev = await eventWhen("pipe", (e) => e.kind === "certificate_warning_passed" || e.kind === "warning.not_passed", 30_000)
        .catch((e: unknown) => { removed(); throw e; });
      expect(ev.kind, JSON.stringify(ev)).toBe("certificate_warning_passed");
      expect(ev).toMatchObject({ host: "127.0.0.1" });
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(TEXT.cert), 10_000)).toContain(TEXT.cert);
      // Another tab of the same session: a navigation its page starts to the same host is not let through there (the
      // allowance is the passed tab's; the server closes every connection, so the other tab has its own handshake).
      const other = await raw.tab(`${A}/blank?other`);
      await ready(raw, other);
      const mark = (await events("pipe")).at(-1)?.seq ?? 0;
      await raw.eval(other, `location.href = ${JSON.stringify(url)}`);
      await sleep(3_000);
      // Not let through: the cancelled error leaves the tab on its old page, and the guard refuses its commands with why.
      const otherText = String(await raw.eval(other, "document.body.innerText").catch((e: Error) => e.message));
      const all = await events("pipe");
      field(`dedicated certificate: the other tab after its page's navigation: ${otherText.includes(TEXT.cert) ? "loaded" : "not loaded"}; events since ${JSON.stringify(all.filter((e) => e.seq > mark).map((e) => ({ kind: e.kind, tab: e.tab, error: e.error, url: e.url })))}`);
      expect(otherText).not.toContain(TEXT.cert);
      expect(otherText).toMatch(/certificate warning in tab \d+ instead of https:\/\/127\.0\.0\.1:\d+\/; it was not passed/);
      expect(all.filter((x2) => x2.kind === "certificate_warning_passed")).toHaveLength(1);
      // The passed tab itself goes on to the host without a new pass.
      await raw.send("Page.navigate", { url: `${url}again` }, t.sessionId);
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(TEXT.cert), 10_000)).toContain(TEXT.cert);
    } finally { raw.close(); }
  }, 90_000);

  it("final review C1, C2 in the dedicated window: a page session's cookie wipe leaves another site's cookie; another session's tab is neither listed nor attached from a page", async () => {
    const one = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe"])).stdout.trim());
    const two = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe-two"])).stdout.trim());
    try {
      const t = await one.tab(`${A}/blank?reach`);
      const theirs = await two.tab(`${A}/blank?theirs`);
      await ready(one, t);
      await one.send("Network.setCookie", { name: "keep", value: "1", domain: "other-site.example", path: "/" }, t.sessionId);
      await one.send("Network.setCookie", { name: "own", value: "1", url: `${A}/` }, t.sessionId);
      expect(await one.send("Network.clearBrowserCookies", {}, t.sessionId)).toEqual({});
      const names = ((await one.send("Storage.getCookies")).cookies as { name: string; domain: string }[]).map((x) => `${x.name}@${x.domain}`);
      expect(names).toContain("keep@other-site.example");
      expect(names.some((n) => n.startsWith("own@"))).toBe(false);
      await expect(one.send("Target.getTargets", {}, t.sessionId)).rejects.toThrow(/-32000: 'Target.getTargets' is not allowed on a page session/);
      await expect(one.send("Target.attachToTarget", { targetId: theirs.targetId, flatten: true }, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      await expect(one.send("Target.attachToBrowserTarget", {}, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      // The other session's tab still answers its own client only, and the first session lists only its own.
      expect(await two.eval(theirs, "location.search")).toBe("?theirs");
      const listed = ((await one.send("Target.getTargets")).targetInfos as { targetId: string }[]).map((x) => x.targetId);
      expect(listed).toContain(t.targetId);
      expect(listed).not.toContain(theirs.targetId);
      // The backend's own Network domain buffers nothing (B1), yet a client that enables Network still reads a body.
      await one.send("Network.enable", {}, t.sessionId);
      await one.send("Page.navigate", { url: `${A}/form` }, t.sessionId);
      const formAnswer = () => one.events.find((e) => e.method === "Network.responseReceived" && e.sessionId === t.sessionId && String((e.params as { response?: { url?: string } })?.response?.url).endsWith("/form"));
      await waitFor(() => formAnswer() !== undefined, 10_000);
      const resp = formAnswer() as unknown as { params: { requestId: string } };
      await one.until(t, "document.readyState", (v) => v === "complete");
      const body = await one.send("Network.getResponseBody", { requestId: resp.params.requestId }, t.sessionId);
      field(`B1 dedicated: a client's own Network.enable reads a body after the backend's zero-buffer enable: ${typeof body.body === "string" && body.body.length > 0 ? "yes" : "no"}`);
      expect(typeof body.body).toBe("string");
    } finally { one.close(); two.close(); }
  }, 90_000);
});

afterAll(async () => { await cleanup(); }, 60_000);
