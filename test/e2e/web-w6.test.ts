// W6 reading-accuracy cases, end to end: the real daemon (dist/shim.mjs starts dist/daemon.mjs) in a temporary home reads
// local servers on loopback. No real site, no user profile: the dedicated window runs on the home's own temporary
// profile (playwright-core comes from a loopback registry, as in web.test.ts), and the daemon's Node trusts a throwaway CA
// only through NODE_EXTRA_CA_CERTS in the daemon's own environment (the OS store is never touched).
//
// Already covered by web.test.ts, so not repeated here: the Basic-auth page in the user's own browser (extension), the
// HTTPS-First warning passed with UI Automation (http-only page, Windows), a self-signed page passed in the extension, the
// confirm-on-load dialog and the download. Popups need a user gesture (Chrome's blocker), which only the renderer's own
// tests (test/web/browser/renderer.test.ts) can give; a page that opens a window on load is checked here for what it
// does without one.
//
// Certificates: Chrome trusts no test root here, so every https case below ends at the same Chrome error and goes through
// the dedicated window's per-tab ignore; the kind in the note ("expired", "name mismatch", ...) comes from the daemon's
// own check, where NODE_EXTRA_CA_CERTS gives each kind its own Node error code.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { CERT_TEXT } from "../../src/web/render-types.js";
import { certNote, HTTP_AUTH, HTTP_NOTE, popupsNote, READ_BUDGET_MS } from "../../src/web/read.js";
import { makeCa, makeLeaf } from "../helpers/certs.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { RESET_TEXT } from "../../src/core/http.js";
import { alive, cleanup, FAKE_MASTER_KEY, client, daemonPid, freshHome, runCli, waitFor, type Client } from "./helpers.js";
import { packModule } from "./pack-module.js";

const para = (n: number, word = "Sentence"): string => Array.from({ length: n }, (_, i) => `<p>${word} number ${i} of an invented article, long enough to be read as the main text.</p>`).join("");
const page = (title: string, body: string): string => `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1>${body}</article></body></html>`;
const html = (r: ServerResponse, body: string, status = 200, headers: Record<string, string> = {}): void => { r.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers }); r.end(body); };
const listen = (s: Server): Promise<number> => new Promise((ok) => s.listen(0, "127.0.0.1", () => ok((s.address() as AddressInfo).port)));
const close = (s: Server): Promise<void> => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); });

// ---- servers ----------------------------------------------------------------------------------------------------
const FRAME_A = "Text of the first frame of the invented frameset, long enough to count as content of its own.";
const FRAME_B = "Text of the second frame of the invented frameset, also long enough to count as content.";
const LATE = "Text the page's script adds three seconds after the load event, in an invented single-page app.";
const REFRESHING = "Invented text of a page that reloads itself over and over.";

function site(q: IncomingMessage, r: ServerResponse): void {
  const path = (q.url ?? "/").split("?")[0]!;
  switch (path) {
    case "/frameset": return html(r, '<html><head><title>Frames</title></head><frameset cols="50%,50%"><frame src="/f1"><frame src="/f2"></frameset></html>');
    case "/f1": return html(r, `<html><body>${para(5, FRAME_A)}</body></html>`);
    case "/f2": return html(r, `<html><body>${para(5, FRAME_B)}</body></html>`);
    case "/late": return html(r, `<!doctype html><title>Late app</title><div id=app>Loading...</div><script>setTimeout(() => { document.getElementById("app").innerHTML = ${JSON.stringify(para(6, LATE))}; }, 3000);</script>`);
    case "/refreshing": return html(r, `<!doctype html><title>Refreshing</title><div id=app>Loading...</div><script>document.getElementById("app").innerHTML = ${JSON.stringify(para(6, REFRESHING))}; setTimeout(() => location.reload(), 400);</script>`);
    case "/bot-429": return html(r, "<html><head><title>Just a moment...</title></head><body><h1>Checking your browser before accessing the site</h1><p>Please complete the security check to continue.</p></body></html>", 429);
    case "/cf-403": return html(r, "<html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1><p>You are unable to access this site. This website is using a security service to protect itself from online attacks.</p></body></html>", 403);
    case "/drop": q.socket.destroy(); return;
    case "/popup-on-load": return html(r, `<!doctype html><title>Pop</title><article>${para(6, "Popup page")}</article><script>window.open("/ad");</script>`);
    case "/ad": return html(r, "<title>Ad</title><p>an advertisement</p>");
    case "/basic-auth": r.writeHead(401, { "www-authenticate": 'Basic realm="private"', "content-type": "text/html" }); r.end("<title>401</title>Unauthorized"); return;
    case "/plain": return html(r, page("Plain page", para(6, "Plain")));
    default: r.writeHead(404); r.end();
  }
}

