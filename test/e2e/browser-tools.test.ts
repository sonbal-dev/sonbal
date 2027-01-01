// The browser tools end to end (B2): an MCP client on the real daemon (dist/shim.mjs starts dist/daemon.mjs) in a
// temporary home; branded Chrome on a temporary profile with the Sonbal extension (test/e2e/control-chrome.ts); the
// pinned engines from test/.cache/engines/ (scripts/engines-fetch.mjs), served on a loopback registry through
// ENGINE_REGISTRY_ENV and MODULE_REGISTRY_ENV, so the daemon installs them the way it does for users; and loopback pages
// (test/fixtures/browser-tools-pages.ts). Everything is skipped, with the reason, when branded Chrome or the engine cache
// is absent; the real-editor case also needs test/.cache/editors/ (scripts/editors-fetch.mjs). The cases that put a
// window of their own on the desktop (the covered variant, the dedicated window) run only with
// SONBAL_E2E_DESKTOP=1 on Windows.
//
// The user's own Chrome, its profile and its tabs are never touched: this Chrome runs on its own temporary profile, with
// its own temporary Downloads folder, is started here, and is closed in afterAll.
import { snapshotRefs } from "./snapshot-refs.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import engines from "../../src/web/control/engines.json" with { type: "json" };
import { ENGINE_REGISTRY_ENV, enginePlatform } from "../../src/web/control/engines/fetch.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { DEEP_TEXT, TEXT } from "../fixtures/control-pages.js";
import { EDITOR_FILES, PAGE, startToolPages, type ToolPages } from "../fixtures/browser-tools-pages.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { loadExtension, startControlChrome, type ControlChrome } from "./control-chrome.js";
import { alive, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";

const chrome = findBrowser();
const CACHE = resolve("test/.cache/engines");
const EDITORS = resolve("test/.cache/editors");
const NO_EDITORS = Object.values(EDITOR_FILES).every((f) => existsSync(join(EDITORS, f))) ? "" : "test/.cache/editors/ lacks the editor builds (run node scripts/editors-fetch.mjs)";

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
const NO_DESKTOP = DESKTOP ? "" : `it puts a window on the desktop: set ${BRAND.envPrefix}_E2E_DESKTOP=1 on Windows`;

/** A fake value registered in the vault (echo's token) and shown by /secret. */
const VAULT_VALUE = `vaultE2E${randomBytes(6).toString("hex")}Q7`;

/** Serves test/.cache/engines/ by file name: the daemon asks for the pinned addresses' paths here. */
async function startRegistry(): Promise<{ base: string; asked: string[]; close(): Promise<void> }> {
  const asked: string[] = [];
  const s: Server = createServer((q, r) => {
    const name = basename(new URL(q.url ?? "/", "http://x").pathname);
    asked.push(name);
    const file = join(CACHE, name);
    if (!existsSync(file)) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { "content-type": "application/octet-stream" });
    r.end(readFileSync(file));
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return {
    base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, asked,
    close: () => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); }),
  };
}

interface Answer { env: any; images: { mimeType: string; data: string }[]; ms: number; text: string }

/** One tools/call: the envelope, the image blocks after it, how long it took, and the raw text of every block. */
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const t = Date.now();
  const r = await c.request("tools/call", { name, arguments: args });
  const ms = Date.now() - t;
  if (r.error) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  const content = r.result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
  return {
    env: JSON.parse(content[0]!.text!), ms, text: content.filter((b) => b.type === "text").map((b) => b.text).join("\n"),
    images: content.filter((b) => b.type === "image").map((b) => ({ mimeType: b.mimeType!, data: b.data! })),
  };
}
const ok = (a: Answer, what: string): any => { expect(a.env.ok, `${what}: ${JSON.stringify(a.env).slice(0, 2000)}`).toBe(true); return a.env; };

