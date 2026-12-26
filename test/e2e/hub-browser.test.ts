// B5, end to end: a hub session drives an attached PC's browser, and a hub's own browser (design 5 10, J16). Real daemons in
// temporary homes: a hub in server mode on loopback (OAuth sign-in of an SDK client, as server.test.ts), and a PC attached by
// pair-code whose dedicated window is a real Chrome on a temporary profile (its window opens on the desktop: set
// <PREFIX>_E2E_DESKTOP=1, and the desktop must not be locked). A second hub with web.browser.path set drives its own
// headless Chrome. Fake keys and loopback pages only. Run with `npm run test:e2e` after `npm run build`.
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OPENER_ENV } from "../../src/admin/open.js";
import { AUTOSTART_ENV } from "../../src/attach/autostart.js";
import { BRAND } from "../../src/brand.js";
import { SCREEN_ENV } from "../../src/core/screen.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { ENGINE_REGISTRY_ENV } from "../../src/web/control/engines/fetch.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { paths } from "../../src/core/paths.js";
import { loadExtension, startControlChrome, type ControlChrome } from "./control-chrome.js";
import { startLoginSite, TOTP_SEED, type LoginSite } from "../fixtures/login-site.js";
import { parseTotp, totpCode } from "../../src/core/totp.js";
import { cleanup, client as shim, freePort, freshHome, runCli, sleep, waitFor, type Client as ShimClient } from "./helpers.js";

const chrome = findBrowser();
const CACHE = join(process.cwd(), "test", ".cache", "engines");
const DESKTOP = process.platform === "win32" && process.env[`${BRAND.envPrefix}_E2E_DESKTOP`] === "1";
function locked(): boolean {
  if (process.platform !== "win32") return false;
  try { return execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], { encoding: "utf8", windowsHide: true }).includes("LogonUI.exe"); } catch { return false; }
}
const SKIP = chrome === undefined ? "no Chrome on this computer"
  : !existsSync(CACHE) ? "the engine cache is missing (run node scripts/engines-fetch.mjs)" : "";
const NO_DESKTOP = !DESKTOP ? `the PC's dedicated window opens on the desktop: set ${BRAND.envPrefix}_E2E_DESKTOP=1 on Windows` : locked() ? "the desktop is locked (LogonUI runs)" : "";

const OWNER_PASSWORD = "a long fake owner password";
const CALLBACK = "http://127.0.0.1:53682/callback";
const PC_NAME = "e2e-pc";
const USER = "e2e-user";
const PASSWORD = "e2eHubSitePw-Q7x!2";
const NO_BROWSER = join(tmpdir(), "no-such-browser-e2e", "chrome");

class AppProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed; saved?: OAuthTokens; verifier = ""; authorizationUrl?: URL;
  get redirectUrl(): string { return CALLBACK; }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "e2e hub client", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  state(): string { return "e2e-state"; }
  clientInformation(): OAuthClientInformationMixed | undefined { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed): void { this.info = i; }
  tokens(): OAuthTokens | undefined { return this.saved; }
  saveTokens(t: OAuthTokens): void { this.saved = t; }
  redirectToAuthorization(u: URL): void { this.authorizationUrl = u; }
  saveCodeVerifier(v: string): void { this.verifier = v; }
  codeVerifier(): string { return this.verifier; }
}

/** A hub's owner sets up, and an SDK client signs in with OAuth (consent approved as the owner) and connects to /mcp. */
async function connectApp(home: string, base: string, setupCode?: string): Promise<Client> {
  const log = join(home, "logs", "daemon.log");
  await waitFor(() => existsSync(log) && /Setup code: \w{8} /.test(readFileSync(log, "utf8")), 15_000);
  const code = setupCode ?? /Setup code: (\w{8}) /.exec(readFileSync(log, "utf8"))![1]!;
  const hub = (path: string, init: RequestInit = {}): Promise<Response> => fetch(`${base}${path}`, { redirect: "manual", ...init });
  const setup = await hub("/setup", { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ code, password: OWNER_PASSWORD }) });
  expect(setup.status).toBe(200);
  const owner = String(setup.headers.get("set-cookie")).split(";")[0]!;
  const app = new AppProvider();
  const mcpUrl = new URL(`${base}/mcp`);
  const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: app });
  await expect(new Client({ name: "e2e", version: "0" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  const consent = await fetch(app.authorizationUrl!, { headers: { cookie: owner }, redirect: "manual" });
  const request = /data-request="([^"]+)"/.exec(await consent.text())![1]!;
  const decided = await hub("/oauth/authorize/decision", { method: "POST", headers: { "content-type": "application/json", origin: base, cookie: owner }, body: JSON.stringify({ request, decision: "approve" }) });
  const back = new URL(((await decided.json()) as { next: string }).next);
  await first.finishAuth(back.searchParams.get("code")!);
  const c = new Client({ name: "e2e", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: app }));
  return c;
}