let base = "";
const servers: Server[] = [];
const caDir = tmpDir(`${BRAND.cli}-e2e-w6-ca-`);
const NOW = Date.now();
const DAY = 86_400_000;
const trusted = makeCa("W6 Test Root");
const middle = makeCa("W6 Test Intermediate", { parent: trusted });
const SECURE = "Text of an invented page served over https with a certificate problem, long enough to count.";
const securePage = page("Secure page", para(6, SECURE));
interface Secure { kind: string; port: number }
const secure: Record<string, Secure> = {};
let aiaPort = 0;
let aiaHits = 0;

async function startSecure(): Promise<void> {
  const make = async (kind: string, o: { names: string[]; selfSigned?: boolean; notBefore?: Date; notAfter?: Date; ca?: typeof trusted; chain?: string[]; aia?: string }): Promise<void> => {
    const leaf = makeLeaf({ names: o.names, ...(o.selfSigned ? { selfSigned: true } : { ca: o.ca ?? trusted }), notBefore: o.notBefore ?? new Date(NOW - DAY), notAfter: o.notAfter ?? new Date(NOW + 30 * DAY), ...(o.aia ? { aia: o.aia } : {}) });
    const srv = createHttps({ key: leaf.keyPem, cert: leaf.certPem }, (_q, r) => html(r, securePage));
    servers.push(srv as unknown as Server);
    secure[kind] = { kind, port: await listen(srv as unknown as Server) };
  };
  await make("self_signed", { names: ["127.0.0.1"], selfSigned: true });
  await make("expired", { names: ["127.0.0.1"], notBefore: new Date(NOW - 30 * DAY), notAfter: new Date(NOW - DAY) });
  await make("name_mismatch", { names: ["other.example.com"] });
  // the intermediate is served by a local AIA server, not by the site
  const aia = createServer((_q, r) => { aiaHits++; r.writeHead(200, { "content-type": "application/pkix-cert" }); r.end(middle.der); });
  servers.push(aia);
  aiaPort = await listen(aia);
  await make("missing_intermediate", { names: ["127.0.0.1"], ca: middle, aia: `http://127.0.0.1:${aiaPort}/ca.cer` });
}

beforeAll(async () => {
  const s = createServer(site);
  servers.push(s);
  base = `http://127.0.0.1:${await listen(s)}`;
  await startSecure();
  writeFileSync(join(caDir, "root.pem"), trusted.certPem);
}, 60_000);
afterAll(async () => {
  await Promise.all(servers.map(close));
  await cleanup();
});

const CERT_CODE: Record<string, string> = { self_signed: "DEPTH_ZERO_SELF_SIGNED_CERT", expired: "CERT_HAS_EXPIRED", name_mismatch: "ERR_TLS_CERT_ALTNAME_INVALID" };
const secureUrl = (kind: string): string => `https://127.0.0.1:${secure[kind]!.port}/`;
const renderSteps = (e: any): unknown[] => (e.steps as { step: string }[]).filter((s) => s.step === "render");

