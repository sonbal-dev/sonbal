// Canvas, remote-desktop input and quiet mode end to end (B4): an MCP client on the real daemon (dist/shim.mjs starts
// dist/daemon.mjs) in a temporary home; branded Chrome on a temporary profile with the Sonbal extension
// (test/e2e/control-chrome.ts); the pinned engines from test/.cache/engines/ on a loopback registry; and the loopback pages
// of test/fixtures/input-pages.ts. Skipped, with the reason, when branded Chrome or the engine cache is absent.
//
// Case 4 (the system clipboard) overwrites the clipboard, so it runs only with SONBAL_E2E_DESKTOP=1 on Windows, saves the
// clipboard's text first and gives it back after, and is skipped when the clipboard holds something that is not text. The
// dedicated window half of case 4 puts a window of its own on the desktop (same flag, and the desktop must not be locked).
//
// Only test values are used. The user's own Chrome, profile and sign-ins are never touched: Chrome runs on its own temporary
// profile and is closed in afterAll.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import engines from "../../src/web/control/engines.json" with { type: "json" };
import { ENGINE_REGISTRY_ENV, enginePlatform } from "../../src/web/control/engines/fetch.js";
import { toPhysical } from "../../src/web/control/keymap.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { startInputPages, type InputPages } from "../fixtures/input-pages.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { loadExtension, startControlChrome, type ControlChrome } from "./control-chrome.js";
import { alive, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";

const chrome = findBrowser();
const CACHE = resolve("test/.cache/engines");

/** The cached tarballs this platform needs: agent-browser's main package (its license), its platform package, playwright-core. */
function cachedEngines(): string[] | string {
  let key: string;
  try { key = enginePlatform(); } catch (e) { return e instanceof Error ? e.message : String(e); }
  const ab = engines["agent-browser"] as { licenseFile: { tarball: string }; platforms: Record<string, { tarball?: string; sameAs?: string }> };
  let p = ab.platforms[key];
  if (p?.sameAs) p = ab.platforms[p.sameAs];
  const files = [ab.licenseFile.tarball, p?.tarball ?? "", PLAYWRIGHT_CORE.tarball].map((u) => basename(new URL(u, "https://x").pathname));
  const missing = files.filter((f) => !existsSync(join(CACHE, f)));
  return missing.length === 0 ? files : `the engine cache lacks ${missing.join(", ")} (run node scripts/engines-fetch.mjs)`;
}
const cache = cachedEngines();
const SKIP = chrome?.kind !== "chrome" ? "no Google Chrome on this computer (branded Chrome is what users run)"
  : typeof cache === "string" ? cache : "";
const DESKTOP = process.platform === "win32" && process.env[`${BRAND.envPrefix}_E2E_DESKTOP`] === "1";
const NO_DESKTOP = DESKTOP ? "" : `it overwrites the system clipboard and puts a window on the desktop: set ${BRAND.envPrefix}_E2E_DESKTOP=1 on Windows`;

/** True while the lock screen runs (a visible window needs an unlocked desktop). */
function desktopLocked(): boolean {
  if (process.platform !== "win32") return false;
  try { return execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], { encoding: "utf8", windowsHide: true }).includes("LogonUI.exe"); } catch { return false; }
}

// ---- test values ------------------------------------------------------------------------------------------------
const tag = randomBytes(5).toString("hex");
const USER = `e2e-user-${tag}`;
/** Typeable on a US layout key by key: letters of both cases and digits. */
const PASSWORD = `E2Epw${tag}Q9x`;

/** The config's `browser` section: the gate trace on (the sweep reads it) and the quiet site (the loopback address, not localhost). */
const browserSection = "browser:\n  trace: true\n  quiet_sites:\n    - 127.0.0.1\n";

/** Serves test/.cache/engines/ by file name: the daemon asks for the pinned addresses' paths here. */
async function startRegistry(): Promise<{ base: string; close(): Promise<void> }> {
  const s: Server = createServer((q, r) => {
    const file = join(CACHE, basename(new URL(q.url ?? "/", "http://x").pathname));
    if (!existsSync(file)) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { "content-type": "application/octet-stream" });
    r.end(readFileSync(file));
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, close: () => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); }) };
}

interface Answer { env: any; images: { mimeType: string; data: string }[]; ms: number; text: string }

