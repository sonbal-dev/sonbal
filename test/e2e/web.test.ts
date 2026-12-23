// Web reading end to end: the real daemon (dist/daemon.mjs, started by dist/shim.mjs) reads a fake site on loopback
// through read_url: an article, an attachment PDF, a long text in parts, and saves into the home's workspace. The
// converter worker runs from dist/ (dist/convert-worker.mjs), not from sources.
//
// With Chrome or Edge installed, the daemon also renders: a JavaScript-only page and a page whose script starts a
// download, in its headless dedicated browser. playwright-core comes the way it does for users, downloaded into the
// temporary home's modules folder, but from a loopback registry serving `npm pack` of the devDependency (with the
// integrity computed here), through the test-only MODULE_REGISTRY_ENV. `sonbal browser status` and `reset` run too.
//
// Then the user's own browser: the Sonbal extension, loaded into Chrome on a temporary profile, pairs with the daemon and
// reads the same two pages (see the last describe).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import type { Readable, Writable } from "node:stream";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BrowserContext } from "playwright-core";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { HWPJS, MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE, type ModuleSpec } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { certNote, HTTP_NOTE, INSTALL_EXTENSION_ADVICE } from "../../src/web/read.js";
import { BUILD_FILE, DAEMON_FILE, EXTENSION_IDS } from "../../src/web/extension/protocol.js";
import { UIA_IDLE_OVERRIDE_ENV } from "../../src/web/extension/uia-pass.js";
import { makeLeaf } from "../helpers/certs.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { alive, cleanup, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";

