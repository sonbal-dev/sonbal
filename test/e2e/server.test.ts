// Hub (server mode) end to end: the real dist/daemon.mjs started by the real CLI in a temporary home, listening on
// loopback with `server.public_url: http://127.0.0.1:<port>` (http is allowed for loopback). The MCP SDK's own OAuth
// client registers (DCR), signs in with PKCE and calls a tool over /mcp; the owner's consent is given over HTTP with
// the owner's cookie and the hub's Origin, as the consent page's script does. Fake keys only; the upstream is the
// loopback fake from helpers.ts. Run with `npm run test:e2e`.
import { spawn } from "node:child_process";
import { request } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTOSTART_ENV } from "../../src/attach/autostart.js";
import { BRAND } from "../../src/brand.js";
import { CLI, cleanup, FAKE_MASTER_KEY, freePort, freshHome, runCli, sleep, upstream, waitFor } from "./helpers.js";

const OWNER_PASSWORD = "a long fake owner password";
const FAKE_KEY = "fakeHubEchoToken123456";
/** Claude Code's kind of redirect: loopback, any port. */
const CALLBACK = "http://127.0.0.1:53682/callback";
const APP_NAME = "e2e hub client";

/** The SDK's view of a client app: it keeps what the SDK hands it, and records where it would send the browser. */
class AppProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  get redirectUrl(): string { return CALLBACK; }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: APP_NAME, redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    };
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

let port: number;
let base: string;
let home: string;
let owner: string;   // the owner's cookie
const app = new AppProvider();
let connected: Client | undefined;
const cli = (args: string[], stdin?: string) => runCli(home, args, stdin);
const hub = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { redirect: "manual", ...init });

beforeAll(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  home = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "${base}"\n` });
  expect((await cli(["start"])).code).toBe(0);
});

afterAll(async () => {
  await connected?.close().catch(() => {});
  await cli(["stop"]);
  await cleanup();
});

describe("hub end to end", () => {
  it("a fresh hub: setup code from the log -> owner password -> SDK client OAuth (DCR + PKCE, consent approved over HTTP as the owner) -> tool call", async () => {
    // The setup code from the daemon log, then the owner password on /setup.
    const log = join(home, "logs", "daemon.log");
    await waitFor(() => existsSync(log) && /Setup code: \w{8} /.test(readFileSync(log, "utf8")), 10_000);
    const code = /Setup code: (\w{8}) /.exec(readFileSync(log, "utf8"))![1]!;
    const setup = await hub("/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ code, password: OWNER_PASSWORD }),
    });
    expect(setup.status).toBe(200);
    owner = String(setup.headers.get("set-cookie")).split(";")[0]!;
    expect((await cli(["secret", "set", "echo", "token"], `${FAKE_KEY}\n`)).code).toBe(0);

    // The SDK finds the hub's OAuth server from the 401, registers itself and asks to send the browser to /authorize.
    const mcpUrl = new URL(`${base}/mcp`);
    const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: app });
    await expect(new Client({ name: "e2e", version: "0" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(app.info?.client_id).toEqual(expect.any(String));
    const authorize = app.authorizationUrl!;
    expect(authorize.origin).toBe(base);
    expect(authorize.pathname).toBe("/oauth/authorize");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");

    // Without the owner's sign-in the browser goes to the login page first.
    const anonymous = await fetch(authorize, { redirect: "manual" });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toMatch(/^\/login\?next=/);
    // Signed in: the consent page names the app; approving it (as the page's script does) sends back a code.
    const consent = await fetch(authorize, { headers: { cookie: owner }, redirect: "manual" });
    expect(consent.status).toBe(200);
    const page = await consent.text();
    expect(page).toContain(APP_NAME);
    const request = /data-request="([^"]+)"/.exec(page)![1]!;
    const decided = await hub("/oauth/authorize/decision", {
      method: "POST", headers: { "content-type": "application/json", origin: base, cookie: owner },
      body: JSON.stringify({ request, decision: "approve" }),
    });
    expect(decided.status).toBe(200);
    const back = new URL(((await decided.json()) as { next: string }).next);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("e2e-state");
    await first.finishAuth(back.searchParams.get("code")!);
    expect(app.saved?.access_token).toEqual(expect.any(String));

    // A real tool call over /mcp with the access token: the hub sends the request upstream with the stored key.
    connected = new Client({ name: "e2e", version: "0" });
    await connected.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: app }));
    const r = await connected.callTool({ name: "get", arguments: { connector: "echo", path: "/hub-e2e" } });
    const text = (r.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ ok: true });
    expect(text).not.toContain(FAKE_KEY);
    expect(upstream.count("GET", "/hub-e2e")).toBe(1);
    expect(upstream.requests.find((q) => q.path === "/hub-e2e")!.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
  });

  it("server tokens lists the grant; --revoke ends it and the next call gets 401", async () => {
    const label = `${APP_NAME} (${app.info!.client_id})`;
    const listed = await cli(["server", "tokens", "--json"]);
    expect(listed.code).toBe(0);
    const grants = (JSON.parse(listed.stdout) as { grants: Array<{ id: string; client: string; scope: string; last_used: string }> }).grants;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ client: label, scope: expect.stringContaining("sonbal"), last_used: expect.any(String) });
    const text = await cli(["server", "tokens"]);
    expect(text.stdout).toContain(grants[0]!.id);
    expect(text.stdout).toContain(label);
    expect(listed.stdout + text.stdout).not.toContain(app.saved!.access_token);

    const wrong = await cli(["server", "tokens", "--revoke", "no-such-grant"]);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("no-such-grant");
    const revoked = await cli(["server", "tokens", "--revoke", grants[0]!.id]);
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toContain(`Disconnected ${label}`);

    // The same access token no longer opens /mcp, and the connected SDK client's next call fails.
    const after = await hub("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${app.saved!.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } }),
    });
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(after.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    await expect(connected!.callTool({ name: "status", arguments: {} })).rejects.toThrow();
    expect((await cli(["server", "tokens"])).stdout).toContain("No connected apps");

    const audit = JSON.parse((await cli(["audit", "--effect", "admin", "--json"])).stdout) as Array<{ tool: string; note?: string }>;
    expect(audit.some((a) => a.tool === "oauth_grant" && a.note?.includes(`owner approved ${label}`))).toBe(true);
    expect(audit.some((a) => a.tool === "oauth_revoke" && a.note?.includes(`disconnected ${label}`))).toBe(true);
  });

  it("the admin page to connect an app shows the address to paste", async () => {
    expect((await hub("/remote")).status).toBe(302);   // the owner signs in first
    const page = await hub("/remote/add", { headers: { cookie: owner } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`${base}/mcp`);
    const data = await (await hub("/api/remote", { headers: { cookie: owner } })).json() as { mcp_url: string; apps: unknown[] };
    expect(data.mcp_url).toBe(`${base}/mcp`);
    expect(data.apps).toEqual([]);
  });

  it("an unrestarted edit of server.public_url changes nothing yet: /mcp keeps the start-time address, like discovery and the Remote page", async () => {
    const config = join(home, "config.yaml");
    const before = readFileSync(config, "utf8");
    const moved = `http://localhost:${port}`;
    writeFileSync(config, before.replace(`public_url: "${base}"`, `public_url: "${moved}"`), "utf8");
    try {
      // The Remote page says a restart is needed once the daemon has read the edit.
      await waitFor(async () => {
        const r = await (await hub("/api/remote", { headers: { cookie: owner } })).json() as { restart_to_apply?: string[] };
        return r.restart_to_apply?.includes("server.public_url") === true;
      }, 10_000);
      const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } });
      const mcp = await hub("/mcp", {
        method: "POST", headers: { origin: base, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: initialize,
      });
      expect(mcp.status).toBe(401);   // the start-time origin is still accepted, and the challenge points at it
      expect(mcp.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
      const prm = await (await hub("/.well-known/oauth-protected-resource/mcp")).json() as { resource: string };
      expect(prm.resource).toBe(`${base}/mcp`);
    } finally {
      writeFileSync(config, before, "utf8");
    }
  });
});

