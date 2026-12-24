import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { createAdmin } from "../../src/admin/server.js";
import { loginHostBatches } from "../../src/attach/attach.js";
import { cliCommands, serverCommands } from "../../src/daemon/cli-commands.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { Session } from "../../src/mcp/session.js";
import { BUILD, VERSION } from "../../src/version.js";
import { JobHub } from "../../src/server/jobs.js";
import { createNodeRoutes } from "../../src/server/node-routes.js";
import { NodeStore } from "../../src/server/nodes.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { HomeKeys } from "../../src/server/home-link.js";
import { seal, sealContext, TransportKey } from "../../src/server/transport-key.js";
import { fakeClock } from "../helpers/clock.js";
import { readAll, testCore } from "../helpers/test-core.js";

const PUBLIC = "https://sonbal.example.com";
type Res = { status: number; headers: Record<string, any>; body: string };

let clock: ReturnType<typeof fakeClock>;
let core: Awaited<ReturnType<typeof testCore>>;
let homeKeys: HomeKeys;
const servers: Server[] = [];
const open: Array<{ destroy(): void }> = [];

beforeEach(async () => {
  clock = fakeClock();
  core = await testCore({ clock });
});
afterEach(async () => {
  for (const r of open.splice(0)) r.destroy();
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  await core.close();
});

interface Hub {
  store: NodeStore; jobs: JobHub; owner: OwnerAccount; commands: ReturnType<typeof serverCommands>;
  req(method: string, path: string, o?: { token?: string; json?: unknown; headers?: Record<string, string> }): Promise<Res>;
  /** Opens GET /node/jobs and collects what arrives. */
  stream(token: string): Promise<{ status: number; text(): string; closed: Promise<void>; waitFor(re: RegExp): Promise<RegExpExecArray> }>;
  pairOne(name?: string, capabilities?: string[]): Promise<{ node_id: string; device_token: string }>;
}

async function hub(o: { store?: false; publicBase?: string } = {}): Promise<Hub> {
  const owner = new OwnerAccount(core.paths, clock, core.log);
  const store = await NodeStore.open(core.paths, core.vault, core.redactor, clock);
  const jobs = new JobHub({ clock });
  const commands = serverCommands(owner, {}, { store, jobs });
  let cliRun: ReturnType<typeof cliCommands> | undefined;
  homeKeys = new HomeKeys((id) => store.list().some((n) => n.id === id));
  const node = createNodeRoutes({
    core, jobs, ...(o.store === false ? { unavailable: "the vault is locked" } : { store }),
    transportKey: () => TransportKey.open(core.vault, core.redactor),
    cli: (c, s) => cliRun!(c, s),
    ...(o.publicBase ? { publicBase: o.publicBase } : {}),
    home: { keys: homeKeys, hosts: () => ["192.0.2.10:7662"] },
  });
  let bound = 0;
  const admin = createAdmin(core, new Toolset(core), {
    port: () => bound,
    server: { publicBase: PUBLIC, lanHosts: [], owner, node },
  });
  cliRun = cliCommands(core, admin.links, undefined, commands);
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
  bound = started.port;
  servers.push(started.server);
  const head = (token?: string, extra: Record<string, string> = {}): Record<string, string> => ({
    host: "sonbal.example.com", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra,
  });
  const req: Hub["req"] = (method, path, r = {}) => new Promise((resolve, reject) => {
    const headers = head(r.token, r.headers);
    const body = r.json === undefined ? undefined : JSON.stringify(r.json);
    if (body !== undefined) headers["content-type"] = "application/json";
    const q = request({ host: "127.0.0.1", port: bound, method, path, headers }, (res) => {
      let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
    });
    q.on("error", reject);
    q.end(body);
  });
  const stream: Hub["stream"] = (token) => new Promise((resolve, reject) => {
    const q = request({ host: "127.0.0.1", port: bound, method: "GET", path: "/node/jobs", headers: head(token) }, (res) => {
      let out = "";
      const waiters: Array<{ re: RegExp; ok(m: RegExpExecArray): void }> = [];
      const check = (): void => { for (const w of [...waiters]) { const m = w.re.exec(out); if (m) { waiters.splice(waiters.indexOf(w), 1); w.ok(m); } } };
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; check(); });
      const closed = new Promise<void>((done) => { res.on("close", done); res.on("end", done); });
      open.push(res);
      resolve({
        status: res.statusCode!, text: () => out, closed,
        waitFor: (re) => new Promise((ok) => { waiters.push({ re, ok }); check(); }),
      });
    });
    q.on("error", reject);
    q.end();
  });
  const pairOne: Hub["pairOne"] = async (name = "Desk PC", capabilities = ["notify", "save_file"]) => {
    const { code } = store.pairCode();
    const r = await req("POST", "/node/pair", { json: { code, name, version: VERSION, capabilities } });
    expect(r.status).toBe(200);
    return JSON.parse(r.body);
  };
  return { store, jobs, owner, commands, req, stream, pairOne };
}