const PDF = readFileSync(new URL("../fixtures/web/one-page.pdf", import.meta.url));
/** An HWP 5 notice the site serves, made in the HWP block's beforeAll by the converter itself. */
let HWP_DOC: Uint8Array | undefined;
const HWP_TEXT = "전력거래소 법률고문 위촉 공모 안내";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const PARA = "A paragraph of the end-to-end article, long enough that the reader keeps it as the main text of the page. ";
const PAGE = `<!doctype html><html><head><title>E2E article</title></head><body><nav><a href="/">Home</a></nav>
<article><h1>E2E article</h1>${Array.from({ length: 6 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}<p><img src="/pic.png" alt="pic"></p></article></body></html>`;
/** About 100,000 characters of plain text in paragraphs: three parts at the default max_chars. */
const LONG = Array.from({ length: 1000 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(18)}`).join("\n\n");
const KOREAN_PDF = "attachment; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf";   // 보고서.pdf

const hits: string[] = [];
const site = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0]!;
  hits.push(path);
  if (path === "/page.html") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(PAGE); return; }
  if (path === "/doc") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=doc.pdf" }); res.end(PDF); return; }
  if (path === "/boardDownload") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": KOREAN_PDF }); res.end(PDF); return; }
  if (path === "/long.txt") { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end(LONG); return; }
  if (path === "/pic.png") { res.writeHead(200, { "content-type": "image/png" }); res.end(PNG); return; }
  if (path === "/notice.hwp" && HWP_DOC) { res.writeHead(200, { "content-type": "application/x-hwp" }); res.end(HWP_DOC); return; }
  if (path === "/app") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(APP); return; }
  if (path === "/gate-app") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(GATE_APP); return; }
  // A site that sends the old fixed mark and a made-up token itself, as if it were a reading tab's answer.
  if (path === "/self-marked") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "server-timing": `${BRAND.cli}-read, ${"f".repeat(24)}` }); res.end(APP); return; }
  if (path === "/denied") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<html><head><title>Denied</title></head><body>sent away</body></html>"); return; }
  if (path === "/basic-auth") { res.writeHead(401, { "www-authenticate": 'Basic realm="private"', "content-type": "text/html" }); res.end("<title>401</title>Unauthorized"); return; }
  if (path === "/get-report") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(GET_REPORT); return; }
  if (path === "/files/report") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=report.pdf" }); res.end(PDF); return; }
  res.writeHead(404); res.end();
});
let base = "";
let c: Client;
let workspace = "";

beforeAll(async () => {
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const home = freshHome();
  workspace = paths(home).workspace;
  c = client("W", home);
  await c.init();
});
afterAll(async () => {
  site.close();
  await cleanup();
});

describe("read_url through the shim and the bundled daemon", () => {
  it("the shim stays small: web reading lives in the daemon bundle", () => {
    const meta = JSON.parse(readFileSync("dist/shim.meta.json", "utf8")) as { bytes: number; inputs: Record<string, unknown> };
    expect(statSync("dist/shim.mjs").size).toBeLessThan(25 * 1024);
    expect(Object.keys(meta.inputs).some((p) => p.includes("src/web/") || p.includes("node_modules"))).toBe(false);
  });

  it("reads a loopback HTML page into Markdown in the converter worker", async () => {
    const e = await c.tool("read_url", { url: `${base}/page.html` });
    expect(e).toMatchObject({ ok: true, source: "web", format: "html", title: "E2E article", via: "direct" });
    expect(e.steps).toContainEqual({ step: "convert", via: "html", ok: true });
    expect(e.data).toContain(PARA.trim());
    expect(e.data).toContain(`![pic](${base}/pic.png)`);
    expect(e.data).not.toContain("Home");   // article mode
  });

  it("reads a loopback PDF sent as an attachment", async () => {
    const e = await c.tool("read_url", { url: `${base}/doc` });
    expect(e).toMatchObject({ ok: true, format: "pdf" });
    expect(e.steps).toContainEqual({ step: "convert", via: "pdf", ok: true, detail: "1 page" });
    expect(e.data).toContain("Sonbal PDF fixture");
  });

  it("returns image blocks for images: attach and read_image", async () => {
    const r = await c.request("tools/call", { name: "read_url", arguments: { url: `${base}/page.html`, images: "attach" } });
    expect(r.result.content.map((b: { type: string }) => b.type)).toEqual(["text", "image"]);
    expect(r.result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });
    const i = await c.request("tools/call", { name: "read_image", arguments: { url: `${base}/pic.png` } });
    expect(i.result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
  });

  it("reads an attachment PDF (octet-stream, Korean file name) and keeps the original in the workspace", async () => {
    const e = await c.tool("read_url", { url: `${base}/boardDownload?id=7`, save_original: "kpx/" });
    expect(e).toMatchObject({ ok: true, format: "pdf", final_url: `${base}/boardDownload?id=7` });
    expect(e.data).toContain("Sonbal PDF fixture");
    expect(e.saved_original).toMatchObject({ saved: join(workspace, "kpx", "보고서.pdf"), bytes: PDF.length, received_name: "보고서.pdf", mime: "application/pdf" });
    expect(readFileSync(join(workspace, "kpx", "보고서.pdf")).equals(PDF)).toBe(true);
  });

  it("pages a long text by characters: offset calls continue from the cache and join to the whole text", async () => {
    const before = hits.filter((h) => h === "/long.txt").length;
    let offset = 0;
    let joined = "";
    const parts: number[] = [];
    for (;;) {
      const e = await c.tool("read_url", { url: `${base}/long.txt`, offset });
      expect(e.ok).toBe(true);
      expect(e.page.total_chars).toBe(LONG.length);
      expect(e.cached ?? false).toBe(offset > 0);
      joined += e.data;
      parts.push(e.data.length);
      if (e.page.next_offset === undefined) break;
      expect(e.page.next_offset).toBe(offset + e.data.length);
      offset = e.page.next_offset;
    }
    expect(joined).toBe(LONG);
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(hits.filter((h) => h === "/long.txt").length).toBe(before + 1);
  });

  it("save: \"page.md\" writes the whole Markdown into the workspace", async () => {
    const e = await c.tool("read_url", { url: `${base}/long.txt`, save: "page.md" });
    expect(e).toMatchObject({ ok: true, data: { saved: join(workspace, "page.md"), chars: LONG.length } });
    expect(readFileSync(join(workspace, "page.md"), "utf8")).toBe(LONG);
    expect(readdirSync(workspace).sort()).toEqual(["kpx", "page.md"]);
  });
});

// ---- rendering in the dedicated browser ------------------------------------------------------------------------

const APP_TEXT = "Rendered by the page's own script, long enough to be the main text of the page. ";
/** Next to nothing in the server HTML: the text arrives with the script. */
const APP = `<!doctype html><html><head><title>E2E app</title></head><body><div id="app">Loading...</div><script>
document.getElementById("app").innerHTML = "<article><h1>E2E app</h1>" + ${JSON.stringify(Array.from({ length: 8 }, (_, i) => `<p>${APP_TEXT}${i}</p>`).join(""))} + "</article>";
</script></body></html>`;
/** The same page behind a confirm on load ("continue?"): a cancelled dialog sends the reader away to /denied. */
const GATE_APP = APP.replace("<script>", '<script>if (!confirm("성인 인증이 필요합니다. 계속할까요?")) location.href = "/denied";\n')
  .replace("E2E app</title>", "E2E gate</title>");
/** A page whose script sends the browser to an attachment (a download, not a page). */
const GET_REPORT = `<!doctype html><html><head><title>Download</title></head><body><p>Your file is on its way.</p>
<script>setTimeout(() => { location.href = "/files/report"; }, 50);</script></body></html>`;

/** The npm CLI's script, to run with this Node (spawning npm.cmd on Windows needs a shell). */
function npmCli(): string | undefined {
  const given = process.env.npm_execpath;
  if (given && /\.c?js$/.test(given) && existsSync(given)) return given;
  return [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]
    .find((p) => existsSync(p));
}

/** `npm pack` of the playwright-core devDependency into `dir`: the tarball's path. */
function packPlaywright(dir: string): string { return packModule(PLAYWRIGHT_CORE, dir); }

/** npm pack of the dev dependency `spec` names into `dir`: the tarball file. */
function packModule(spec: ModuleSpec, dir: string): string {
  const args = ["pack", resolve("node_modules", ...spec.name.split("/")), "--pack-destination", dir, "--ignore-scripts", "--silent"];
  const cli = npmCli();
  const r = cli
    ? spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true })
    : spawnSync("npm", args.map((a) => JSON.stringify(a)), { encoding: "utf8", shell: true, windowsHide: true });
  const file = join(dir, `${spec.name.replace(/^@/, "").replace("/", "-")}-${spec.version}.tgz`);
  if (r.status !== 0 || !existsSync(file)) throw new Error(`npm pack failed (${r.status}): ${r.stderr || r.error}`);
  return file;
}

/** The ids of browser processes started on `profile` (by their --user-data-dir), so none is left running. */
function browsersOn(profile: string): number[] {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe' or Name='chromium.exe'\" | "
      + "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:E2E_PROFILE) } | ForEach-Object { $_.ProcessId }";
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, E2E_PROFILE: profile } });
    return out.split(/\s+/).filter(Boolean).map(Number);
  }
  const out = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return out.split("\n").filter((l) => l.includes(`--user-data-dir=${profile}`)).map((l) => Number(l.trim().split(/\s+/)[0]));
}

describe.skipIf(!findBrowser())("read_url renders in the dedicated browser (playwright-core downloaded into the home)", () => {
  let packDir = "";
  let integrity = "";
  const registryHits: string[] = [];
  let registry: ReturnType<typeof createServer> | undefined;
  let home = "";
  let r: Client;

  beforeAll(async () => {
    packDir = mkdtempSync(join(tmpdir(), `${BRAND.cli}-e2e-pack-`));
    const tgz = readFileSync(packPlaywright(packDir));
    integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    const tarballPath = new URL(PLAYWRIGHT_CORE.tarball).pathname;
    registry = createServer((req, res) => {
      registryHits.push(req.url ?? "");
      if (req.url === tarballPath) { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(tgz); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((ok) => registry!.listen(0, "127.0.0.1", () => ok()));
    const reg = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    home = freshHome();
    // The shim passes its environment on to the daemon it starts.
    r = client("R", home, undefined, { [MODULE_REGISTRY_ENV]: `${reg}#${integrity}` });
    await r.init();
  }, 60_000);

  afterAll(async () => {
    const profile = paths(home).browserProfile;
    try {
      // Stopping the daemon closes its browser; wait for the daemon to be gone, then no browser may be left on the profile.
      const pid = daemonPid(home);
      await runCli(home, ["stop"]);
      await waitFor(() => !alive(pid), 20_000);
      expect(browsersOn(profile)).toEqual([]);
    } finally {
      await new Promise<void>((ok) => { if (!registry) ok(); else { registry.closeAllConnections(); registry.close(() => ok()); } });
      rmSync(packDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a JavaScript-only page: the first render downloads the module into the home, with a progress notice", async () => {
    const res = await r.request("tools/call", { name: "read_url", arguments: { url: `${base}/app` }, _meta: { progressToken: "e2e-render" } });
    const e = JSON.parse(res.result.content[0].text);
    expect(e).toMatchObject({ ok: true, via: "local", title: "E2E app", format: "html" });
    expect(e.steps).toEqual([
      expect.objectContaining({ step: "fetch", via: "direct", ok: true }),
      expect.objectContaining({ step: "convert", via: "html", ok: true }),
      // No extension is paired in this home: the user's own browser is skipped, and the install advice comes once.
      { step: "render", via: "extension", ok: false, cause: "unreachable", detail: "not installed" },
      expect.objectContaining({ step: "render", via: "local", ok: true }),
      expect.objectContaining({ step: "convert", via: "html", ok: true }),
    ]);
    expect(e.next_steps).toEqual([INSTALL_EXTENSION_ADVICE]);
    expect(e.data).toContain(APP_TEXT.trim());
    expect(e.data).not.toContain("Loading...");

    const progress = r.raw.map((l) => JSON.parse(l)).filter((m) => m.method === "notifications/progress").map((m) => m.params.message);
    expect(progress).toContain(`preparing the ${PLAYWRIGHT_CORE.label} (${PLAYWRIGHT_CORE.downloadMB} MB to download)`);
    // playwright-core was loaded from the home's modules folder (the daemon bundle does not carry it)
    const root = join(paths(home).modules, `${PLAYWRIGHT_CORE.name}@${PLAYWRIGHT_CORE.version}`);
    expect(readFileSync(join(root, ".ok"), "utf8")).toBe(integrity);
    expect(existsSync(join(root, "package", "package.json"))).toBe(true);
    expect(registryHits).toEqual([new URL(PLAYWRIGHT_CORE.tarball).pathname]);
    const daemonInputs = (JSON.parse(readFileSync("dist/daemon.meta.json", "utf8")) as { inputs: string[] }).inputs;
    expect(daemonInputs.some((p) => p.includes("playwright-core"))).toBe(false);
  }, 60_000);

  it("a page that asks to confirm on load is read in the dedicated browser: the dialog answered OK and quoted", async () => {
    const e = await r.tool("read_url", { url: `${base}/gate-app`, render: "always" });
    expect(e).toMatchObject({ ok: true, via: "local", final_url: `${base}/gate-app` });
    expect(e.data).toContain(APP_TEXT.trim());
    expect(e.notes.join(" ")).toContain('confirm "성인 인증이 필요합니다. 계속할까요?"');
  }, 60_000);

  it("a page whose script starts a download gives the converted file", async () => {
    const e = await r.tool("read_url", { url: `${base}/get-report` });
    expect(e).toMatchObject({ ok: true, via: "local", format: "pdf", final_url: `${base}/files/report` });
    expect(e.steps).toContainEqual({ step: "convert", via: "pdf", ok: true, detail: "1 page" });
    expect(e.data).toContain("Sonbal PDF fixture");
    expect(registryHits).toHaveLength(1);   // installed once
  }, 60_000);

  it("sonbal browser status shows the browser, the module and the running headless browser; reset deletes the profile", async () => {
    const s = await runCli(home, ["browser", "status", "--json"]);
    expect(s.code, s.stderr).toBe(0);
    expect(JSON.parse(s.stdout)).toMatchObject({
      browser: { path: findBrowser()!.path }, profile: { path: paths(home).browserProfile, exists: true },
      running: "headless", module: { state: "installed" }, login_hosts: [],
    });
    const reset = await runCli(home, ["browser", "reset", "--yes", "--json"]);
    expect(reset.code, reset.stderr).toBe(0);
    expect(JSON.parse(reset.stdout)).toMatchObject({ closed: true, profile_deleted: true, login_hosts_cleared: 0 });
    expect(existsSync(paths(home).browserProfile)).toBe(false);
    expect(browsersOn(paths(home).browserProfile)).toEqual([]);
    // the next read launches again on a new profile
    const again = await r.tool("read_url", { url: `${base}/app`, fresh: true });
    expect(again).toMatchObject({ ok: true, via: "local" });
  }, 60_000);
});