async function registry(): Promise<{ base: string; close(): Promise<void> }> {
  const s: Server = createServer((q, r) => {
    const file = join(CACHE, basename(new URL(q.url ?? "/", "http://x").pathname));
    if (!existsSync(file)) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { "content-type": "application/octet-stream" });
    r.end(readFileSync(file));
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  return { base: `http://127.0.0.1:${(s.address() as { port: number }).port}`, close: () => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); }) };
}

type Env = Record<string, any>;
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Env> {
  const r = await c.callTool({ name, arguments: args });
  return JSON.parse((r.content as Array<{ type: string; text: string }>)[0]!.text) as Env;
}
const json = <T>(r: { code: number; stdout: string; stderr: string }): T => {
  if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout) as T;
};
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) return n === "browser" || n === "engines" || n === "modules" ? [] : filesUnder(f);
    return statSync(f).size < 20_000_000 ? [f] : [];
  });
}
const toolNames = async (c: Client): Promise<string[]> => (await c.listTools()).tools.map((t) => t.name);
const BROWSER_TOOLS = ["browser", "browser_tabs", "browser_read", "browser_run", "browser_shot", "browser_dialog", "browser_login", "browser_input"];

describe.skipIf(SKIP !== "" || NO_DESKTOP !== "")(`a hub session drives an attached PC's browser${SKIP || NO_DESKTOP ? `: skipped, ${SKIP || NO_DESKTOP}` : ""}`, () => {
  let reg: Awaited<ReturnType<typeof registry>>;
  let site: LoginSite;
  let hubBase = "", hub = "", pc = "";
  let pcEnv: NodeJS.ProcessEnv = {};
  let app: Client;
  const answers: string[] = [];
  const hubCli = (args: string[], stdin?: string) => runCli(hub, args, stdin);
  const pcCli = (args: string[], stdin?: string) => runCli(pc, args, stdin, pcEnv);
  const t = async (name: string, args: Record<string, unknown> = {}): Promise<Env> => { const e = await call(app, name, args); answers.push(JSON.stringify(e)); return e; };

  beforeAll(async () => {
    reg = await registry();
    site = await startLoginSite({ accounts: { [USER]: PASSWORD } });
    const port = await freePort();
    hubBase = `http://127.0.0.1:${port}`;
    hub = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "${hubBase}"\nweb:\n  browser:\n    path: ${JSON.stringify(NO_BROWSER)}\n` });
    pc = freshHome({ config: `web:\n  browser:\n    path: ${JSON.stringify(chrome!.path)}\n` });
    pcEnv = { [AUTOSTART_ENV]: "fake", [OPENER_ENV]: "fake", [ENGINE_REGISTRY_ENV]: reg.base, [MODULE_REGISTRY_ENV]: `${reg.base}#${PLAYWRIGHT_CORE.integrity}` };
    expect((await runCli(hub, ["start"], "", { [ENGINE_REGISTRY_ENV]: reg.base, [SCREEN_ENV]: "none" })).code).toBe(0);
    const { code } = json<{ code: string }>(await hubCli(["server", "pair-code", "--json"]));
    expect(json<{ restarted: boolean }>(await pcCli(["attach", hubBase, "--code", code, "--name", PC_NAME, "--json"])).restarted).toBe(true);
    await waitFor(async () => json<{ link?: string }>(await pcCli(["hub", "status", "--json"])).link === "up", 30_000);
    app = await connectApp(hub, hubBase);
  }, 150_000);

  afterAll(async () => {
    await app?.close().catch(() => {});
    await pcCli(["stop"]).catch(() => undefined);
    await hubCli(["stop"]).catch(() => undefined);
    await site?.close();
    await reg?.close();
    await cleanup();
  }, 60_000);

  it("1. capabilities and listing: the hub lists the PC's browser.control and the eight browser tools", async () => {
    const nodes = json<{ nodes: Array<{ name: string; capabilities?: string[] }> }>(await hubCli(["server", "nodes", "--json"])).nodes;
    const node = nodes.find((n) => n.name === PC_NAME);
    expect(node).toBeDefined();
    if (node?.capabilities) expect(node.capabilities).toEqual(expect.arrayContaining(["browser.control"]));
    await waitFor(async () => { const names = await toolNames(app); return BROWSER_TOOLS.every((n) => names.includes(n)); }, 20_000);
  }, 60_000);

  it("2. a hub session signs in on the PC's browser with the PC's vault; the value is nowhere else (J16)", async () => {
    // The sign-in is stored on the PC, the way its owner does: on the PC's own admin page (a site entry is never set from a hub or attached route, J16).
    const link = json<{ url: string }>(await pcCli(["open", "--no-open", "--json"])).url;
    const first = await fetch(link, { redirect: "manual" });
    const cookie = first.headers.getSetCookie()[0]!.split(";")[0]!;
    const adminOrigin = new URL(link).origin;
    const stored = await fetch(`${adminOrigin}/api/secrets`, {
      method: "POST", headers: { cookie, "content-type": "application/json", origin: adminOrigin },
      body: JSON.stringify({ connector: "site", profile: "demo", values: { username: USER, password: PASSWORD } }),
    });
    expect(stored.status, await stored.clone().text()).toBe(200);
    const opened = await t("browser", { cmds: [`open ${site.A}/login`], session: "h1", timeout_ms: 120_000 });
    expect(opened, JSON.stringify(opened).slice(0, 800)).toMatchObject({ ok: true });
    expect(String(opened.browser)).toContain(`on ${PC_NAME}`);
    expect((await t("browser", { cmds: ['fill #u "{{secret:site.demo.username}}"', 'fill #p "{{secret:site.demo.password}}"', "click #go"], session: "h1" })).ok).toBe(true);
    await waitFor(() => site.received.some((r) => r.path === "/login" && r.fields.p === PASSWORD), 10_000);
    expect(site.received.filter((r) => r.path === "/login")[0]!.fields).toMatchObject({ u: USER, p: PASSWORD });
    // A site entry that exists only in the hub vault: named, and sent to the PC's browser it is not found.
    const other = await t("browser", { cmds: ['fill #p "{{secret:site.hubonly.password}}"'], session: "h1" });
    expect(other).toMatchObject({ ok: false, cause: "secret_not_found" });
    // The value is in no answer, no audit record and no log of either side.
    const hay = [...answers, ...[hub, pc].flatMap((h) => [...filesUnder(join(h, "logs")), ...filesUnder(join(h, "audit"))].map((f) => readFileSync(f, "utf8")))];
    for (const h of hay) expect(h).not.toContain(PASSWORD);
    const rows = json<unknown[]>(await hubCli(["audit", "--limit", "500", "--json"]));
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    expect(JSON.stringify(json<unknown[]>(await pcCli(["audit", "--limit", "500", "--json"])))).not.toContain(PASSWORD);
  }, 180_000);

  it("a sign-in that waits for a code is finished by hand on the hub's page, and what is typed is kept nowhere", async () => {
    const r = await t("browser_login", { url: `${site.A}/totp-login`, site: "demo", method: "vault", session: "h9" });
    expect(r, JSON.stringify(r).slice(0, 800)).toMatchObject({ ok: true, data: { state: "needs_user", asks: "code" } });
    const link = new URL(String(r.data.user_page));
    expect(link.origin).toBe(hubBase);
    const owner = String((await fetch(`${hubBase}/login`, { method: "POST", headers: { "content-type": "application/json", origin: hubBase }, body: JSON.stringify({ password: OWNER_PASSWORD }) })).headers.get("set-cookie")).split(";")[0]!;
    expect((await fetch(link, { redirect: "manual" })).status).toBe(302);
    expect((await fetch(link, { headers: { cookie: owner } })).status).toBe(200);
    const act = async (action: Record<string, unknown>): Promise<Env> => (await fetch(`${hubBase}/api${link.pathname}`, { method: "POST", headers: { cookie: owner, "content-type": "application/json", origin: hubBase }, body: JSON.stringify({ action }) })).json() as Promise<Env>;
    const seen = await act({ kind: "look" });
    expect(seen, JSON.stringify(seen).slice(0, 300)).toMatchObject({ ok: true, signed_in: false, host: new URL(site.A).host });
    const at = (await t("browser_run", { code: "return await page.evaluate(() => { const b = document.getElementById('code').getBoundingClientRect(); document.activeElement?.blur(); return { x: (b.x + b.width / 2) / innerWidth, y: (b.y + b.height / 2) / innerHeight }; });", session: "h9" })).data as { x: number; y: number };
    expect(await act({ kind: "tap", ...at })).toMatchObject({ ok: true });
    const code = totpCode(parseTotp(TOTP_SEED), Date.now()).code;
    expect(await act({ kind: "text", text: code })).toMatchObject({ ok: true });
    const done = await act({ kind: "submit" });
    expect(done, JSON.stringify({ ...done, base64: "" })).toMatchObject({ ok: true, signed_in: true });
    expect(site.received.filter((x) => x.path === "/code").at(-1)!.fields.code).toBe(code);
    expect((await t("browser_login", { wait: true, timeout_s: 20, session: "h9" })).data).toMatchObject({ state: "signed_in" });
    // The user's own input is in no answer to the app, and in no log or audit record of either side.
    const kept = [...answers, ...[hub, pc].flatMap((h) => [...filesUnder(join(h, "logs")), ...filesUnder(join(h, "audit"))].map((f) => readFileSync(f, "utf8")))].join("\n");
    expect(kept).toContain("admin_step");
    expect(kept).not.toContain(code);
  }, 180_000);

  it("site.request opens the PC's loopback entry page in the PC's browser (batch A concern)", async () => {
    const r = await t("secret_request", { connector: "site:other", url: site.A });
    expect(r, JSON.stringify(r).slice(0, 600)).toMatchObject({ ok: true, data: { opened: true, opened_on: PC_NAME } });
    // The PC's fake opener recorded the address it would have opened (no extension is paired): its own admin page.
    const recorded = readFileSync(join(pc, "state", "opened-fake.jsonl"), "utf8").trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l) as { url: string });
    const entry = recorded.at(-1)!.url;
    expect(entry).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    const page = await fetch(entry, { redirect: "manual" });
    expect([200, 302]).toContain(page.status);
  }, 60_000);

  it("3. call states: a long browser_run is still_running from the hub, and its result comes with the next call", async () => {
    expect((await t("browser_tabs", { action: "new", url: `${site.A}/home`, session: "h3", timeout_ms: 120_000 })).ok).toBe(true);
    const first = await t("browser_run", { code: "await new Promise((r) => setTimeout(r, 60000)); return 'slow-done';", session: "h3", timeout_s: 120 });
    expect(first.cause, JSON.stringify(first).slice(0, 400)).toBe("still_running");
    await sleep(15_000);
    const next = await t("browser_tabs", { action: "status", session: "h3" });
    expect(JSON.stringify(next)).toContain("late_results");
    expect(JSON.stringify(next)).toContain("slow-done");
    expect(JSON.stringify(next)).toContain(PC_NAME);
  }, 200_000);

  it("4. an attached session on the PC gets the PC's own browser, not no_browser", async () => {
    const local: ShimClient = shim("pc-attached", pc, undefined, pcEnv);
    try {
      await local.init();
      const r = await local.tool("browser", { cmds: [`open ${site.A}/home`], session: "own", timeout_ms: 120_000 });
      expect(r, JSON.stringify(r).slice(0, 400)).toMatchObject({ ok: true });
      expect(r.cause).not.toBe("no_browser");
    } finally { await local.close(); }
  }, 150_000);

  it("5. a PC that drops: node_unavailable with the last signal, the tools leave the list; back, the same session has its tab", async () => {
    await pcCli(["stop"]);
    await waitFor(async () => !(await toolNames(app)).includes("browser"), 60_000);
    const gone = await t("browser_tabs", { action: "list", session: "h1" });
    expect(gone).toMatchObject({ ok: false, cause: "node_unavailable" });
    expect(JSON.stringify(gone)).toMatch(/last|signal|seconds/i);
    expect((await pcCli(["start"])).code).toBe(0);
    await waitFor(async () => (await toolNames(app)).includes("browser"), 90_000);
    const back = await t("browser_tabs", { action: "list", session: "h1", timeout_ms: 120_000 });
    expect(back, JSON.stringify(back).slice(0, 600)).toMatchObject({ ok: true });
    // The same session on the same PC. (A dedicated window closes with the PC's daemon, so its tabs are not there again;
    // a browser driven through the extension keeps them: see the field checks in the rulings note.)
    const status = await t("browser_tabs", { action: "status", session: "h1" });
    expect(JSON.stringify(status)).toContain(PC_NAME);
  }, 240_000);
});

