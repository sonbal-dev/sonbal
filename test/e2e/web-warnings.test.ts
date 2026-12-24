import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import type { Readable, Writable } from "node:stream";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { certNote, HTTP_NOTE } from "../../src/web/read.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { makeLeaf } from "../helpers/certs.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { browsersOn, alive, cleanup, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";
import { FRONT_WAIT_MS, takeFront } from "./front.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

// ---- Chrome's own warnings, passed in the user's browser through the daemon (W6 Task 20) ---------------------------
//
// Task 1's recipe: branded Chrome started here directly on a temporary profile (Playwright's launch turns HTTPS-First
// off), HTTPS-First on through that profile's preferences, the extension loaded over the CDP pipe. Public-looking names
// under example.com are mapped to loopback servers with --host-resolver-rules (their :443 to a closed port for the http
// site, so the HTTPS upgrade fails and the warning shows). The daemon presses the warning's buttons with UI Automation;
// only the test's Chrome shows these names, so no other window is touched. Each pass brings the test's Chrome window to
// the front for a moment and gives the focus back.

/** Chrome over --remote-debugging-pipe: CDP commands, and close. */
interface PipeChrome { send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<{ result?: any; error?: { message: string } }>; close(): Promise<void>; pid: number | undefined }

function chromeOverPipe(exe: string, profile: string, args: string[]): PipeChrome {
  const proc = spawn(exe, [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", ...args, "about:blank"], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const toChrome = proc.stdio[3] as Writable;
  const fromChrome = proc.stdio[4] as Readable;
  const waiting = new Map<number, (m: any) => void>();
  let buf = "";
  let seq = 0;
  fromChrome.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    for (let i; (i = buf.indexOf("\0")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); }
    }
  });
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => new Promise((r) => {
    const id = ++seq;
    waiting.set(id, r);
    toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  return {
    pid: proc.pid, send,
    async close() {
      await Promise.race([send("Browser.close"), sleep(5_000)]);
      await Promise.race([exited, sleep(10_000)]);
      if (proc.exitCode === null) proc.kill();
    },
  };
}

const WARNING_SKIP = process.platform !== "win32" ? "UI Automation is Windows only" : findBrowser()?.kind !== "chrome" ? "no Google Chrome on this computer" : "";

// One language after the other, never at once: each brings its Chrome window to the front and checks that the focus goes back.
afterAll(async () => { await cleanup(); });

for (const lang of ["en-US", "ko"] as const) {
  describe.skipIf(WARNING_SKIP !== "")(`the extension passes HTTPS-First and certificate warnings with UI Automation, Chrome in ${lang} (Windows only${WARNING_SKIP ? `: skipped, ${WARNING_SKIP}` : ""})`, () => {
    const id = randomBytes(6).toString("hex");
    const httpHost = `w6-${id}.example.com`;
    const certHost = `w6c-${id}.example.com`;
    const HTTP_TEXT = "This page is served over plain http only, and the extension read it past Chrome's warning.";
    const CERT_TEXT_LINE = "This page has a self-signed certificate, and the extension read it past Chrome's warning.";
    const pageOf = (title: string, text: string): string => `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1>${Array.from({ length: 4 }, () => `<p>${text}</p>`).join("")}</article></body></html>`;
    // Several reads at once (the field re-check reads 4 at a time): http-only hosts with HTTPS-First on, ordinary pages, and
    // a page that keeps opening popups (each one Chrome makes the work window's active tab), for ROUNDS rounds of new hosts.
    // The race is the same in every language: three rounds between the two.
    const ROUNDS = lang === "en-US" ? 2 : 1;
    const HTTP_PER_ROUND = 4;
    const roundHosts = Array.from({ length: ROUNDS }, (_, r) => Array.from({ length: HTTP_PER_ROUND }, (_, i) => `w6r${r}h${i}-${id}.example.com`));
    const PLAIN_TEXT = "An ordinary page read beside the warnings, with enough words to count as the page's main text.";
    const POPUP_TEXT = "A page that opens a window every little while, as some pages do while they load.";
    /** The popup page opens POPUP_COUNT windows, one every POPUP_EVERY_MS, and its load waits for an image that takes POPUP_LOAD_MS. */
    const POPUP_COUNT = 24;
    const POPUP_EVERY_MS = 500;
    const POPUP_LOAD_MS = 12_000;
    // A page that opens a popup on an http-only host no read asked for (HTTPS-First blocks it), now and then while it
    // loads; the host must never be passed (it is not the read's).
    const popupHost = `w6x-${id}.example.com`;
    const passHost = `w6y-${id}.example.com`;
    const OPENS_HTTP_PAGE = `<!doctype html><html><head><title>W6 opener page</title></head><body><article><h1>W6 opener page</h1>${Array.from({ length: 4 }, () => `<p>${POPUP_TEXT}</p>`).join("")}<img src="/slow.png" alt=""></article>
<script>let k = 0; const o = setInterval(() => { window.open("http://${popupHost}/"); if (++k >= 6) clearInterval(o); }, 1500);</script></body></html>`;
    const POPUP_PAGE = `<!doctype html><html><head><title>W6 popup page</title></head><body><article><h1>W6 popup page</h1>${Array.from({ length: 4 }, () => `<p>${POPUP_TEXT}</p>`).join("")}<img src="/slow.png" alt=""></article>
<script>let n = 0; const t = setInterval(() => { window.open("/target?" + n); if (++n >= ${POPUP_COUNT}) clearInterval(t); }, ${POPUP_EVERY_MS});</script></body></html>`;
    const httpSite = createServer((q, r) => {
      const path = (q.url ?? "/").split("?")[0]!;
      if (path === "/slow.png") { setTimeout(() => { r.writeHead(200, { "content-type": "image/png" }); r.end(PNG); }, POPUP_LOAD_MS); return; }
      r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (path === "/popups") r.end(POPUP_PAGE);
      else if (path === "/opens-http") r.end(OPENS_HTTP_PAGE);
      else if (path === "/target") r.end(pageOf("W6 popup", "A window the popup page opened."));
      else if (path === "/plain") r.end(pageOf("W6 plain page", PLAIN_TEXT));
      else r.end(pageOf("W6 http page", HTTP_TEXT));
    });
    const now = Date.now();
    const leaf = makeLeaf({ names: [certHost], selfSigned: true, notBefore: new Date(now - 86_400_000), notAfter: new Date(now + 30 * 86_400_000) });
    const certSite = createHttps({ key: leaf.keyPem, cert: leaf.certPem }, (_q, r) => { r.writeHead(200, { "content-type": "text/html; charset=utf-8" }); r.end(pageOf("W6 certificate page", CERT_TEXT_LINE)); });
    let home = "";
    let u: Client;
    let chrome: PipeChrome | undefined;
    let profile = "";
    let sitePort = 0;

    beforeAll(async () => {
      const listen = (srv: ReturnType<typeof createServer>): Promise<number> => new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok((srv.address() as AddressInfo).port)));
      const httpPort = await listen(httpSite);
      const certPort = await listen(certSite as unknown as ReturnType<typeof createServer>);
      const closed = await freePort();
      const port = await freePort();
      // use: extension, so no dedicated window could read these pages instead: the extension passes their warnings
      // (warning_pass allow). The idle wait is off (UIA_IDLE_OVERRIDE_ENV, tests only): the test machine's mouse must
      // not decide a pass.
      home = freshHome({ config: `admin:\n  port: ${port}\nweb:\n  browser:\n    launch: false\n    use: extension\n` });
      const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
      u = client(`U${lang}`, home, undefined, { LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [MODULE_REGISTRY_ENV]: "http://127.0.0.1:9#sha512-none", [UIA_IDLE_OVERRIDE_ENV]: "0" });
      await u.init();
      profile = tmpDir(`${BRAND.cli}-e2e-chrome-w6-`);
      mkdirSync(join(profile, "Default"), { recursive: true });
      // Popups allowed, so the popup page's windows open without a click (as on a site the user allowed them for).
      writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ https_first_balanced_mode_enabled: true, profile: { default_content_setting_values: { popups: 1 } } }));
      const httpOnly = [httpHost, popupHost, passHost, ...roundHosts.flat()];
      const rules = [...httpOnly.flatMap((h) => [`MAP ${h}:80 127.0.0.1:${httpPort}`, `MAP ${h}:443 127.0.0.1:${closed}`]), `MAP ${certHost}:443 127.0.0.1:${certPort}`];
      sitePort = httpPort;
      chrome = chromeOverPipe(findBrowser()!.path, profile, [`--host-resolver-rules=${rules.join(",")}`, `--lang=${lang}`]);
      const loaded = await chrome.send("Extensions.loadUnpacked", { path: paths(home).extensionDir });
      expect(loaded.error).toBeUndefined();
      // The browser's UI language is the one asked for (the warnings' names differ by language).
      let worker: string | undefined;
      for (let i = 0; i < 60 && !worker; i++) {
        const targets: { type: string; url: string; targetId: string }[] = (await chrome.send("Target.getTargets")).result?.targetInfos ?? [];
        worker = targets.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${loaded.result.id}/`))?.targetId;
        if (!worker) await sleep(250);
      }
      const session = (await chrome.send("Target.attachToTarget", { targetId: worker, flatten: true })).result?.sessionId as string;
      const ui = await chrome.send("Runtime.evaluate", { expression: "chrome.i18n.getUILanguage()", returnByValue: true }, session);
      expect(ui.result?.result?.value).toMatch(lang === "ko" ? /^ko/ : /^en/);
      await chrome.send("Target.detachFromTarget", { sessionId: session });
      // The first extension waits to be accepted (no install window is open): accept it, then wait for it to connect.
      const statusWhen = async (done: (s: any) => boolean): Promise<any> => {
        const end = Date.now() + 30_000;
        for (;;) {
          const st = JSON.parse((await runCli(home, ["browser", "status", "--json"])).stdout).extension;
          if (done(st) || Date.now() > end) return st;
          await sleep(500);
        }
      };
      expect((await statusWhen((st) => st.pending.length > 0)).pending).toHaveLength(1);
      expect((await runCli(home, ["browser", "status", "--accept", "1"])).code).toBe(0);
      expect((await statusWhen((st) => st.pairings.some((p: { connected: boolean }) => p.connected))).pairings[0]).toMatchObject({ connected: true });
    }, 90_000 + FRONT_WAIT_MS);

    afterAll(async () => {
      await chrome?.close();
      expect(browsersOn(profile)).toEqual([]);
      const pid = daemonPid(home);
      await runCli(home, ["stop"]);
      await waitFor(() => !alive(pid), 20_000);
      await new Promise<void>((r) => { httpSite.closeAllConnections(); httpSite.close(() => r()); });
      await new Promise<void>((r) => { certSite.closeAllConnections(); certSite.close(() => r()); });
    }, 60_000);

    it("the extension reads an http-only page with HTTPS-First on: the warning is passed once, and Chrome remembers it for the next read", async () => {
      await takeFront();
      const url = `http://${httpHost}/`;
      const e = await u.tool("read_url", { url, render: "always" });
      expect(e, JSON.stringify(e.steps)).toMatchObject({ ok: true, via: "extension", title: "W6 http page" });
      expect(e.notes[0]).toBe(HTTP_NOTE);
      expect(e.data).toContain(HTTP_TEXT);
      // Branch C: the next read of the same host meets no warning (no pass, so no note).
      const again = await u.tool("read_url", { url, render: "always", fresh: true });
      expect(again, JSON.stringify(again.steps)).toMatchObject({ ok: true, via: "extension" });
      expect(again.notes ?? []).not.toContain(HTTP_NOTE);
      expect(again.data).toContain(HTTP_TEXT);
    }, 90_000 + FRONT_WAIT_MS);

    it("it reads a page with a self-signed certificate past Chrome's certificate warning", async () => {
      await takeFront();
      const e = await u.tool("read_url", { url: `https://${certHost}/`, render: "always" });
      // On a failure the daemon's pass lines (with the UI Automation step) come with it.
      const dir = paths(home).logs;
      const passLines = (): string => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n").split("\n").filter((l) => l.includes("certificate warning")).join("\n");
      expect(e, `${JSON.stringify(e.steps)}\n${passLines()}`).toMatchObject({ ok: true, via: "extension", title: "W6 certificate page" });
      expect(e.notes[0]).toBe(certNote("untrusted"));
      expect(e.data).toContain(CERT_TEXT_LINE);
    }, 90_000 + FRONT_WAIT_MS);

    it("the daemon's log names each pass, once per host", () => {
      const dir = paths(home).logs;
      const log = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
      expect(log.split(`passed Chrome's HTTPS-First warning for ${httpHost}`).length - 1).toBe(1);
      expect(log.split(`passed Chrome's certificate warning for ${certHost}`).length - 1).toBe(1);
    });

    it("a popup to an http-only host is never passed while another read's HTTPS-First warning is passed; Chrome does not remember it", async () => {
      await takeFront();
      const dir = paths(home).logs;
      const logText = (): string => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
      const [opener, read] = await Promise.all([
        u.tool("read_url", { url: `http://127.0.0.1:${sitePort}/opens-http`, render: "always", fresh: true }),
        (async () => { await sleep(1_000); return u.tool("read_url", { url: `http://${passHost}/`, render: "always" }); })(),
      ]);
      expect(read, JSON.stringify(read.steps)).toMatchObject({ ok: true, via: "extension" });
      expect(read.notes[0]).toBe(HTTP_NOTE);
      expect(opener, JSON.stringify(opener.steps)).toMatchObject({ ok: true, via: "extension" });
      let log = logText();
      expect(log.split(`passed Chrome's HTTPS-First warning for ${passHost} `).length - 1).toBe(1);
      expect(log.split("\n").filter((l) => l.includes(popupHost)), log).toEqual([]);
      // Chrome did not remember the popup's host: a read of it now meets the warning and passes it (its own pass).
      const own = await u.tool("read_url", { url: `http://${popupHost}/`, render: "always" });
      expect(own, JSON.stringify(own.steps)).toMatchObject({ ok: true, via: "extension" });
      expect(own.notes[0]).toBe(HTTP_NOTE);
      log = logText();
      expect(log.split(`passed Chrome's HTTPS-First warning for ${popupHost} `).length - 1).toBe(1);
    }, 180_000 + FRONT_WAIT_MS);

    it("several reads at once, with a page opening popups: every HTTPS-First warning is passed, in every round", async () => {
      await takeFront();
      const dir = paths(home).logs;
      const logText = (): string => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
      const failures: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const popup = u.tool("read_url", { url: `http://127.0.0.1:${sitePort}/popups`, render: "always", fresh: true });
        const http = roundHosts[round]!.map((h) => u.tool("read_url", { url: `http://${h}/`, render: "always" }));
        const plain = [`http://localhost:${sitePort}/plain`, `http://plain-${round}-${id}.localhost:${sitePort}/plain`].map((url) => u.tool("read_url", { url, render: "always", fresh: true }));
        const [p, hs, ps] = await Promise.all([popup, Promise.all(http), Promise.all(plain)]);
        hs.forEach((e, i) => {
          const ok = e.ok === true && e.via === "extension" && e.notes?.[0] === HTTP_NOTE && String(e.data).includes(HTTP_TEXT);
          if (!ok) failures.push(`round ${round} http ${i}: ${JSON.stringify({ ok: e.ok, via: e.via, notes: e.notes, steps: e.steps })}`);
        });
        ps.forEach((e, i) => { if (e.ok !== true || !String(e.data).includes(PLAIN_TEXT)) failures.push(`round ${round} plain ${i}: ${JSON.stringify({ ok: e.ok, via: e.via, steps: e.steps })}`); });
        if (p.ok !== true || !String(p.data).includes(POPUP_TEXT)) failures.push(`round ${round} popup page: ${JSON.stringify({ ok: p.ok, via: p.via, steps: p.steps })}`);
      }
      const log = logText();
      // On a failure, every pass line of the daemon's log (with its UI Automation step and the tabs put back) comes with it.
      const passLog = log.split("\n").filter((l) => l.includes("Chrome's HTTPS-First warning") || l.includes("put the pass window's active tab back"));
      expect(failures, passLog.join("\n")).toEqual([]);
      // No ask failed for the window or the warning's buttons (the field's no_window and no_controls).
      expect(passLog.filter((l) => /did not pass .*(no work window|buttons were not found)/.test(l)), passLog.join("\n")).toEqual([]);
      for (const h of roundHosts.flat()) expect(log.split(`passed Chrome's HTTPS-First warning for ${h} `).length - 1, h).toBe(1);
    }, 600_000 + FRONT_WAIT_MS);

    it("a pass gives the window that was in front back", () => {
      const dir = paths(home).logs;
      const passes = readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n")).filter((l) => l.includes(" passed Chrome's "));
      const back = passes.filter((l) => l.includes("; the window that was in front was given back"));
      // Not every one: another test file's window may come to the front in the middle of a pass.
      expect(passes.length).toBeGreaterThan(5);
      expect(back.length, passes.join("\n")).toBeGreaterThan(passes.length / 2);
    });
  });
}
