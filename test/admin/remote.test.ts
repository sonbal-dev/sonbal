// The hub's Connections admin page (/remote, /api/remote, /api/remote/revoke) and `server tokens` on the
// daemon side. A hub here is createAdmin in server mode on a loopback port; requests carry the public Host.
import { ECHO2 } from "../helpers/fixtures.js";
import { writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { CliError, serverCommands } from "../../src/daemon/cli-commands.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { publicBase } from "../../src/server/mode.js";
import { OAuthStore } from "../../src/server/oauth/store.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

const PUBLIC = "https://sonbal.example.com";
const PASSWORD = "correct horse battery";
const LOCKED = "the hub's vault is locked; the owner must unlock it on the hub";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

type Res = { status: number; headers: Record<string, any>; body: string };

let clock: ReturnType<typeof fakeClock>;
let core: Awaited<ReturnType<typeof testCore>>;
const servers: Server[] = [];

beforeEach(async () => {
  clock = fakeClock();
  core = await testCore({
    clock,
    config: "server:\n  lan_hosts: [nas.example.test:7662]\n  secret_entry: lan_only\n  oauth:\n    extra_redirects: [\"https://app.example.com/cb\", \"ftp://bad.example.com/cb\"]\n",
  });
});

afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  await core.close();
});

interface Hub {
  store: OAuthStore; owner: OwnerAccount; adminUrl(): string;
  req(method: string, path: string, o?: { headers?: Record<string, string>; json?: unknown }): Promise<Res>;
  cookie(): Promise<string>;
}

/** A hub; `publicUrl: ""` leaves server.public_url unset, `store: false` makes the token store unavailable. */
async function hub(o: { publicUrl?: string; store?: false; local?: true } = {}): Promise<Hub> {
  const owner = new OwnerAccount(core.paths, clock, core.log);
  await owner.setPassword(owner.newSetupCode(), PASSWORD);
  const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 1800, refresh_days: 14 });
  const base = publicBase({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, public_url: o.publicUrl ?? `${PUBLIC}/` } });
  let bound = 0;
  const fetch = async (): Promise<never> => { throw new Error("no fetch"); };
  const admin = createAdmin(core, new Toolset(core), {
    port: () => bound,
    ...(o.local ? {} : {
      server: {
        publicBase: base, lanHosts: core.config.get().server.lan_hosts, owner,
        oauth: o.store === false ? { unavailable: LOCKED, fetch } : { store, fetch },
      },
    }),
  });
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
  bound = started.port;
  servers.push(started.server);
  // Without public_url the Host check knows only the local hosts.
  const host = o.local || base === undefined ? `127.0.0.1:${bound}` : new URL(base).host;
  const origin = o.local || base === undefined ? `http://${host}` : base;
  const req: Hub["req"] = (method, path, r = {}) => new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host, ...r.headers };
    let body: string | undefined;
    if (r.json !== undefined) { body = JSON.stringify(r.json); headers["content-type"] ??= "application/json"; headers.origin ??= origin; }
    const q = request({ host: "127.0.0.1", port: bound, method, path, headers }, (res) => {
      let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
    });
    q.on("error", reject);
    q.end(body);
  });
  const cookie = async (): Promise<string> => {
    const r = await req("POST", "/login", { json: { password: PASSWORD } });
    expect(r.status).toBe(200);
    return String(r.headers["set-cookie"]).split(";")[0]!;
  };
  return { store, owner, req, cookie, adminUrl: () => admin.links.adminUrl() };
}

/** A DCR client with one live grant; returns the grant id and its tokens. */
function connect(store: OAuthStore, name?: string): { id: string; client_id: string; access: string; refresh: string } {
  const c = store.registerClient({ ...(name === undefined ? {} : { client_name: name }), redirect_uris: [CALLBACK], kind: "dcr" });
  const pair = store.issue(c.client_id, "sonbal offline_access");
  const g = store.grants().find((x) => x.client_id === c.client_id)!;
  return { id: g.id, client_id: c.client_id, access: pair.access_token, refresh: pair.refresh_token };
}

