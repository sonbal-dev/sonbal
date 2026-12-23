// Secrets and sign-in end to end (B3): an MCP client on the real daemon (dist/shim.mjs starts dist/daemon.mjs) in a
// temporary home; branded Chrome on a temporary profile with the Sonbal extension (test/e2e/control-chrome.ts); the pinned
// engines from test/.cache/engines/ served on a loopback registry; and a loopback sign-in site (test/fixtures/login-site.ts).
// Everything is skipped, with the reason, when branded Chrome or the engine cache is absent. The cases that put a window of
// their own on the desktop and drive Chrome's own saved passwords (case 6) run only with SONBAL_E2E_DESKTOP=1 on Windows.
//
// Only test values are used: a made-up account, a made-up connector key, the RFC 6238 published seed. The user's own Chrome,
// profile and sign-ins are never touched: Chrome runs on its own temporary profile and is closed in afterAll.
import { snapshotRefs } from "./snapshot-refs.js";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { parseTotp, totpCode } from "../../src/core/totp.js";
import { findBrowser } from "../../src/web/browser/find.js";
import engines from "../../src/web/control/engines.json" with { type: "json" };
import { ENGINE_REGISTRY_ENV, enginePlatform } from "../../src/web/control/engines/fetch.js";
import { answerSaveBubble, currentForeground } from "../../src/web/control/uia-chrome.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { startLoginSite, TOTP_SEED, type LoginSite } from "../fixtures/login-site.js";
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
const SKIP = process.env[`${BRAND.envPrefix}_E2E_REMOTE`] === "1" ? "with remote access on the admin page asks for the owner password"
  : chrome?.kind !== "chrome" ? "no Google Chrome on this computer (branded Chrome is what users run)"
  : typeof cache === "string" ? cache : "";
const DESKTOP = process.platform === "win32" && process.env[`${BRAND.envPrefix}_E2E_DESKTOP`] === "1";
const NO_DESKTOP = DESKTOP ? "" : `it puts a window on the desktop and drives Chrome's own UI: set ${BRAND.envPrefix}_E2E_DESKTOP=1 on Windows`;

/** True while the lock screen runs (UI Automation and a visible window need an unlocked desktop). */
function desktopLocked(): boolean {
  if (process.platform !== "win32") return false;
  try { return execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], { encoding: "utf8", windowsHide: true }).includes("LogonUI.exe"); } catch { return false; }
}

// ---- test values ------------------------------------------------------------------------------------------------
/** The config's `browser` section: the gate trace on (the sweep reads it), and the user's origin check as asked. */
const browserSection = (checkOrigin: boolean): string => `browser:\n  trace: true\n${checkOrigin ? "  secrets:\n    check_origin: true\n" : ""}`;
const tag = randomBytes(5).toString("hex");
const USER = `e2e-user-${tag}`;
const PASSWORD = `E2Epw${tag}Q9x`;
const TOKEN = `E2Etok${randomBytes(6).toString("hex")}Z4`;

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

/** One tools/call (with a progress token, so progress notifications are sent and recorded): the envelope, the images, the raw text. */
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

/** The user's part of a sign-in: waits until a field shows `value`. */
const totpNow = (): string => totpCode(parseTotp(TOTP_SEED), Date.now()).code;

// =====================================================================================================================