/** A PNG's size from its IHDR chunk. */
function pngSize(base64: string): { width: number; height: number } {
  const b = Buffer.from(base64, "base64");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** Cases both backends run: an address without a scheme (I4), a navigation that is a file, and a PDF (9a/9b). */
async function sharedCases(x: Client, A: string, session: string): Promise<void> {
  const S = { session };
  const bad = await call(x, "browser_tabs", { action: "new", url: "example.com", ...S });
  expect(bad.env, JSON.stringify(bad.env)).toMatchObject({ ok: false, cause: "bad_request" });
  expect(bad.env.next_steps.join(" ")).toMatch(/Check the address/);
  expect(bad.env.next_steps.join(" ")).toMatch(/stays open/);
  expect(bad.env.retry).toBeUndefined();
  // A navigation that turns out to be a file: Chrome stops it (ERR_ABORTED) and the tab's Page.downloadWillBegin ties
  // the download to it; the answer is the file.
  const file = await call(x, "browser", { cmd: `open ${A}/files/${PAGE.attachmentName}`, ...S });
  const out = ok(file, "file navigation").data.output;
  // Numbered on a clash with a file an earlier case saved (report-1.txt), never replacing it.
  expect(out.download, JSON.stringify(file.env)).toMatchObject({ name: expect.stringMatching(/^report(-\d+)?\.txt$/), size: Buffer.byteLength(PAGE.attachment) });
  expect(readFileSync(out.download.path, "utf8")).toBe(PAGE.attachment);
  // A PDF address is not opened: the main frame's request is stopped (its frameId is the tab's targetId).
  ok(await call(x, "browser", { cmd: `open ${A}/blank?before-pdf`, ...S }), "blank");
  const pdf = await call(x, "browser", { cmd: `open ${A}/doc.pdf`, ...S });
  expect(ok(pdf, "pdf").data.output).toMatchObject({ pdf: true });
  expect(pdf.env.hints.join(" ")).toMatch(/fetchFile|read_url/);
  expect(JSON.stringify(ok(await call(x, "browser", { cmd: "get url", ...S }), "url").data.output)).toContain(`${A}/blank?before-pdf`);
}

// =====================================================================================================================

describe.skipIf(SKIP !== "")(`the browser tools on a temporary Chrome profile through the extension${SKIP ? `: skipped, ${SKIP}` : ""}`, () => {
  let pages: ToolPages;
  let registry: Awaited<ReturnType<typeof startRegistry>>;
  let home = "";
  let x: Client;
  let c: ControlChrome;
  let env: NodeJS.ProcessEnv = {};
  let base = "";
  let adminPort = 0;
  let downloads = "";
  let A = "", B = "", C = "";

  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  async function setConfig(extra: string): Promise<void> {
    writeFileSync(paths(home).config, `${base}${extra}`);
    await sleep(1_200);   // the daemon reloads config.yaml 200 ms after it changes
  }
  const b = (args: Record<string, unknown>): Promise<Answer> => call(x, "browser", args);
  const tabs = (args: Record<string, unknown>): Promise<Answer> => call(x, "browser_tabs", args);
  async function eventsOf(session: string): Promise<any[]> { return ok(await tabs({ action: "events", session }), "events").data.events; }

  beforeAll(async () => {
    pages = await startToolPages({ editorsDir: EDITORS });
    ({ A, B, C } = pages);
    pages.secret = VAULT_VALUE;
    registry = await startRegistry();
    adminPort = await freePort();
    base = `admin:\n  port: ${adminPort}\nweb:\n  browser:\n    launch: false\n    use: extension\ncalls:\n  budget:\n    default: { wait_s: 35, answer_s: 40 }\n`;
    home = freshHome({ config: base });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = {
      LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [UIA_IDLE_OVERRIDE_ENV]: "0",
      [ENGINE_REGISTRY_ENV]: registry.base, [MODULE_REGISTRY_ENV]: `${registry.base}#${PLAYWRIGHT_CORE.integrity}`,
    };
    x = client("BT", home, undefined, env);
    await x.init();
    ok(await call(x, "secret_set", { connector: "echo", field: "token", value: VAULT_VALUE }), "secret_set");
    downloads = tmpDir(`${BRAND.cli}-e2e-downloads-`);
    c = startControlChrome({
      exe: chrome!.path, profile: tmpDir(`${BRAND.cli}-e2e-chrome-tools-`), firstUrl: `${A}/blank?user`, args: ["--lang=en-US"],
      preferences: { download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } },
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
    } catch { /* not started */ }
    await pages?.close();
    await registry?.close();
  }, 60_000);

  // ---- the cases ----------------------------------------------------------------------------------------------

  it("browser open, snapshot -i, fill @e (Korean text), click @e, get value on the form: the value lands; the answer has browser and events, and no secret", async () => {
    const S = { session: "form" };
    const opened = ok(await b({ cmd: `open ${A}/tform`, ...S }), "open");
    expect(opened.browser).toMatch(/your browser/);
    const snap = ok(await b({ cmd: "snapshot -i", ...S }), "snapshot");
    const refs = snapshotRefs(snap);
    const ref = (name: string): string => `@${Object.entries(refs).find(([, r]) => r.name === name)![0]}`;
    const korean = "홍길동 \"따옴표\" 테스트";
    ok(await b({ cmd: `fill ${ref("Name")} "${korean.replace(/"/g, '\\"')}"`, ...S }), "fill");
    ok(await b({ cmd: `click ${ref("Send")}`, ...S }), "click");
    const got = await b({ cmd: `get value ${ref("Name")}`, ...S });
    const answers: Answer[] = [got];
    expect(ok(got, "get value").data.output).toMatchObject({ value: korean });
    const status = ok(await b({ cmd: "get text #status", ...S }), "status").data.output;
    expect(JSON.stringify(status)).toContain(`sent:${korean.length}/0`);
    // What happened in the browser during a call comes with its answer (condensed, named by key: dialog, new_window, ...).
    const alerted = await b({ cmd: "eval \"alert('Saved'); 'after'\"", ...S });
    answers.push(alerted);
    const again = ok(alerted, "alert");
    expect(again.browser_events?.some((e: any) => e.dialog === "alert" && e.message === "Saved" && /automatically/.test(e.answered)), JSON.stringify(again)).toBe(true);
    for (const a of answers) {
      expect(a.text).not.toContain(VAULT_VALUE);
      expect(a.text).not.toMatch(/\/cdp\/[A-Za-z0-9_-]{16,}/);   // no gate address with its secret
    }
  }, 120_000);

  it("then goes on by the words on the page, in one call, and answers with the page it ends on", async () => {
    const S = { session: "way" };
    const go = (then: string[]): Promise<Answer> => call(x, "browser_tabs", { action: "new", url: `${A}/way`, then, ...S });
    // A link that is drawn late is waited for.
    const one = ok(await go(["Visit us", "Hours and fees"]), "two presses").data;
    expect(one, JSON.stringify(one)).toMatchObject({ status: 200, pressed: ["Visit us", "Hours and fees"], url: `${A}/way-hours`, page: expect.stringContaining("closed on Mondays") });
    // One in a closed menu is reached by its address.
    expect(ok(await go(["Opening hours"]), "closed menu").data.page).toContain("nine to five");
    expect(ok(await go(["Aside map"]), "drawn beside the page").data.page).toContain("three halls");
    expect(ok(await go(["type: sun dial"]), "search").data.page).toContain("looked for sun dial");
    // A search box behind a button is opened first.
    expect(ok(await call(x, "browser_tabs", { action: "new", url: `${A}/way-narrow`, then: ["type: dial"], ...S }), "narrow").data.page).toContain("looked for dial");
    // One that opens a tab of its own: the way goes on there, and that tab is current.
    const map = ok(await go(["Visit us", "Map"]), "new tab");
    expect(map.data.page).toContain("three halls");
    expect(map.hints.join()).toMatch(/opened tab \d+, now current/);
    expect(JSON.stringify(ok(await b({ cmd: "get url", ...S }), "url").data)).toContain("/way-map");
    // A name that is not there: nothing more is done, and the page and its names are in the answer.
    const no = (await go(["Visit us", "Tickets"])).env;
    expect(no, JSON.stringify(no)).toMatchObject({ ok: false, stopped_at: 1, error: expect.stringMatching(/Done: "Visit us"\. Stopped before "Tickets".*Hours and fees/) });
    expect(no.results[0].page).toContain("How to reach");
    // Not the six seconds a find of its own waits on a page just opened.
    expect(no.elapsed_ms ?? 0).toBeLessThan(6_000);
    const hid = (await b({ cmds: [`open ${A}/way`, 'find text "Opening hours" click'], ...S })).env;
    expect(JSON.stringify(hid.next_steps)).toContain(`open \\"${A}/way-hours`);
    // On the open tab, after commands; a press that changes nothing ends the way.
    ok(await b({ cmd: `open ${A}/way`, ...S }), "open");
    const dead = (await b({ then: ["Nothing happens", "Visit us"], ...S })).env;
    expect(dead.error, JSON.stringify(dead)).toMatch(/changed nothing/);
    expect(ok(await b({ cmd: "get title", then: ["Visit us"], ...S }), "commands first").data).toMatchObject({ commands: { cmd: "get title" }, pressed: ["Visit us"] });
    ok(await call(x, "browser_tabs", { action: "end", ...S }), "end");
  }, 120_000);

  it("a press that ends a call says what it brought: nothing, a dialog, words that flashed by, a state, a new tab; an older number still works", async () => {
    const S = { session: "after" };
    ok(await b({ cmd: `open ${A}/after`, ...S }), "open");
    const press = async (id: string): Promise<{ after: any; hints: string[]; ms: number }> => { const r = await b({ cmd: `click "#${id}"`, ...S }), e = ok(r, id); return { after: e.data.output.after, hints: e.hints ?? [], ms: r.ms }; };
    const dead = await press("dead");
    expect(dead.after).toEqual({ nothing_seen: true });
    expect(dead.hints.join()).toMatch(/before you press again/);
    // No event comes to the page where a box is already as asked, as under a window of the browser itself.
    ok(await b({ cmds: ["eval \"document.body.insertAdjacentHTML('beforeend', '<input type=checkbox id=done checked>')\""], ...S }), "a checked box");
    const lost = ok(await b({ cmd: "check \"#done\"", ...S }), "check");
    expect(lost.data.output.after, JSON.stringify(lost)).toEqual({ nothing_seen: true, not_reached: true }); expect(lost.hints.join()).toMatch(/never came to the page/);
    expect((await press("ask")).after).toEqual({ dialog: ["Delete 3 photos? / Delete all / Keep"] });
    expect((await press("keep")).after).toMatchObject({ gone: expect.arrayContaining(["Delete 3 photos?"]) });
    expect((await press("fail")).after).toEqual({ flashed: ["Could not save"] });
    expect((await press("late")).after).toMatchObject({ appeared: ["Loaded 12 rows"] });
    expect((await press("box")).after).toMatchObject({ state: { checked: true } });
    expect((await press("heart")).after).toEqual({ looks_changed: true });
    expect((await press("twin")).after).toEqual({ appeared: ["Saved"] });
    expect((await press("drawn")).after).toEqual({ cannot_see: "canvas" });
    expect((await press("tab")).after).toMatchObject({ new_tab: { tab: expect.any(Number) } });
    // Only the press that ends the call is told of; one that leads to another page says where.
    const two = ok(await b({ cmds: ["click '#dead'", "get text '#n'"], ...S }), "two").data.results;
    expect(two[0].output.after).toBeUndefined();
    // A list read again gives new numbers: the older one still means its button.
    const refs = async (): Promise<Record<string, string>> => Object.fromEntries(Object.entries(snapshotRefs(ok(await b({ cmd: "snapshot -i", ...S }), "snapshot"))).map(([k, r]) => [r.name, k]));
    const first = await refs();
    ok(await b({ cmd: `click @${first["Add one"]}`, ...S }), "redraw");
    const second = await refs();
    expect(second["Add one"]).not.toBe(first["Add one"]);
    const old = ok(await b({ cmd: `click @${first["Add one"]}`, ...S }), "older number");
    expect(old.hints.join()).toContain(`is @${second["Add one"]} in the last one`);
    expect(old.data.output.after).toMatchObject({ appeared: ["3 in the cart"], gone: ["2 in the cart"] });
    const away = ok(await b({ cmd: "click '#away'", ...S }), "away").data.output;
    expect(away.now_at).toContain("/way");
    expect(away.after).toBeUndefined();
    ok(await call(x, "browser_tabs", { action: "end", ...S }), "end");
  }, 120_000);

  it("what changes by itself is no answer to a press; presses in a row each say what they brought; a click by position says what it hit", async () => {
    const S = { session: "busy" };
    ok(await b({ cmd: `open ${A}/busy`, ...S }), "open");
    const press = async (id: string): Promise<{ after: any; hints: string }> => { await sleep(3_600); const e = ok(await b({ cmd: `click "#${id}"`, ...S }), id); return { after: e.data.output.after, hints: (e.hints ?? []).join() }; };
    const dead = await press("dead");
    expect(dead.after, JSON.stringify(dead)).toEqual({ nothing_seen: true, left_out: expect.stringMatching(/^\d+ places? that keeps? changing by/) });
    expect(dead.hints).toMatch(/keeps changing by itself/);
    // Still there, or gone by the time of the answer.
    const failed = (await press("fail")).after;
    expect([...(failed.appeared ?? []), ...(failed.flashed ?? [])], JSON.stringify(failed)).toEqual(["You may not delete this"]);
    expect((await press("add")).after).toEqual({ appeared: ["Added"], left_out: expect.any(String) });
    // Its answer is one more line of the chat: not told, and said to be left out.
    expect((await press("talk")).after).toMatchObject({ nothing_seen: true, left_out: expect.any(String) });
    ok(await b({ cmd: `open ${A}/after`, ...S }), "calm page");
    const row = ok(await b({ cmds: ["click '#fail'", "wait 300", "click '#twin'", "click '#dead'"], ...S }), "in a row").data.results;
    expect(row.map((r: any) => r.output.after), JSON.stringify(row)).toEqual([{ flashed: ["Could not save"] }, undefined, { appeared: ["Saved"] }, { nothing_seen: true }]);
    const read = ok(await b({ cmds: ["click '#fail'", "wait 300", "get text '#n'"], ...S }), "then read").data.results;
    expect(read[0].output.after).toEqual({ flashed: ["Could not save"] });
    const spot = async (id: string): Promise<{ x: number; y: number }> => JSON.parse(ok(await b({ cmd: `eval "(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 }); })()"`, ...S }), id).data.output.result);
    const at = await spot("fail"), dl = await spot("dead");
    const hit = ok(await call(x, "browser_input", { mouse: { ...at, action: "click", expect: "Upload" }, ...S }), "by position").data;
    expect(hit, JSON.stringify(hit)).toMatchObject({ sent: "mouse", hit: 'button "Upload"', after: { flashed: ["Could not save"] } });
    const other = (await call(x, "browser_input", { mouse: { ...dl, action: "click", expect: "Upload" }, ...S })).env;
    expect(other, JSON.stringify(other)).toMatchObject({ ok: false, error: expect.stringMatching(/is button "Save", not "Upload"; nothing was clicked/) });
    expect(other.next_steps.join()).toMatch(/"Upload" is at CSS px \d+, \d+/);
    const drawn = ok(await call(x, "browser_input", { mouse: { ...(await spot("drawn")), action: "click", expect: "Play" }, ...S }), "a picture");
    expect(drawn.data).toMatchObject({ hit: "canvas" });
    expect(drawn.data.after).toBeUndefined();
    expect(drawn.hints.join()).toMatch(/no name to read/);
    ok(await call(x, "browser_tabs", { action: "end", ...S }), "end");
  }, 120_000);

  it("find acts on the element meant: the same words before more words, shown before hidden, a control before a sentence; type sends keys", async () => {
    const S = { session: "find" };
    ok(await b({ cmd: `open ${A}/find`, ...S }), "open");
    const hit = async (cmd: string): Promise<{ id: string; found?: string }> => {
      const a = ok(await b({ cmd, ...S }), cmd);
      return { id: ok(await b({ cmd: "get text #out", ...S }), "out").data.output.text, found: a.data.output.found };
    };
    expect(await hit('find text "Submit" click')).toEqual({ id: "b3", found: 'button "Submit"' });
    expect(await hit('find text "Save" click')).toEqual({ id: "b1", found: 'button "Save"' });
    expect(await hit('find text "Menu" click')).toEqual({ id: "b5", found: 'link "Menu"' });
    expect(await hit('find text "next" click')).toEqual({ id: "b6", found: 'button "Next"' });
    expect(await hit('find role button click --name "Save"')).toEqual({ id: "b1", found: 'button "Save"' });
    expect(await hit('find role button click --name "submit"')).toEqual({ id: "b3", found: 'button "Submit"' });
    const part = ok(await b({ cmd: 'find role button click --name "Sub"', ...S }), "part");
    expect(part.hints.join()).toContain('Others: "Submit"');
    ok(await b({ cmds: ['type #plain "한a"', 'find label "State" fill "ca"', 'fill #plain "zz"'], ...S }), "typing");
    expect(ok(await b({ cmd: "get text #keys", ...S }), "keys").data.output.text).toBe("한aca");
    expect(ok(await b({ cmd: "get value #state", ...S }), "state").data.output.value).toBe("ca");
    // A hidden twin of a field, a shadow tree, and a frame.
    const more = ok(await b({ cmds: ['find placeholder "Search" fill "tea"', "get value #q", 'find text "Shadow go" click', 'find role button click --name "Pay"'], ...S }), "more").data.results;
    expect(more[0].output).toEqual({ filled: "#q", found: 'field "Search"' });
    expect(more[1].output.value).toBe("tea");
    expect(more[2].output.found).toBe('button "Shadow go"');
    expect(more[3].output.in_frame).toBe("#fr");
    expect(ok(await b({ cmd: "eval \"[...fr.contentDocument.querySelectorAll('button')].map((x) => x.textContent).join() + document.querySelector('shadow-box').shadowRoot.textContent\"", ...S }), "frame").data.output.result).toBe("Pay later,2went");
    const none = await b({ cmd: 'find placeholder "Suche" fill "x"', ...S });
    expect(none.env.next_steps[0]).toContain('placeholder "Search"');
    // A number is a whole one, and nothing is clicked when there is none.
    expect((await hit('find text "2" click')).id).toBe("n2");
    expect((await hit('find role link click --name "2"')).id).toBe("n2");
    expect((await b({ cmd: 'find role link click --name "5"', ...S })).env.ok).toBe(false);
    expect((await b({ cmd: 'find text "5" click', ...S })).env.ok).toBe(false);
    // An icon button whose words are off the page.
    expect(await hit('find text "Get the file" click')).toEqual({ id: "ic", found: 'link "Get the file"' });
    // An item of a closed menu or panel: what opens it is named, and that works.
    const item = await b({ cmd: 'find role link click --name "Laptops"', ...S });
    expect(item.env.next_steps[0]).toBe('"Laptops" is on the page but not shown now: hover "#mt" first ("Products", which seems to open it), then find it again in the same cmds.');
    ok(await b({ cmds: ["hover #mt", 'find role link click --name "Laptops"'], ...S }), "menu");
    const panel = await b({ cmd: 'find text "Wool only" click', ...S });
    expect(panel.env.next_steps[0]).toContain('click "#ex" first ("More filters"');
  }, 120_000);

  it("a click waits for a folding panel to stop; a fill says what the field made of it; a missing option names the others", async () => {
    const S = { session: "find" };
    const r = ok(await b({ cmds: [`open ${A}/moves`, "click #tog", "click #below", "click #tog", "click #below", "get text #out", "fill #max 123456", "fill #date 2026-12-25", "fill #max 12"], ...S }), "moves").data.results;
    expect(r[5].output.text.trim()).toBe("tog below tog below");
    expect(r[6].output).toEqual({ filled: "#max", value_now: "1234" });
    expect(r[7].output).toEqual({ filled: "#date" });
    expect(r[8].output).toEqual({ filled: "#max" });
    const miss = await b({ cmd: "select #pick Kiwi", ...S });
    expect(miss.env.next_steps).toEqual(['Its options: "Apple & pear", "Fig".']);
    expect(ok(await b({ cmds: ["drag #src #dst", "get text #dst"], ...S }), "drag").data.results[1].output.text).toBe("Dropped");
    expect((await b({ cmd: "click #off", ...S })).env.next_steps[0]).toContain("wait --fn \"!document.querySelector('#off').disabled\"");
  }, 120_000);

  it("cmds with a failing second command stop there and say stopped_at 1", async () => {
    const a = await b({ cmds: ["get title", "click #nothing-here", "get title"], timeout_ms: 3_000, session: "form" });
    expect(a.env.ok, JSON.stringify(a.env)).toBe(false);
    expect(a.env).toMatchObject({ ran: 1, stopped_at: 1 });
    expect(a.env.results).toHaveLength(2);
    expect(a.env.results[0]).toMatchObject({ i: 0, ok: true });
    expect(a.env.results[1]).toMatchObject({ i: 1, ok: false });
    expect(a.env.error).toMatch(/command 2 of 3 .*the last one was not run/);
  }, 60_000);

  /** Polls the session's condensed events until the dialog with `message` was answered: ms since `t0`, and the entry. */
  async function answered(session: string, message: string, t0: number): Promise<{ ms: number; entry: any }> {
    for (;;) {
      const entry = (await eventsOf(session)).find((e) => e.message === message && e.answered !== undefined);
      if (entry) return { ms: Date.now() - t0, entry };
      if (Date.now() - t0 > 15_000) throw new Error(`no answered dialog "${message}" in ${JSON.stringify(await eventsOf(session))}`);
      await sleep(100);
    }
  }

  async function spike3(session: string): Promise<{ longest: number; answeredMs: number[] }> {
    const S = { session };
    const calls: Answer[] = [];
    const run = async (args: Record<string, unknown>): Promise<any> => { const a = await b({ ...args, ...S }); calls.push(a); return ok(a, String(args.cmd)); };
    const answeredMs: number[] = [];
    // s1: the button posts to a cross-site iframe, which raises alert(): nobody answers it, so the gate does.
    await run({ cmd: `open ${A}/s1` });
    let t0 = Date.now();
    await run({ cmd: "click #pay" });
    answeredMs.push((await answered(session, TEXT.iframeAlert, t0)).ms);
    await waitFor(async () => JSON.stringify((await b({ cmd: "get text #status", ...S })).env.data?.output).includes("done:alert"), 10_000);
    // s2l: the pop-up raises alert() as soon as it loads: it joins the session and its alert is answered.
    await run({ cmd: `open ${A}/s2l` });
    t0 = Date.now();
    await run({ cmd: "click #open" });
    answeredMs.push((await answered(session, TEXT.popupAlert, t0).catch(async (e: Error) => {
      throw new Error(`${e.message}; tabs ${JSON.stringify(ok(await tabs({ action: "list", all: true, ...S }), "list").data.tabs)}`);
    })).ms);
    // s3: the pop-up (same site) opens a second one without a gesture; work_sites lets the session's site do that.
    await run({ cmd: `open ${A}/s3` });
    await run({ cmd: "click #isp" });
    let list: any[] = [];
    await waitFor(async () => {
      list = ok(await tabs({ action: "list", ...S }), "list").data.tabs;
      return [`${C}/card`, `${A}/isp`, `${B}/isp-app`].every((u) => list.some((t: any) => String(t.url).startsWith(u) && t.popup === true));
    }, 15_000).catch(() => { throw new Error(`pop-ups not adopted: ${JSON.stringify(list)}`); });
    return { longest: Math.max(...calls.map((a) => a.ms)), answeredMs };
  }

  it("spike 3's s1, s2l and s3 through browser: the gate answers the dialogs without keeping the call waiting, the pop-ups are adopted, and no call goes over 4 s", async () => {
    const r = await spike3("spike3");
    for (const ms of r.answeredMs) {
      expect(ms).toBeLessThan(4_500);   // at once during a call, 3 s after it, plus the pop-up's load and the event poll
    }
    expect(r.longest).toBeLessThan(4_000);
  }, 120_000);

  it.skipIf(!DESKTOP)(`spike 3 with the session's window covered by a maximized window of another process${NO_DESKTOP ? ` (skipped: ${NO_DESKTOP})` : ""}`, async () => {
    const cover = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolve("test/helpers/cover.ps1"), "-Seconds", "120"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: false });
    try {
      await new Promise<void>((ok2) => cover.stdout!.once("data", () => ok2()));
      const r = await spike3("covered");
      for (const ms of r.answeredMs) expect(ms).toBeLessThan(4_500);
      expect(r.longest).toBeLessThan(4_000);
    } finally { cover.kill(); }
  }, 120_000);

  it("a page that put its own Map in the place of the browser's: lists, objects and finds by role come back whole, and the page keeps its Map", async () => {
    const S = { session: "old-map" };
    ok(await tabs({ action: "new", url: `${A}/old-map`, ...S }), "new");
    const run = ok(await call(x, "browser_run", { ...S, code: `
      const list = await page.evaluate(() => [1, { a: ["b"] }]);
      const texts = await page.getByRole("link").allInnerTexts();
      const n = await page.$$eval("a", (l) => l.map((e) => e.getAttribute("href")));
      await page.getByRole("link", { name: "Two" }).click();
      return { list, texts, n, status: await page.locator("#status").innerText(), own: await page.evaluate(() => typeof Map.prototype.put) };` }), "browser_run");
    expect(run.data).toEqual({ list: [1, { a: ["b"] }], texts: ["One", "Two"], n: ["#1", "#2"], status: "pressed two", own: "function" });
    const told = ok(await b({ ...S, cmds: ["get text #status", "find text \"One\" click", "get text h1"] }), "browser");
    expect(JSON.stringify(told.data)).toContain("Old Map");
  }, 60_000);

  it("a two-level cross-origin iframe input: browser sees and fills it by ref (agent-browser 0.45.1), and browser_run fills it too (both engines on one tab)", async () => {
    const S = { session: "frames" };
    ok(await tabs({ action: "new", url: `${A}/xframe`, ...S }), "new");
    const snap = ok(await b({ cmd: "snapshot -i", ...S }), "snapshot");
    const ref = Object.entries(snapshotRefs(snap)).find(([, r]) => r.name === "Card number")?.[0];
    expect(ref, "the nested card field is in the snapshot").toBeDefined();
    const pay = Object.entries(snapshotRefs(snap)).find(([, r]) => r.name === "Pay")?.[0];
    ok(await b({ cmds: [`fill @${ref} "4111 2222"`, `click @${pay}`], ...S }), "fill by ref");
    ok(await b({ cmd: "wait --fn \"document.getElementById('status').textContent.startsWith('card:')\"", ...S }), "wait");
    expect(JSON.stringify(ok(await b({ cmd: "get text #status", ...S }), "get text").data.output)).toContain("card:4111 2222");
    ok(await b({ cmd: "reload", ...S }), "reload");
    const run = await call(x, "browser_run", {
      ...S, args: { card: "4111 1111" },
      code: "const card = page.frameLocator('#pg').frameLocator('#card'); await card.locator('#cardno').fill(args.card); await card.locator('#ok').click(); return 'paid';",
    });
    expect(ok(run, "browser_run").data).toBe("paid");
    ok(await b({ cmd: "wait --fn \"document.getElementById('status').textContent.startsWith('card:')\"", ...S }), "wait");
    expect(JSON.stringify(ok(await b({ cmd: "get text #status", ...S }), "get text").data.output)).toContain("card:4111 1111");
  }, 120_000);

  it.skipIf(NO_EDITORS !== "")(`setEditorText into real Monaco, CodeMirror 6 and CodeMirror 5, with brackets and quotes: verified${NO_EDITORS ? ` (skipped: ${NO_EDITORS})` : ""}`, async () => {
    const S = { session: "editors" };
    const text = "function f(a) {\n  return [a, \"x\", 'y', `z`, {k: (1)}];\n}\n";
    for (const [path, editor, read] of [["/monaco", "monaco", "window.ed.getValue()"], ["/cm6", "codemirror6", "window.view.state.doc.toString()"], ["/cm5", "codemirror5", "window.cm.getValue()"]] as const) {
      ok(await tabs({ action: "new", url: `${A}${path}`, ...S }), path);
      const r = ok(await call(x, "browser_run", {
        ...S, args: { text, read },
        code: "await page.waitForFunction(() => document.title.endsWith('ready')); const r = await sonbal.setEditorText(args.text); return { ...r, back: await page.evaluate(args.read) };",
      }), path).data;
      expect(r, path).toMatchObject({ editor, verified: true, back: text });
    }
  }, 120_000);

  it("download through browser download @e, then upload of the same file with upload @e <its workspace path>: both work; nothing is left in the temp Downloads folder's Sonbal/", async () => {
    const S = { session: "files" };
    ok(await b({ cmd: `open ${A}/attach`, ...S }), "open");
    const snap = ok(await b({ cmd: "snapshot -i", ...S }), "snapshot");
    const link = Object.entries(snapshotRefs(snap)).find(([, r]) => r.name === "Download the report")![0];
    const dl = ok(await b({ cmd: `download @${link}`, ...S }), "download").data.output.downloaded;
    expect(dl).toMatchObject({ name: PAGE.attachmentName, size: Buffer.byteLength(PAGE.attachment) });
    const saved = dl.path as string;
    expect(readFileSync(saved, "utf8")).toBe(PAGE.attachment);
    expect(resolve(saved).startsWith(resolve(paths(home).workspace))).toBe(true);
    ok(await b({ cmd: `open ${A}/upload`, ...S }), "open upload");
    const up = ok(await b({ cmd: "snapshot -i", ...S }), "snapshot upload");
    const input = Object.entries(snapshotRefs(up)).find(([, r]) => r.name === "File")?.[0];
    ok(await b({ cmd: `upload ${input ? `@${input}` : "#file"} "${saved}"`, ...S }), "upload");
    ok(await b({ cmd: "wait --fn \"document.getElementById('status').textContent.startsWith('files:')\"", ...S }), "wait");
    expect(JSON.stringify(ok(await b({ cmd: "get text #status", ...S }), "status").data.output)).toContain(`files:${PAGE.attachmentName}:${PAGE.attachment.length}`);
    const left = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => statSync(join(dir, f)).isFile()) : []);
    expect(left(join(downloads, BRAND.product))).toEqual([]);
  }, 120_000);

  it("an upload of a file under the temp Sonbal home's vault is refused", async () => {
    const S = { session: "files" };
    const vault = paths(home).vault;
    const file = readdirSync(vault, { recursive: true }).map((f) => join(vault, String(f))).find((f) => statSync(f).isFile());
    expect(file, "the vault holds a file after secret_set").toBeDefined();
    ok(await b({ cmd: `open ${A}/upload`, ...S }), "open upload");
    const a = await b({ cmd: `upload #file "${file}"`, ...S });
    expect(a.env, JSON.stringify(a.env)).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(JSON.stringify(ok(await b({ cmd: "get text #status", ...S }), "status").data.output)).toContain("idle");
  }, 60_000);

  it("extension backend with file-URL access on: a session tab sent to a file: page under the temp Sonbal home is blanked with local_file_blocked; its workspace folder and another file: page open", async () => {
    const S = { session: "local" };
    const inside = join(home, "inside.html");
    const shown = join(paths(home).workspace, "shown.html");
    writeFileSync(shown, "<!doctype html><title>In the workspace</title><p>made here</p>");
    writeFileSync(inside, "<!doctype html><title>Inside the home</title><p>home file</p>");
    const outsideDir = tmpDir(`${BRAND.cli}-e2e-outside-`);
    const outside = join(outsideDir, "outside.html");
    writeFileSync(outside, `<!doctype html><title>Outside the home</title><p>other file</p><a id="in" href="${pathToFileURL(inside).href}">in</a>`);
    ok(await tabs({ action: "new", url: `${A}/blank`, ...S }), "new");
    const blocked = await b({ cmd: `open ${pathToFileURL(inside).href}`, ...S });
    expect(blocked.env, JSON.stringify(blocked.env)).toMatchObject({ ok: false, cause: "local_file_blocked" });
    // The open is refused before the tab goes there.
    expect(JSON.stringify(ok(await b({ cmd: "get url", ...S }), "url").data.output)).toContain(`${A}/blank`);
    expect(JSON.stringify(blocked.env)).not.toContain("home file");
    ok(await b({ cmd: `open ${pathToFileURL(shown).href}`, ...S }), "open workspace");
    expect(JSON.stringify(ok(await b({ cmd: "get title", ...S }), "title").data.output)).toContain("In the workspace");
    ok(await b({ cmd: `open ${pathToFileURL(outside).href}`, ...S }), "open outside");
    expect(JSON.stringify(ok(await b({ cmd: "get title", ...S }), "title").data.output)).toContain("Outside the home");
    // A link from that page into the home: the tab lands there and is blanked, with local_file_blocked.
    await b({ cmd: "click #in", ...S });
    await waitFor(async () => (await eventsOf("local")).some((e) => "local_file_blocked" in e), 10_000)
      .catch(async () => { throw new Error(`events ${JSON.stringify(await eventsOf("local"))}`); });
    // The tab was sent to about:blank and takes no command but a way out (another address): nothing of the file comes back.
    const t = await b({ cmd: "get text body", ...S });
    expect(t.env.ok).toBe(false);
    expect(t.env.error).toMatch(/may not read .*sent to about:blank/);
    expect(t.text).not.toContain("home file");
    // Sonbal's own open is refused on it too (no page commands on a blocked tab); closing it is the way out.
    expect((await b({ cmd: `open ${A}/blank?out`, ...S })).env).toMatchObject({ ok: false, cause: "local_file_blocked" });
    const tab = ok(await tabs({ action: "list", ...S }), "list").data.tabs.find((x: any) => x.current).tab;
    ok(await tabs({ action: "close", tab, ...S }), "close");
  }, 60_000);

  it("browser_shot of a tab in under 1 s; full_page of a page taller than 2000 px is the viewport, with the note", async () => {
    const S = { session: "shots" };
    ok(await tabs({ action: "new", url: `${A}/tall`, ...S }), "new");
    const shot = await call(x, "browser_shot", S);
    ok(shot, "shot");
    expect(shot.images).toHaveLength(1);
    expect(shot.ms).toBeLessThan(1_000);
    const full = await call(x, "browser_shot", { ...S, full_page: true });
    const env2 = ok(full, "full");
    expect(full.images).toHaveLength(1);
    expect(env2.data.height).toBeLessThan(PAGE.tallPx);
    expect(env2.hints.join(" ")).toMatch(/only the visible part was captured/);
  }, 60_000);

  it("agent-browser snapshot -i and get text body on the 120-deep page answer without a stall (R4 kept)", async () => {
    const S = { session: "deep" };
    ok(await tabs({ action: "new", url: `${A}/deep`, ...S }), "new");
    const snap = await b({ cmd: "snapshot -i", ...S });
    ok(snap, "snapshot");
    const text = await b({ cmd: "get text body", ...S });
    expect(JSON.stringify(ok(text, "text").data)).toContain(DEEP_TEXT);
    expect(Math.max(snap.ms, text.ms)).toBeLessThan(10_000);
  }, 60_000);

  it("browser_read of the iframe page matches read_url's Markdown", async () => {
    const S = { session: "read" };
    ok(await tabs({ action: "new", url: `${A}/read`, ...S }), "new");
    const tab = ok(await call(x, "browser_read", S), "browser_read");
    const url = ok(await call(x, "read_url", { url: `${A}/read` }), "read_url");
    expect(tab.data).toContain(PAGE.readHeading);
    expect(tab.data).toContain(PAGE.iframeText);
    expect(tab.data).toBe(url.data);
    // links: short (default) decodes the address and drops the tracking parameter; none keeps the text only.
    expect(tab.data).toContain(`[서울](${A}/wiki/서울)`);
    const bare = ok(await call(x, "browser_read", { ...S, links: "none" }), "browser_read links none");
    expect(bare.data).toContain("See 서울.");
  }, 90_000);

  it("on_dialog ask: needs_decision, then browser_dialog answer, then the late result", async () => {
    const S = { session: "ask" };
    ok(await tabs({ action: "new", url: `${A}/pr`, ...S }), "new");
    const asked = await b({ cmds: ["click #ask", "wait 2000"], on_dialog: "ask", ...S });
    expect(asked.env, JSON.stringify(asked.env)).toMatchObject({ ok: false, cause: "needs_decision" });
    const id = asked.env.call_id as string;
    const dialog = asked.env.dialog ?? asked.env.dialogs?.[0];
    expect(dialog?.message ?? dialog?.text).toBe(TEXT.prompt);
    ok(await call(x, "browser_dialog", { action: "answer", dialog_id: dialog.id ?? dialog.dialog_id, accept: true, text: "123456", ...S }), "answer");
    let late: any;
    await waitFor(async () => { late = await call(x, "call_result", { call_id: id }); return late.env.ok === true; }, 15_000)
      .catch(() => { throw new Error(`late: ${JSON.stringify(late?.env)}`); });
    await waitFor(async () => JSON.stringify(ok(await b({ cmd: "get text #status", ...S }), "status").data.output).includes("prompt:123456"), 10_000);
  }, 90_000);

  it("redaction (spec 13): the vault value in a normal field, a password field, the page text and a browser_run throw appears 0 times in the answers, the audit, the event log and the trace", async () => {
    await setConfig("browser:\n  trace: true\n");
    const S = { session: "secret" };
    const answers: Answer[] = [];
    const keep = async (p: Promise<Answer>): Promise<Answer> => { const a = await p; answers.push(a); return a; };
    await keep(tabs({ action: "new", url: `${A}/tform`, ...S }));
    await keep(b({ cmd: `fill #user "${VAULT_VALUE}"`, ...S }));
    await keep(b({ cmd: `fill #pw "${VAULT_VALUE}"`, ...S }));
    await keep(b({ cmd: "snapshot -i", ...S }));
    await keep(b({ cmd: "get value #user", ...S }));
    await keep(b({ cmd: "get value #pw", ...S }));
    await keep(call(x, "browser_run", { ...S, code: "return await page.locator('form').ariaSnapshot();" }));
    // The fields really hold the value (masked only in what comes back): Send shows each field's length.
    await keep(b({ cmd: "click #send", ...S }));
    const sent = await keep(b({ cmd: "get text #status", ...S }));
    expect(JSON.stringify(ok(sent, "status").data.output)).toContain(`sent:${VAULT_VALUE.length}/${VAULT_VALUE.length}`);
    await keep(b({ cmd: `open ${A}/secret`, ...S }));
    await keep(b({ cmd: "eval \"document.getElementById('key').textContent\"", ...S }));
    await keep(call(x, "browser_read", S));
    await keep(call(x, "browser_run", { ...S, args: { v: VAULT_VALUE }, code: "throw new Error('failed with ' + args.v);" }));
    await keep(call(x, "browser_run", { ...S, code: "return await page.locator('body').ariaSnapshot();" }));
    await keep(tabs({ action: "events", ...S }));
    // The page text holds it too: the paragraph's length (a number, not the value) is the label plus the value.
    const keyLength = ok(await call(x, "browser_run", { ...S, code: "return await page.locator('#key').evaluate((e) => e.textContent.length);" }), "key length");
    expect(keyLength.data).toBe("Account key: ".length + VAULT_VALUE.length);
    const count = (t: string): number => t.split(VAULT_VALUE).length - 1;
    for (const a of answers) expect(count(a.text), a.text.slice(0, 500)).toBe(0);
    const readAll = (dir: string): string => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, "utf8")).join("\n") : "");
    await sleep(500);
    const audit = readAll(paths(home).audit);
    expect(audit.length).toBeGreaterThan(0);
    expect(count(audit)).toBe(0);
    const trace = readAll(join(paths(home).logs, "browser-trace"));
    expect(trace.length, "the trace was written").toBeGreaterThan(0);
    expect(count(trace)).toBe(0);
    expect(count(readAll(paths(home).logs))).toBe(0);
    await setConfig("");
  }, 120_000);

  it("browser_tabs status during a running call answers at once; reset restarts agent-browser; end leaves the user's taken tab open", async () => {
    const S = { session: "life" };
    ok(await tabs({ action: "new", url: `${A}/blank?life`, ...S }), "new");
    ok(await b({ cmd: "get title", ...S }), "engine up");
    const running = call(x, "browser_run", { ...S, code: "await new Promise((r) => setTimeout(r, 5000)); return 'done';" });
    await sleep(800);
    const st = await tabs({ action: "status", ...S });
    expect(st.ms).toBeLessThan(1_000);
    expect(JSON.stringify(ok(st, "status").data)).toContain("browser_run");
    expect(ok(await running, "run").data).toBe("done");
    const reset = ok(await tabs({ action: "reset", ...S }), "reset");
    expect(JSON.stringify(reset)).toMatch(/agent-browser|restart/i);
    ok(await b({ cmd: "get title", ...S }), "engine after reset");
    const all = ok(await tabs({ action: "list", all: true, ...S }), "list all").data.tabs;
    const user = all.find((t: any) => String(t.url).includes("/blank?user"));
    expect(user, JSON.stringify(all)).toBeDefined();
    ok(await tabs({ action: "take", tab: user.tab, ...S }), "take");
    ok(await tabs({ action: "end", ...S }), "end");
    await sleep(1_000);
    const targets = await c.targets();
    expect(targets.some((t) => t.type === "page" && t.url.includes("/blank?user")), JSON.stringify(targets.map((t) => t.url))).toBe(true);
    expect(targets.some((t) => t.type === "page" && t.url.includes("/blank?life"))).toBe(false);
  }, 90_000);

  it("an address without a scheme is bad_request with the tab's step; a navigation that is a file answers the file; a PDF address: the tab stays where it was", async () => {
    await sharedCases(x, A, "nav");
  }, 90_000);

  it("browser_shot under Emulation deviceScaleFactor 2: image px = CSS px × scale × dpr", async () => {
    const S = { session: "dpr" };
    ok(await tabs({ action: "new", url: `${A}/tall`, ...S }), "new");
    const set = ok(await call(x, "browser_run", {
      // Kept in the session's state: the CDP session (and its override) stays after the call.
      ...S, code: "state.cdp = await context.newCDPSession(page); await state.cdp.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 480, deviceScaleFactor: 2, mobile: false }); return await page.evaluate(() => devicePixelRatio);",
    }), "emulate");
    expect(set.data).toBeCloseTo(2, 5);
    try {
      const shot = await call(x, "browser_shot", S);
      const d = ok(shot, "shot").data;
      const now = ok(await call(x, "browser_run", { ...S, code: "return await page.evaluate(() => [devicePixelRatio, innerWidth, innerHeight]);" }), "dpr now").data;
      expect(d.dpr, `${JSON.stringify(d)} ${JSON.stringify(pngSize(shot.images[0]!.data))} page now ${JSON.stringify(now)}`).toBeCloseTo(2, 5);
      expect(d.scale).toBe(1);
      expect(pngSize(shot.images[0]!.data)).toEqual({ width: Math.round(640 * d.scale * d.dpr), height: Math.round(480 * d.scale * d.dpr) });
      const half = await call(x, "browser_shot", { ...S, scale: 0.5 });
      const h = ok(half, "half").data;
      expect(h).toMatchObject({ scale: 0.5 });
      // A clipped shot covers the visual viewport, which leaves out the scrollbar: 625 or 640 CSS px wide.
      const css = pngSize(half.images[0]!.data).width / h.scale / h.dpr;
      expect(css).toBeGreaterThanOrEqual(620);
      expect(css).toBeLessThanOrEqual(640.5);
    } finally {
      await call(x, "browser_run", { ...S, code: "await state.cdp.send('Emulation.clearDeviceMetricsOverride'); await state.cdp.detach(); return 'cleared';" });
    }
  }, 60_000);

  it("browser_run sonbal.fetchFile on the extension saves what the tab's page could fetch", async () => {
    const S = { session: "fetch" };
    ok(await tabs({ action: "new", url: `${A}/attach`, ...S }), "new");
    const r = ok(await call(x, "browser_run", { ...S, code: "return await sonbal.fetchFile('/files/report.txt');" }), "fetchFile").data;
    const path = (r.path ?? r.file?.path) as string;
    expect(path, JSON.stringify(r)).toBeDefined();
    expect(readFileSync(path, "utf8")).toBe(PAGE.attachment);
    expect(resolve(path).startsWith(resolve(paths(home).workspace))).toBe(true);
  }, 60_000);

  it("block_admin: a request rewritten to the admin page (Playwright route.continue and a 302 fulfil) is refused", async () => {
    await setConfig("browser:\n  block_admin: true\n");
    try {
      const S = { session: "rewrite" };
      const admin = `http://127.0.0.1:${adminPort}/locks`;
      ok(await tabs({ action: "new", url: `${A}/blank?rewrite`, ...S }), "new");
      for (const how of ["continue", "fulfill"]) {
        const r = await call(x, "browser_run", {
          ...S, args: { admin, how, to: `${A}/blank?rewritten-${how}` },
          code: "await page.route('**/blank?rewritten-*', (route) => args.how === 'continue' ? route.continue({ url: args.admin }) : route.fulfill({ status: 302, headers: { location: args.admin } }));"
            + "let error = null; try { await page.goto(args.to, { timeout: 8000 }); } catch (e) { error = String(e.message).slice(0, 300); }"
            + "await page.unrouteAll({ behavior: 'ignoreErrors' }); return { url: page.url(), text: (await page.content().catch(() => '')).slice(0, 2000), error };",
        });
        const d = ok(r, how).data;
        expect(d.url.startsWith(`http://127.0.0.1:${adminPort}`), JSON.stringify(d)).toBe(false);
        expect(d.text, JSON.stringify(d)).not.toMatch(/locks|Locks|잠금/);
      }
    } finally { await setConfig(""); }
  }, 90_000);

  // These four mostly wait, each in a session of its own: together they take as long as the longest.
  it.concurrent("browser_run of 46 s with a client answer budget of 40 s: still_running, then late_results on the next call", async () => {
    const S = { session: "slow" };
    const y = client("BT2", home, undefined, env);   // its own client: a late result comes with that client's next call, whichever it is
    await y.init();
    ok(await call(y, "browser_tabs", { action: "new", url: `${A}/blank`, ...S }), "new");
    const first = await call(y, "browser_run", { ...S, timeout_s: 120, code: "await new Promise((r) => setTimeout(r, 46000)); return 'slept';" });
    expect(first.env, JSON.stringify(first.env)).toMatchObject({ ok: false, cause: "still_running" });
    expect(first.ms).toBeGreaterThanOrEqual(39_000);
    expect(first.ms).toBeLessThan(45_000);
    const id = first.env.call_id as string;
    await sleep(Math.max(0, 48_000 - first.ms));
    const next = ok(await call(y, "browser_tabs", { action: "status", ...S }), "status");
    const late = (next.late_results ?? []).find((l: any) => l.call_id === id);
    expect(late, JSON.stringify(next.late_results)).toMatchObject({ ok: true });
    expect(ok(await call(y, "call_result", { call_id: id }), "call_result").data).toBe("slept");
  }, 150_000);

  it.concurrent("the bot-check page that clears: open waits; the one that never clears: needs_user with an image", async () => {
    const S = { session: "checks" };
    const clears = await b({ cmd: `open ${A}/check-clears`, ...S });
    expect(ok(clears, "clears").data.output ?? clears.env.data).toBeDefined();
    expect(clears.ms).toBeGreaterThanOrEqual(4_500);
    expect(JSON.stringify(ok(await b({ cmd: "get title", ...S }), "title").data.output)).toContain("Checked");
    const never = await b({ cmd: `open ${A}/check-never`, ...S, timeout_ms: 45_000 });
    // needs_user is an answer, not a failure: the tab is the user's to pass, with a screenshot and the next step.
    expect(ok(never, "never").data.output, JSON.stringify(never.env).slice(0, 2000)).toMatchObject({ needs_user: true });
    expect(never.ms).toBeGreaterThanOrEqual(29_000);
    expect(never.images.length).toBeGreaterThanOrEqual(1);
    expect(never.env.next_steps.join(" ")).toMatch(/passes the check/);
  }, 120_000);

  it.concurrent("a page whose picture never comes is given over after 10 s and can be used", async () => {
    const S = { session: "hang" };
    const opened = await tabs({ action: "new", url: `${A}/hanging`, ...S });
    expect(ok(opened, "new").data).toMatchObject({ title: "Hanging", still_loading: true });
    expect(opened.ms).toBeLessThan(20_000);
    expect(JSON.stringify(ok(await b({ cmd: "get text h1", ...S }), "text").data)).toContain("Shops");
  }, 60_000);

  it.concurrent("find waits for a control that comes a moment after the page; a nameless find role says how many there were", async () => {
    const S = { session: "late" };
    ok(await b({ cmds: [`open ${A}/late`, 'find text "Rating" click'], ...S }), "late");
    expect(JSON.stringify(ok(await b({ cmd: "get title", ...S }), "title").data)).toContain('"1"');
    expect(JSON.stringify(ok(await b({ cmd: "find role button hover", ...S }), "role").hints)).toMatch(/2 of this role.*Rating.*Price/);
    const gone = await b({ cmds: ["get title", 'find text "Nowhere" click'], ...S });
    expect(gone.env.ok).toBe(false);
    expect(gone.ms).toBeLessThan(9_000);
  }, 60_000);

  it("browser.block_admin: true: a link to the admin page from a session tab is blocked before any request reaches the admin server", async () => {
    await setConfig("browser:\n  block_admin: true\n");
    try {
      const S = { session: "admin" };
      const admin = `http://127.0.0.1:${adminPort}/`;
      ok(await tabs({ action: "new", url: `${A}/link?to=${encodeURIComponent(admin)}`, ...S }), "new");
      await b({ cmd: "click #go", ...S });
      await sleep(1_500);
      const list = ok(await tabs({ action: "list", ...S }), "list").data.tabs;
      expect(list.every((t: any) => !String(t.url).startsWith(admin)), JSON.stringify(list)).toBe(true);
      const ev = (await eventsOf("admin")).filter((e) => e.admin_blocked === admin);
      expect(ev.length, JSON.stringify(await eventsOf("admin"))).toBeGreaterThan(0);
    } finally { await setConfig(""); }
  }, 60_000);
});