describe("authentication", () => {
  it("GET /node/jobs without a token is 401", async () => {
    const h = await hub();
    const r = await h.req("GET", "/node/jobs");
    expect(r.status).toBe(401);
    expect((await h.req("GET", "/node/jobs", { token: "x".repeat(43) })).status).toBe(401);
  });

  it("a revoked token is 401", async () => {
    const h = await hub();
    const p = await h.pairOne();
    expect((await h.req("POST", "/node/ping", { token: p.device_token, json: {} })).status).toBe(200);
    h.store.revoke(p.node_id);
    expect((await h.req("POST", "/node/ping", { token: p.device_token, json: {} })).status).toBe(401);
    expect((await h.req("GET", "/node/jobs", { token: p.device_token })).status).toBe(401);
  });

  it("every path but hello and pair needs the token, and unknown paths are 404 after it", async () => {
    const h = await hub();
    const p = await h.pairOne();
    for (const path of ["/node/mcp", "/node/audit", "/node/nothing"]) {
      expect((await h.req("POST", path, { json: {} })).status).toBe(401);
      // /node/mcp is served by the MCP session pool (test/server/node-mcp.test.ts); without one it is unavailable.
      // /node/audit wants {records} (test/attach/fallback.test.ts).
      expect((await h.req("POST", path, { token: p.device_token, json: {} })).status).toBe(path === "/node/mcp" ? 503 : path === "/node/audit" ? 400 : 404);
    }
    expect((await h.req("POST", "/node/push", { json: {} })).status).toBe(401);
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: {} })).status).toBe(400);   // no kind
  });

  it("POST /node/filter answers with this hub's decision about a PC's press, for a device token only", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const press = { url: "https://shop.example.test/", title: "t", name: "Buy", kind: "button", around: "" };
    expect((await h.req("POST", "/node/filter", { json: { press } })).status).toBe(401);
    const none = await h.req("POST", "/node/filter", { token: p.device_token, json: { press, client: "local|x" } });
    expect([none.status, JSON.parse(none.body)]).toEqual([200, { verdict: "pass" }]);
    expect((await h.req("POST", "/node/filter", { token: p.device_token, json: {} })).status).toBe(400);
    expect(JSON.parse((await h.req("POST", "/node/filter", { token: p.device_token, json: { settings: true } })).body)).toMatchObject({ settings: { enabled: true, rules: expect.any(Array), cover: { links: false } } });
    const texts = await h.req("POST", "/node/filter", { token: p.device_token, json: { texts: ["a", "b"], url: "https://shop.example.test/", client: "local|x" } });
    expect([texts.status, JSON.parse(texts.body)]).toEqual([200, { cuts: [[], []] }]);
    expect((await h.req("POST", "/node/filter", { token: p.device_token, json: { texts: [1], url: "x" } })).status).toBe(400);
  });

  it("POST /node/push capabilities replaces the node's capabilities", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const r = await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "capabilities", capabilities: ["notify", "browser.read"] } });
    expect(r.status).toBe(200);
    expect(h.store.list().find((n) => n.id === p.node_id)!.capabilities).toEqual(["notify", "browser.read"]);
    const many = Array.from({ length: 33 }, (_, i) => `cap${i}`);
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "capabilities", capabilities: many } })).status).toBe(400);
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "capabilities", capabilities: ["x".repeat(65)] } })).status).toBe(400);
    expect(h.store.list().find((n) => n.id === p.node_id)!.capabilities).toEqual(["notify", "browser.read"]);
    const log = readAll(core.paths.audit).split("\n").filter((l) => l.includes("node_push")).map((l) => JSON.parse(l));
    expect(log).toHaveLength(1);
  });

  it("POST /node/push capabilities may carry the PC's version, which replaces the one from pairing", async () => {
    const h = await hub();
    const p = await h.pairOne();
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "capabilities", capabilities: ["notify"], version: "0.1.9" } })).status).toBe(200);
    expect(h.store.list().find((n) => n.id === p.node_id)!.version).toBe("0.1.9");
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "capabilities", capabilities: ["notify"], version: "x".repeat(40) } })).status).toBe(400);
  });

  it("POST /node/push home_link takes a key sealed for that PC only, and it ends with the PC's pairing", async () => {
    const h = await hub();
    const a = await h.pairOne("A"), b = await h.pairOne("B");
    const jwk = (await TransportKey.open(core.vault, core.redactor)).publicJwk();
    const key = Buffer.alloc(32, 7);
    const push = async (token: string, id: string, k: Buffer) => h.req("POST", "/node/push", { token, json: { kind: "home_link", sealed: await seal(jwk, k.toString("base64url"), sealContext(":home-link", id)) } });
    const ok = await push(a.device_token, a.node_id, key);
    expect([ok.status, JSON.parse(ok.body)]).toEqual([200, { ok: true, hosts: ["192.0.2.10:7662"] }]);
    expect(homeKeys.get(a.node_id)).toEqual(key);
    expect((await push(b.device_token, a.node_id, key)).status).toBe(422);
    expect((await push(b.device_token, b.node_id, Buffer.alloc(8))).status).toBe(422);
    expect(homeKeys.get(b.node_id)).toBeNull();
    h.store.revoke(a.node_id);
    expect(homeKeys.get(a.node_id)).toBeNull();
  });

  it("POST /node/push login_hosts records the domains for that node", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const r = await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "login_hosts", domains: ["naver.com", "sub.example.co.kr"] } });
    expect(r.status).toBe(200);
    expect(core.loginHosts.whereOf("cafe.naver.com")).toBe(`node:${p.node_id}`);
    expect(core.loginHosts.list().map((x) => x.domain)).toContain("example.co.kr");
    const tooMany = Array.from({ length: 201 }, (_, i) => `site${i}.example.com`);
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "login_hosts", domains: tooMany } })).status).toBe(400);
    expect((await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "other" } })).status).toBe(400);
  });

  it("POST /node/push takes a full login_hosts batch as the PC splits it, and a repeat of known domains", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const domains = loginHostBatches(Array.from({ length: 700 }, (_, i) => `${"b".repeat(60)}${i}.com`))[0]!;
    expect(domains.length).toBeGreaterThan(100);
    for (let i = 0; i < 2; i++) {
      const r = await h.req("POST", "/node/push", { token: p.device_token, json: { kind: "login_hosts", domains } });
      expect(r.status).toBe(200);
    }
    expect(core.loginHosts.whereOf(domains.at(-1)!)).toBe(`node:${p.node_id}`);
  });

  it("a job result up to 28 MB is read; other bodies stay at 4 MB", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const s = await h.stream(p.device_token);
    await s.waitFor(/: {2048}/);
    const answer = h.jobs.send(p.node_id, "notify", { text: "big" }, 30_000);
    const m = await s.waitFor(/event: job\ndata: (.+)\n\n/);
    const id = (JSON.parse(m[1]!) as { id: string }).id;
    const blob = (mb: number): { ok: boolean; data: { text: string } } => ({ ok: true, data: { text: "a".repeat(mb * 1024 * 1024) } });
    expect((await h.req("POST", "/node/cli", { token: p.device_token, json: { command: "connector-list", args: { pad: "a".repeat(10 * 1024 * 1024) } } })).status).toBe(413);
    expect((await h.req("POST", `/node/jobs/${id}`, { token: p.device_token, json: blob(29) })).status).toBe(413);
    expect((await h.req("POST", `/node/jobs/${id}`, { token: p.device_token, json: blob(10) })).status).toBe(200);
    await expect(answer).resolves.toMatchObject({ text: expect.any(String) });
  });

  it("requests without an Origin header work (the admin Origin rule does not apply to /node/*)", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const r = await h.req("POST", "/node/cli", { token: p.device_token, json: { command: "connector-list" } });
    expect(r.status).toBe(200);
    // The admin routes still refuse a POST without an Origin.
    expect((await h.req("POST", "/login", { json: { password: "x" } })).status).toBe(403);
  });

  it("answers 503 with the reason while the store is unavailable", async () => {
    const h = await hub({ store: false });
    const r = await h.req("GET", "/node/jobs", { token: "x".repeat(43) });
    expect(r.status).toBe(503);
    expect(r.body).toContain("the vault is locked");
    expect((await h.req("POST", "/node/hello", { json: {} })).status).toBe(200);   // hello needs nothing
  });
});

