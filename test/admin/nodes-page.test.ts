// The attached PCs on the hub's Connections page (/remote, /api/nodes, /api/nodes/pair-code, /api/nodes/revoke) and a PC's own admin
// page while it is attached (a redirect to the hub, or a banner while standalone).
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { AdminAuth, COOKIE_NAME } from "../../src/admin/auth.js";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { nodeHub, type NodeHub } from "../helpers/node-hub.js";
import { testCore } from "../helpers/test-core.js";

const PASSWORD = "correct horse battery";

let hub: NodeHub | undefined;
const servers: Server[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  for (const c of closers.splice(0)) await c();
  await hub?.close();
  hub = undefined;
});

/** A hub with an owner password set and a signed-in session. */
async function signedIn(): Promise<{ hub: NodeHub; cookie: string; api(method: string, path: string, json?: unknown): Promise<Response> }> {
  const h = await nodeHub();
  hub = h;
  await h.owner.setPassword(h.owner.newSetupCode(), PASSWORD);
  const r = await fetch(`${h.base}/login`, { method: "POST", headers: { "content-type": "application/json", origin: h.base }, body: JSON.stringify({ password: PASSWORD }) });
  expect(r.status).toBe(200);
  const cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
  const api = (method: string, path: string, json?: unknown): Promise<Response> => fetch(`${h.base}${path}`, {
    method, redirect: "manual",
    headers: { cookie, ...(json !== undefined ? { "content-type": "application/json", origin: h.base } : method === "POST" ? { origin: h.base, "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : method === "POST" ? { body: "{}" } : {}),
  });
  return { hub: h, cookie, api };
}

describe("the PCs on the Apps and PCs page", () => {
  it("is for the owner only", async () => {
    const h = await nodeHub();
    hub = h;
    const page = await fetch(`${h.base}/remote`, { redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/login?next=%2Fremote");
    expect((await fetch(`${h.base}/api/nodes`)).status).toBe(401);
    const post = await fetch(`${h.base}/api/nodes/revoke`, { method: "POST", headers: { origin: h.base, "content-type": "application/json" }, body: "{}" });
    expect(post.status).toBe(401);
    // A keys-only session (from a link handed to a client) is not the owner: no list either.
    const keys = `${COOKIE_NAME}=${new AdminAuth(h.core.paths, h.core.clock).newSession("keys")}`;
    expect((await fetch(`${h.base}/remote`, { redirect: "manual", headers: { cookie: keys } })).status).toBe(302);
    expect((await fetch(`${h.base}/api/nodes`, { headers: { cookie: keys } })).status).toBe(401);
  });

  it("lists a node with its version, pairing time, last signal and connection, beside the apps; its old address leads there", async () => {
    const s = await signedIn();
    const n = s.hub.pair("Desk PC");
    s.hub.nodes.seen(n.node_id, { last_seen: s.hub.core.clock.now() });
    const api = await (await s.api("GET", "/api/nodes")).json() as { nodes: Array<Record<string, unknown>> };
    expect(api.nodes).toHaveLength(1);
    expect(api.nodes[0]).toMatchObject({ id: n.node_id, name: "Desk PC", connected: false, version: expect.any(String), paired: expect.any(String), last_signal: expect.any(String) });
    expect(JSON.stringify(api)).not.toContain(n.device_token);
    expect(JSON.stringify(api)).not.toMatch(/token_hash/);

    const page = await (await s.api("GET", "/remote")).text();
    expect(page).toContain("Desk PC");
    expect(page).toContain(`data-node="${n.node_id}"`);
    expect(page).toContain("not connected");
    expect(page).toMatch(/href="\/remote" aria-current="page"/);
    expect(page).not.toContain(n.device_token);
    expect(page.indexOf("<h2>Apps</h2>")).toBeLessThan(page.indexOf("<h2>PC</h2>"));
    expect(page).not.toContain('href="/nodes"');
    const old = await s.api("GET", "/nodes");
    expect([old.status, old.headers.get("location")]).toEqual([302, "/remote#pcs"]);
  });

  it("names the programs that use the hub through a PC, with their last use", async () => {
    const s = await signedIn(), n = s.hub.pair("Desk PC"), at = s.hub.core.clock.now();
    s.hub.nodes.used(n.node_id, "dsh-mcp-client", true); s.hub.nodes.used(n.node_id, "<b>odd</b>", false);
    const page = await (await s.api("GET", "/remote")).text();
    expect(page).toContain("2 programs use it"); expect(page).toContain("dsh-mcp-client"); expect(page).not.toContain("<b>odd</b>"); expect(page).toContain("cannot be approved or disconnected on its own");
    const api = await (await s.api("GET", "/api/nodes")).json() as { nodes: Array<{ programs: Array<{ name: string }> }> };
    expect(api.nodes[0]!.programs.map((p) => p.name)).toEqual(["<b>odd</b>", "dsh-mcp-client"]); expect(at).toBeGreaterThan(0);
  });

  it("shows a connected node as connected", async () => {
    const s = await signedIn();
    const n = s.hub.pair("Desk PC");
    const stream = await fetch(`${s.hub.base}/node/jobs`, { headers: { authorization: `Bearer ${n.device_token}` } });
    expect(stream.status).toBe(200);
    const api = await (await s.api("GET", "/api/nodes")).json() as { nodes: Array<{ connected: boolean }> };
    expect(api.nodes[0]!.connected).toBe(true);
    await stream.body?.cancel();
  });

  it("makes a pairing code that attaches a PC once, shows its expiry, and audits it", async () => {
    const s = await signedIn();
    const r = await s.api("POST", "/api/nodes/pair-code");
    expect(r.status).toBe(200);
    const j = await r.json() as { code: string; expires_in_s: number };
    expect(j.code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    expect(j.expires_in_s).toBe(600);
    const paired = s.hub.nodes.pair(j.code, { name: "Laptop", version: "0.0.0", capabilities: [] });
    expect(paired.node_id).toBeTruthy();
    expect(() => s.hub.nodes.pair(j.code, { name: "Again", version: "0.0.0", capabilities: [] })).toThrow();
    const audit = await s.hub.core.audit.query({ text: "pairing code" });
    expect(audit.some((a) => a.tool === "admin_nodes_pair_code" && a.effect === "admin" && a.session.route === "admin")).toBe(true);
    // The code is on the page only when it was just made (the API answer), never in the page source.
    expect(await (await s.api("GET", "/remote")).text()).not.toContain(j.code);
  });

  it("disconnect revokes the node, closes its stream, and its reconnect gets 401 (audited)", async () => {
    const s = await signedIn();
    const n = s.hub.pair("Desk PC");
    const auth = { authorization: `Bearer ${n.device_token}` };
    const stream = await fetch(`${s.hub.base}/node/jobs`, { headers: auth });
    expect(stream.status).toBe(200);
    expect(s.hub.jobs.connected(n.node_id)).toBe(true);
    const ended = (async () => { for await (const _ of stream.body as unknown as AsyncIterable<Uint8Array>) { /* until the hub ends it */ } })();

    const r = await s.api("POST", "/api/nodes/revoke", { id: n.node_id });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, revoked: { id: n.node_id, name: "Desk PC" } });
    await ended;   // the stream was closed by the hub
    expect(s.hub.jobs.connected(n.node_id)).toBe(false);
    expect(s.hub.nodes.list()).toEqual([]);
    expect((await fetch(`${s.hub.base}/node/jobs`, { headers: auth })).status).toBe(401);
    const audit = await s.hub.core.audit.query({ text: "Desk PC" });
    expect(audit.some((a) => a.tool === "admin_nodes_revoke" && a.effect === "admin" && a.session.route === "admin")).toBe(true);
  });

  it("refuses an unknown node and a malformed body, and needs a JSON POST", async () => {
    const s = await signedIn();
    expect((await s.api("POST", "/api/nodes/revoke", { id: "nope" })).status).toBe(404);
    expect((await s.api("POST", "/api/nodes/revoke", { nope: 1 })).status).toBe(400);
    const plain = await fetch(`${s.hub.base}/api/nodes/revoke`, { method: "POST", headers: { cookie: s.cookie, origin: s.hub.base, "content-type": "text/plain" }, body: "{}" });
    expect(plain.status).toBe(415);
  });
});

describe("POST /node/detach (a PC leaves on its own)", () => {
  it("revokes the calling node, closes its stream and audits it with route attached", async () => {
    const h = await nodeHub();
    hub = h;
    const n = h.pair("Desk PC");
    const auth = { authorization: `Bearer ${n.device_token}` };
    const stream = await fetch(`${h.base}/node/jobs`, { headers: auth });
    const ended = (async () => { for await (const _ of stream.body as unknown as AsyncIterable<Uint8Array>) { /* until the hub ends it */ } })();
    const r = await fetch(`${h.base}/node/detach`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
    await ended;
    expect(h.nodes.list()).toEqual([]);
    expect((await fetch(`${h.base}/node/jobs`, { headers: auth })).status).toBe(401);
    const audit = await h.core.audit.query({ text: "detached" });
    expect(audit.some((a) => a.tool === "node_detach" && a.session.route === "attached" && a.session.client === "Desk PC")).toBe(true);
  });

  it("needs a device token", async () => {
    const h = await nodeHub();
    hub = h;
    expect((await fetch(`${h.base}/node/detach`, { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("a PC's own admin page while attached", () => {
  async function pcAdmin(attached: () => { hub: string; up: boolean; standalone?: string; fallback?: "local" | "fail" } | undefined): Promise<{ base: string; cookie: string }> {
    const core = await testCore();
    closers.push(() => core.close());
    writeFileSync(core.paths.config, "");
    const admin = createAdmin(core, new Toolset(core), { port: () => port, attached });
    let port = 0;
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
    port = started.port;
    servers.push(started.server);
    const r = await fetch(admin.links.adminUrl(), { redirect: "manual" });
    return { base: `http://127.0.0.1:${port}`, cookie: String(r.headers.get("set-cookie")).split(";")[0]! };
  }

  it("answers 302 to the hub's admin address while the job stream is up, but keeps APIs, key entry and approvals local", async () => {
    const pc = await pcAdmin(() => ({ hub: "https://hub.example.test", up: true }));
    const get = (path: string): Promise<Response> => fetch(`${pc.base}${path}`, { redirect: "manual", headers: { cookie: pc.cookie } });
    for (const path of ["/", "/services", "/locks", "/settings/trades", "/backup"]) {
      const r = await get(path);
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe(`https://hub.example.test${path}`);
    }
    expect((await get("/rooms")).headers.get("location")).toBe("https://hub.example.test/rooms");
    expect((await get("/api/notices")).status).toBe(200);
    expect((await get("/inbox")).status).toBe(200);
    expect((await get("/secrets/echo")).status).not.toBe(302);
  });

  it("serves the local page with a one-line banner while standalone", async () => {
    const pc = await pcAdmin(() => ({ hub: "https://hub.example.test", up: false, standalone: "ECONNREFUSED" }));
    const r = await fetch(`${pc.base}/services`, { redirect: "manual", headers: { cookie: pc.cookie } });
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain("hub unreachable (ECONNREFUSED); this PC is answering on its own");
    const locks = await (await fetch(`${pc.base}/locks`, { headers: { cookie: pc.cookie } })).text();
    expect(locks).toContain("this PC is answering on its own");
  });

  it("is the local page without a redirect while the job stream is not up yet (R19), and says fail mode honestly", async () => {
    const starting = await pcAdmin(() => ({ hub: "https://hub.example.test", up: false }));
    const r = await fetch(`${starting.base}/services`, { redirect: "manual", headers: { cookie: starting.cookie } });
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("hub unreachable");
    const failing = await pcAdmin(() => ({ hub: "https://hub.example.test", up: false, standalone: "ECONNREFUSED", fallback: "fail" }));
    const html = await (await fetch(`${failing.base}/services`, { headers: { cookie: failing.cookie } })).text();
    expect(html).toContain("hub unreachable (ECONNREFUSED); hub.fallback is fail, so tool calls fail until it is back");
    expect(html).not.toContain("answering on its own");
    const ko = await (await fetch(`${failing.base}/services`, { headers: { cookie: failing.cookie, "accept-language": "ko" } })).text();
    expect(ko).toContain("홈서버에 닿지 않습니다(ECONNREFUSED)");
    expect(ko).not.toContain("허브");
  });

  it("is the normal local page when not attached", async () => {
    const pc = await pcAdmin(() => undefined);
    const r = await fetch(`${pc.base}/services`, { redirect: "manual", headers: { cookie: pc.cookie } });
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("answering on its own");
  });
});