describe("the browser tools on a hub (a real daemon in server mode)", () => {
  let home = "";
  let x: Client;
  let env: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    const port = await freePort();
    home = freshHome({ config: `admin:
  port: ${await freePort()}
server:
  enabled: true
  listen: "127.0.0.1:${port}"
  public_url: "http://127.0.0.1:${port}"
web:
  browser:
    path: ${JSON.stringify(join(tmpdir(), "no-such-browser-e2e", "chrome"))}
` });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = { LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere };
    expect((await runCli(home, ["start"], "", env)).code).toBe(0);
    x = client("BTH", home, undefined, env);
    await x.init();
  }, 60_000);

  afterAll(async () => {
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
  }, 60_000);

  it("registers the eight tools, hides them from the list, and use() answers no_browser with the reason", async () => {
    const six = ["browser", "browser_run", "browser_shot", "browser_tabs", "browser_dialog", "browser_read", "browser_login", "browser_input"];
    const listed = ((await x.request("tools/list", {})).result.tools as { name: string }[]).map((t) => t.name);
    expect(listed).toContain("use");
    for (const n of six) expect(listed, n).not.toContain(n);
    for (const n of six) {
      const r = await call(x, "use", { tool: n, args: n === "browser_tabs" ? { action: "list" } : n === "browser_dialog" ? { action: "list" } : n === "browser_run" ? { code: "return 1" } : n === "browser" ? { cmd: "get title" } : n === "browser_input" ? { keys: { text: "a", mode: "text" } } : {} });
      expect(r.env, `${n}: ${JSON.stringify(r.env)}`).toMatchObject({ ok: false, cause: "no_browser" });
      expect(r.env.error).toMatch(/no attached PC with a browser is online/);   // B5: a hub with no PC and no browser of its own
    }
  }, 60_000);
});