describe.skipIf(SKIP !== "")(`the hub's own browser${SKIP ? `: skipped, ${SKIP}` : ""}`, () => {
  let reg: Awaited<ReturnType<typeof registry>>;
  let site: LoginSite;
  let hub = "", base = "";
  let app: Client;

  beforeAll(async () => {
    reg = await registry();
    site = await startLoginSite({ accounts: { [USER]: PASSWORD } });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    hub = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "${base}"\nweb:\n  browser:\n    path: ${JSON.stringify(chrome!.path)}\n` });
    expect((await runCli(hub, ["start"], "", { [ENGINE_REGISTRY_ENV]: reg.base, [SCREEN_ENV]: "none", [MODULE_REGISTRY_ENV]: `${reg.base}#${PLAYWRIGHT_CORE.integrity}` })).code).toBe(0);
    app = await connectApp(hub, base);
  }, 120_000);

  afterAll(async () => {
    await app?.close().catch(() => {});
    await runCli(hub, ["stop"]).catch(() => undefined);
    await site?.close();
    await reg?.close();
    await cleanup();
  }, 60_000);

  it("6. open works on a loopback page, `browser` names the hub, show and use_node are refused", async () => {
    await waitFor(async () => (await toolNames(app)).includes("browser"), 20_000);
    const r = await call(app, "browser", { cmds: [`open ${site.A}/login`], session: "own", timeout_ms: 120_000 });
    expect(r, JSON.stringify(r).slice(0, 800)).toMatchObject({ ok: true });
    expect(String(r.browser)).toMatch(/hub|server/i);
    const shown = await call(app, "browser_tabs", { action: "show", session: "own" });
    expect(JSON.stringify(shown)).toContain("the hub's browser has no screen");
    const node = await call(app, "browser_tabs", { action: "use_node", node: PC_NAME, session: "own" });
    expect(node.ok).toBe(false);
    expect(JSON.stringify(node)).toMatch(/not a browser this hub can use now/);
  }, 180_000);
});