describe.skipIf(SKIP !== "")(`secrets and sign-in on a temporary Chrome profile through the extension${SKIP ? `: skipped, ${SKIP}` : ""}`, () => {
  let site: LoginSite;
  let registry: Awaited<ReturnType<typeof startRegistry>>;
  let home = "";
  let x: Client;
  let c: ControlChrome;
  let env: NodeJS.ProcessEnv = {};
  let base = "";
  let adminPort = 0;
  let A = "", B = "";
  const answers: Answer[] = [];

  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  async function setConfig(extra: string): Promise<void> {
    writeFileSync(paths(home).config, `${base}${extra}`);
    await sleep(1_200);   // the daemon reloads config.yaml 200 ms after it changes
  }
  /** Every call goes through here, so the sweep sees every answer. */
  const t = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => { const a = await call(x, name, args); answers.push(a); return a; };
  const b = (args: Record<string, unknown>): Promise<Answer> => t("browser", args);

  /** What the user does on the admin page: a full session, the key entry form's request (origins, page entry). */
  async function adminStore(body: Record<string, unknown>): Promise<void> {
    const link = (JSON.parse((await cli(["open", "--no-open", "--json"])).stdout) as { url: string }).url;
    const first = await fetch(link, { redirect: "manual" });
    const cookie = first.headers.getSetCookie()[0]!.split(";")[0]!;
    const r = await fetch(`http://127.0.0.1:${adminPort}/api/secrets`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: `http://127.0.0.1:${adminPort}` }, body: JSON.stringify(body),
    });
    expect(r.status, await r.clone().text()).toBe(200);
  }
  async function set(account: string, field: string, value: string): Promise<void> {
    ok(await t("secret_set", { connector: "site", field, value, account }), `secret_set ${account}.${field}`);
  }
  /** The snapshot's refs by name; with `want`, looks again (frames load late) until those names are there. */
  const refsOf = async (session: string, want: string[] = []): Promise<(name: string) => string> => {
    let refs: Record<string, { name: string; role: string }> = {};
    for (let i = 0; i < 20; i++) {
      refs = snapshotRefs(ok(await b({ cmd: "snapshot -i", session }), "snapshot"));
      if (want.every((n) => Object.values(refs).some((r) => r.name === n))) break;
      await sleep(500);
    }
    return (name) => {
      const hit = Object.entries(refs).find(([, r]) => r.name === name);
      if (!hit) throw new Error(`no ref named "${name}" in ${JSON.stringify(refs)}`);
      return `@${hit[0]}`;
    };
  };

  beforeAll(async () => {
    site = await startLoginSite({ accounts: { [USER]: PASSWORD } });
    ({ A, B } = site);
    registry = await startRegistry();
    adminPort = await freePort();
    base = `admin:\n  port: ${adminPort}\nweb:\n  browser:\n    launch: false\n    use: extension\ncalls:\n  budget:\n    default: { wait_s: 50, answer_s: 60 }\n`;
    home = freshHome({ config: `${base}${browserSection(false)}` });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = {
      LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [UIA_IDLE_OVERRIDE_ENV]: "0",
      [ENGINE_REGISTRY_ENV]: registry.base, [MODULE_REGISTRY_ENV]: `${registry.base}#${PLAYWRIGHT_CORE.integrity}`,
    };
    x = client("BS", home, undefined, env);
    await x.init();
    c = startControlChrome({ exe: chrome!.path, profile: tmpDir(`${BRAND.cli}-e2e-chrome-secrets-`), firstUrl: `${A}/login?user`, args: ["--lang=en-US"] });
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
    // The user's part: the entries. Names, passwords and the seed come through the tool the way a chat paste would; origins
    // and the page entry of a connector key are the user's own decision, taken on the admin page.
    for (const name of ["demo", "otp", "nocode"]) {
      await set(name, "username", USER);
      await set(name, "password", PASSWORD);
    }
    await set("otp", "totp", TOTP_SEED);
    ok(await t("secret_set", { connector: "echo", field: "token", value: TOKEN }), "secret_set echo");
    await adminStore({ connector: "site", profile: "demo", values: { origins: A } });
    await adminStore({ connector: "echo", values: {}, page_entry: true });
  }, 180_000);

  afterAll(async () => {
    await c?.close();
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
    await site?.close();
    await registry?.close();
  }, 60_000);

  // ---- the cases ----------------------------------------------------------------------------------------------

  it("1. vault sign-in: browser_login {url, method: vault} signs in on the site, and the site got the right values", async () => {
    const r = await t("browser_login", { url: `${A}/login`, site: "demo", method: "vault", session: "c1" });
    expect(ok(r, "browser_login").data).toMatchObject({ state: "signed_in", method: "vault", site: "demo", origin: A });
    expect(site.received.filter((p) => p.path === "/login")).toEqual([{ origin: A, path: "/login", fields: { u: USER, p: PASSWORD } }]);
    expect(r.text).not.toContain(PASSWORD);
    expect(JSON.stringify(ok(await b({ cmd: "get url", session: "c1" }), "url").data.output)).toContain(`${A}/home`);
  }, 120_000);

  it("2. placeholders: fill @e into a same-origin and a cross-origin iframe, sonbal.fill into a pop-up: the right origin, verified", async () => {
    const S = { session: "ph" };
    // The page and its frames load before the engine attaches: agent-browser turns auto-attach on before it listens, so the
    // cross-origin frame shows in its snapshot only because Sonbal announces the tab's children to it again.
    ok(await t("browser_tabs", { action: "new", url: `${A}/frames`, ...S }), "new frames");
    const ref = await refsOf("ph", ["Child password same", "Child password cross"]);
    const same = ok(await b({ cmd: `fill ${ref("Child password same")} "{{secret:demo.password}}"`, ...S }), "same-origin fill").data.output;
    expect(same).toMatchObject({ entered: ["demo.password"], origin: A, verified: true });
    const cross = ok(await b({ cmd: `fill ${ref("Child password cross")} "{{secret:demo.password}}"`, ...S }), "cross-origin fill").data.output;
    expect(cross).toMatchObject({ entered: ["demo.password"], origin: B, verified: true });
    // What each frame's input holds is what the site's own page reported: the value reached the right origin's field.
    await waitFor(() => site.typed.some((e) => e.origin === B && e.id === "c" && e.value === PASSWORD), 5_000);
    expect(site.typed.some((e) => e.origin === A && e.id === "c" && e.value === PASSWORD)).toBe(true);

    ok(await t("browser_tabs", { action: "new", url: `${A}/popup-opener`, ...S }), "opener");
    const pop = ok(await t("browser_run", {
      ...S,
      code: "const [pop] = await Promise.all([page.context().waitForEvent('page'), page.click('#open')]); await pop.waitForLoadState(); return await sonbal.fill(pop.locator('#pw'), '{{secret:demo.password}}');",
    }), "sonbal.fill in a pop-up").data;
    expect(pop).toMatchObject({ entered: ["demo.password"], origin: A, verified: true });
  }, 180_000);

  it("3. TOTP: the entry's seed makes the code the site checks, and the sign-in finishes", async () => {
    const r = await t("browser_login", { url: `${A}/totp-login`, site: "otp", method: "vault", session: "c3" });
    expect(ok(r, "browser_login totp").data).toMatchObject({ state: "signed_in", method: "vault", site: "otp" });
    expect(site.received.some((p) => p.path === "/code")).toBe(true);
    expect(JSON.stringify(ok(await b({ cmd: "get url", session: "c3" }), "url").data.output)).toContain(`${A}/home`);
  }, 120_000);

  it("7. needs_user and wait: no totp entry, the site asks for a code; the user types it; wait finishes the sign-in", async () => {
    const S = { session: "c7" };
    const first = await t("browser_login", { url: `${A}/totp-login`, site: "nocode", method: "vault", ...S });
    const data = ok(first, "browser_login needs_user").data;
    expect(data).toMatchObject({ state: "needs_user", asks: "code", site: "nocode" });
    expect(first.images).toHaveLength(1);
    expect(first.env.next_steps.join(" ")).toContain("browser_login {wait: true}");
    // The user's part, through the gate: the code goes into the site's own field.
    ok(await b({ cmd: `fill #code ${totpNow()}`, ...S }), "the user types the code");
    ok(await b({ cmd: "click #verify", ...S }), "the user presses Verify");
    const done = await t("browser_login", { wait: true, timeout_s: 30, ...S });
    expect(ok(done, "wait").data).toMatchObject({ state: "signed_in", site: "nocode" });
  }, 180_000);

  it("4. check_origin: filling on [::1] with origins for 127.0.0.1 fails origin_mismatch, and the site received nothing", async (ctx) => {
    if (B === A) ctx.skip("no IPv6 loopback on this computer");
    await setConfig(browserSection(true));
    try {
      const S = { session: "c4" };
      ok(await t("browser_tabs", { action: "new", url: `${B}/login`, ...S }), "new");
      const typedBefore = site.typed.length, receivedBefore = site.received.length;
      const r = await b({ cmd: 'fill #p "{{secret:demo.password}}"', ...S });
      expect(r.env, JSON.stringify(r.env)).toMatchObject({ ok: false, cause: "origin_mismatch" });
      expect(ok(await b({ cmd: "get value #p", ...S }), "value").data.output).toEqual({ value: "" });
      // Nothing was typed on [::1], so the page reported nothing and no form was sent.
      await sleep(500);
      expect(site.typed.slice(typedBefore)).toEqual([]);
      expect(site.received.slice(receivedBefore)).toEqual([]);
      // I1: a page on [::1] whose own JS claims the focus is in a 127.0.0.1 frame cannot change the origin judged.
      ok(await t("browser_tabs", { action: "new", url: `${B}/forged`, ...S }), "new forged");
      const forged = await b({ cmd: 'fill #p "{{secret:demo.password}}"', ...S });
      expect(forged.env, JSON.stringify(forged.env)).toMatchObject({ ok: false, cause: "origin_mismatch" });
      await sleep(500);
      expect(site.typed.slice(typedBefore)).toEqual([]);
      // The listed origin still takes it.
      ok(await t("browser_tabs", { action: "new", url: `${A}/login`, ...S }), "new on A");
      expect(ok(await b({ cmd: 'fill #p "{{secret:demo.password}}"', ...S }), "fill on A").data.output).toMatchObject({ origin: A, verified: true });
    } finally {
      await setConfig(browserSection(false));
    }
  }, 180_000);

  it("5. masking sweep: the password and the connector key appear 0 times in every answer, progress note, the audit log, events, the trace and the logs", async () => {
    const S = { session: "sweep" };
    ok(await t("browser_tabs", { action: "new", url: `${A}/login`, ...S }), "new");
    const ref = await refsOf("sweep");
    ok(await b({ cmd: `fill ${ref("User")} "{{secret:demo.username}}"`, ...S }), "fill user");
    ok(await b({ cmd: `fill ${ref("Password")} "{{secret:demo.password}}"`, ...S }), "fill password");
    const reads: Answer[] = [];
    reads.push(await b({ cmd: "snapshot -i", ...S }));
    reads.push(await b({ cmd: `get value ${ref("Password")}`, ...S }));
    reads.push(await b({ cmd: "eval \"document.querySelector('#p').value\"", ...S }));
    reads.push(await t("browser_run", { ...S, code: "return await page.inputValue('#p')" }));
    reads.push(await t("browser_read", { url: `${A}/login`, ...S }));
    // A connector key typed by name (the user allowed page entry for echo on the admin page).
    ok(await t("browser_tabs", { action: "new", url: `${A}/plain`, ...S }), "plain");
    ok(await b({ cmd: 'fill #plain "{{secret:echo.default.token}}"', ...S }), "fill token");
    reads.push(await b({ cmd: "get value #plain", ...S }));
    reads.push(await b({ cmd: "eval \"document.querySelector('#plain').value\"", ...S }));
    for (const r of reads) for (const v of [PASSWORD, TOKEN]) for (const f of forms(v)) expect(r.text, `a read of ${v.slice(0, 5)}`).not.toContain(f);
    // The values the page holds do come back masked (not as an empty answer): the reads worked.
    expect(JSON.stringify(reads[2]!.env.data)).toMatch(/\*/);
    ok(await t("browser_tabs", { action: "events", ...S }), "events");
    expect((await cli(["browser", "events", "--session", "sweep"])).stdout).not.toContain(PASSWORD);
    // Every MCP line of the run (answers, notifications), the audit log, the trace and the daemon logs.
    const where: Record<string, string> = { "MCP lines": x.raw.join("\n") };
    for (const dir of [paths(home).audit, paths(home).logs]) for (const f of filesUnder(dir)) where[f.file.replace(home, "<home>")] = f.text;
    expect(Object.keys(where).some((k) => /browser-trace/.test(k)), "the trace file exists").toBe(true);
    expect(Object.keys(where).some((k) => /audit/.test(k)), "an audit file exists").toBe(true);
    for (const [name, text] of Object.entries(where)) {
      for (const v of [PASSWORD, TOKEN]) for (const f of forms(v)) expect(text.includes(f), `${name} holds a form of ${v.slice(0, 5)}...`).toBe(false);
    }
    expect(x.raw.some((l) => l.includes("notifications/progress")), "progress notifications were sent").toBe(true);
  }, 180_000);
});