/** One tools/call (with a progress token, so progress notifications are sent and recorded). */
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const t = Date.now();
  const r = await c.request("tools/call", { name, arguments: args, _meta: { progressToken: `p-${name}-${t}` } });
  const ms = Date.now() - t;
  if (r.error) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  const content = r.result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
  return {
    env: JSON.parse(content[0]!.text!), ms, text: content.filter((b) => b.type === "text").map((b) => b.text).join("\n"),
    images: content.filter((b) => b.type === "image").map((b) => ({ mimeType: b.mimeType!, data: b.data! })),
  };
}
const ok = (a: Answer, what: string): any => { expect(a.env.ok, `${what}: ${JSON.stringify(a.env).slice(0, 2000)}`).toBe(true); return a.env; };

/** Every file under `dir` (text read as is), as one string per file. */
function filesUnder(dir: string): { file: string; text: string }[] {
  if (!existsSync(dir)) return [];
  const out: { file: string; text: string }[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push({ file: p, text: readFileSync(p).toString("latin1") + readFileSync(p, "utf8") });
  }
  return out;
}

/** Every form a masked value could take in a text: as is, percent-encoded, base64, JSON-escaped. */
const forms = (v: string): string[] => [v, encodeURIComponent(v), Buffer.from(v).toString("base64"), JSON.stringify(v).slice(1, -1)];

// ---- the system clipboard (Windows; the test's own PowerShell, not the product's) -------------------------------------
type Clip = { kind: "text"; text: string } | { kind: "image" } | { kind: "files" } | { kind: "empty" };
function ps(script: string): string {
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Sta", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ${script}`], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim();
}
/** Retried: another program may hold the clipboard for a moment. */
async function retry<T>(f: () => T): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 5; i++) { try { return f(); } catch (e) { last = e; await sleep(300); } }
  throw last;
}
const clipRead = (): Promise<Clip> => retry(() => {
  const out = ps("$o=@{}; if ([Windows.Forms.Clipboard]::ContainsImage()) {$o.kind='image'} elseif ([Windows.Forms.Clipboard]::ContainsFileDropList()) {$o.kind='files'} elseif ([Windows.Forms.Clipboard]::ContainsText()) {$o.kind='text'; $o.text=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Windows.Forms.Clipboard]::GetText()))} else {$o.kind='empty'}; $o | ConvertTo-Json -Compress");
  const j = JSON.parse(out) as { kind: Clip["kind"]; text?: string };
  return j.kind === "text" ? { kind: "text", text: Buffer.from(j.text!, "base64").toString("utf8") } : { kind: j.kind } as Clip;
});
const clipSetText = (text: string): Promise<void> => retry(() => { ps(`[Windows.Forms.Clipboard]::SetText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text).toString("base64")}')))`); });
const clipSetImage = (): Promise<void> => retry(() => { ps("$b = New-Object Drawing.Bitmap 8,8; [Windows.Forms.Clipboard]::SetImage($b)"); });
const clipClear = (): Promise<void> => retry(() => { ps("[Windows.Forms.Clipboard]::Clear()"); });

/** The characters a log of key codes spells on a US layout (Shift held while ShiftLeft is down and the next key goes). */
function spell(codes: string[]): string {
  let out = "", shift = false;
  for (const c of codes) {
    if (c === "ShiftLeft") { shift = true; continue; }
    const m = /^Key([A-Z])$/.exec(c), d = /^Digit(\d)$/.exec(c);
    if (m) out += shift ? m[1] : m[1]!.toLowerCase();
    else if (d) out += d[1];
    else out += `<${c}>`;
    shift = false;
  }
  return out;
}

// =====================================================================================================================

interface Stack {
  pages: InputPages; home: string; x: Client; env: NodeJS.ProcessEnv; answers: Answer[];
  t(name: string, args?: Record<string, unknown>): Promise<Answer>;
  cli(args: string[]): ReturnType<typeof runCli>;
  close(): Promise<void>;
}

