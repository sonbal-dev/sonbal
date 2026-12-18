// The in-tab part of a site request (design 2026-12-18-browser-session-requests), run in the installed Chrome on a
// temporary profile against a loopback fake site: the session's header templates are filled from the page's cookie and
// storage inside the tab, the request carries the site's cookies (credentials: include), an empty template stops it
// before anything is sent, and what the tab gives back holds the answer only, never a filled value. The user's own
// Chrome and profile are never touched; nothing here reaches a real site.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { SITE_FETCH_FN, type InTabArgs, type InTabResult } from "../../../src/web/control/site-fetch.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const chrome = findBrowser();
const TOKEN = `fakeTok${Math.random().toString(36).slice(2, 10)}`;

interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }

describe.skipIf(!chrome)("the site request inside a tab (installed Chrome, temporary profile)", () => {
  let server: Server;
  let base: string;
  const seen: Seen[] = [];
  let context: import("playwright-core").BrowserContext;
  let page: import("playwright-core").Page;

  beforeAll(async () => {
    server = createServer((q, r) => {
      let body = "";
      q.on("data", (d: Buffer) => { body += d.toString("utf8"); });
      q.on("end", () => {
        const url = q.url ?? "/";
        if (url.startsWith("/api/")) seen.push({ method: q.method ?? "", url, headers: q.headers, body });
        if (url === "/login") {
          r.writeHead(200, { "content-type": "text/html", "set-cookie": `accessToken_=${TOKEN}; Path=/` });
          r.end("<p>Log out</p>");
        } else if (url === "/api/list") {
          // Like the real site: without the token header the connection is reset.
          if (q.headers.authorization !== `bearer ${TOKEN}` || q.headers.webservice !== "1") { q.socket.destroy(); return; }
          r.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          r.end(JSON.stringify({ rows: [{ 매물: "A" }], cookie_sent: (q.headers.cookie ?? "").includes("accessToken_=") }));
        } else if (url === "/api/echo") {
          r.writeHead(200, { "content-type": "application/json" });
          r.end(JSON.stringify({ ok: true }));
        } else if (url === "/api/big") {
          r.writeHead(200, { "content-type": "text/plain" });
          r.end("x".repeat(5000));
        } else {
          r.writeHead(200, { "content-type": "text/html" });
          r.end("<p>Home</p>");
        }
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pw = await import("playwright-core");
    context = await pw.chromium.launchPersistentContext(tmpDir("site-fetch-profile-"), { executablePath: chrome!.path, headless: true });
    page = context.pages()[0] ?? await context.newPage();
  }, 60_000);
  afterAll(async () => {
    await context?.close();
    await new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  });
  beforeEach(async () => {
    seen.length = 0;
    await context.clearCookies();
    await page.goto(`${base}/`);
  });

  const run = (a: Partial<InTabArgs>): Promise<InTabResult> => page.evaluate(
    ([fn, args]) => (0, eval)(`(${fn})`)(args) as Promise<InTabResult>,
    [SITE_FETCH_FN, {
      url: `${base}/api/list`, method: "POST", headers: { "content-type": "application/json" }, body: '{"page":1}', maxBytes: 1_000_000,
      templates: { authorization: "bearer {{cookie:accessToken_}}", webservice: "1" }, ...a,
    } as InTabArgs] as const,
  );

  it("not signed in: the empty cookie template stops it before anything is sent", async () => {
    expect(await run({})).toEqual({ missing: ["cookie:accessToken_"] });
    expect(seen).toEqual([]);
  });

  it("signed in: the token goes in the header and the site's cookies go along; the answer comes back, the token does not", async () => {
    await page.goto(`${base}/login`);
    const r = await run({});
    expect(r).toMatchObject({ status: 200, url: `${base}/api/list` });
    const ok = r as Extract<InTabResult, { status: number }>;
    expect(ok.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(Buffer.from(ok.body, "base64").toString("utf8"))).toEqual({ rows: [{ 매물: "A" }], cookie_sent: true });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", body: '{"page":1}', headers: { authorization: `bearer ${TOKEN}`, webservice: "1", "content-type": "application/json" } });
  });

  it("local and session storage templates, with a dot path into a JSON value", async () => {
    await page.evaluate(() => { localStorage.setItem("auth", JSON.stringify({ user: { token: "L1" } })); sessionStorage.setItem("k", "S1"); });
    const r = await run({ url: `${base}/api/echo`, method: "GET", body: undefined, headers: {}, templates: { "x-a": "{{local:auth.user.token}}", "x-b": "pre-{{session:k}}" } });
    expect(r).toMatchObject({ status: 200 });
    expect(seen[0]!.headers).toMatchObject({ "x-a": "L1", "x-b": "pre-S1" });
    expect(await run({ url: `${base}/api/echo`, method: "GET", body: undefined, templates: { "x-a": "{{local:auth.nope}}", "x-b": "{{session:none}}" } }))
      .toEqual({ missing: ["local:auth.nope", "session:none"] });
  });

  it("logged_in cookie: a tab without it is signed out, before the templates", async () => {
    expect(await run({ loggedInCookie: "accessToken_" })).toEqual({ signedOut: "the cookie accessToken_ is not set" });
    await page.goto(`${base}/login`);
    expect(await run({ loggedInCookie: "accessToken_" })).toMatchObject({ status: 200 });
  });

  it("a reset connection is the browser's error; a body over maxBytes is refused", async () => {
    await page.goto(`${base}/login`);
    const reset = await run({ templates: { authorization: "bearer wrong-{{cookie:accessToken_}}" } });
    expect(reset).toMatchObject({ error: expect.stringMatching(/fetch/i) });
    expect(await run({ url: `${base}/api/big`, method: "GET", body: undefined, maxBytes: 1000 })).toEqual({ tooLarge: 5000 });
  });
});