describe("direct reads with the dedicated browser unavailable (a dead module registry)", () => {
  let c: Client;
  beforeAll(async () => {
    c = client("W6D", freshHome(), undefined, { NODE_EXTRA_CA_CERTS: join(caDir, "root.pem"), [MODULE_REGISTRY_ENV]: "http://127.0.0.1:9#sha512-none" });
    await c.init();
  }, 60_000);

  it("a frameset page gives its frames' text in order, from direct fetches, with no render", async () => {
    const e = await c.tool("read_url", { url: `${base}/frameset` });
    expect(e).toMatchObject({ ok: true, via: "direct", title: "Frames" });
    expect(e.steps).toContainEqual({ step: "frames", via: "direct", ok: true, detail: "2 of 2 same-origin frames fetched" });
    expect(renderSteps(e)).toEqual([]);
    expect(e.data.indexOf(FRAME_A)).toBeGreaterThanOrEqual(0);
    expect(e.data.indexOf(FRAME_B)).toBeGreaterThan(e.data.indexOf(FRAME_A));
  });

  it("a 429 bot-check page: the failure says what the site answered, and the browser was tried", async () => {
    const e = await c.tool("read_url", { url: `${base}/bot-429` });
    expect(e).toMatchObject({ ok: false, cause: "rate_limited", http_status: 429 });
    expect(e.error).toContain("the site answered 429: Just a moment...");
    expect(e.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, code: "429" });
    expect(renderSteps(e).length).toBeGreaterThan(0);   // a bot refusal goes to the browser (here every renderer is unavailable)
  });

  it("a Cloudflare-like 403 page: refused, the block page's own words in the failure, the browser tried", async () => {
    const e = await c.tool("read_url", { url: `${base}/cf-403` });
    expect(e).toMatchObject({ ok: false, cause: "upstream_error", http_status: 403 });
    expect(e.error).toContain("the site answered 403: Attention Required! | Cloudflare");
    expect(e.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, code: "403" });
    expect(renderSteps(e).length).toBeGreaterThan(0);
  });

  it("a server that drops the connection fails with the reset text, the original code in the step, and the browser tried", async () => {
    const e = await c.tool("read_url", { url: `${base}/drop` });
    expect(e).toMatchObject({ ok: false, cause: "unreachable" });
    expect(e.error).toContain(RESET_TEXT);
    expect(e.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, code: "UND_ERR_SOCKET", detail: RESET_TEXT });
    expect(renderSteps(e).length).toBeGreaterThan(0);
  });

  it("a closed port on this PC fails at once, with no browser tried (ruling P5; the public-looking name case is unit-tested)", async () => {
    const closed = await new Promise<number>((ok) => { const s = createNet(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => ok(p)); }); });
    const e = await c.tool("read_url", { url: `http://127.0.0.1:${closed}/` });
    expect(e).toMatchObject({ ok: false, cause: "unreachable", error: "127.0.0.1: the connection was refused" });
    expect(e.steps).toEqual([expect.objectContaining({ step: "fetch", via: "direct", ok: false, code: "ECONNREFUSED" })]);
  });

  // NODE_EXTRA_CA_CERTS gives each certificate problem its own Node error code, so the daemon's own check tells them apart.
  it.each(Object.keys(CERT_CODE))("an https page with a certificate problem (%s): the failure names it, with Node's original code in the step", async (kind) => {
    const e = await c.tool("read_url", { url: secureUrl(kind), render: "never" });
    expect(e).toMatchObject({ ok: false, cause: "unreachable" });
    expect(e.error).toContain(CERT_TEXT[kind as keyof typeof CERT_TEXT]);
    expect(e.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, code: CERT_CODE[kind], detail: CERT_TEXT[kind as keyof typeof CERT_TEXT] });
  });

  it("a site that does not send its intermediate certificate is read: the daemon fetches it from the AIA address once", async () => {
    const before = aiaHits;
    const e = await c.tool("read_url", { url: secureUrl("missing_intermediate"), render: "never" });
    expect(e).toMatchObject({ ok: true, via: "direct", title: "Secure page" });
    expect(e.data).toContain(SECURE);
    expect(aiaHits).toBeGreaterThan(before);
  });
});