describe("hub with a closed standard output", () => {
  it("keeps running after printing the setup code to a reader that went away (no EPIPE crash)", async () => {
    const p = await freePort();
    const h = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${p}"\n  public_url: "http://127.0.0.1:${p}"\n` });
    const child = spawn(process.execPath, [join(CLI, "..", "daemon.mjs"), "--server", "--home", h], {
      env: { ...process.env, [`${BRAND.envPrefix}_MASTER_KEY`]: FAKE_MASTER_KEY }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    child.stdout!.destroy();   // the reader (a supervisor, a closed terminal) is gone before the setup line is written
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
    let exited: number | null | undefined;
    child.on("exit", (code) => { exited = code; });
    try {
      const log = join(h, "logs", "daemon.log");
      await waitFor(() => existsSync(log) && /Setup code: \w{8} /.test(readFileSync(log, "utf8")), 15_000);
      await sleep(1500);   // the failed write's error arrives asynchronously
      expect(stderr).not.toMatch(/EPIPE|daemon stopping/);
      expect(exited).toBeUndefined();
      expect((await fetch(`http://127.0.0.1:${p}/health`)).status).toBe(200);
    } finally {
      child.kill();
    }
  });
});

describe("one PC with remote access (remote on, remote off)", () => {
  it("keeps everything a PC has: the extension on a port of its own, never on the tunnel's; off again leaves a plain PC", async () => {
    const p = await freePort();
    const h = freshHome({ config: `server:\n  listen: "127.0.0.1:${p}"\n` });
    const env = { [AUTOSTART_ENV]: "fake" };
    const run = (args: string[]) => runCli(h, args, "", env);
    const extensionPort = async (): Promise<number> => (JSON.parse((await run(["browser", "status", "--json"])).stdout) as { extension: { port: number } }).extension.port;
    try {
      const on = await run(["remote", "on", "https://my-pc.example.ts.net", "--json"]);
      expect(on.stderr + on.stdout).toContain("setup_code");
      expect(on.code).toBe(0);
      expect((await fetch(`http://127.0.0.1:${p}/health`)).status).toBe(200);
      const upgrade = (port: number): Promise<number> => new Promise((resolve, reject) => {
        const q = request({ host: "127.0.0.1", port, path: "/extension", headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==" } }, (r) => { r.resume(); resolve(r.statusCode!); });
        q.on("error", reject); q.end();
      });
      expect(await upgrade(p)).toBe(404);
      const own = await extensionPort();
      expect(own).not.toBe(p);
      expect(await upgrade(own)).toBe(403);   // there, but only for an extension's Origin
      expect((await run(["remote", "off"])).code).toBe(0);
      expect(JSON.parse((await run(["remote", "status", "--json"])).stdout)).toMatchObject({ on: false });
      expect(await extensionPort()).toBeGreaterThan(0);
    } finally {
      await run(["stop"]);
    }
  });
});