describe.skipIf(SKIP !== "" || !DESKTOP)(`the browser tools in the dedicated window (no extension paired)${SKIP || NO_DESKTOP ? `: skipped, ${SKIP || NO_DESKTOP}` : ""}`, () => {
  let pages: ToolPages;
  let registry: Awaited<ReturnType<typeof startRegistry>>;
  let home = "";
  let x: Client;
  let env: NodeJS.ProcessEnv = {};

  beforeAll(async () => {
    pages = await startToolPages({ editorsDir: EDITORS });
    registry = await startRegistry();
    // use: dedicated, so no extension takes the session: the daemon starts this computer's Chrome on the home's profile.
    home = freshHome({ config: `admin:
  port: ${await freePort()}
web:
  browser:
    use: dedicated
` });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    env = {
      LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere,
      [ENGINE_REGISTRY_ENV]: registry.base, [MODULE_REGISTRY_ENV]: `${registry.base}#${PLAYWRIGHT_CORE.integrity}`,
    };
    x = client("BTD", home, undefined, env);
    await x.init();
  }, 60_000);

  afterAll(async () => {
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
    await pages?.close();
    await registry?.close();
  }, 60_000);

  it("the form case: open, snapshot -i, fill @e (Korean text), click @e, get value", async () => {
    const S = { session: "form" };
    const opened = ok(await call(x, "browser", { cmd: `open ${pages.A}/tform`, ...S }), "open");
    expect(opened.browser).not.toMatch(/your browser/);
    const refs = snapshotRefs(ok(await call(x, "browser", { cmd: "snapshot -i", ...S }), "snapshot"));
    const ref = (name: string): string => `@${Object.entries(refs).find(([, r]) => r.name === name)![0]}`;
    const korean = "김철수 테스트";
    ok(await call(x, "browser", { cmd: `fill ${ref("Name")} "${korean}"`, ...S }), "fill");
    ok(await call(x, "browser", { cmd: `click ${ref("Send")}`, ...S }), "click");
    expect(ok(await call(x, "browser", { cmd: `get value ${ref("Name")}`, ...S }), "get value").data.output).toMatchObject({ value: korean });
    expect(JSON.stringify(ok(await call(x, "browser", { cmd: "get text #status", ...S }), "status").data.output)).toContain(`sent:${korean.length}/0`);
  }, 180_000);

  it("an address without a scheme, a navigation that is a file and a PDF address, on the pipe", async () => {
    await sharedCases(x, pages.A, "nav");
  }, 120_000);

  it("the shot case: browser_shot in under 1 s; full_page of the tall page is the viewport, with the note", async () => {
    const S = { session: "shots" };
    ok(await call(x, "browser_tabs", { action: "new", url: `${pages.A}/tall`, ...S }), "new");
    const shot = await call(x, "browser_shot", S);
    ok(shot, "shot");
    expect(shot.images).toHaveLength(1);
    expect(shot.ms).toBeLessThan(1_000);
    const full = await call(x, "browser_shot", { ...S, full_page: true });
    expect(ok(full, "full").hints.join(" ")).toMatch(/only the visible part was captured/);
  }, 120_000);
});