describe("hello and pair", () => {
  it("hello reports the hub's versions without a token", async () => {
    const h = await hub();
    const r = JSON.parse((await h.req("POST", "/node/hello", { json: { version: VERSION, protocol: 1 } })).body);
    const key = (await TransportKey.open(core.vault, core.redactor)).publicJwk();
    expect(r).toEqual({ hub_version: VERSION, hub_build: BUILD, node_protocol: 1, compatible: true, transport_key: key });
    expect(r.transport_key).not.toHaveProperty("d");
    const old = JSON.parse((await h.req("POST", "/node/hello", { json: { version: "0.0.1" } })).body);
    expect(old.compatible).toBe(false);
    expect(old.message).toMatch(/update this PC/);
  });

  it("hello tells the hub's public address when it has one", async () => {
    const h = await hub({ publicBase: PUBLIC });
    expect(JSON.parse((await h.req("POST", "/node/hello", { json: {} })).body).public_url).toBe(PUBLIC);
  });

  it("pair keeps the hub address the PC uses (hub_url); anything but an http(s) origin is 400", async () => {
    const h = await hub();
    const { code } = h.store.pairCode();
    for (const bad of ["http://192.0.2.1:7662/path", "ftp://hub.example.test", "https://u:p@hub.example.test", 42, `https://${"a".repeat(200)}.test`]) {
      expect((await h.req("POST", "/node/pair", { json: { code, name: "Desk PC", version: VERSION, capabilities: [], hub_url: bad } })).status).toBe(400);
    }
    const r = await h.req("POST", "/node/pair", { json: { code, name: "Desk PC", version: VERSION, capabilities: [], hub_url: "http://hub.example.test:7662" } });
    expect(r.status).toBe(200);
    expect(h.store.list().find((n) => n.id === JSON.parse(r.body).node_id)).toMatchObject({ hub_url: "http://hub.example.test:7662" });
  });

  it("pair with an incompatible version is 409 and says which side to update", async () => {
    const h = await hub();
    const { code } = h.store.pairCode();
    const old = await h.req("POST", "/node/pair", { json: { code, name: "Old", version: "0.0.1", capabilities: [] } });
    expect(old.status).toBe(409);
    expect(JSON.parse(old.body).error).toMatch(/update this PC/);
    const [maj, min] = VERSION.split(".").map(Number);
    const newer = await h.req("POST", "/node/pair", { json: { code, name: "New", version: `${maj}.${min! + 1}.0`, capabilities: [] } });
    expect(newer.status).toBe(409);
    expect(JSON.parse(newer.body).error).toMatch(/update the hub/);
    // The code was not used up by the refusals.
    expect((await h.req("POST", "/node/pair", { json: { code, name: "Ok", version: VERSION, capabilities: [] } })).status).toBe(200);
  });

  it("pair returns the id, the token and the hub's public transport key; the code works once; audited", async () => {
    const h = await hub();
    const { code } = h.store.pairCode();
    const r = await h.req("POST", "/node/pair", { json: { code, name: "Desk PC", version: VERSION, capabilities: ["notify"] } });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.device_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.transport_key).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(body.transport_key.d).toBeUndefined();
    expect(body.transport_key).toEqual((await TransportKey.open(core.vault, core.redactor)).publicJwk());
    const again = await h.req("POST", "/node/pair", { json: { code, name: "Desk PC", version: VERSION, capabilities: ["notify"] } });
    expect(again.status).toBe(403);
    const log = readAll(core.paths.audit);
    expect(log).toContain('"tool":"node_pair"');
    expect(log).toContain('"route":"attached"');
    expect(log).not.toContain(body.device_token);
  });

  it("pair is limited to 30 a minute (429 with Retry-After)", async () => {
    const h = await hub();
    let last: Res | undefined;
    for (let i = 0; i < 31; i++) last = await h.req("POST", "/node/pair", { json: { code: "AAAAAAAA", name: "x", version: VERSION, capabilities: [] } });
    expect(last!.status).toBe(429);
    expect(Number(last!.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("job stream", () => {
  it("a paired PC opens the stream, gets a job, posts the result, and send resolves with it", async () => {
    const h = await hub();
    const p = await h.pairOne();
    const s = await h.stream(p.device_token);
    expect(s.status).toBe(200);
    await s.waitFor(/: {2048}/);
    const answer = h.jobs.send(p.node_id, "notify", { text: "approval waiting" }, 10_000);
    const m = await s.waitFor(/event: job\ndata: (.+)\n\n/);
    const job = JSON.parse(m[1]!) as { id: string; kind: string; args: unknown };
    expect(job).toMatchObject({ kind: "notify", args: { text: "approval waiting" } });
    const posted = await h.req("POST", `/node/jobs/${job.id}`, { token: p.device_token, json: { ok: true, data: { shown: true } } });
    expect(posted.status).toBe(200);
    await expect(answer).resolves.toEqual({ shown: true });
    expect((await h.req("POST", `/node/jobs/${job.id}`, { token: p.device_token, json: { ok: true } })).status).toBe(404);
  });

  it("another PC cannot answer a job", async () => {
    const h = await hub();
    const a = await h.pairOne("A");
    const b = await h.pairOne("B");
    const s = await h.stream(a.device_token);
    const answer = h.jobs.send(a.node_id, "notify", {}, 10_000);
    const failed = answer.catch((e: unknown) => e);
    const job = JSON.parse((await s.waitFor(/event: job\ndata: (.+)\n\n/))[1]!) as { id: string };
    expect((await h.req("POST", `/node/jobs/${job.id}`, { token: b.device_token, json: { ok: true } })).status).toBe(404);
    await h.req("POST", `/node/jobs/${job.id}`, { token: a.device_token, json: { ok: false, error: "no display" } });
    expect(String(await failed)).toMatch(/no display/);
  });

  it("revoking the PC closes its open stream", async () => {
    const h = await hub();
    const p = await h.pairOne("Gone");
    const s = await h.stream(p.device_token);
    await s.waitFor(/: {2048}/);
    const ctx = { core, links: {} as never, session: new Session({ id: "cli-1", client: "sonbal", route: "cli", capabilities: {} }) };
    await h.commands["server-nodes"]!({ revoke: p.node_id }, ctx);
    await s.closed;
    expect(h.jobs.connected(p.node_id)).toBe(false);
  });
});

describe("CLI over the link", () => {
  it("runs the hub's table with the device token, as an attached session, and audits it", async () => {
    const h = await hub();
    const p = await h.pairOne("Desk PC");
    const r = await h.req("POST", "/node/cli", { token: p.device_token, json: { command: "connector-list", args: {} } });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body);
    expect(body).toMatchObject({ [BRAND.formatKey]: "cli-result", ok: true });
    const log = readAll(core.paths.audit).split("\n").filter((l) => l.includes("node_cli")).map((l) => JSON.parse(l));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      session: { client: "Desk PC", route: "attached" }, tool: "node_cli", effect: "admin", result: { ok: true },
    });
    expect(log[0].note).toContain("connector-list");
  });

  it("an unknown command is refused; a missing one is 400; an allowed one still works", async () => {
    const h = await hub();
    const p = await h.pairOne("Desk PC");
    const bad = await h.req("POST", "/node/cli", { token: p.device_token, json: { command: "no-such" } });
    expect(bad.status).toBe(403);
    expect((await h.req("POST", "/node/cli", { token: p.device_token, json: {} })).status).toBe(400);
    const ok = JSON.parse((await h.req("POST", "/node/cli", { token: p.device_token, json: { command: "server-nodes" } })).body);
    expect(ok.ok).toBe(true);
    expect(ok.result.nodes).toHaveLength(1);
  });

  it("refuses commands a device token must not run, audits each as ok:false and changes nothing", async () => {
    const h = await hub();
    const p = await h.pairOne("Desk PC");
    const tries: Array<[string, Record<string, unknown>]> = [
      ["server-pair-code", {}], ["secret-set", { connector: "x", field: "k", value: "plain-value-123" }],
      ["connector-add", { path: "/etc/hosts" }], ["secret-import", { path: "/etc/hosts" }],
      ["server-nodes", { revoke: p.node_id }], ["server-tokens", { all: true }], ["server-tokens", { revoke: "g" }],
      ["server-tokens", { new: "Pickle" }], ["server-tokens", { edit: "g", name: "x" }],
      ["server-setup-code", {}], ["server-set-password", { password: "a long new password" }],
    ];
    for (const [command, args] of tries) {
      const r = await h.req("POST", "/node/cli", { token: p.device_token, json: { command, args } });
      expect(r.status, command).toBe(403);
    }
    expect(h.store.list()).toHaveLength(1);   // not revoked
    const recs = readAll(core.paths.audit).split("\n").filter((l) => l.includes("node_cli")).map((l) => JSON.parse(l));
    expect(recs).toHaveLength(tries.length);
    for (const r of recs) expect(r).toMatchObject({ session: { client: "Desk PC", route: "attached" }, result: { ok: false } });
    expect(readAll(core.paths.audit)).not.toContain("plain-value-123");
  });
});

describe("server-pair-code and server-nodes", () => {
  const ctx = (): never => ({ core, links: {} as never, session: new Session({ id: "cli-1", client: "sonbal", route: "cli", capabilities: {} }) }) as never;

  it("issue a code that pairs a PC, list it without token material, and revoke it", async () => {
    const h = await hub();
    const { code, expires_in_s } = (await h.commands["server-pair-code"]!({}, ctx())) as { code: string; expires_in_s: number };
    expect(expires_in_s).toBe(600);
    const paired = await h.req("POST", "/node/pair", { json: { code, name: "Laptop", version: VERSION, capabilities: ["notify"] } });
    expect(paired.status).toBe(200);
    const id = JSON.parse(paired.body).node_id as string;
    const listed = (await h.commands["server-nodes"]!({}, ctx())) as { nodes: Array<Record<string, unknown>> };
    expect(listed.nodes).toHaveLength(1);
    expect(listed.nodes[0]).toMatchObject({ id, name: "Laptop", connected: false });
    expect(JSON.stringify(listed)).not.toContain("token");
    await expect(Promise.resolve(h.commands["server-nodes"]!({ revoke: "nope" }, ctx()))).rejects.toThrow(/No attached PC/);
    expect(await h.commands["server-nodes"]!({ revoke: id }, ctx())).toEqual({ revoked: { id, name: "Laptop" } });
    expect(h.store.list()).toHaveLength(0);
  });

  it("say so outside hub mode", async () => {
    const t = serverCommands(undefined);
    await expect(Promise.resolve(t["server-pair-code"]!({}, ctx()))).rejects.toThrow(/not running in server mode/);
    await expect(Promise.resolve(t["server-nodes"]!({}, ctx()))).rejects.toThrow(/not running in server mode/);
  });
});

describe("input limits and stopping", () => {
  it("pair rejects bad names and capabilities with 400, and a wrong code stays 403", async () => {
    const h = await hub();
    const { code } = h.store.pairCode();
    const post = (o: Record<string, unknown>) => h.req("POST", "/node/pair", { json: { code, name: "PC", version: VERSION, capabilities: [], ...o } });
    expect((await post({ name: "" })).status).toBe(400);
    expect((await post({ name: "x".repeat(65) })).status).toBe(400);
    expect((await post({ name: "bad\x07name" })).status).toBe(400);
    expect((await post({ capabilities: Array.from({ length: 33 }, () => "notify") })).status).toBe(400);
    expect((await post({ capabilities: ["y".repeat(65)] })).status).toBe(400);
    expect((await post({ code: 5 })).status).toBe(400);
    expect((await post({ code: "WRONGCOD" })).status).toBe(403);
    expect((await post({})).status).toBe(200);   // the code survived all of that
  });

  it("hello and pair refuse bodies over 16 KB", async () => {
    const h = await hub();
    const big = { pad: "x".repeat(20_000) };
    expect((await h.req("POST", "/node/hello", { json: big })).status).toBe(413);
    expect((await h.req("POST", "/node/pair", { json: big })).status).toBe(413);
  });

  it("answers 503 while the daemon is stopping", async () => {
    const owner = new OwnerAccount(core.paths, clock, core.log);
    const store = await NodeStore.open(core.paths, core.vault, core.redactor, clock);
    const node = createNodeRoutes({ core, jobs: new JobHub({ clock }), store, transportKey: () => TransportKey.open(core.vault, core.redactor), cli: async () => { throw new Error("no"); }, stopping: () => true });
    const admin = createAdmin(core, new Toolset(core), { port: () => 1, server: { publicBase: PUBLIC, lanHosts: [], owner, node } });
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
    servers.push(started.server);
    const post = (path: string): Promise<number> => new Promise<number>((resolve, reject) => {
      const q = request({ host: "127.0.0.1", port: started.port, method: "POST", path, headers: { host: "sonbal.example.com" } }, (r) => { r.resume(); r.on("end", () => resolve(r.statusCode!)); });
      q.on("error", reject); q.end("{}");
    });
    expect(await post("/node/hello")).toBe(503);
    // A PC's answer to a job it has, and the filter that answer goes through, are still taken (here: without a token, 401).
    expect(await post("/node/jobs/j1")).toBe(401);
    expect(await post("/node/filter")).toBe(401);
  });
});