/** The daemon, its home, the registry and the pages; `use` is the browser backend (the extension needs the Chrome the caller starts). */
async function startStack(use: "extension" | "dedicated"): Promise<Stack> {
  const pages = await startInputPages();
  const registry = await startRegistry();
  const adminPort = await freePort();
  const base = `admin:\n  port: ${adminPort}\nweb:\n  browser:\n    ${use === "extension" ? "launch: false\n    " : ""}use: ${use}\ncalls:\n  budget:\n    default: { wait_s: 50, answer_s: 60 }\n`;
  const home = freshHome({ config: `${base}${browserSection}` });
  const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [UIA_IDLE_OVERRIDE_ENV]: "0",
    [ENGINE_REGISTRY_ENV]: registry.base, [MODULE_REGISTRY_ENV]: `${registry.base}#${PLAYWRIGHT_CORE.integrity}`,
  };
  const x = client(use === "extension" ? "BI" : "BID", home, undefined, env);
  await x.init();
  const answers: Answer[] = [];
  const t = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => { const a = await call(x, name, args); answers.push(a); return a; };
  // The user's part: the entry the tests type by name (a test value, through the tool as a chat paste would).
  ok(await t("secret_set", { connector: "site", field: "password", value: PASSWORD, account: "demo" }), "secret_set demo.password");
  return {
    pages, home, x, env, answers, t, cli: (args) => runCli(home, args, "", env),
    close: async () => {
      try {
        const pid = daemonPid(home);
        await runCli(home, ["stop"], "", env);
        await waitFor(() => !alive(pid), 20_000);
      } catch { /* not started */ }
      await pages.close();
      await registry.close();
    },
  };
}

/** Every sink of a run: the MCP lines (answers and notifications), the audit log, the trace and the daemon logs. */
function sinksOf(s: Stack, extra: Answer[] = []): Record<string, string> {
  const where: Record<string, string> = { "MCP lines": s.x.raw.join("\n"), "answers": [...s.answers, ...extra].map((a) => a.text).join("\n") };
  for (const dir of [paths(s.home).audit, paths(s.home).logs]) for (const f of filesUnder(dir)) where[f.file.replace(s.home, "<home>")] = f.text;
  return where;
}
const traceLines = (s: Stack): string[] => filesUnder(join(paths(s.home).logs, "browser-trace")).flatMap((f) => f.text.split("\n")).filter((l) => l !== "");

/** Polls until `done()` holds (the pages report asynchronously); the last value is returned either way. */
async function until<T>(get: () => T, done: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = get(); if (done(v) || Date.now() > end) return v; await sleep(100); }
}

/** The paste cases of case 4, on whichever backend the stack uses. */
function pasteCases(getStack: () => Stack, label: string, skip: string, background?: (tab: number) => Promise<void>): void {
  const text5k = `Paste test 붙여넣기 ${"0123456789 abcdefghij ".repeat(300)}`.slice(0, 5_000);
  let saved: Clip = { kind: "empty" };
  let session = "";
  let remoteTab = 0;
  const open = async (s: Stack, name: string): Promise<void> => {
    session = name;
    s.pages.clear("remote");
    remoteTab = ok(await s.t("browser_tabs", { action: "new", url: `${s.pages.loud}/remote`, session: name }), "new /remote").data.tab;
    ok(await s.t("browser_input", { session: name, mouse: { x: 100, y: 100, action: "click" } }), "focus the remote screen");
    await until(() => s.pages.of("remote").filter((e) => e.type === "up").length, (n) => n >= 1);
  };
  const pasted = (s: Stack): Promise<Record<string, any>[]> => until(() => s.pages.of("remote").filter((e) => e.type === "paste"), (p) => p.length >= 1);

  it.skipIf(skip !== "")(`4. ${label}: a plain paste of 5,000 characters, a secret paste over text, a secret paste over an image, and a plain paste again (writes the system clipboard)`, async (ctx) => {
    const s = getStack();
    saved = await clipRead();
    if (saved.kind !== "text" && saved.kind !== "empty") ctx.skip(`the clipboard holds ${saved.kind}, not text: this case would overwrite it`);
    try {
      await open(s, `p-${label}`);
      const S = { session };

      // 4a. A plain paste. Where the test can put another tab in front of the /remote tab in its window (the extension), the paste
      // must bring it forward again: activated: true and the tab.activated event. The dedicated window has no such handle here.
      if (background) {
        await background(remoteTab);
        await until(() => s.pages.of("remote").filter((e) => e.type === "visibility").at(-1)?.state, (v) => v === "hidden", 5_000);
        expect(s.pages.of("remote").filter((e) => e.type === "visibility").at(-1), "the /remote tab is in the background").toMatchObject({ state: "hidden" });
      }
      const a = ok(await s.t("browser_input", { ...S, tab: remoteTab, paste: { text: text5k } }), "plain paste").data;
      expect(a).toMatchObject({ sent: "paste", length: 5_000, ...(background ? { activated: true } : {}) });
      if (background) {
        const evs = JSON.stringify(ok(await s.t("browser_tabs", { action: "events", ...S }), "events").data);
        expect(evs, "the tab.activated event").toContain("tab.activated");
      }
      const p1 = await pasted(s);
      expect(p1.at(-1)).toMatchObject({ type: "paste", text: text5k, visibility: "visible", trusted: true });
      // 4d. A plain paste leaves the pasted text on the clipboard, with no restore and no notice.
      expect(a.clipboard).toBeUndefined();
      expect(await clipRead()).toEqual({ kind: "text", text: text5k });

      // 4b. A secret paste over test text: the page gets the value, and the clipboard is that test text again.
      const earlier = `earlier clipboard text ${tag} 한글`;
      await clipSetText(earlier);
      s.pages.clear("remote");
      const b = ok(await s.t("browser_input", { ...S, tab: remoteTab, paste: { text: "{{secret:demo.password}}" } }), "secret paste over text").data;
      expect(b).toMatchObject({ sent: "paste", entered: ["demo.password"], clipboard: "restored" });
      expect((await pasted(s)).at(-1)).toMatchObject({ type: "paste", text: PASSWORD });
      expect(await clipRead()).toEqual({ kind: "text", text: earlier });

      // 4c. A secret paste over an image: the image cannot be given back, so the clipboard is cleared, and the answer says so.
      await clipSetImage();
      s.pages.clear("remote");
      const r = await s.t("browser_input", { ...S, tab: remoteTab, paste: { text: "{{secret:demo.password}}" } });
      expect(ok(r, "secret paste over an image").data).toMatchObject({ entered: ["demo.password"], clipboard: "cleared" });
      expect((await pasted(s)).at(-1)).toMatchObject({ type: "paste", text: PASSWORD });
      expect(await clipRead()).toEqual({ kind: "empty" });
      expect(r.env.hints.join(" ")).toMatch(/cleared/);
      ok(await s.t("browser_tabs", { action: "end", ...S }), "end");
    } finally {
      // The user's own clipboard text goes back (or the clipboard is left empty when it was).
      if (saved.kind === "text") await clipSetText(saved.text); else await clipClear();
    }
  }, 240_000);
}