// =====================================================================================================================
// Case 6: Chrome's own saved passwords, in the dedicated window (a real window on the desktop, Windows UI Automation).
// The profile is seeded the way a user's is: Chrome's own save bubble, answered through the product's UI Automation helper
// (F1 of the field facts). The seeded values are the test's own.

const SEED = [
  { user: `seed-user-1-${tag}`, password: `E2Eseed1${tag}Pw1` },
  { user: `seed-user-2-${tag}`, password: `E2Eseed2${tag}Pw2` },
];

function psOut(command: string): string {
  try { return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim(); } catch { return ""; }
}
/** The main browser process (not a helper) of the Chrome that uses `profileDir`. */
function chromeMain(profileDir: string): number[] {
  const out = psOut(`Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`);
  if (!out) return [];
  const needle = profileDir.toLowerCase();
  return ([JSON.parse(out)].flat() as { ProcessId: number; CommandLine?: string }[])
    .filter((p) => (p.CommandLine ?? "").toLowerCase().includes(needle) && !(p.CommandLine ?? "").includes("--type=")).map((p) => p.ProcessId);
}

/**
 * Seeds `profile` with one more saved account: starts Chrome on it over a pipe, signs in on the fixture (a revealed autofill
 * is replaced first when an account is already saved), and presses Save in Chrome's bubble through the product's helper.
 */