// ---- rendering in the user's own browser, through the Sonbal extension -------------------------------------------
//
// A temporary Chrome profile (never the user's own) gets the extension the daemon installed into the temporary home,
// connects to that daemon's admin port and pairs (the first pairing is accepted without asking). Branded Chrome 137+
// ignores --load-extension, so the extension is loaded through the browser's CDP pipe (Extensions.loadUnpacked, with
// --enable-unsafe-extension-debugging); a Chromium or Chrome for Testing build Playwright downloaded on this machine
// takes --load-extension instead. Without either the tests are skipped with the reason.

/** A Chromium or Chrome for Testing build in Playwright's browser cache (they still take --load-extension). */
function unbrandedChromium(): string | undefined {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH
    || (process.platform === "win32" ? join(local, "ms-playwright")
      : process.platform === "darwin" ? join(homedir(), "Library", "Caches", "ms-playwright") : join(homedir(), ".cache", "ms-playwright"));
  const inside = process.platform === "win32" ? ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"]
    : process.platform === "darwin"
      ? ["chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]
      : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  let dirs: string[];
  try { dirs = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)); } catch { return undefined; }
  dirs.sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)));
  for (const d of dirs) for (const f of inside) if (existsSync(join(root, d, f))) return join(root, d, f);
  return undefined;
}

