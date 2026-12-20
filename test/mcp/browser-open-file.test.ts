// browser_open of a file on the user's computer (design 2026-12-20-show-pdf): a file:/// address or a full path is
// opened by starting the user's own browser with it (a new tab of the running one); the browser tools' file rule
// applies, a missing file says so, and the #page fragment is kept. On a hub the PC the file is on opens it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { Session } from "../../src/mcp/session.js";
import { browserOpenTool, localFileTarget, type BrowserOpenHub } from "../../src/mcp/tools/browser-open.js";
import { navigationResult } from "../../src/mcp/tools/browser/tabs.js";
import type { ToolCtx } from "../../src/mcp/toolset.js";
import { PDF_ADVICE } from "../../src/web/control/navigate.js";
import type { Connection } from "../../src/web/extension/hub.js";
import type { Renderer } from "../../src/web/render-types.js";
import { VERSION } from "../../src/version.js";
import { cleanupEach, removeHome } from "../helpers/cleanups.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const cleanups = cleanupEach();
const ctx = (): ToolCtx => ({ session: new Session({ ...TEST_SESSION, route: "local" }), requestId: 1, resent: false });

async function core(config?: string): Promise<Core> {
  const extension = { id: "extension", label: "your browser", render: async () => { throw new Error("not used"); } } as unknown as Renderer;
  const c = await testCore({ renderers: [extension], ...(config !== undefined ? { config } : {}) });
  cleanups.push(async () => { await c.close(); await removeHome(c.paths.home); });
  return c;
}

function hub(paired = true): { hub: BrowserOpenHub; requests: string[] } {
  const conn: Connection = {
    pairing: { id: "p1", name: "Chrome 159", browser: { name: "chrome", version: "159.0" }, created: 0, last_seen: 0, profile: "Profile 2" },
    browser: { name: "chrome", version: "159.0" }, build: VERSION, since: 1, lastSignal: 1,
  } as Connection;
  const requests: string[] = [];
  return {
    requests,
    hub: {
      pick: () => (paired ? conn : undefined),
      pairings: { list: () => (paired ? [conn.pairing] : []) },
      request: async (_c, op) => { requests.push(op); return {}; },
    },
  };
}

function pdfFile(): string {
  const dir = tmpDir("open-file-");
  mkdirSync(join(dir, "회계"), { recursive: true });
  const p = join(dir, "회계", "(주)보글 세무조정계산서.pdf");
  writeFileSync(p, "%PDF-1.4\n");
  return p;
}

describe("localFileTarget", () => {
  it("reads a file:/// address with its fragment and a full path; anything else is not a file", () => {
    const p = pdfFile();
    const href = pathToFileURL(p).href;
    expect(localFileTarget(`${href}#page=5`)).toEqual({ href: `${href}#page=5`, path: p });
    expect(localFileTarget(p)).toEqual({ href, path: p });
    expect(localFileTarget("https://example.com/a.pdf")).toBeUndefined();
    expect(localFileTarget("a.pdf")).toBeUndefined();
  });
});

describe("browser_open of a local file", () => {
  it("starts the paired browser (its profile) with the address, fragment kept; the extension is not asked", async () => {
    const c = await core();
    const h = hub();
    const launched: Array<{ path: string; args: string[] }> = [];
    const tool = browserOpenTool(c, { hub: h.hub, launchFile: (found, args) => { launched.push({ path: found.path, args }); }, findBrowser: () => ({ path: "C:/chrome.exe", kind: "chrome" }) });
    const p = pdfFile();
    const href = `${pathToFileURL(p).href}#page=5`;
    const r = await tool.handler({ url: href }, ctx());
    expect(r).toMatchObject({ ok: true, data: { opened: href, file: p, window: "your browser", browser: "Chrome 159" } });
    expect(String(r.note)).toContain("not driven");
    expect(launched).toEqual([{ path: "C:/chrome.exe", args: ["--profile-directory=Profile 2", href] }]);
    expect(h.requests).toEqual([]);
  });

  it("a full path works too, and with no pairing the installed browser is started without a profile", async () => {
    const c = await core();
    const launched: string[][] = [];
    const tool = browserOpenTool(c, { hub: hub(false).hub, launchFile: (_f, args) => { launched.push(args); }, findBrowser: () => ({ path: "C:/edge.exe", kind: "edge" }) });
    const p = pdfFile();
    const r = await tool.handler({ url: p }, ctx());
    expect(r).toMatchObject({ ok: true, data: { opened: pathToFileURL(p).href, file: p } });
    expect(launched).toEqual([[pathToFileURL(p).href]]);
  });

  it("a missing file, a file in the Sonbal home and, under browser.file_urls deny, any file are refused before anything starts", async () => {
    const c = await core();
    const launched: string[][] = [];
    const deps = { hub: hub().hub, launchFile: (_f: unknown, args: string[]) => { launched.push(args); }, findBrowser: () => ({ path: "C:/chrome.exe", kind: "chrome" as const }) };
    const tool = browserOpenTool(c, deps);
    const missing = join(tmpDir("open-missing-"), "none.pdf");
    expect(await tool.handler({ url: missing }, ctx())).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no file") });
    const inHome = join(c.paths.home, "config.yaml");
    writeFileSync(inHome, "x: 1\n", { flag: "a" });
    expect(await tool.handler({ url: inHome }, ctx())).toMatchObject({ ok: false, cause: "local_file_blocked" });
    const denied = await core("browser:\n  file_urls: deny\n");
    expect(await browserOpenTool(denied, deps).handler({ url: pdfFile() }, ctx())).toMatchObject({ ok: false, cause: "local_file_blocked", setting: "browser.file_urls" });
    expect(launched).toEqual([]);
  });

  it("no browser found: ok false with the path for the user to open", async () => {
    const c = await core();
    const tool = browserOpenTool(c, { hub: hub(false).hub, launchFile: () => { throw new Error("not used"); }, findBrowser: () => undefined });
    const p = pdfFile();
    const r = await tool.handler({ url: p }, ctx());
    expect(r).toMatchObject({ ok: false, cause: "no_browser" });
    expect(JSON.stringify(r.next_steps)).toContain("open the file");
  });

  it("a web address keeps its #page fragment in the user's tab", async () => {
    const c = await core();
    const opened: unknown[] = [];
    const h = hub();
    h.hub.request = async (_c, _op, payload) => { opened.push(payload); return {}; };
    const r = await browserOpenTool(c, { hub: h.hub }).handler({ url: "https://example.com/report.pdf#page=3" }, ctx());
    expect(r).toMatchObject({ ok: true, data: { opened: "https://example.com/report.pdf#page=3" } });
    expect(opened).toEqual([{ url: "https://example.com/report.pdf#page=3" }]);
  });
});

describe("a PDF stopped in a driven tab", () => {
  it("says the tab did not show it and points to browser_open for showing it", () => {
    const r = navigationResult(7, { kind: "pdf", url: "https://example.com/a.pdf", advice: PDF_ADVICE });
    expect(r.data).toEqual({ tab: 7, url: "https://example.com/a.pdf", pdf: true, shown: false });
    expect(r.note).toContain("did not show");
    expect(r.next_steps).toEqual([expect.stringContaining("browser_open")]);
    expect(PDF_ADVICE).toContain("read_url");
  });
});