async function seedAccount(profile: string, signInUrl: string, user: string, password: string): Promise<void> {
  const sc = startControlChrome({ exe: chrome!.path, profile, firstUrl: "about:blank", args: ["--lang=en-US"] });
  try {
    expect((await sc.send("Browser.getVersion")).result?.product).toMatch(/^Chrome\//);
    const target = (await sc.targets()).find((x) => x.type === "page")!;
    const sid = (await sc.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).result.sessionId as string;
    const ev = async (expression: string): Promise<any> => (await sc.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sid)).result?.result?.value;
    const until = async (expression: string, done: (v: any) => boolean, ms = 15_000): Promise<void> => {
      const end = Date.now() + ms;
      for (;;) { if (done(await ev(expression))) return; if (Date.now() > end) throw new Error(`${expression} never held: ${await ev("location.href + ' | ' + document.body.innerText.slice(0, 200) + ' | u=' + (document.querySelector('#u') || {}).value")}`); await sleep(150); }
    };
    const click = async (sel: string): Promise<void> => {
      const p = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      const m = (type: string, extra: object = {}): Promise<unknown> => sc.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1, ...extra }, sid);
      await m("mouseMoved"); await m("mousePressed", { buttons: 1 }); await m("mouseReleased", { buttons: 0 });
    };
    const typeInto = async (sel: string, text: string): Promise<void> => {
      await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.focus(); e.select(); })()`);
      await sc.send("Input.insertText", { text }, sid);
    };
    // The window may start behind others: a page that is hidden takes no real click.
    await sc.send("Target.activateTarget", { targetId: target.targetId });
    await sc.send("Page.bringToFront", {}, sid);
    await sc.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sid);   // as the product does (F2): an occluded window takes no real click otherwise
    await sc.send("Page.navigate", { url: signInUrl }, sid);
    await until("document.readyState + String(!!document.querySelector('#u'))", (v) => v === "completetrue");
    await sleep(1_500);
    await click("#u");   // an autofilled value shows after one real click, and typing then replaces it (F1, F2)
    await sleep(400);
    await typeInto("#u", user);
    await typeInto("#p", password);
    await click("#go");
    await until("location.pathname", (v) => v === "/home");
    const saved = await answerSaveBubble({ pid: sc.pid!, windowTitle: "Home" }, "save", { timeoutMs: 15_000 });
    expect(saved.ok, `Chrome's save bubble: ${saved.why}`).toBe(true);
    await sleep(1_500);
  } finally { await sc.close(); await sleep(500); }
}