interface WithExtension { context: BrowserContext; id: string; method: string; version: string; profile: string }

/**
 * Starts a browser on a new temporary profile with the unpacked extension in `dir` loaded, its downloads going to
 * `downloads`: the first way that works, or the reasons none did.
 */
async function launchWithExtension(dir: string, downloads: string): Promise<WithExtension | string> {
  const branded = findBrowser();
  const plain = unbrandedChromium();
  const attempts = [
    ...(branded ? [true, false].map((headless) => ({ exe: branded.path, headless, cdp: true })) : []),
    ...(plain ? [{ exe: plain, headless: true, cdp: false }] : []),
  ];
  const reasons: string[] = [];
  for (const a of attempts) {
    const profile = tmpDir(`${BRAND.cli}-e2e-chrome-`);
    const method = `${a.cdp ? "CDP Extensions.loadUnpacked" : "--load-extension"} (${a.headless ? "headless" : "headed"}, ${a.exe})`;
    let context: BrowserContext | undefined;
    try {
      context = await chromium.launchPersistentContext(profile, {
        executablePath: a.exe, headless: a.headless, acceptDownloads: true, downloadsPath: downloads,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: a.cdp ? ["--enable-unsafe-extension-debugging"] : [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
      });
      const started = context.waitForEvent("serviceworker", { timeout: 15_000 }).catch(() => undefined);
      if (a.cdp) await (await context.browser()!.newBrowserCDPSession()).send("Extensions.loadUnpacked", { path: dir });
      const worker = context.serviceWorkers().find((w) => w.url().startsWith("chrome-extension://")) ?? await started;
      if (!worker) throw new Error("the extension's service worker did not start");
      const id = await worker.evaluate(() => chrome.runtime.id);
      return { context, id, method, version: context.browser()!.version(), profile };
    } catch (e) {
      reasons.push(`${method}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      await context?.close().catch(() => {});
    }
  }
  return reasons.length ? reasons.join("; ") : "no Chrome, Edge or Chromium was found on this computer";
}

describe("read_url converts an HWP 5 file (the converter module downloaded into the home)", () => {
  let registry: ReturnType<typeof createServer> | undefined;
  const registryHits: string[] = [];
  let home = "";
  let h: Client;

  beforeAll(async () => {
    const work = mkdtempSync(join(tmpdir(), `${BRAND.cli}-e2e-hwp-`));
    writeFileSync(join(work, "in.txt"), `${HWP_TEXT}\n\nSonbal reads HWP 5 files.\n`);
    execFileSync(process.execPath, [resolve("node_modules/@ohah/hwpjs/dist/hwpjs.mjs"), "create", "--format", "hwp5", "--output", join(work, "notice.hwp"), "--text-file", join(work, "in.txt"), "--allow-stale-layout"]);
    HWP_DOC = new Uint8Array(readFileSync(join(work, "notice.hwp")));
    const tgz = readFileSync(packModule(HWPJS, work));
    const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    const tarballPath = new URL(HWPJS.tarball).pathname;
    registry = createServer((req, res) => {
      registryHits.push(req.url ?? "");
      if (req.url === tarballPath) { res.writeHead(200, { "content-type": "application/octet-stream" }); res.end(tgz); return; }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((ok) => registry!.listen(0, "127.0.0.1", () => ok()));
    home = freshHome();
    h = client("H", home, undefined, { [MODULE_REGISTRY_ENV]: `http://127.0.0.1:${(registry.address() as AddressInfo).port}#${integrity}` });
    await h.init();
  }, 90_000);

  afterAll(async () => {
    const pid = daemonPid(home);
    await runCli(home, ["stop"]);
    await waitFor(() => !alive(pid), 20_000);
    await new Promise<void>((ok) => { if (!registry) ok(); else { registry.closeAllConnections(); registry.close(() => ok()); } });
  }, 60_000);

  it("the first HWP read installs the converter with a progress notice; the text comes in the sandboxed reader", async () => {
    const res = await h.request("tools/call", { name: "read_url", arguments: { url: `${base}/notice.hwp` }, _meta: { progressToken: "e2e-hwp" } });
    const e = JSON.parse(res.result.content[0].text);
    expect(e).toMatchObject({ ok: true, format: "hwp", via: "direct" });
    expect(e.steps).toContainEqual({ step: "convert", via: "hwp", ok: true });
    expect(e.data).toContain(HWP_TEXT);
    expect(e.data).toContain("Sonbal reads HWP 5 files.");
    const progress = h.raw.map((l) => JSON.parse(l)).filter((m) => m.method === "notifications/progress").map((m) => m.params.message);
    expect(progress).toContain(`preparing the ${HWPJS.label} (${HWPJS.downloadMB} MB to download)`);
    expect(existsSync(join(paths(home).modules, `${HWPJS.name}@${HWPJS.version}`, "package", "dist", "hwpjs.mjs"))).toBe(true);
    expect(registryHits).toEqual([new URL(HWPJS.tarball).pathname]);
    // A second read uses the installed module: no download.
    const again = await h.tool("read_url", { url: `${base}/notice.hwp`, fresh: true });
    expect(again.data).toContain(HWP_TEXT);
    expect(registryHits).toHaveLength(1);
  }, 120_000);
});

describe("read_url renders in the user's own browser through the extension (a temporary Chrome profile)", () => {
  let home = "";
  let x: Client;
  let downloads = "";
  let browser: WithExtension | undefined;
  let unavailable = "";

  beforeAll(async () => {
    // launch: false, so a gap in the connection never starts the user's own browser; the daemon's own admin port, so
    // no other extension finds this daemon; LOCALAPPDATA and XDG_CONFIG_HOME of an empty folder, so pairing reads no
    // real browser's Local State; a dead module registry, so a fall-back to the dedicated window cannot download.
    const port = await freePort();
    home = freshHome({ config: `admin:\n  port: ${port}\nweb:\n  browser:\n    launch: false\n` });
    const elsewhere = tmpDir(`${BRAND.cli}-e2e-appdata-`);
    x = client("X", home, undefined, { LOCALAPPDATA: elsewhere, XDG_CONFIG_HOME: elsewhere, [MODULE_REGISTRY_ENV]: "http://127.0.0.1:9#sha512-none" });
    await x.init();
    // The daemon installed the built extension into the home and wrote its port and this run's secret there.
    const dir = paths(home).extensionDir;
    expect(JSON.parse(readFileSync(join(dir, DAEMON_FILE), "utf8"))).toEqual({ port: expect.any(Number), secret: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    // The installed build id is the source's version with a hash that includes this start's dialog token (so a changed token reloads the extension).
    const installed = (JSON.parse(readFileSync(join(dir, BUILD_FILE), "utf8")) as { build: string }).build;
    const source = (JSON.parse(readFileSync(join("dist", "extension", BUILD_FILE), "utf8")) as { build: string }).build;
    expect(installed).toMatch(/^[0-9A-Za-z.-]+\+[0-9a-f]{12}$/);
    expect(installed.split("+")[0]).toBe(source.split("+")[0]);
    expect(readFileSync(join(dir, "background.js"), "utf8")).toContain(JSON.stringify(installed));
    downloads = tmpDir(`${BRAND.cli}-e2e-downloads-`);
    const r = await launchWithExtension(dir, downloads);
    if (typeof r === "string") { unavailable = r; return; }
    browser = r;
  }, 90_000);

  afterAll(async () => {
    await browser?.context.close();
    if (!browser) return;
    expect(browsersOn(browser.profile)).toEqual([]);
    const pid = daemonPid(home);
    await runCli(home, ["stop"]);
    await waitFor(() => !alive(pid), 20_000);
  }, 60_000);

  it("the extension has the id the daemon allows, does the handshake, waits to be accepted, and pairs once accepted", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    expect(browser.id).toBe(EXTENSION_IDS[0]);
    /** `browser status --json`'s extension part, once `done` holds for it (or after 30 s). */
    const statusWhen = async (done: (s: any) => boolean): Promise<any> => {
      const end = Date.now() + 30_000;
      for (;;) {
        const s = JSON.parse((await runCli(home, ["browser", "status", "--json"])).stdout).extension;
        if (done(s) || Date.now() > end) return s;
        await sleep(500);
      }
    };
    // No install window is open (no `browser extension install` ran): even the first extension waits (ruling R29).
    // Being listed as waiting means the handshake went through: the daemon proved itself and the extension did too.
    let status = await statusWhen((s) => s.pending.length > 0);
    expect(status).toMatchObject({ available: true, pairings: [], pending: [expect.objectContaining({ n: 1, browser: findBrowser()?.kind ?? "chromium" })] });
    const accepted = await runCli(home, ["browser", "status", "--accept", "1"]);
    expect(accepted.code, accepted.stderr).toBe(0);
    status = await statusWhen((s) => s.pairings.some((p: { connected: boolean }) => p.connected));
    expect(status).toMatchObject({ available: true, pending: [] });
    expect(status.pairings).toEqual([expect.objectContaining({ browser: findBrowser()?.kind ?? "chromium", connected: true })]);
    expect(status.pairings[0].profile).toBeUndefined();   // no real Local State was read
  }, 60_000);

  it("a JavaScript-only page is read in the user's browser", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    const e = await x.tool("read_url", { url: `${base}/app` });
    expect(e).toMatchObject({ ok: true, via: "extension", title: "E2E app", format: "html" });
    expect(e.steps).toEqual([
      expect.objectContaining({ step: "fetch", via: "direct", ok: true }),
      expect.objectContaining({ step: "convert", via: "html", ok: true }),
      expect.objectContaining({ step: "render", via: "extension", ok: true, detail: expect.stringMatching(/^200 text\/html/) }),
      expect.objectContaining({ step: "convert", via: "html", ok: true }),
    ]);
    expect(e.data).toContain(APP_TEXT.trim());
    expect(e.data).not.toContain("Loading...");
  }, 60_000);

  it("a page that asks to confirm on load is read in the user's browser: the dialog answered OK and quoted", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    const e = await x.tool("read_url", { url: `${base}/gate-app`, render: "always" });
    expect(e).toMatchObject({ ok: true, via: "extension", final_url: `${base}/gate-app` });
    expect(e.data).toContain(APP_TEXT.trim());
    expect(e.notes.join(" ")).toContain('confirm "성인 인증이 필요합니다. 계속할까요?"');
  }, 60_000);

  it("a tab of the user's own is left alone, even when its site sends the old fixed mark and a made-up token", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    const token = readFileSync(paths(home).extensionToken, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{24}$/);
    // The installed scripts carry this install's token, not the slot or a product name.
    for (const f of ["dialogs.js", "background.js"]) expect(readFileSync(join(paths(home).extensionDir, f), "utf8")).toContain(token);
    expect(readFileSync(join(paths(home).extensionDir, "dialogs.js"), "utf8")).not.toContain("@@DIALOG_TOKEN@@");
    // Positive control: a work tab of the same browser has its dialog answered, so this test fails when the extension never loaded.
    const control = await x.tool("read_url", { url: `${base}/gate-app`, render: "always" });
    expect(control).toMatchObject({ ok: true, via: "extension" });
    expect(control.notes.join(" ")).toContain('confirm "');
    const page = await browser.context.newPage();
    try {
      await page.goto(`${base}/self-marked`);
      const seen = await page.evaluate((key) => ({
        marks: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).serverTiming.map((e) => e.name),
        natives: [window.confirm, window.alert, window.prompt].map((f) => /\[native code\]/.test(Function.prototype.toString.call(f))),
        key: Object.getOwnPropertyNames(window).includes(key),
      }), `_${token.slice(-12)}`);
      expect(seen.marks).toEqual([`${BRAND.cli}-read`, "f".repeat(24)]);   // the page's own header did arrive
      expect(seen.natives).toEqual([true, true, true]);
      expect(seen.key).toBe(false);
    } finally { await page.close(); }
  }, 60_000);

  it("a Basic-auth page leaves no window open", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    const e = await x.tool("read_url", { url: `${base}/basic-auth`, render: "always" });
    expect(e).toMatchObject({ ok: false });
    expect(JSON.stringify(e)).toContain("HTTP authentication");
    expect(e.steps).toContainEqual(expect.objectContaining({ step: "render", via: "extension", ok: false, cause: "upstream_error", detail: expect.stringContaining("HTTP authentication") }));
    await sleep(500);
    expect(browser.context.pages().filter((p) => p.url().startsWith(base))).toEqual([]);   // the work tab closed, and no dialog holds one open
  }, 60_000);

  it("a download a page's script starts is fetched again by the extension and leaves no file in Downloads", async (t) => {
    if (!browser) { t.skip(`no way to load the extension: ${unavailable}`); return; }
    const e = await x.tool("read_url", { url: `${base}/get-report` });
    expect(e).toMatchObject({ ok: true, via: "extension", format: "pdf", final_url: `${base}/files/report` });
    expect(e.steps).toContainEqual(expect.objectContaining({ step: "render", via: "extension", ok: true }));
    expect(e.steps).toContainEqual({ step: "convert", via: "pdf", ok: true, detail: "1 page" });
    expect(e.data).toContain("Sonbal PDF fixture");
    await sleep(1000);   // a download the extension did not stop would be written by now
    expect(readdirSync(downloads)).toEqual([]);
  }, 60_000);
});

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
    const ROUNDS = 3;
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
    }, 90_000);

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
    }, 90_000);

    it("it reads a page with a self-signed certificate past Chrome's certificate warning", async () => {
      const e = await u.tool("read_url", { url: `https://${certHost}/`, render: "always" });
      // On a failure the daemon's pass lines (with the UI Automation step) come with it.
      const dir = paths(home).logs;
      const passLines = (): string => readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n").split("\n").filter((l) => l.includes("certificate warning")).join("\n");
      expect(e, `${JSON.stringify(e.steps)}\n${passLines()}`).toMatchObject({ ok: true, via: "extension", title: "W6 certificate page" });
      expect(e.notes[0]).toBe(certNote("untrusted"));
      expect(e.data).toContain(CERT_TEXT_LINE);
    }, 90_000);

    it("the daemon's log names each pass, once per host", () => {
      const dir = paths(home).logs;
      const log = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
      expect(log.split(`passed Chrome's HTTPS-First warning for ${httpHost}`).length - 1).toBe(1);
      expect(log.split(`passed Chrome's certificate warning for ${certHost}`).length - 1).toBe(1);
      // Each pass gave the window that was in front back (the restore ran and worked).
      for (const host of [httpHost, certHost]) {
        const line = log.split("\n").find((l) => l.includes(` warning for ${host} `) && l.includes("passed Chrome's"));
        expect(line, host).toContain("; the window that was in front was given back");
      }
      expect(log).not.toContain("could not be given back");
    });

    it("a popup to an http-only host is never passed while another read's HTTPS-First warning is passed; Chrome does not remember it", async () => {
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
    }, 180_000);

    it("several reads at once, with a page opening popups: every HTTPS-First warning is passed, in every round", async () => {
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
    }, 600_000);
  });
}