describe.skipIf(!findBrowser())("the dedicated window (its own temporary profile; playwright-core from a loopback registry)", () => {
  let c: Client;
  let home = "";
  beforeAll(async () => {
    const dir = tmpDir(`${BRAND.cli}-e2e-w6-pack-`);
    const { tgz, integrity } = packModule(PLAYWRIGHT_CORE, dir);
    const tarballPath = new URL(PLAYWRIGHT_CORE.tarball).pathname;
    const registry = createServer((q, r) => { if (q.url === tarballPath) { r.writeHead(200, { "content-type": "application/octet-stream" }); r.end(tgz); } else { r.writeHead(404); r.end(); } });
    servers.push(registry);
    const port = await listen(registry);
    home = freshHome();
    c = client("W6B", home, undefined, { NODE_EXTRA_CA_CERTS: join(caDir, "root.pem"), [MODULE_REGISTRY_ENV]: `http://127.0.0.1:${port}#${integrity}` });
    await c.init();
  }, 90_000);
  afterAll(async () => {
    const pid = daemonPid(home);
    await runCli(home, ["stop"]);
    await waitFor(() => !alive(pid), 20_000);
  }, 60_000);

  it("a single-page app that fills in three seconds after the load is read whole", async () => {
    const e = await c.tool("read_url", { url: `${base}/late` });
    expect(e).toMatchObject({ ok: true, via: "local", title: "Late app" });
    expect(e.data).toContain(LATE);
    expect(e.data).not.toContain("Loading...");
  }, 60_000);

  it("a page that reloads itself over and over is read well inside the 90 s budget", async () => {
    const t = Date.now();
    const e = await c.tool("read_url", { url: `${base}/refreshing`, render: "always" });
    expect(Date.now() - t).toBeLessThan(READ_BUDGET_MS);
    expect(e).toMatchObject({ ok: true, via: "local", title: "Refreshing" });
    expect(e.data).toContain(REFRESHING);
  }, 100_000);

  // Chrome trusts none of the test certificates, so each of these ends at Chrome's one "not from a trusted authority" error
  // (an expired or mismatched name is only told apart when a trusted root signed the leaf, which would need the OS store):
  // the note is the "untrusted" one for all, and Node's own code stays in the failed direct step where there was one.
  it.each(["self_signed", "expired", "name_mismatch", "missing_intermediate"])("an https page with a certificate problem (%s) is read past the warning, with the note on top", async (kind) => {
    const e = await c.tool("read_url", { url: secureUrl(kind), render: "always" });
    expect(e).toMatchObject({ ok: true, via: "local", title: "Secure page" });
    expect(e.notes[0]).toBe(certNote("untrusted"));
    expect(e.data).toContain(SECURE);
    if (kind in CERT_CODE) expect(e.steps[0]).toMatchObject({ step: "fetch", ok: false, code: CERT_CODE[kind] });
  }, 60_000);

  it("an http-only page needs no HTTPS-First pass here (the flag is off in this window): no warning note (the extension's pass is in web.test.ts)", async () => {
    const e = await c.tool("read_url", { url: `${base}/plain`, render: "always" });
    expect(e).toMatchObject({ ok: true, via: "local", title: "Plain page" });
    expect(e.notes).not.toContain(HTTP_NOTE);
  }, 60_000);

  it("a Basic-auth page fails with the HTTP authentication text and is never answered", async () => {
    const e = await c.tool("read_url", { url: `${base}/basic-auth`, render: "always" });
    expect(e).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(e.error).toContain(HTTP_AUTH);
    expect(e.steps).toContainEqual(expect.objectContaining({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: expect.stringContaining(HTTP_AUTH) }));
  }, 60_000);

  it("a page that opens a window on load, with no user gesture: the page is read and the note is not claimed unless a window opened", async () => {
    const e = await c.tool("read_url", { url: `${base}/popup-on-load`, render: "always" });
    expect(e).toMatchObject({ ok: true, via: "local", title: "Pop" });
    expect(e.data).toContain("Popup page number 0");
    // Chrome's blocker normally stops it; when a window did open it is counted and closed, and the note says so.
    const popup = (e.notes as string[]).filter((n) => n.startsWith("the page opened"));
    expect(popup.length === 0 || popup[0] === popupsNote(1)).toBe(true);
  }, 60_000);
});

describe("scripts/field-recheck.mjs reads a list through the built shim (temporary home, loopback addresses only)", () => {
  it("writes results.jsonl and summary.json with the counts of each group", async () => {
    const work = tmpDir(`${BRAND.cli}-e2e-w6-recheck-`);
    const home = freshHome({ config: "web:\n  browser:\n    launch: false\n" });
    const list = join(work, "list.jsonl");
    const out = join(work, "out");
    const gone = `http://127.0.0.1:${await new Promise<number>((ok) => { const s = createNet(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => ok(p)); }); })}/`;
    writeFileSync(list, [
      { url: `${base}/plain`, group: "false_fail" }, { url: gone, group: "false_fail" },
      { url: `${base}/frameset`, group: "false_success" }, { url: `${base}/plain`, group: "random", baseline_ok: true },
    ].map((r) => JSON.stringify(r)).join("\n"));
    const r = await new Promise<{ code: number | null; stdout: string }>((done) => {
      const child = spawn(process.execPath, ["scripts/field-recheck.mjs", "--list", list, "--out", out, "--home", home],
        { env: { ...process.env, [`${BRAND.envPrefix}_MASTER_KEY`]: FAKE_MASTER_KEY, [MODULE_REGISTRY_ENV]: "http://127.0.0.1:9#sha512-none" }, windowsHide: true });
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      child.on("close", (code) => done({ code, stdout }));
    });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("127.0.0.1");   // counts only, never an address
    const rows = readFileSync(join(out, "results.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows).toHaveLength(4);
    expect(rows.find((x) => x.url === gone)).toMatchObject({ ok: false, cause: "unreachable", group: "false_fail" });
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.false_fail).toMatchObject({ n: 2, ok: 1, success_rate: 0.5, failures: [{ url: gone, cause: "unreachable" }] });
    expect(summary.false_success).toMatchObject({ n: 1, with_content: 1, resolved: 1 });
    expect(summary.random).toMatchObject({ n: 1, ok: 1, baseline_ok: 1, baseline_ok_now_ok: 1, regressions: [] });
    expect(summary.over_90s).toEqual([]);
    // the daemon this run started in the temporary home is stopped with the rest by cleanup()
  }, 120_000);
});