const DESKTOP_REASON = SKIP || (!DESKTOP ? NO_DESKTOP : desktopLocked() ? "the desktop is locked (LogonUI runs)" : "");

describe.skipIf(DESKTOP_REASON !== "")(`case 6: Chrome's saved passwords in the dedicated window${DESKTOP_REASON ? `: skipped, ${DESKTOP_REASON}` : ""}`, () => {
  let site: LoginSite;
  let registry: Awaited<ReturnType<typeof startRegistry>>;
  let home = "";
  let x: Client;
  let env: NodeJS.ProcessEnv = {};
  let adminPort = 0;
  let A = "", B = "";
  let profile = "";
  let idleBefore: string | undefined;
  const answers: Answer[] = [];
  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  const t = async (name: string, args: Record<string, unknown> = {}): Promise<Answer> => { const a = await call(x, name, args); answers.push(a); return a; };
  const b = (args: Record<string, unknown>): Promise<Answer> => t("browser", args);
  const traceLines = (): string[] => filesUnder(join(paths(home).logs, "browser-trace")).flatMap((f) => f.text.split("\n"));
  const lastLogin = (): { u?: string; p?: string } | undefined => site.received.filter((r) => r.path === "/login").at(-1)?.fields;

  beforeAll(async () => {
    // Tests only: the OS helper does not wait for the person at the keyboard to stop moving (the helpers here run in this process).
    idleBefore = process.env[UIA_IDLE_OVERRIDE_ENV];
    process.env[UIA_IDLE_OVERRIDE_ENV] = "0";
    site = await startLoginSite({ accounts: { [USER]: PASSWORD, [SEED[0]!.user]: SEED[0]!.password, [SEED[1]!.user]: SEED[1]!.password } });
    ({ A, B } = site);
    registry = await startRegistry();
    adminPort = await freePort();
    home = freshHome({ config: `admin:\n  port: ${adminPort}\nweb:\n  browser:\n    use: dedicated\n${browserSection(false)}` });
    profile = paths(home).browserProfile;
    mkdirSync(profile, { recursive: true });
    for (const a of SEED) await seedAccount(profile, `${A}/one`, a.user, a.password);
    await waitFor(() => chromeMain(profile).length === 0, 20_000);
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = { LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [UIA_IDLE_OVERRIDE_ENV]: "0", [ENGINE_REGISTRY_ENV]: registry.base, [MODULE_REGISTRY_ENV]: `${registry.base}#${PLAYWRIGHT_CORE.integrity}` };
    x = client("BSD", home, undefined, env);
    await x.init();
    for (const f of ["username", "password"]) ok(await t("secret_set", { connector: "site", field: f, value: f === "username" ? USER : PASSWORD, account: "demo" }), `secret_set demo.${f}`);
  }, 300_000);

  afterAll(async () => {
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
    await site?.close();
    await registry?.close();
    if (idleBefore === undefined) delete process.env[UIA_IDLE_OVERRIDE_ENV]; else process.env[UIA_IDLE_OVERRIDE_ENV] = idleBefore;
    for (let i = 0; i < 20 && chromeMain(profile).length > 0; i++) await sleep(500);
    for (const pid of chromeMain(profile)) { try { process.kill(pid); } catch { /* gone */ } }
  }, 90_000);

  it("6a. browser_login {method: chrome} signs in with the account Chrome filled, and the trace holds no insertText", async () => {
    const before = traceLines().filter((l) => l.includes('"Input.insertText"')).length;
    const r = await t("browser_login", { url: `${A}/one`, method: "chrome", site: "demo", session: "d1" });
    expect(ok(r, "browser_login chrome").data).toMatchObject({ state: "signed_in", method: "chrome", origin: A });
    // Chrome's own pick is the most recently saved account, and the answer names it only masked.
    expect(lastLogin()).toEqual({ u: SEED[1]!.user, p: SEED[1]!.password });
    for (const s of SEED) expect(r.text).not.toContain(s.password);
    expect(traceLines().filter((l) => l.includes('"Input.insertText"')).length).toBe(before);
    await t("browser_tabs", { action: "end", session: "d1" });
  }, 180_000);

  it("6b. with two saved accounts and `account`, the UI Automation pick runs, window_moved is reported, and that account signs in", async () => {
    // The user's own window is in front (a stand-in: a borderless maximized window of another process).
    const cover = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve("test/helpers/cover.ps1"), "-Seconds", "120"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: false });
    let r: Answer;
    let before: number | undefined, after: number | undefined;
    try {
      await new Promise<void>((done) => cover.stdout!.once("data", () => done()));
      await sleep(500);
      before = await currentForeground();
      expect(before, "the stand-in window is in front").toBeDefined();
      r = await t("browser_login", { url: `${A}/one`, method: "chrome", site: "demo", account: SEED[0]!.user, session: "d2" });
      await sleep(500);
      after = await currentForeground();
    } finally { cover.kill(); }
    const data = ok(r, "browser_login account").data;
    expect(after, "the window that was in front before the pick is in front again").toBe(before);
    expect(data, JSON.stringify(r.env)).toMatchObject({ state: "signed_in", method: "chrome", window_moved: true });
    expect(lastLogin()).toEqual({ u: SEED[0]!.user, p: SEED[0]!.password });
    expect(r.text).not.toContain(SEED[0]!.user);
    expect(r.env.hints.join(" ")).toMatch(/brought to the front/);
    await t("browser_tabs", { action: "end", session: "d2" });
  }, 180_000);

  it("6c. save_password: dismiss after a vault sign-in closes Chrome's save bubble; leave keeps it open", async (ctx) => {
    const target = async (): Promise<{ pid: number; windowTitle: string }> => ({ pid: chromeMain(profile)[0]!, windowTitle: "Home" });
    // A positive control first: after a plain sign-in ("leave") Chrome's bubble is there, and the helper presses Close. Chrome
    // decides by itself when to offer a save, so the control is tried up to three times; with none, the case is skipped, not passed.
    let seen = false;
    for (let i = 0; i < 3 && !seen; i++) {
      const left = await t("browser_login", { url: `${A}/login`, site: "demo", method: "vault", session: "d3" });
      expect(ok(left, "vault sign-in, leave").data).toMatchObject({ state: "signed_in", method: "vault" });
      seen = (await answerSaveBubble(await target(), "dismiss", { timeoutMs: 8_000 })).ok;
    }
    if (!seen) ctx.skip("Chrome did not offer its save bubble after a plain vault sign-in (three tries), so there is nothing to compare dismiss with");
    await sleep(800);
    const dismissed = await t("browser_login", { url: `${A}/login`, site: "demo", method: "vault", save_password: "dismiss", session: "d3" });
    expect(ok(dismissed, "vault sign-in, dismiss").data).toMatchObject({ state: "signed_in", method: "vault" });
    await sleep(800);
    const gone = await answerSaveBubble(await target(), "dismiss", { timeoutMs: 6_000 });
    expect(gone, "no bubble is left after dismiss").toMatchObject({ ok: false });
    expect(gone.why).toMatch(/no save-password bubble/);
    await t("browser_tabs", { action: "end", session: "d3" });
  }, 180_000);
  it("6d. an autofilled password is masked mid-call, from the 150 ms probe after the press and before any call ends, and in every sink", async () => {
    const seedPws = SEED.map((a) => a.password);
    // One call presses the password field (Chrome's fill shows after a real press, F2) and then keeps running for 4 s. While
    // it runs no call has ended, so only the probes scheduled after the press can have held the value.
    const D4 = { session: "d4" };
    ok(await t("browser_tabs", { action: "new", url: `${A}/one`, ...D4 }), "new");
    await sleep(1_500);   // the page is loaded and Chrome has filled it
    const long = call(x, "browser_run", { ...D4, timeout_s: 60, code: "await page.click('#p'); await page.waitForTimeout(4000); return 'done';" });
    await sleep(1_500);   // the press happened a second ago
    // Another session puts both seeded values into a plain field; the one Chrome filled (and the probe held) is masked, the other is not.
    const S = { session: "d5" };
    ok(await t("browser_tabs", { action: "new", url: `${A}/plain`, ...S }), "plain");
    ok(await t("browser_run", { ...S, args: { v: seedPws.join("|") }, code: "await page.fill('#plain', args.v); return 'filled'" }), "fill plain");
    const mid = await b({ cmd: "eval \"document.querySelector('#plain').value\"", ...S });
    const leftPlain = seedPws.filter((pw) => mid.text.includes(pw));
    expect(leftPlain, "exactly one of the two values stays plain: the one Chrome did not fill").toHaveLength(1);
    expect(JSON.stringify(mid.env.data)).toMatch(/\*/);
    answers.push(await long);
    expect(answers.at(-1)!.env.ok).toBe(true);
    // Every sink of the run: MCP lines, the audit log, the trace and the logs hold none of the seeded passwords.
    const where: Record<string, string> = { "MCP lines": x.raw.join("\n") };
    for (const dir of [paths(home).audit, paths(home).logs]) for (const f of filesUnder(dir)) where[f.file.replace(home, "<home>")] = f.text;
    const heldPw = seedPws.find((pw) => !leftPlain.includes(pw))!;
    for (const [name, text] of Object.entries(where)) for (const f of forms(heldPw)) expect(text.includes(f), `${name} holds a form of the autofilled password`).toBe(false);
    // The sessions end here, which releases what they held (6f looks at the release).
    for (const session of ["d4", "d5"]) ok(await t("browser_tabs", { action: "end", session }), `end ${session}`);
  }, 240_000);

  it("6e. a cross-origin iframe sign-in in a window that is covered by another (background) window: filled and verified", async () => {
    const cover = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve("test/helpers/cover.ps1"), "-Seconds", "120"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: false });
    try {
      await new Promise<void>((done) => cover.stdout!.once("data", () => done()));
      const S = { session: "d7" };
      ok(await t("browser_tabs", { action: "new", url: `${A}/login`, ...S }), "new");
      ok(await b({ cmd: `open ${A}/frames`, ...S }), "open frames");
      const r = ok(await t("browser_run", { ...S, code: "return await sonbal.fill(page.frameLocator('#cross').locator('#c'), '{{secret:demo.password}}');" }), "cross-origin sonbal.fill");
      expect(r.data).toMatchObject({ entered: ["demo.password"], origin: B, verified: true });
      await waitFor(() => site.typed.some((e) => e.origin === B && e.id === "c" && e.value === PASSWORD), 5_000);
    } finally { cover.kill(); }
  }, 180_000);
  it("6f. the release: an autofilled value is masked while its session lives, and plain text again in a new session after it ended", async () => {
    // SEED[0] is held by no other session here (the raw client's tab revealed the latest account, SEED[1]).
    const pw = SEED[0]!.password;
    const S = { session: "d8" };
    const r = await t("browser_login", { url: `${A}/one`, method: "chrome", site: "demo", account: SEED[0]!.user, ...S });
    expect(ok(r, "browser_login account").data).toMatchObject({ state: "signed_in" });
    ok(await b({ cmd: `open ${A}/plain`, ...S }), "plain");
    ok(await t("browser_run", { ...S, args: { v: pw }, code: "await page.fill('#plain', args.v); return 'filled'" }), "fill plain");
    const masked = await b({ cmd: "eval \"document.querySelector('#plain').value\"", ...S });
    expect(masked.text, "masked while the session lives").not.toContain(pw);
    const sinks: Record<string, string> = { "MCP lines": x.raw.join("\n") };
    for (const dir of [paths(home).audit, paths(home).logs]) for (const f of filesUnder(dir)) sinks[f.file.replace(home, "<home>")] = f.text;
    for (const [name, text] of Object.entries(sinks)) for (const f of forms(pw)) expect(text.includes(f), `${name} holds a form of the picked account's password`).toBe(false);
    ok(await t("browser_tabs", { action: "end", ...S }), "end d8");
    const S2 = { session: "d9" };
    ok(await t("browser_tabs", { action: "new", url: `${A}/plain`, ...S2 }), "plain again");
    ok(await t("browser_run", { ...S2, args: { v: pw }, code: "await page.fill('#plain', args.v); return 'filled'" }), "fill plain again");
    const shown = await b({ cmd: "eval \"document.querySelector('#plain').value\"", ...S2 });
    expect(JSON.stringify(shown.env.data), "plain text again after the session ended").toContain(pw);
  }, 240_000);
});