describe.skipIf(SKIP !== "")(`canvas, remote-desktop input and quiet mode on a temporary Chrome profile through the extension${SKIP ? `: skipped, ${SKIP}` : ""}`, () => {
  let s: Stack;
  let c: ControlChrome;
  let pages: InputPages;
  /** Every call goes through here, so the sweep sees every answer. */
  const t = (name: string, args: Record<string, unknown> = {}): Promise<Answer> => s.t(name, args);
  const b = (args: Record<string, unknown>): Promise<Answer> => t("browser", args);
  const input = (session: string, args: Record<string, unknown>): Promise<Answer> => t("browser_input", { session, ...args });

  beforeAll(async () => {
    s = await startStack("extension");
    pages = s.pages;
    c = startControlChrome({ exe: chrome!.path, profile: tmpDir(`${BRAND.cli}-e2e-chrome-input-`), firstUrl: `${pages.loud}/blank`, args: ["--lang=en-US"] });
    expect((await c.send("Browser.getVersion")).result?.product).toMatch(/^Chrome\//);
    await loadExtension(c, paths(s.home).extensionDir);
    const statusWhen = async (done: (st: any) => boolean): Promise<any> => {
      const end = Date.now() + 30_000;
      for (;;) {
        const st = JSON.parse((await s.cli(["browser", "status", "--json"])).stdout).extension;
        if (done(st) || Date.now() > end) return st;
        await sleep(500);
      }
    };
    expect((await statusWhen((st) => st.pending.length > 0)).pending).toHaveLength(1);
    expect((await s.cli(["browser", "status", "--accept", "1"])).code).toBe(0);
    expect((await statusWhen((st) => st.pairings.some((p: { connected: boolean }) => p.connected))).pairings[0]).toMatchObject({ connected: true });
  }, 180_000);

  afterAll(async () => {
    await c?.close();
    await s?.close();
  }, 60_000);

  /** Opens `path` in a fresh tab of `session` and clicks the page so it holds the focus (the first key pair to an unclicked window can be lost, F1). */
  async function openAndFocus(session: string, url: string, click: { x: number; y: number }, page: string, up: string): Promise<void> {
    pages.clear(page);
    ok(await t("browser_tabs", { action: "new", url, session }), `new ${url}`);
    ok(await input(session, { mouse: { ...click, action: "click" } }), "focus click");
    await until(() => pages.of(page).filter((e) => e.type === up).length, (n) => n >= 1);
    pages.clear(page);
  }

  it("1. canvas text mode: the canvas gets the characters as keys (Enter last), and Hangul as keys carrying their text", async () => {
    await openAndFocus("cv", `${pages.loud}/canvas`, { x: 100, y: 100 }, "canvas", "pointerup");
    const r = ok(await input("cv", { keys: { text: "Hello 한글\n", mode: "text" } }), "keys text").data;
    expect(r).toMatchObject({ sent: "keys", mode: "text", typed: 9 });
    const downs = await until(() => pages.of("canvas").filter((e) => e.type === "keydown"), (d) => d.length >= 9);
    const keys = downs.map((e) => e.key);
    // H is typed with Shift held (as a person would), then the rest; the Hangul syllables are keys of their own, not two-set letters.
    expect(keys.filter((k) => k !== "Shift")).toEqual(["H", "e", "l", "l", "o", " ", "한", "글", "Enter"]);
    expect(keys.at(-1)).toBe("Enter");
    expect(pages.of("canvas").filter((e) => e.type === "drawn").at(-1)).toMatchObject({ text: "Hello 한글" });
    // Every key is a real (trusted) event.
    expect(downs.every((e) => e.trusted === true)).toBe(true);
  }, 120_000);

  it("2. remote desktop physical keys: the code log is the two-set key list, and a click, a zero-hold click and a drag arrive as a remote client sees them", async () => {
    await openAndFocus("rd", `${pages.loud}/remote`, { x: 100, y: 100 }, "remote", "up");
    const text = "abc 한글 OK";
    const r = ok(await input("rd", { keys: { text, mode: "physical", korean: "2beolsik" } }), "keys physical").data;
    expect(r).toMatchObject({ sent: "keys", mode: "physical" });
    // Task 2's exact list for this text: Lang1 only where Latin and Hangul meet, Shift around the capitals.
    const list = "KeyA KeyB KeyC Space Lang1 KeyG KeyK KeyS KeyR KeyM KeyF Space Lang1 ShiftLeft KeyO ShiftLeft KeyK";
    const fromTable = toPhysical(text, { korean: "2beolsik" }).flatMap((st) => (st.kind === "toggle" ? ["Lang1"] : st.def.shift ? ["ShiftLeft", st.def.code] : [st.def.code])).join(" ");
    expect(fromTable).toBe(list);
    const codes = (): string[] => pages.of("remote").filter((e) => e.type === "key").map((e) => e.code);
    expect((await until(codes, (l) => l.length >= list.split(" ").length)).join(" ")).toBe(list);

    // A default click is held long enough for the remote client (120 ms): it logs the press and the release.
    pages.clear("remote");
    ok(await input("rd", { mouse: { x: 120, y: 130, action: "click" } }), "click");
    const click = await until(() => pages.of("remote").filter((e) => e.type === "down" || e.type === "up"), (l) => l.length >= 2);
    expect(click.map((e) => e.type)).toEqual(["down", "up"]);
    expect(click[0]).toMatchObject({ x: 120, y: 130 });
    expect(click[1]!.held).toBeGreaterThanOrEqual(100);

    // hold_ms 0: the client never saw a press that short.
    pages.clear("remote");
    ok(await input("rd", { mouse: { x: 120, y: 130, action: "click", hold_ms: 0 } }), "click hold 0");
    await sleep(1_500);
    expect(pages.of("remote").filter((e) => e.type === "down" || e.type === "up" || e.type === "move")).toEqual([]);

    // A drag: down, ten moves, up (steps default 10).
    pages.clear("remote");
    ok(await input("rd", { mouse: { x: 50, y: 60, action: "drag", to: { x: 250, y: 160 } } }), "drag");
    const drag = await until(() => pages.of("remote").filter((e) => e.type === "down" || e.type === "move" || e.type === "up"), (l) => l.some((e) => e.type === "up"));
    expect(drag[0]).toMatchObject({ type: "down", x: 50, y: 60 });
    expect(drag.filter((e) => e.type === "move")).toHaveLength(10);
    expect(drag.at(-1)).toMatchObject({ type: "up", x: 250, y: 160 });
  }, 120_000);

  it("3. a secret typed by physical keys: the code log spells the value, which is in no answer, progress note, audit, event, trace or log", async () => {
    await openAndFocus("sk", `${pages.loud}/remote`, { x: 100, y: 100 }, "remote", "up");
    const r = await input("sk", { keys: { text: "{{secret:demo.password}}", mode: "physical" } });
    expect(ok(r, "secret keys").data).toMatchObject({ sent: "keys", mode: "physical", entered: ["demo.password"], verified: false, readback: "none" });
    // The answer names what went in, not how much: no typed or events count (a count would show the value's length).
    expect(r.env.data.typed).toBeUndefined();
    expect(r.env.data.events).toBeUndefined();
    const codes = (): string[] => pages.of("remote").filter((e) => e.type === "key").map((e) => e.code);
    const n = toPhysical(PASSWORD, {}).flatMap((st) => (st.kind === "toggle" ? [] : st.def.shift ? ["ShiftLeft", st.def.code] : [st.def.code])).length;
    const log = await until(codes, (l) => l.length >= n);
    expect(spell(log)).toBe(PASSWORD);
    // Keys go through Sonbal's own commands, which the gate trace does not record: not one key event is in it (Q12).
    expect(traceLines(s).filter((l) => l.includes("Input.dispatchKeyEvent")), "no key event in the trace").toEqual([]);
    ok(await t("browser_tabs", { action: "events", session: "sk" }), "events");
    for (const f of forms(PASSWORD)) expect(r.text).not.toContain(f);
  }, 120_000);

  pasteCases(() => s, "extension", !DESKTOP ? NO_DESKTOP : desktopLocked() ? "the desktop is locked (LogonUI runs)" : "",
    // Another tab goes in front of the /remote tab in its own window, through the extension's service worker.
    (tab) => c.worker(`(async () => { const t = await chrome.tabs.get(${tab}); await chrome.tabs.create({ windowId: t.windowId, url: "about:blank", active: true }); return 1; })()`).then(() => undefined));

  it.skipIf(!DESKTOP || desktopLocked())(`5. (overwrites the system clipboard; SONBAL_E2E_DESKTOP=1 only) setEditorText on an editor that takes only a paste: the paste path, verified${!DESKTOP ? ` (skipped: ${NO_DESKTOP})` : ""}`, async (ctx) => {
    // The paste path writes the system clipboard: its text is saved first and given back after. Never overwritten without a restore.
    let saved: Clip;
    try { saved = await clipRead(); } catch { ctx.skip("the clipboard could not be read, so it could not be restored"); return; }
    if (saved.kind !== "text" && saved.kind !== "empty") { ctx.skip(`the clipboard holds ${saved.kind}, not text: this case would overwrite it`); return; }
    try {
      pages.clear("editor");
      ok(await t("browser_tabs", { action: "new", url: `${pages.loud}/editor`, session: "ed" }), "new /editor");
      const r = ok(await t("browser_run", { session: "ed", code: "return await sonbal.setEditorText('x = (1)', { selector: '#ed' });" }), "setEditorText").data;
      expect(r).toMatchObject({ editor: "paste", verified: true });
      expect(await until(() => pages.of("editor").filter((e) => e.type === "paste").at(-1), (e) => e !== undefined)).toMatchObject({ text: "x = (1)" });
    } finally {
      if (saved.kind === "text") await clipSetText(saved.text); else await clipClear();
    }
  }, 120_000);

  it("6. quiet mode: nothing of Sonbal's own flow fires the page's check; an engine does; browser_run says quiet_mode; a block page gets its comparison", async () => {
    const quiet = pages.quiet, loud = pages.loud;
    // A background tab's timers run once a second, so a rate is read over a long window (the check's own count is steady, F5).
    const WINDOW_MS = 8_000;
    const rateFor = async (ms: number): Promise<number> => {
      const from = Date.now();
      await sleep(ms);
      const rate = pages.detectRate(from);
      expect(rate, "the /detect page reports its count").toBeDefined();
      return rate!;
    };

    // ---- quiet host: Sonbal's own commands, no engine, and the page's check stays at its baseline.
    const enables = (): number => traceLines(s).filter((l) => l.includes('"Runtime.enable"')).length;
    const enablesBefore = enables();
    pages.clear("detect");
    ok(await t("browser_tabs", { action: "new", url: `${quiet}/detect`, session: "q" }), "new quiet /detect");
    const base = await rateFor(WINDOW_MS);
    expect(base, "the check counts something on its own (V8's own reads): there is a baseline").toBeGreaterThan(0);
    const from = Date.now();
    const snap = ok(await b({ cmd: "snapshot -i", session: "q" }), "quiet snapshot").data.output;
    const text = typeof snap === "string" ? snap : String(snap?.snapshot ?? JSON.stringify(snap));
    const ref = (name: string): string => {
      const m = new RegExp(`"${name}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(text);
      if (!m) throw new Error(`no ref named ${name} in ${text}`);
      return `@${m[1]}`;
    };
    const filled = ok(await b({ cmd: `fill ${ref("Detect field")} "{{secret:demo.password}}"`, session: "q" }), "quiet fill").data.output;
    expect(filled).toMatchObject({ filled: ref("Detect field"), entered: ["demo.password"] });
    ok(await b({ cmd: `click ${ref("Press")}`, session: "q" }), "quiet click");
    expect(await until(() => pages.of("detect").filter((e) => e.type === "clicked"), (l) => l.length >= 1)).toHaveLength(1);
    expect(JSON.stringify(ok(await b({ cmd: "get text", session: "q" }), "quiet get text").data.output)).toContain("Runtime.enable check");
    const shot = await t("browser_shot", { session: "q" });
    ok(shot, "browser_shot");
    // browser_input and browser_read work on the quiet tab (Task 7 carry), inside the same measured window.
    expect(ok(await input("q", { mouse: { x: 5, y: 5, action: "click" } }), "quiet browser_input click").data).toMatchObject({ sent: "mouse" });
    expect(ok(await input("q", { keys: { combo: "Tab", mode: "text" } }), "quiet browser_input key").data).toMatchObject({ sent: "keys" });
    expect(JSON.stringify(ok(await t("browser_read", { session: "q" }), "quiet browser_read")), "browser_read answers on the quiet tab").toContain("Runtime.enable check");
    expect(shot.images.length).toBeGreaterThanOrEqual(1);
    await sleep(Math.max(0, WINDOW_MS - (Date.now() - from)));
    const during = pages.detectRate(from)!;
    expect(enables(), "no Runtime.enable was sent by a gate client on the quiet flow").toBe(enablesBefore);
    expect(during, `the page's check: ${during.toFixed(1)}/s during the flow against ${base.toFixed(1)}/s at rest`).toBeLessThan(base * 1.5);
    // Quiet snapshot through the gate on a page with a cross-origin iframe: a ref in the child, and a click whose offset is the frame's.
    pages.clear("child");
    ok(await b({ cmd: `open ${quiet}/frames?child=${encodeURIComponent(loud)}`, session: "q" }), "quiet open frames");
    let childRef: string | undefined;
    for (let i = 0; i < 20 && childRef === undefined; i++) {
      const fs = ok(await b({ cmd: "snapshot -i", session: "q" }), "quiet snapshot of frames").data.output;
      const ftext = typeof fs === "string" ? fs : String(fs?.snapshot ?? JSON.stringify(fs));
      childRef = /"Child press"[^\n]*\[ref=(e\d+)\]/.exec(ftext)?.[1];
      if (childRef === undefined) await sleep(500);
    }
    expect(childRef, "the quiet snapshot reaches the cross-origin iframe's button").toBeDefined();
    ok(await b({ cmd: `click @${childRef}`, session: "q" }), "quiet click in the iframe");
    const hit = await until(() => pages.of("child").filter((e) => e.type === "clicked"), (l) => l.length >= 1);
    expect(hit, "the click reached the button in the iframe").toHaveLength(1);
    // The page's own button logged the click: the frame's offset was right (a wrong one misses the button).

    // The quiet page is done: its events are read, and its tab closed so its reports do not mix with the loud page's.
    ok(await t("browser_tabs", { action: "events", session: "q" }), "events q");
    expect((await s.cli(["browser", "events", "--session", "q"])).stdout).not.toContain(PASSWORD);
    // An engine's call on the quiet tab is refused as quiet_mode.
    const run = await t("browser_run", { session: "q", code: "return 1;" });
    expect(run.env, JSON.stringify(run.env)).toMatchObject({ ok: false, cause: "quiet_mode" });
    const eng = await b({ cmd: "get title", session: "q" });
    expect(eng.env, JSON.stringify(eng.env)).toMatchObject({ ok: false, cause: "quiet_mode" });

    ok(await t("browser_tabs", { action: "end", session: "q" }), "end q");

    // ---- loud host: the same flow with an engine does fire the check (the check works).
    pages.clear("detect");
    ok(await t("browser_tabs", { action: "new", url: `${loud}/detect`, session: "l" }), "new loud /detect");
    const baseLoud = await rateFor(WINDOW_MS);
    expect(baseLoud).toBeGreaterThan(0);
    const fromLoud = Date.now();
    const lsnap = ok(await b({ cmd: "snapshot -i", session: "l" }), "loud snapshot").data.output;
    expect(JSON.stringify(lsnap)).toContain("Detect field");
    ok(await b({ cmd: "get text body", session: "l" }), "loud get text");
    await sleep(Math.max(0, WINDOW_MS - (Date.now() - fromLoud)));
    const duringLoud = pages.detectRate(fromLoud)!;
    expect(duringLoud, `with an engine attached: ${duringLoud.toFixed(1)}/s against ${baseLoud.toFixed(1)}/s at rest`).toBeGreaterThanOrEqual(baseLoud * 1.5);
    // Positive control for case 3's empty-trace claim: an engine's key press is in the trace.
    ok(await b({ cmd: "press Tab", session: "l" }), "engine press");
    await until(() => traceLines(s).filter((l) => l.includes("Input.dispatchKeyEvent")), (l) => l.length > 0, 5_000);
    expect(traceLines(s).filter((l) => l.includes("Input.dispatchKeyEvent")).length, "an engine's key event is traced").toBeGreaterThan(0);

    // The gate's own Runtime.disable: switching the loud tab to quiet brings the check back to its baseline, though an engine had enabled Runtime on it (F5).
    ok(await t("browser_tabs", { action: "quiet", value: "on", session: "l" }), "quiet on");
    const fromOff = Date.now() + 1_000;
    await sleep(1_000 + WINDOW_MS);
    const afterQuiet = pages.detectRate(fromOff)!;
    expect(afterQuiet, `after quiet on: ${afterQuiet.toFixed(1)}/s against ${baseLoud.toFixed(1)}/s at rest and ${duringLoud.toFixed(1)}/s with the engine`).toBeLessThan(baseLoud * 1.5);

    // ---- a block page on a quiet host: the answer carries the comparison without the debugger.
    const blocked = await t("browser_tabs", { action: "new", url: `${quiet}/blocked`, session: "bq", timeout_ms: 60_000 });
    const compare = blocked.env.data?.compare ?? blocked.env.data?.output?.compare;
    expect(compare, JSON.stringify(blocked.env).slice(0, 1500)).toMatchObject({ without_debugger: "blocked" });
  }, 300_000);

  it("7. masking sweep: the password and its forms appear 0 times in every answer, progress note, the audit log, events, the trace and the logs", async () => {
    // Its own work first, so the case stands alone: a secret by physical keys on /remote and a quiet fill on /detect.
    await openAndFocus("sw", `${pages.loud}/remote`, { x: 100, y: 100 }, "remote", "up");
    ok(await input("sw", { keys: { text: "{{secret:demo.password}}", mode: "physical" } }), "sweep keys");
    ok(await t("browser_tabs", { action: "new", url: `${pages.quiet}/detect`, session: "sq" }), "new quiet /detect");
    const sn = ok(await b({ cmd: "snapshot -i", session: "sq" }), "sweep snapshot").data.output;
    const stext = typeof sn === "string" ? sn : String(sn?.snapshot ?? JSON.stringify(sn));
    const sref = /"Detect field"[^\n]*\[ref=(e\d+)\]/.exec(stext)?.[1];
    expect(sref).toBeDefined();
    ok(await b({ cmd: `fill @${sref} "{{secret:demo.password}}"`, session: "sq" }), "sweep quiet fill");
    const where = sinksOf(s);
    expect(Object.keys(where).some((k) => /browser-trace/.test(k)), "the trace file exists").toBe(true);
    expect(Object.keys(where).some((k) => /audit/.test(k)), "an audit file exists").toBe(true);
    for (const [name, text] of Object.entries(where)) for (const f of forms(PASSWORD)) expect(text.includes(f), `${name} holds a form of the password`).toBe(false);
    expect(s.x.raw.some((l) => l.includes("notifications/progress")), "progress notifications were sent").toBe(true);
  }, 120_000);
});

// =====================================================================================================================
// Case 4 on the dedicated window: a real window on the desktop, and the clipboard (Windows, SONBAL_E2E_DESKTOP=1).

const DEDICATED_REASON = SKIP || (!DESKTOP ? NO_DESKTOP : desktopLocked() ? "the desktop is locked (LogonUI runs)" : "");

describe.skipIf(DEDICATED_REASON !== "")(`case 4 on the dedicated window (writes the system clipboard)${DEDICATED_REASON ? `: skipped, ${DEDICATED_REASON}` : ""}`, () => {
  let s: Stack;
  beforeAll(async () => { s = await startStack("dedicated"); }, 180_000);
  afterAll(async () => { await s?.close(); }, 60_000);
  pasteCases(() => s, "dedicated", "");
  it("4. (dedicated) the password is in no sink after the secret pastes", async () => {
    for (const [name, text] of Object.entries(sinksOf(s))) for (const f of forms(PASSWORD)) expect(text.includes(f), `${name} holds a form of the password`).toBe(false);
  });
});