describe.skipIf(chrome?.kind !== "chrome" || SKIP !== "")("one PC with remote access: an app outside uses the user's own Chrome", () => {
  let reg: Awaited<ReturnType<typeof registry>>;
  let home = "";
  let c: ControlChrome | undefined;
  let app: Client | undefined;
  let page: Server;
  afterAll(async () => { await app?.close().catch(() => {}); await c?.close(); await runCli(home, ["stop"]); page?.close(); await reg?.close(); await cleanup(); }, 40_000);

  it("opens and reads a tab in the paired browser; hub.browser_control: false ends that for the same session", async () => {
    reg = await registry();
    page = createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end("<title>Mine</title><h1>Seen in my own Chrome</h1>"); });
    await new Promise<void>((ok) => page.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(page.address() as { port: number }).port}/`;
    const port = await freePort(), base = `http://127.0.0.1:${port}`;
    const config = `server:\n  listen: "127.0.0.1:${port}"\nweb:\n  browser:\n    launch: false\n`;
    home = freshHome({ config });
    const env = { [ENGINE_REGISTRY_ENV]: reg.base, [AUTOSTART_ENV]: "fake" };
    const on = await runCli(home, ["remote", "on", base, "--json"], "", env);
    expect(on.code, on.stderr).toBe(0);
    c = startControlChrome({ exe: chrome!.path, profile: tmpDir("one-pc-chrome-") });
    expect((await c.send("Browser.getVersion")).result?.product).toMatch(/^Chrome/);
    await loadExtension(c, paths(home).extensionDir);
    const ext = async () => json<{ extension: { pending: unknown[]; pairings: Array<{ connected: boolean }> } }>(await runCli(home, ["browser", "status", "--json"])).extension;
    await waitFor(async () => (await ext()).pending.length > 0, 30_000);
    expect((await runCli(home, ["browser", "status", "--accept", "1"])).code).toBe(0);
    await waitFor(async () => (await ext()).pairings.some((p) => p.connected), 30_000);
    app = await connectApp(home, base, (JSON.parse(on.stdout) as { setup_code: string }).setup_code);
    expect(await toolNames(app)).toEqual(expect.arrayContaining(BROWSER_TOOLS));
    const opened = await call(app, "browser_tabs", { action: "new", url });
    expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
    expect(JSON.stringify(opened)).toMatch(/Chrome \d+/);
    expect(JSON.stringify(await call(app, "browser_read", {}))).toContain("Seen in my own Chrome");
    expect((await c.targets()).some((x) => x.url === url)).toBe(true);
    writeFileSync(paths(home).config, `${readFileSync(paths(home).config, "utf8")}\nhub:\n  browser_control: false\n`);
    await sleep(1_200);
    expect(await call(app, "browser_read", {})).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "hub.browser_control" });
  }, 120_000);
});