describe("admin /remote page", () => {
  it("is for the owner only: the page redirects to sign-in, the API answers 401", async () => {
    const h = await hub();
    const page = await h.req("GET", "/remote");
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe("/login?next=%2Fremote");
    expect((await h.req("GET", "/api/remote")).status).toBe(401);
    expect((await h.req("POST", "/api/remote/revoke", { json: { all: true } })).status).toBe(401);
  });

  it("shows the address to paste (<public_url>/mcp even with a trailing slash in the setting), connected apps, lifetimes, redirects and key entry", async () => {
    const h = await hub();
    const a = connect(h.store, "Claude");
    clock.advance(90_000);
    const b = connect(h.store);
    const cookie = await h.cookie();
    const api = await h.req("GET", "/api/remote", { headers: { cookie } });
    expect(api.status).toBe(200);
    const v = JSON.parse(api.body);
    expect(v).toMatchObject({
      public_url: PUBLIC, mcp_url: `${PUBLIC}/mcp`, secret_entry: "lan_only", lan_hosts: ["nas.example.test:7662"],
      token_lifetimes: { access_s: 1800, refresh_days: 14 }, store: { available: true },
      extra_redirects: [{ uri: "https://app.example.com/cb", usable: true }, { uri: "ftp://bad.example.com/cb", usable: false }],
    });
    expect(v.apps.map((x: { id: string; client: string; scope: string }) => [x.id, x.client, x.scope])).toEqual([
      [a.id, `Claude (${a.client_id})`, "sonbal offline_access"],
      [b.id, `unnamed client (${b.client_id})`, "sonbal offline_access"],
    ]);
    expect(v.apps[0]).toMatchObject({ created: expect.any(String), last_used: expect.any(String) });
    // No token or hash material leaves the hub.
    for (const t of [a.access, a.refresh, b.access, b.refresh]) expect(api.body).not.toContain(t);
    expect(api.body).not.toMatch(/"hash"|"access"|"refresh"/);

    const page = await h.req("GET", "/remote", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect((await h.req("GET", "/remote/add", { headers: { cookie } })).body).toContain(`value="${PUBLIC}/mcp"`);
    expect(page.body).toContain("<b>Claude</b>");
    expect(page.body).toContain(`<code>${a.client_id}</code>`);
    expect(page.body).toContain(`data-app="${a.id}"`);
    expect(page.body).toContain("Disconnect all");
    expect(page.body).toContain("https://app.example.com/cb");
    expect(page.body).toContain("1800 s");
    expect(page.body).toMatch(/href="\/remote" aria-current="page"/);
    for (const t of [a.access, a.refresh]) expect(page.body).not.toContain(t);
    // The settings lead to it in server mode.
    expect((await h.req("GET", "/settings", { headers: { cookie } })).body).toContain('href="/remote"');
  });

  it("without server.public_url it says to set it first and how; nothing to paste", async () => {
    const h = await hub({ publicUrl: "" });
    const cookie = await h.cookie();
    const v = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    expect(v.mcp_url).toBeUndefined();
    expect(v.public_url).toBeUndefined();
    const page = await h.req("GET", "/remote", { headers: { cookie } });
    expect(page.body).toContain("Set server.public_url first");
    expect(page.body).toContain("public_url: https://sonbal.example.com");
    expect(page.body).not.toContain('id="addr"');
    // Set in config.yaml while the hub runs: the page says a restart applies it (public_url is read at start).
    writeFileSync(core.paths.config, `server:
  public_url: ${PUBLIC}
  oauth:
    access_ttl_s: 600
`);
    core.config.reload();
    const later = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    // The new file also dropped lan_hosts; the store opened with 1800 s / 14 days.
    expect(later.restart_to_apply).toEqual(["server.public_url", "server.lan_hosts", "server.oauth.access_ttl_s", "server.oauth.refresh_ttl_days"]);
    expect(later.mcp_url).toBeUndefined();
    expect((await h.req("GET", "/remote", { headers: { cookie } })).body).toContain("restart the hub to apply it");
  });

  it("with the token store unavailable it shows the classified reason, and disconnect answers 503", async () => {
    const h = await hub({ store: false });
    const cookie = await h.cookie();
    const v = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    expect(v.store).toEqual({ available: false, reason: LOCKED });
    expect(v.apps).toEqual([]);
    expect((await h.req("GET", "/remote", { headers: { cookie } })).body).toContain(LOCKED.replace("'", "&#39;"));
    const r = await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json: { all: true } });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body).error).toContain(LOCKED);
  });

  it("Disconnect ends one connection and writes an oauth_revoke record; Disconnect all ends the rest", async () => {
    const h = await hub();
    const a = connect(h.store, "Claude");
    const b = connect(h.store, "Claude Code");
    const c = connect(h.store, "Other");
    const cookie = await h.cookie();
    const one = await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json: { grant: a.id } });
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body)).toEqual({ ok: true, ended: [{ id: a.id, client: `Claude (${a.client_id})` }] });
    expect(h.store.access(a.access)).toBeUndefined();
    expect(h.store.access(b.access)).toBeDefined();
    const again = await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json: { grant: a.id } });
    expect(again.status).toBe(404);
    expect(JSON.parse(again.body).error).toContain("nothing was disconnected");

    const all = await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json: { all: true } });
    expect(all.status).toBe(200);
    expect(JSON.parse(all.body).ended.map((x: { id: string }) => x.id)).toEqual([b.id, c.id]);
    expect(h.store.grants()).toEqual([]);
    const records = (await core.audit.query({ effect: "admin" })).filter((r) => r.tool === "oauth_revoke");
    expect(records.map((r) => r.note)).toEqual(expect.arrayContaining([
      `disconnected Claude (${a.client_id}) on the admin page`,
      `disconnected every connected app on the admin page (2 connection(s) ended: Claude Code (${b.client_id}), Other (${c.client_id}))`,
    ]));
    expect(records.every((r) => r.session.client === "admin" && r.result?.ok === true)).toBe(true);
  });

  it("Issue a personal token: shown once, listed as a personal token, audited without the value, usable and disconnectable", async () => {
    const h = await hub();
    expect((await h.req("POST", "/api/remote/token", { json: { name: "Pickle", days: 30 } })).status).toBe(401);
    const cookie = await h.cookie();
    const r = await h.req("POST", "/api/remote/token", { headers: { cookie }, json: { name: "Pickle", days: 30 } });
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j).toMatchObject({ ok: true, client: "Pickle (personal)", mcp_url: `${PUBLIC}/mcp`, expires: expect.any(String) });
    expect(j.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.store.access(j.token)).toMatchObject({ client_id: "personal", grant: j.id });

    const v = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    expect(v.apps).toEqual([expect.objectContaining({ id: j.id, client: "Pickle (personal)", personal: true, expires: j.expires })]);
    expect(JSON.stringify(v)).not.toContain(j.token);
    const page = (await h.req("GET", "/remote", { headers: { cookie } })).body;
    expect((await h.req("GET", "/remote/add", { headers: { cookie } })).body).toContain('id="newtoken"');
    expect(page).not.toContain(j.token);

    const records = (await core.audit.query({ effect: "admin" })).filter((x) => x.tool === "oauth_token_issue");
    expect(records.map((x) => x.note)).toEqual([`issued a personal token for Pickle (personal), valid 30 days, connection ${j.id}, on the admin page`]);
    expect(JSON.stringify(await core.audit.query({}))).not.toContain(j.token);

    const ed = await h.req("POST", "/api/remote/token/edit", { headers: { cookie }, json: { grant: j.id, name: "Pickle phone", days: 90 } });
    expect(ed.status).toBe(200);
    expect(JSON.parse(ed.body)).toMatchObject({ ok: true, id: j.id, client: "Pickle phone (personal)", expires: expect.any(String) });
    expect(h.store.access(j.token)).toMatchObject({ grant: j.id });
    expect((await core.audit.query({ effect: "admin" })).filter((x) => x.tool === "oauth_token_edit").map((x) => x.note))
      .toEqual([`changed personal token ${j.id}: name Pickle phone, valid 90 days from now, on the admin page`]);
    for (const json of [{ grant: j.id }, { grant: j.id, days: 0 }, { grant: "nope", name: "x" }, { name: "x" }]) {
      expect((await h.req("POST", "/api/remote/token/edit", { headers: { cookie }, json })).status, JSON.stringify(json)).toBeGreaterThanOrEqual(400);
    }
    expect(page).toContain(`data-app="${j.id}"`);

    expect((await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json: { grant: j.id } })).status).toBe(200);
    expect(h.store.access(j.token)).toBeUndefined();

    for (const json of [{}, { name: "" }, { name: "x", days: 0 }, { name: "x", days: "30" }, { name: 5 }, { name: "x", days: 30, extra: 1 }]) {
      expect((await h.req("POST", "/api/remote/token", { headers: { cookie }, json })).status, JSON.stringify(json)).toBe(400);
    }
    expect(h.store.grants()).toEqual([]);
  });

  it("a personal token with a scope: issued with rules and calls a minute, listed with them, edited, removed; a bad rule is refused naming it", async () => {
    const h = await hub();
    expect(core.registry.add("echo2", ECHO2).ok).toBe(true);
    const cookie = await h.cookie();
    // This test's toolset has no core tools: get rules only (a tool rule is checked against the hub's tools).
    const rules = "get echo2 /fapi/v1/klines\nget echo2 /uapi/overseas-futureoption/v1/quotations/\n# comment\nbatch";
    const r = await h.req("POST", "/api/remote/token", { headers: { cookie }, json: { name: "my-web-app", days: 365, allow: rules, per_minute: 60 } });
    expect(r.status, r.body).toBe(200);
    const j = JSON.parse(r.body);
    expect(h.store.grants()[0]!.limits).toEqual({ allow: ["get echo2 /fapi/v1/klines", "get echo2 /uapi/overseas-futureoption/v1/quotations/", "batch"], per_minute: 60 });
    const v = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    expect(v.apps[0].limits.per_minute).toBe(60);
    const page = (await h.req("GET", "/remote", { headers: { cookie } })).body;
    expect((await h.req("GET", "/remote/add", { headers: { cookie } })).body).toContain('id="lallow_new"');
    expect(page).toContain("only 3 allowed");
    const note = (await core.audit.query({ effect: "admin" })).find((x) => x.tool === "oauth_token_issue")!.note;
    expect(note).toContain("scope 3 rules, 60 calls a minute");

    expect((await h.req("POST", "/api/remote/token/edit", { headers: { cookie }, json: { grant: j.id, allow: "get echo2 /x/", per_minute: null } })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toEqual({ allow: ["get echo2 /x/"] });
    expect((await h.req("POST", "/api/remote/token/edit", { headers: { cookie }, json: { grant: j.id, allow: "" } })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toBeUndefined();

    for (const allow of ["send", "browser_tabs", "nosuch_tool", "get nosuch /x", "get echo2 x"]) {
      const bad = await h.req("POST", "/api/remote/token", { headers: { cookie }, json: { name: "x", allow } });
      expect(bad.status, allow).toBe(400);
      expect(JSON.parse(bad.body).error, allow).toContain(allow.split(" ")[0]!);
    }
    expect((await h.req("POST", "/api/remote/token", { headers: { cookie }, json: { name: "x", per_minute: 5 } })).status).toBe(400);
    expect(h.store.grants()).toHaveLength(1);
  });

  it("a personal token with a deny list: issued, listed, shown in the form, edited to everything with a rate; both lists at once or a bad rule is refused", async () => {
    const h = await hub();
    expect(core.registry.add("echo2", ECHO2).ok).toBe(true);
    const cookie = await h.cookie();
    const post = (path: string, json: unknown) => h.req("POST", path, { headers: { cookie }, json });
    const r = await post("/api/remote/token", { name: "Pickle", deny: "trades\nconnector echo2\nbrowser*  # no browser", per_minute: null });
    expect(r.status, r.body).toBe(200);
    const id = JSON.parse(r.body).id as string;
    expect(h.store.grants()[0]!.limits).toEqual({ allow: [], deny: ["trades", "connector echo2", "browser*"] });
    const page = (await h.req("GET", "/remote", { headers: { cookie } })).body;
    expect(page).toContain("3 blocked");
    expect(page).toMatch(/value="deny" checked/);
    expect((await core.audit.query({ effect: "admin" })).find((x) => x.tool === "oauth_token_issue")!.note).toContain("3 deny rules");
    expect((await post("/api/remote/token/edit", { grant: id, deny: "", per_minute: 9 })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toEqual({ allow: [], deny: [], per_minute: 9 });
    expect((await post("/api/remote/token/edit", { grant: id, deny: "", per_minute: null })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toBeUndefined();
    for (const json of [{ deny: "connector nosuch" }, { deny: "get echo2 x" }, { deny: "*" }, { deny: "a b" }, { deny: "trades", allow: "describe" }, { deny: 5 }]) {
      expect((await post("/api/remote/token", { name: "x", ...json })).status, JSON.stringify(json)).toBe(400);
    }
    expect(h.store.grants()).toHaveLength(1);
  });

  it("what an app that signed in may use is changed the same way; its name and days are not", async () => {
    const h = await hub();
    expect(core.registry.add("echo2", ECHO2).ok).toBe(true);
    const cookie = await h.cookie(), app = connect(h.store, "Claude");
    const post = (json: unknown) => h.req("POST", "/api/remote/token/edit", { headers: { cookie }, json: { grant: app.id, ...(json as object) } });
    const form = /<form data-app=[^]*?<\/form>/.exec((await h.req("GET", "/remote", { headers: { cookie } })).body)![0];
    expect(form).toContain('name="mode"');
    expect(form).not.toContain('name="days"');
    const r = await post({ deny: "trades\nconnector echo2", per_minute: 30 });
    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body).expires).toBeUndefined();
    expect(h.store.grants()[0]!.limits).toEqual({ allow: [], deny: ["trades", "connector echo2"], per_minute: 30 });
    expect(h.store.keptLimits({ client_id: "new-id", client_name: "Claude" })).toEqual(h.store.grants()[0]!.limits);
    expect((await h.req("GET", "/remote", { headers: { cookie } })).body).toContain("2 blocked");
    expect((await post({ name: "x" })).status).toBe(400);
    expect((await post({ days: 5 })).status).toBe(400);
    expect((await post({ deny: "", per_minute: null })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toBeUndefined();
    expect(h.store.keptLimits({ client_id: app.client_id })).toBeUndefined();
  });

  it("refuses a bad body, a foreign Origin and a non-JSON body; nothing is disconnected", async () => {
    const h = await hub();
    const a = connect(h.store, "Claude");
    const cookie = await h.cookie();
    for (const json of [{}, { grant: 5 }, { all: "yes" }, { grant: a.id, all: true }]) {
      const r = await h.req("POST", "/api/remote/revoke", { headers: { cookie }, json });
      expect(r.status, JSON.stringify(json)).toBe(400);
    }
    expect((await h.req("POST", "/api/remote/revoke", { headers: { cookie, origin: "https://evil.example.net" }, json: { all: true } })).status).toBe(403);
    expect((await h.req("POST", "/api/remote/revoke", { headers: { cookie, "content-type": "text/plain" }, json: { all: true } })).status).toBe(415);
    expect(h.store.grants().map((g) => g.id)).toEqual([a.id]);
  });

  it("is in Korean for a Korean browser", async () => {
    const h = await hub();
    connect(h.store, "Claude");
    const cookie = await h.cookie();
    const page = await h.req("GET", "/remote", { headers: { cookie, "accept-language": "ko-KR" } });
    expect(page.body).toContain("앱 연결하기");
    expect(page.body).toContain("모두 끊기");
  });

  it("does not exist in local mode", async () => {
    const h = await hub({ local: true });
    const link = new URL(h.adminUrl());
    const signedIn = await h.req("GET", `${link.pathname}${link.search}`);
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
    expect((await h.req("GET", "/services", { headers: { cookie } })).status).toBe(200);
    expect((await h.req("GET", "/remote", { headers: { cookie } })).status).toBe(404);
    expect((await h.req("GET", "/api/remote", { headers: { cookie } })).status).toBe(404);
    expect((await h.req("GET", "/settings", { headers: { cookie } })).body).not.toContain('href="/remote"');
  });
});

describe("server tokens (daemon side)", () => {
  const ctx = () => ({ core, links: {} as never, session: { info: { id: "cli-1" } } as never });

  it("lists connections with their labels and last use; --revoke ends one, --revoke-all the rest, each audited", async () => {
    const owner = new OwnerAccount(core.paths, clock, core.log);
    const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
    const a = connect(store, "Claude");
    const b = connect(store);
    const cmd = serverCommands(owner, { store, publicBase: PUBLIC })["server-tokens"]!;
    const listed = (await cmd({}, ctx())) as { grants: Array<Record<string, unknown>>; mcp_url?: string };
    expect(listed.mcp_url).toBe(`${PUBLIC}/mcp`);
    expect(listed.grants).toEqual([
      { id: a.id, client: `Claude (${a.client_id})`, scope: "sonbal offline_access", created: expect.any(String), last_used: expect.any(String) },
      { id: b.id, client: `unnamed client (${b.client_id})`, scope: "sonbal offline_access", created: expect.any(String), last_used: expect.any(String) },
    ]);
    expect(JSON.stringify(listed)).not.toContain(a.access);

    await expect(Promise.resolve(cmd({ revoke: "nope" }, ctx()))).rejects.toThrow(/No connected app has the id "nope"/);
    expect(await cmd({ revoke: a.id }, ctx())).toEqual({ ended: [{ id: a.id, client: `Claude (${a.client_id})` }] });
    expect(store.access(a.access)).toBeUndefined();
    expect(await cmd({ all: true }, ctx())).toEqual({ ended: [{ id: b.id, client: `unnamed client (${b.client_id})` }] });
    await expect(Promise.resolve(cmd({ revoke: b.id, all: true }, ctx()))).rejects.toBeInstanceOf(CliError);
    const notes = (await core.audit.query({ effect: "admin" })).filter((r) => r.tool === "oauth_revoke").map((r) => [r.session.route, r.note]);
    expect(notes).toEqual(expect.arrayContaining([
      ["cli", `disconnected Claude (${a.client_id}) from the CLI`],
      ["cli", `disconnected every connected app from the CLI (1 connection(s) ended: unnamed client (${b.client_id}))`],
    ]));
  });

  it("--new issues a personal token (default 365 days) and prints it once; the list marks it personal", async () => {
    const owner = new OwnerAccount(core.paths, clock, core.log);
    const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
    const cmd = serverCommands(owner, { store, publicBase: PUBLIC })["server-tokens"]!;
    const made = (await cmd({ new: "Pickle" }, ctx())) as { token: string; id: string; client: string; expires: string; mcp_url: string };
    expect(made).toMatchObject({ client: "Pickle (personal)", mcp_url: `${PUBLIC}/mcp` });
    expect(Date.parse(made.expires) - clock.now()).toBe(365 * 86_400_000);
    expect(store.access(made.token)).toMatchObject({ grant: made.id });
    const listed = (await cmd({}, ctx())) as { grants: Array<Record<string, unknown>> };
    expect(listed.grants).toEqual([expect.objectContaining({ id: made.id, personal: true, expires: made.expires })]);
    await expect(Promise.resolve(cmd({ new: "x", days: 0 }, ctx()))).rejects.toBeInstanceOf(CliError);
    await expect(Promise.resolve(cmd({ new: "x", revoke: made.id }, ctx()))).rejects.toBeInstanceOf(CliError);
    expect(await cmd({ edit: made.id, name: "Pickle 2", days: 10 }, ctx())).toMatchObject({ id: made.id, client: "Pickle 2 (personal)" });
    await expect(Promise.resolve(cmd({ edit: made.id }, ctx()))).rejects.toBeInstanceOf(CliError);
    const notes = (await core.audit.query({ effect: "admin" })).filter((r) => r.tool === "oauth_token_issue").map((r) => r.note);
    expect(notes).toEqual([`issued a personal token for Pickle (personal), valid 365 days, connection ${made.id}, from the CLI`]);
  });

  it("--new and --edit take a scope (rules and calls a minute) and --no-scope removes it; a bad rule is refused", async () => {
    const owner = new OwnerAccount(core.paths, clock, core.log);
    const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
    const known = { tool: (n: string) => (n === "send" ? { readOnly: false } : ["yahoo_chart", "describe"].includes(n) ? { readOnly: true } : undefined), connector: (id: string) => id === "binance" };
    const cmd = serverCommands(owner, { store, publicBase: PUBLIC, known })["server-tokens"]!;
    const made = (await cmd({ new: "my-web-app", allow: "yahoo_chart\nget binance /fapi/v1/klines", per_minute: 60 }, ctx())) as { id: string };
    expect(store.grants()[0]!.limits).toEqual({ allow: ["yahoo_chart", "get binance /fapi/v1/klines"], per_minute: 60 });
    const listed = (await cmd({}, ctx())) as { grants: Array<Record<string, unknown>> };
    expect(listed.grants[0]!.limits).toMatchObject({ per_minute: 60 });
    await cmd({ edit: made.id, allow: "describe" }, ctx());
    expect(store.grants()[0]!.limits).toEqual({ allow: ["describe"] });
    await cmd({ edit: made.id, allow: "" }, ctx());
    expect(store.grants()[0]!.limits).toBeUndefined();
    await cmd({ edit: made.id, deny: "trades\nconnector binance" }, ctx());
    expect(store.grants()[0]!.limits).toEqual({ allow: [], deny: ["trades", "connector binance"] });
    await expect(Promise.resolve(cmd({ new: "x", deny: "connector kis" }, ctx()))).rejects.toThrow(/no connector kis/);
    await expect(Promise.resolve(cmd({ new: "x", allow: "send" }, ctx()))).rejects.toThrow(/only reads/);
    await expect(Promise.resolve(cmd({ new: "x", allow: "get kis /x" }, ctx()))).rejects.toThrow(/no connector kis/);
    await expect(Promise.resolve(cmd({ new: "x", per_minute: 5 }, ctx()))).rejects.toBeInstanceOf(CliError);
  });

  it("outside server mode, or with the token store unavailable, says why", async () => {
    await expect(Promise.resolve(serverCommands(undefined)["server-tokens"]!({}, ctx()))).rejects.toThrow(/not running in server mode/);
    const owner = new OwnerAccount(core.paths, clock, core.log);
    await expect(Promise.resolve(serverCommands(owner, { unavailable: LOCKED })["server-tokens"]!({}, ctx()))).rejects.toThrow(LOCKED);
  });
});

describe("a return address that was refused", () => {
  const HARK = "https://agent.example.org/api/mcp/oauth/callback";
  const register = (h: Hub, uris: string[], name = "Agent"): Promise<Res> => h.req("POST", "/oauth/register", { json: { client_name: name, redirect_uris: uris } });

  it("is shown for an hour and the owner allows it with one press, once", async () => {
    const h = await hub(), cookie = await h.cookie(), first = await register(h, [HARK]);
    expect(first.status).toBe(400); expect(first.body).toContain("/remote");   // the app shows this text to its user
    const view = JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body);
    expect(view.refused_returns).toMatchObject([{ uri: HARK, host: "agent.example.org", name: "Agent" }]);
    const page = (await h.req("GET", "/remote", { headers: { cookie } })).body; expect(page).toContain("agent.example.org"); expect(page).toContain(`data-allow="${HARK}"`);
    // Only what was refused, and only by the owner.
    expect((await h.req("POST", "/api/remote/return", { headers: { cookie }, json: { allow: "https://other.example.org/cb" } })).status).toBe(404);
    expect((await h.req("POST", "/api/remote/return", { json: { allow: HARK } })).status).toBeGreaterThanOrEqual(400);
    expect(core.config.get().server.oauth.extra_redirects).not.toContain(HARK);
    expect((await h.req("POST", "/api/remote/return", { headers: { cookie }, json: { allow: HARK } })).status).toBe(200);
    expect(core.config.get().server.oauth.extra_redirects).toEqual(["https://app.example.com/cb", "ftp://bad.example.com/cb", HARK]);
    expect((await register(h, [HARK])).status).toBe(201);
    expect(JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body).refused_returns).toEqual([]);
    expect((await h.req("POST", "/api/remote/return", { headers: { cookie }, json: { remove: HARK } })).status).toBe(200);
    expect((await register(h, [HARK])).status).toBe(400);
  });

  it("keeps only what could be allowed, a few, and forgets them after an hour", async () => {
    const h = await hub(), cookie = await h.cookie(), listed = async (): Promise<Array<{ uri: string; name?: string }>> => JSON.parse((await h.req("GET", "/api/remote", { headers: { cookie } })).body).refused_returns;
    await register(h, ["http://10.0.0.5/cb"]); await register(h, ["https://user@evil.example.org/cb"]); expect(await listed()).toEqual([]);
    for (let i = 0; i < 7; i++) await register(h, [`https://a${i}.example.org/cb`], `\u202e<b>${i}</b>`);
    const l = await listed(); expect(l.map((r) => r.uri)).toEqual([6, 5, 4, 3, 2].map((i) => `https://a${i}.example.org/cb`)); expect(l[0]!.name).toBe("<b>6</b>");
    expect((await h.req("GET", "/remote", { headers: { cookie } })).body).not.toContain("<b>6</b>");
    clock.advance(3_600_000); expect(await listed()).toEqual([]);
  });
});
