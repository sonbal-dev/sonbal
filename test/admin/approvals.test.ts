// The admin page's approval queue and trade approval settings (design 6.6, 6.7, 6.12). Only the admin browser session
// (cookie + Host + Origin) decides or changes settings; no MCP tool, connector or ctx.fetch can. Fake fetch and fake
// keys only, except one connector aimed at this test's own admin server on 127.0.0.1.
import { inboxPage } from "../../src/admin/ui/inbox.js";
import { frameOf, nothing } from "../helpers/frame.js";
import { EXPIRED_NOTE } from "../../src/core/approvals.js";
import { writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { APPROVAL_SCRIPT } from "../../src/admin/pages.js";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { DEFAULT_TRADE_SETTINGS } from "../../src/core/trade-settings.js";
import type { FetchLike } from "../../src/core/types.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { checkSignIn } from "../../src/web/control/sign-in-rule.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { SEND, readAll, testCore } from "../helpers/test-core.js";
import { blockAdminRequests } from "../helpers/admin-block.js";

const TOKEN = "fakeBrokerToken1234567890";
const DEF = `sonbal: 1
id: broker
kind: http
title: Broker
hosts: { live: https://live.broker.test }
credentials:
  token: { label: Token, required: false }
money: true
`;
const ORDER = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };

let summary = "BUY 1 BTCUSDT";
const broker: ConnectorModule = {
  prepare: async (req, ctx) => ({
    method: req.method, host: "live", path: req.path, query: [],
    headers: { "content-type": "application/json", authorization: `Bearer ${ctx.secret("token")}` },
    body: JSON.stringify(req.body ?? {}), shown: { symbol: "BTCUSDT" }, meta: {},
  }),
  describeTrade: async () => ({ kind: "order", summary, amount: { currency: "USDT", value: 100 } }),
};

/** Fake fetch for the broker; requests to this test's own 127.0.0.1 server go out for real (nothing else does). */
function localOrFake(): { fetch: FetchLike; broker: Array<{ method: string; path: string }> } {
  const fake = fakeFetch();
  const sent: Array<{ method: string; path: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1") {
      sent.push({ method: init.method, path: u.pathname });
      return fake.fetch(url, init);
    }
    const r = await globalThis.fetch(url, { method: init.method, headers: init.headers, body: init.body, redirect: "manual", signal: init.signal });
    return { status: r.status, headers: r.headers, arrayBuffer: () => r.arrayBuffer() };
  };
  return { fetch, broker: sent };
}

let clock: ReturnType<typeof fakeClock>;
let net: ReturnType<typeof localOrFake>;
let core: Awaited<ReturnType<typeof testCore>>;
let admin: ReturnType<typeof createAdmin>;
let server: Server;
let port: number;
let host: string;
let opened: string[];

function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return raw2(port, method, path, headers, body);
}

function raw2(to: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: to, method, path, headers }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function login(): Promise<string> {
  const r = await fetch(admin.links.adminUrl(), { redirect: "manual" });
  return String(r.headers.get("set-cookie")).split(";")[0]!;
}

const postJson = (path: string, cookie: string, body: unknown, extra: Record<string, string> = {}) =>
  raw("POST", path, { host, origin: `http://${host}`, cookie, "content-type": "application/json", ...extra }, typeof body === "string" ? body : JSON.stringify(body));

/** Places an order that waits for a decision; returns its approval id. */
async function pendingOrder(): Promise<string> {
  const env = await core.pipeline.call(ORDER, SEND);
  expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
  return (env.approval as { id: string }).id;
}

beforeEach(async () => {
  summary = "BUY 1 BTCUSDT";
  clock = fakeClock();
  net = localOrFake();
  core = await testCore({ clock, fetch: net.fetch, builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": TOKEN } });
  opened = [];
  admin = createAdmin(core, new Toolset(core), { port: () => port, open: async (u) => { opened.push(u); return true; } });
  ({ server, port } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler));
  host = `127.0.0.1:${port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await core.close();
});

describe("a sign-in question (browser.sign_in: ask)", () => {
  const ask = (host_: string): string => {
    try { checkSignIn(core, host_, { client: "claude", route: "remote" }); } catch { /* it asks */ }
    return core.approvals.pending()[0]!.id;
  };

  it("has its own words, and always puts the site on the allow list: it is not asked about again", async () => {
    writeFileSync(core.paths.config, "browser:\n  sign_in:\n    default: ask\n    ask: [www.shop.example, other.example]\n");
    core.config.reload();
    const id = ask("login.shop.example");
    const cookie = await login();
    const page = await raw("GET", "/inbox?lang=ko", { host, cookie, "accept-language": "ko" });
    expect(page.body).toContain("shop.example에 저장된 로그인으로 로그인할까요?");
    expect(page.body).toContain('data-always="1"');
    expect(page.body).not.toContain("승인하면 보이는 그대로");
    const r = await postJson(`/api/approvals/${id}`, cookie, { decision: "approve", always: true });
    expect(JSON.parse(r.body)).toMatchObject({ status: "executed" });
    expect(core.config.get().browser.sign_in).toEqual({ default: "ask", allow: ["shop.example"], ask: ["other.example"], never: [] });
    expect(() => checkSignIn(core, "www.shop.example", { client: "claude", route: "remote" })).not.toThrow();
  });

  it("a trade cannot be answered with always", async () => {
    const id = await pendingOrder();
    const r = await postJson(`/api/approvals/${id}`, await login(), { decision: "approve", always: true });
    expect(r.status).toBe(409);
    expect(core.approvals.get(id)!.status).toBe("pending");
    expect(net.broker).toEqual([]);
  });
});

describe("admin approval queue", () => {
  it("lists pending approvals and history without keys", async () => {
    const waiting = await pendingOrder();
    summary = "SELL 2 ETHUSDT <script>alert(1)</script>";
    const rejected = await pendingOrder();
    await core.approvals.decide(rejected, "reject", "chat");
    const cookie = await login();

    const page = await raw("GET", "/inbox", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toMatch(/script-src 'nonce-/);
    // the pending one: summary, connector, session, time left, and both buttons, anchored by its id
    expect(page.body).toContain(`id="${waiting}"`);
    expect(page.body).toContain("BUY 1 BTCUSDT");
    expect(page.body).toContain("broker");
    expect(page.body).toContain("vitest");
    expect(page.body).toContain('data-left="300"');
    expect(page.body).toMatch(new RegExp(`data-approval="${waiting}"[\\s\\S]*data-decision="approve"[\\s\\S]*data-decision="reject"`));
    // the decided one is in the history, escaped, without buttons
    expect(page.body).toContain("SELL 2 ETHUSDT &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page.body).not.toContain("<script>alert(1)");
    expect(page.body).not.toContain(`data-approval="${rejected}"`);
    expect(page.body).toMatch(/Rejected/);
    expect(page.body).not.toContain(TOKEN);

    const api = await raw("GET", "/api/approvals", { host, cookie });
    expect(api.status).toBe(200);
    const j = JSON.parse(api.body) as { pending: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> };
    expect(j.pending.map((a) => a.id)).toEqual([waiting]);
    expect(j.pending[0]).toMatchObject({ summary: "BUY 1 BTCUSDT", connector: "broker", status: "pending", left_s: 300, session: { client: "vitest", route: "local" } });
    expect(j.recent.map((a) => a.id)).toEqual([rejected]);
    expect(j.recent[0]).toMatchObject({ status: "rejected", decided: { by: "chat", decision: "reject" } });
    expect(api.body).not.toContain(TOKEN);

    // Korean on request
    const ko = await raw("GET", "/inbox", { host, cookie, "accept-language": "ko-KR,ko" });
    expect(ko.body).toContain("<h1>확인</h1>");
    expect(ko.body).toContain("승인");
    expect(ko.body).toContain("거절");
  });

  it("the record speaks the page's language: why nothing was sent, and a press a filter rule asked about", () => {
    const row = { id: "a1", created: "2026-12-26T00:00:00Z", expires: "2026-12-26T00:10:00Z", status: "expired", connector: "browser", tool: "click", kind: "other", summary: 'Press "Buy "now"" on example.com (filter rule "$& shop")', session: { client: "x", route: "remote" }, note: EXPIRED_NOTE };
    const page = (lang: "en" | "ko"): string => inboxPage(frameOf(lang), { ...nothing, history: [row] as never });
    expect(page("ko")).toContain("시간 안에 정하지 않아 보내지 않았습니다");
    expect(page("ko")).toContain("example.com에서 &quot;Buy &quot;now&quot;&quot; 누르기 (필터 규칙 &quot;$&amp; shop&quot;)");
    expect(page("en")).toContain("Not decided in time; nothing was sent");
  });
  it("a card lists every field sent that the summary does not state, escaped; the API carries the same list", async () => {
    // the broker module names nothing as covered: every body field is listed (an XSS attempt in a value is escaped)
    const env = await core.pipeline.call({ ...ORDER, body: { symbol: "BTCUSDT", side: "BUY", qty: 1, stopPrice: "<b>91000</b>" } }, SEND);
    const id = (env.approval as { id: string }).id;
    const cookie = await login();
    const page = await raw("GET", "/inbox", { host, cookie });
    expect(page.body).toMatch(new RegExp(`data-approval="${id}"[\\s\\S]*>qty</dt><dd>1</dd>[\\s\\S]*>stopPrice</dt><dd>&lt;b&gt;91000&lt;/b&gt;`));
    expect(page.body).not.toContain("<b>91000</b>");
    const j = JSON.parse((await raw("GET", "/api/approvals", { host, cookie })).body) as { pending: Array<{ details?: unknown }> };
    expect(j.pending[0]!.details).toEqual([
      { name: "qty", value: "1" }, { name: "side", value: "BUY" }, { name: "stopPrice", value: "<b>91000</b>" }, { name: "symbol", value: "BTCUSDT" },
    ]);
    const ko = await raw("GET", "/inbox", { host, cookie, "accept-language": "ko" });
    expect(ko.body).toContain("<dt>qty</dt>");
  });

  it("two waiting approvals with the same connector and summary are both marked as a possible duplicate", async () => {
    const first = await pendingOrder();
    const second = await pendingOrder();                         // the same order asked again (a client retry)
    summary = "SELL 3 ETHUSDT";
    const otherEnv = await core.pipeline.call({ ...ORDER, body: { symbol: "ETHUSDT", side: "SELL", qty: 3 } }, SEND);
    const other = (otherEnv.approval as { id: string }).id;
    // the same request under another summary still counts (the request hash is the same)
    summary = "a different wording";
    const sameRequest = await pendingOrder();
    const cookie = await login();
    const j = JSON.parse((await raw("GET", "/api/approvals", { host, cookie })).body) as { pending: Array<{ id: string; possible_duplicate?: boolean }> };
    expect(Object.fromEntries(j.pending.map((a) => [a.id, a.possible_duplicate === true])))
      .toEqual({ [first]: true, [second]: true, [other]: false, [sameRequest]: true });
    await core.approvals.decide(sameRequest, "reject", "admin");
    const page = await raw("GET", "/inbox", { host, cookie });
    const card = (id: string): string => page.body.split(`data-approval="${id}"`)[1]!.split("</article>")[0]!;
    expect(card(first)).toContain("approve only the one you mean");
    expect(card(second)).toContain("approve only the one you mean");
    expect(card(other)).not.toContain("approve only the one you mean");
    // once one is decided the other is no longer marked
    await core.approvals.decide(first, "reject", "admin");
    const j2 = JSON.parse((await raw("GET", "/api/approvals", { host, cookie })).body) as { pending: Array<{ id: string; possible_duplicate?: boolean }> };
    expect(j2.pending.find((a) => a.id === second)!.possible_duplicate).toBeUndefined();
    expect((await raw("GET", "/inbox", { host, cookie, "accept-language": "ko" })).body).not.toContain("같아 보이는 다른 거래");
  });

  it("while the daemon stops, a decision is refused with 409 and nothing runs", async () => {
    let stopping = false;
    const own = createAdmin(core, new Toolset(core), { port: () => ownPort, open: async () => true, stopping: () => stopping });
    const { server: ownServer, port: ownPort } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, own.handler);
    try {
      const id = await pendingOrder();
      const ownHost = `127.0.0.1:${ownPort}`;
      const cookie = String((await fetch(own.links.adminUrl(), { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
      stopping = true;
      const r = await raw2(ownPort, "POST", `/api/approvals/${id}`, { host: ownHost, origin: `http://${ownHost}`, cookie, "content-type": "application/json" }, JSON.stringify({ decision: "approve" }));
      expect(r.status).toBe(409);
      expect(JSON.parse(r.body).error).toMatch(/stopping, so no decision was taken and nothing was sent/);
      expect(core.approvals.get(id)!.status).toBe("pending");
      expect(net.broker).toEqual([]);
      // not stopping: the same decision goes through
      stopping = false;
      const ok = await raw2(ownPort, "POST", `/api/approvals/${id}`, { host: ownHost, origin: `http://${ownHost}`, cookie, "content-type": "application/json" }, JSON.stringify({ decision: "approve" }));
      expect(ok.status).toBe(200);
      expect(net.broker).toHaveLength(1);
    } finally {
      ownServer.closeAllConnections();
      await new Promise<void>((res) => ownServer.close(() => res()));
    }
  });

  it("page output goes through the redactor too: a value registered after the approval was made is masked", async () => {
    const late = "lateSecretValue987654";
    summary = `BUY 1 BTCUSDT note ${late}`;
    await pendingOrder();
    core.redactor.register(late);
    const cookie = await login();
    for (const path of ["/inbox", "/api/approvals"]) {
      const r = await raw("GET", path, { host, cookie });
      expect(r.status).toBe(200);
      expect(r.body).toContain("BUY 1 BTCUSDT note");
      expect(r.body).not.toContain(late);
    }
  });

  it("approve over POST runs the order once; a second POST is refused", async () => {
    const id = await pendingOrder();
    expect(net.broker).toEqual([]);
    const cookie = await login();
    const r = await postJson(`/api/approvals/${id}`, cookie, { decision: "approve" });
    expect(r.status).toBe(200);
    const body = JSON.parse(r.body) as Record<string, unknown>;
    expect(body).toMatchObject({ id, status: "executed", result: { ok: true } });
    expect(Object.keys(body).sort()).toEqual(["id", "result", "status"]);
    expect(Object.keys(body.result as object).sort()).toEqual(["audit_id", "ok"]);
    expect(net.broker).toEqual([{ method: "POST", path: "/v1/order" }]);
    expect(r.body).not.toContain(TOKEN);
    expect(core.approvals.get(id)).toMatchObject({ status: "executed", decided: { by: "admin", decision: "approve" } });

    // the sent trade's audit record carries the admin decision; the decision itself is an admin record
    const records = await core.audit.query({});
    expect(records.find((x) => x.id === (body.result as { audit_id: string }).audit_id)).toMatchObject({ effect: "trade", approval: { id, method: "admin", decision: "approve" } });
    const adminRecs = await core.audit.query({ effect: "admin" });
    expect(adminRecs).toHaveLength(1);
    expect(adminRecs[0]).toMatchObject({ tool: "admin_approvals", connector: "broker", session: { route: "admin" }, approval: { id, method: "admin", decision: "approve", status: "executed" } });

    const again = await postJson(`/api/approvals/${id}`, cookie, { decision: "approve" });
    expect(again.status).toBe(409);
    expect(JSON.parse(again.body).error).toMatch(/not pending/);
    const reject = await postJson(`/api/approvals/${id}`, cookie, { decision: "reject" });
    expect(reject.status).toBe(409);
    expect(net.broker).toHaveLength(1);
    expect(core.approvals.get(id)!.status).toBe("executed");
    // refused decisions are audited too
    expect(await core.audit.query({ effect: "admin" })).toHaveLength(3);
    expect(readAll(core.paths.audit)).not.toContain(TOKEN);
  });

  it("reject over POST sends nothing; an expired or unknown approval is refused", async () => {
    const id = await pendingOrder();
    const cookie = await login();
    const r = await postJson(`/api/approvals/${id}`, cookie, { decision: "reject" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ id, status: "rejected" });
    expect(net.broker).toEqual([]);

    const late = await pendingOrder();
    clock.advance(301_000);
    const expired = await postJson(`/api/approvals/${late}`, cookie, { decision: "approve" });
    expect(expired.status).toBe(409);
    expect(JSON.parse(expired.body).error).toMatch(/expired/);
    expect((await postJson("/api/approvals/nope123", cookie, { decision: "approve" })).status).toBe(404);
    expect((await postJson("/api/approvals/bad%20id", cookie, { decision: "approve" })).status).toBe(404);
    expect(net.broker).toEqual([]);
  });

  it("a body other than { decision: approve | reject } is a 400 and nothing runs", async () => {
    const id = await pendingOrder();
    const cookie = await login();
    for (const body of [{}, { decision: "APPROVE" }, { decision: "yes" }, { decision: true }, { decision: "approve", extra: 1 }, [], "null", "{not json"]) {
      const r = await postJson(`/api/approvals/${id}`, cookie, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect((await raw("POST", `/api/approvals/${id}`, { host, origin: `http://${host}`, cookie, "content-type": "text/plain" }, '{"decision":"approve"}')).status).toBe(415);
    expect((await postJson(`/api/approvals/${id}`, cookie, `{"decision":"approve","pad":"${"x".repeat(200_000)}"}`)).status).toBe(413);
    expect(net.broker).toEqual([]);
    expect(core.approvals.get(id)!.status).toBe("pending");
  });

  it("cross-origin or cookieless POSTs to approvals and trade settings are refused and nothing runs", async () => {
    const id = await pendingOrder();
    const cookie = await login();
    const auto = { ...DEFAULT_TRADE_SETTINGS, approval: "auto", order_limits: { USDT: 1_000_000 } };
    const attempts: Array<[string, unknown]> = [[`/api/approvals/${id}`, { decision: "approve" }], ["/api/settings/trades", auto]];
    for (const [path, body] of attempts) {
      const b = JSON.stringify(body);
      const json = { "content-type": "application/json" };
      expect((await raw("POST", path, { host, ...json }, b)).status, `${path}: no cookie, no origin`).toBe(403);
      expect((await raw("POST", path, { host, origin: `http://${host}`, ...json }, b)).status, `${path}: no cookie`).toBe(401);
      expect((await raw("POST", path, { host, origin: `http://${host}`, cookie: "sb_admin=guessed", ...json }, b)).status, `${path}: bad cookie`).toBe(401);
      expect((await raw("POST", path, { host, cookie, ...json }, b)).status, `${path}: no origin`).toBe(403);
      expect((await raw("POST", path, { host, cookie, origin: "https://evil.example", ...json }, b)).status, `${path}: foreign origin`).toBe(403);
      expect((await raw("POST", path, { host: `evil.example:${port}`, origin: `http://evil.example:${port}`, cookie, ...json }, b)).status, `${path}: foreign host`).toBe(403);
      expect((await raw("POST", path, { host, cookie, origin: "null", ...json }, b)).status, `${path}: opaque origin`).toBe(403);
    }
    expect(net.broker).toEqual([]);
    expect(core.approvals.get(id)!.status).toBe("pending");
    expect(core.tradeSettings.get()).toEqual(DEFAULT_TRADE_SETTINGS);
    // GET pages need the cookie too
    expect((await raw("GET", "/inbox", { host })).status).toBe(401);
    expect((await raw("GET", "/settings/trades", { host })).status).toBe(401);
    expect((await raw("GET", "/api/approvals", { host })).status).toBe(401);
  });

  it("the 401 answer of the API is localized and says to run the open command, not to open an assistant's link", async () => {
    const en = JSON.parse((await raw("GET", "/api/approvals", { host })).body) as { ok: boolean; error: string };
    expect(en.ok).toBe(false);
    expect(en.error).toContain("`sonbal open`");
    expect(en.error).not.toContain("the assistant gave you");
    const ko = JSON.parse((await raw("GET", "/api/approvals", { host, "accept-language": "ko-KR,ko;q=0.9" })).body) as { error: string };
    expect(ko.error).toContain("`sonbal open`");
    expect(ko.error).toMatch(/[가-힣]/);
  });

  it("two approves at the same moment run the order once: one 200, the other 409", async () => {
    const id = await pendingOrder();
    const cookie = await login();
    const [a, b] = await Promise.all([
      postJson(`/api/approvals/${id}`, cookie, { decision: "approve" }),
      postJson(`/api/approvals/${id}`, cookie, { decision: "approve" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(net.broker).toEqual([{ method: "POST", path: "/v1/order" }]);
    expect(core.approvals.get(id)!.status).toBe("executed");
  });

  it("a decision that breaks unexpectedly is audited as failed, without decision fields", async () => {
    const id = await pendingOrder();
    const cookie = await login();
    core.approvals.decide = async () => { throw new Error("store broke"); };
    const r = await postJson(`/api/approvals/${id}`, cookie, { decision: "approve" });
    expect(r.status).toBe(500);
    const recs = await core.audit.query({ effect: "admin" });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ tool: "admin_approvals", result: { ok: false, error: "store broke" }, approval: { id, status: "pending" } });
    expect(recs[0]!.approval!.method).toBeUndefined();
    expect(recs[0]!.approval!.decision).toBeUndefined();
    expect(net.broker).toEqual([]);
  });

  it("a keys session (from a link a client was given) can view but not decide or change settings; a full link upgrades it", async () => {
    const id = await pendingOrder();
    const r = await fetch(admin.links.secretUrl("broker"), { redirect: "manual" });
    const keys = String(r.headers.get("set-cookie")).split(";")[0]!;
    const page = await raw("GET", "/inbox", { host, cookie: keys });
    expect(page.status).toBe(200);
    expect(page.body).toContain("BUY 1 BTCUSDT");
    expect(page.body).toContain("sonbal open");
    expect(page.body).not.toContain("data-decision=");
    const settings = await raw("GET", "/settings/trades", { host, cookie: keys });
    expect(settings.body).toMatch(/<button type="submit" class="main" disabled>/);
    const auto = { ...DEFAULT_TRADE_SETTINGS, approval: "auto", order_limits: { USDT: 1_000_000 } };
    for (const [path, body] of [[`/api/approvals/${id}`, { decision: "approve" }], ["/api/settings/trades", auto]] as const) {
      const p = await postJson(path, keys, body);
      expect(p.status, path).toBe(403);
      expect(JSON.parse(p.body).error).toContain("sonbal open");
    }
    // keys can still be entered
    expect((await postJson("/api/secrets", keys, { connector: "broker", values: { token: "fakeOtherToken123456" } })).status).toBe(200);
    expect(net.broker).toEqual([]);
    expect(core.approvals.get(id)!.status).toBe("pending");
    expect(core.tradeSettings.get()).toEqual(DEFAULT_TRADE_SETTINGS);

    // the same browser opening a full link (the daemon's own, or the CLI's open) becomes full; no new cookie
    const up = await fetch(admin.links.adminUrl(), { redirect: "manual", headers: { cookie: keys } });
    expect(up.status).toBe(302);
    expect(up.headers.get("set-cookie")).toBeNull();
    expect((await postJson(`/api/approvals/${id}`, keys, { decision: "reject" })).status).toBe(200);
    // and a keys link never narrows a full session
    const full = await login();
    await fetch(admin.links.secretUrl("broker"), { redirect: "manual", headers: { cookie: full } });
    expect((await postJson("/api/settings/trades", full, auto)).status).toBe(200);
  });

  it("opens of the approvals page are coalesced: at most one per 60 s while approvals wait; a failed open does not count", async () => {
    core.approvalUi = admin.approvalUi;
    const a = await pendingOrder();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const first = await fetch(opened[0]!, { redirect: "manual" });
    expect(first.headers.get("location")).toBe(`/inbox#${a}`);
    await pendingOrder();
    clock.advance(30_000);
    await pendingOrder();
    await new Promise((r) => setTimeout(r, 20));
    expect(opened).toHaveLength(1);                                       // the open page lists them (it reloads when the list changes)
    clock.advance(31_000);
    const d = await pendingOrder();
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect((await fetch(opened[1]!, { redirect: "manual" })).headers.get("location")).toBe(`/inbox#${d}`);

    // once nothing else waits (the page may have been closed after deciding), the next approval opens it again at once
    for (const p of core.approvals.pending()) await core.approvals.decide(p.id, "reject", "admin");
    clock.advance(5_000);
    await pendingOrder();
    await vi.waitFor(() => expect(opened).toHaveLength(3));

    // a failing opener: tried, and the next approval tries again
    const tries: string[] = [];
    const failing = createAdmin(core, new Toolset(core), { port: () => port, open: async (u) => { tries.push(u); return false; } });
    expect(await failing.approvalUi.open("x1")).toBe(false);
    expect(await failing.approvalUi.open("x2")).toBe(false);
    expect(tries).toHaveLength(2);
  });
});

describe("trade approval settings in the admin page", () => {
  const AUTO = { approval: "auto", order_limits: { usdt: 1000, KRW: 500_000 }, transfer_limits: {}, daily_max: 5, expiry_s: 120 };

  it("trade settings saved in the admin page change autoDecision", async () => {
    const order = { kind: "order" as const, summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } };
    expect(core.tradeSettings.autoDecision(order)).toMatchObject({ auto: false });
    const cookie = await login();
    const r = await postJson("/api/settings/trades", cookie, AUTO);
    expect(r.status).toBe(200);
    const saved = { approval: "auto", order_limits: { USDT: 1000, KRW: 500_000 }, transfer_limits: {}, daily_max: 5, expiry_s: 120, chat_approval: "any_session" };
    expect(JSON.parse(r.body)).toEqual({ ok: true, settings: saved });
    expect(core.tradeSettings.get()).toEqual(saved);
    expect(core.tradeSettings.autoDecision(order)).toEqual({ auto: true });
    expect(core.tradeSettings.autoDecision({ ...order, amount: { currency: "USDT", value: 5000 } })).toMatchObject({ auto: false });

    // audited as an admin change with the new values (they hold no keys)
    const recs = await core.audit.query({ effect: "admin" });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ tool: "admin_trade_settings", session: { route: "admin" } });
    expect(recs[0]!.note).toContain('"approval":"auto"');
    expect(recs[0]!.note).toContain('"USDT":1000');
    expect(recs[0]!.note).toContain('"expiry_s":120');

    // the page shows what is stored
    const page = await raw("GET", "/settings/trades", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/value="auto"[^>]*checked/);
    expect(page.body).toContain('value="KRW"');
    expect(page.body).toContain('value="500000"');
    expect(page.body).toContain('value="120"');
    expect((await raw("GET", "/settings/trades", { host, cookie, "accept-language": "ko" })).body).toContain("자동 승인");

    // the next trade within the limit goes out at once
    expect(await core.pipeline.call(ORDER, SEND)).toMatchObject({ ok: true, effect: "trade" });
    expect(net.broker).toHaveLength(1);
  });

  it("chat_approval: the form carries the field, a save round-trips it, and a body without it keeps the stored value", async () => {
    const cookie = await login();
    let page = await raw("GET", "/settings/trades", { host, cookie });
    expect(page.body).toMatch(/<select[^>]*id="chat_approval"/);
    expect(page.body).toMatch(/<option value="any_session" selected/);
    expect(page.body).toContain("chat_approval: document.getElementById");
    const r = await postJson("/api/settings/trades", cookie, { ...AUTO, chat_approval: "local_only" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).settings.chat_approval).toBe("local_only");
    expect(core.tradeSettings.get().chat_approval).toBe("local_only");
    page = await raw("GET", "/settings/trades", { host, cookie });
    expect(page.body).toMatch(/<option value="local_only" selected/);
    const ko = await raw("GET", "/settings/trades", { host, cookie, "accept-language": "ko" });
    expect(ko.body).toContain("채팅");
    const rec = (await core.audit.query({ effect: "admin" }))[0]!;
    expect(rec.note).toContain('"chat_approval":"local_only"');
    // a body without the field (a stale page) keeps the stored value instead of loosening it
    expect((await postJson("/api/settings/trades", cookie, AUTO)).status).toBe(200);
    expect(core.tradeSettings.get().chat_approval).toBe("local_only");
    expect((await postJson("/api/settings/trades", cookie, { ...AUTO, chat_approval: "any_session" })).status).toBe(200);
    expect(core.tradeSettings.get().chat_approval).toBe("any_session");
    expect((await postJson("/api/settings/trades", cookie, AUTO)).status).toBe(200);
    expect(core.tradeSettings.get().chat_approval).toBe("any_session");
    const bad = await postJson("/api/settings/trades", cookie, { ...AUTO, chat_approval: "everyone" });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toMatch(/chat_approval/);
  });

  it("invalid settings get the validation message back and nothing is saved", async () => {
    const cookie = await login();
    const bad: Array<[unknown, RegExp]> = [
      [{ ...AUTO, approval: "yolo" }, /approval must be confirm, auto or deny/],
      [{ ...AUTO, expiry_s: 10 }, /expiry_s must be an integer from 60 to 3600/],
      [{ ...AUTO, daily_max: -1 }, /daily_max/],
      [{ ...AUTO, order_limits: { USDT: -5 } }, /order_limits\.USDT must be a number >= 0/],
      [{ ...AUTO, order_limits: { USDT: null } }, /order_limits\.USDT/],
      [{ ...AUTO, order_limits: { usdt: 1, USDT: 2 } }, /lists USDT twice/],
      [{ ...AUTO, transfer_limits: [] }, /transfer_limits must be an object/],
      [{ ...AUTO, extra: true }, /unknown field extra/],
      ["{not json", /not valid JSON/],
    ];
    for (const [body, message] of bad) {
      const r = await postJson("/api/settings/trades", cookie, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(JSON.parse(r.body).error).toMatch(message);
    }
    expect(core.tradeSettings.get()).toEqual(DEFAULT_TRADE_SETTINGS);
    expect(await core.audit.query({ effect: "admin" })).toEqual([]);
  });

  it("a locked vault: the settings page and a save say so in one localized sentence, and nothing is saved", async () => {
    const locked = await testCore({
      clock, fetch: net.fetch, lockedVault: true, builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": TOKEN },
    });
    expect(locked.vault.state).toBe("locked");
    try {
      const other = createAdmin(locked, new Toolset(locked), { port: () => port, open: async () => true });
      server.removeAllListeners("request");
      server.on("request", other.handler);
      const cookie = String((await fetch(other.links.adminUrl(), { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
      for (const lang of ["en", "ko"]) {
        const page = await raw("GET", "/settings/trades", { host, cookie, "accept-language": lang });
        expect(page.status).toBe(503);
        const save = await postJson("/api/settings/trades", cookie, AUTO, { "accept-language": lang });
        expect(save.status).toBe(503);
        const error = JSON.parse(save.body).error as string;
        if (lang === "en") {
          for (const said of [page.body, error]) expect(said.match(/vault is locked/gi), said).toHaveLength(1);
        } else {
          for (const said of [page.body, error]) {
            expect(said).toContain("금고가 잠겨 있어");
            expect(said).not.toMatch(/vault is locked/i);
          }
        }
      }
      expect(await locked.audit.query({ effect: "admin" })).toEqual([
        expect.objectContaining({ tool: "admin_trade_settings", result: expect.objectContaining({ ok: false }) }),
        expect.objectContaining({ tool: "admin_trade_settings", result: expect.objectContaining({ ok: false }) }),
      ]);
    } finally {
      await locked.close();
    }
  });

  it("unreadable stored settings are shown as such, and saving again repairs them", async () => {
    await core.vault.kvSet("_internal.trade-approval", "settings", "{not json");
    const cookie = await login();
    const page = await raw("GET", "/settings/trades", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/unreadable/i);
    expect((await postJson("/api/settings/trades", cookie, AUTO)).status).toBe(200);
    expect(core.tradeSettings.get().approval).toBe("auto");
  });
});

describe("the approvals page script never moves a card under the pointer", () => {
  /** A minimal DOM for the page script: the cards, buttons, status lines and banner the server rendered. */
  class El {
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    disabled = false; hidden = false; textContent = ""; className = "";
    children: El[] = [];
    listeners: Record<string, Array<() => unknown>> = {};
    constructor(readonly tag: string, readonly classes: string[] = []) {}
    add(...c: El[]): this { this.children.push(...c); return this; }
    addEventListener(type: string, f: () => unknown): void { (this.listeners[type] ??= []).push(f); }
    all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
    matches(sel: string): boolean {
      if (sel.startsWith(".")) return this.classes.includes(sel.slice(1));
      const m = /^(\w+)?\[data-([\w-]+)\]$/.exec(sel);
      if (!m) throw new Error(`selector not supported in the fake DOM: ${sel}`);
      return (!m[1] || m[1] === this.tag) && m[2]! in this.dataset;
    }
    querySelectorAll(sel: string): El[] { return this.all().filter((e) => e.matches(sel)); }
    querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null; }
  }

  async function load(html: string) {
    expect(html).toContain(APPROVAL_SCRIPT);
    const script = APPROVAL_SCRIPT;
    const qAttrs = /<div id="q"([^>]*)>/.exec(html)![1]!;
    const q = new El("div");
    for (const [, k, v] of qAttrs.matchAll(/data-([\w]+)="([^"]*)"/g)) q.dataset[k!] = v!.replace(/&amp;/g, "&");
    const banner = new El("button");
    banner.hidden = true;
    const cards: El[] = [];
    for (const [, id, left] of html.matchAll(/data-approval="([^"]+)"[\s\S]*?data-left="(\d+)"/g)) {
      const leftEl = new El("strong"); leftEl.dataset.left = left!;
      const approve = new El("button"); approve.dataset.decision = "approve";
      const reject = new El("button"); reject.dataset.decision = "reject";
      const st = new El("p", ["st"]);
      const card = new El("section").add(leftEl, approve, reject, st);
      card.dataset.approval = id!;
      cards.push(card);
    }
    const root = new El("main").add(q, banner, ...cards);
    let now = 1_000_000;
    const intervals: Array<{ f: () => unknown; ms: number }> = [];
    const timeouts: unknown[] = [];
    const reloads: string[] = [];
    const fetches: Array<{ url: string; init?: { method?: string; body?: string } }> = [];
    let answer: (url: string, init?: { method?: string; body?: string }) => { status: number; json: unknown } = () => ({ status: 200, json: { pending: [], recent: [] } });
    const docListeners: Record<string, Array<() => unknown>> = {};
    const document = {
      hidden: false,
      getElementById: (id: string) => (id === "q" ? q : id === "new" ? banner : null),
      querySelectorAll: (sel: string) => root.querySelectorAll(sel),
      addEventListener: (t: string, f: () => unknown) => { (docListeners[t] ??= []).push(f); },
    };
    const fetch = async (url: string, init?: { method?: string; body?: string }) => {
      fetches.push({ url, ...(init ? { init } : {}) });
      const a = answer(url, init);
      return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.json };
    };
    const run = new Function("document", "fetch", "setInterval", "setTimeout", "location", "Date", script);
    run(document, fetch, (f: () => unknown, ms: number) => intervals.push({ f, ms }), (f: unknown) => timeouts.push(f),
      { reload: () => reloads.push("reload") }, { now: () => now });
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    return {
      cards, banner, intervals, timeouts, reloads, fetches, document, docListeners, settle,
      answer: (f: typeof answer) => { answer = f; },
      advance: (ms: number) => { now += ms; },
      fire: async (ms: number) => { for (const i of intervals.filter((x) => x.ms === ms)) await i.f(); await settle(); },
      click: async (el: El) => { for (const f of el.listeners.click ?? []) await f(); await settle(); },
    };
  }

  it("decided and expired cards keep their place; new approvals show a banner; it reloads only on a click; it pauses while hidden", async () => {
    const first = await pendingOrder();
    const second = await pendingOrder();
    const cookie = await login();
    const html = (await raw("GET", "/inbox", { host, cookie })).body;
    expect(html).toContain('id="new" hidden');
    const p = await load(html);
    expect(p.cards.map((c) => c.dataset.approval)).toEqual([first, second]);
    expect(p.timeouts).toEqual([]);                                          // nothing scheduled to reload
    expect(p.intervals.map((i) => i.ms).sort()).toEqual([1000, 5000]);

    // approve the second card: it stays, same element, buttons disabled and hidden, its status shown
    const [a, b] = p.cards as [El, El];
    p.answer((url) => (url.startsWith("/api/approvals/") ? { status: 200, json: { id: second, status: "executed", result: { ok: true, audit_id: "a_1" } } } : { status: 200, json: { pending: [], recent: [] } }));
    await p.click(b.querySelectorAll("button[data-decision]")[0]!);
    expect(p.fetches.at(-1)).toMatchObject({ url: `/api/approvals/${second}`, init: { method: "POST", body: '{"decision":"approve"}' } });
    expect(p.cards[1]).toBe(b);
    expect(b.dataset.done).toBe("1");
    expect(b.querySelectorAll("button[data-decision]").every((x) => x.disabled && x.style.visibility === "hidden")).toBe(true);
    expect(b.querySelector(".st")!.textContent).toBe("Sent · audit a_1");
    expect(a.dataset.done).toBeUndefined();
    expect(a.querySelectorAll("button[data-decision]").every((x) => !x.disabled)).toBe(true);
    // a second click on the decided card sends nothing
    const sent = p.fetches.length;
    await p.click(b.querySelectorAll("button[data-decision]")[1]!);
    expect(p.fetches).toHaveLength(sent);

    // a new approval arrives: a banner, no reload, no card added or moved
    p.answer(() => ({ status: 200, json: { pending: [{ id: first }, { id: "newone" }], recent: [{ id: second, status: "executed" }] } }));
    await p.fire(5000);
    expect(p.banner.hidden).toBe(false);
    expect(p.banner.textContent).toBe("1 new approval(s) waiting — show");
    expect(p.cards.map((c) => c.dataset.approval)).toEqual([first, second]);
    expect(p.reloads).toEqual([]);

    // decided elsewhere (in the chat): the card says so where it is
    p.answer(() => ({ status: 200, json: { pending: [{ id: "newone" }], recent: [{ id: first, status: "rejected" }] } }));
    await p.fire(5000);
    expect(a.dataset.done).toBe("1");
    expect(a.querySelector(".st")!.textContent).toBe("Rejected");
    expect(p.reloads).toEqual([]);

    // while the page is hidden nothing is fetched; it checks again when shown
    p.document.hidden = true;
    const before = p.fetches.length;
    await p.fire(5000);
    expect(p.fetches).toHaveLength(before);
    p.document.hidden = false;
    for (const f of p.docListeners.visibilitychange ?? []) await f();
    await p.settle();
    expect(p.fetches).toHaveLength(before + 1);

    // only the user's click on the banner reloads
    await p.click(p.banner);
    expect(p.reloads).toEqual(["reload"]);
    expect(p.timeouts).toEqual([]);
  });

  it("a card whose time runs out is marked expired in place", async () => {
    await pendingOrder();
    const html = (await raw("GET", "/inbox", { host, cookie: await login() })).body;
    const p = await load(html);
    const card = p.cards[0]!;
    p.advance(299_000);
    await p.fire(1000);
    expect(card.querySelector("[data-left]")!.textContent).toBe("0:01");
    expect(card.dataset.done).toBeUndefined();
    p.advance(2000);
    await p.fire(1000);
    expect(card.dataset.done).toBe("1");
    expect(card.querySelector(".st")!.textContent).toBe("Expired");
    expect(p.cards).toHaveLength(1);
    expect(p.reloads).toEqual([]);
  });

  it("the page source has no timed reload", () => {
    expect(APPROVAL_SCRIPT.match(/location\.reload/g)).toHaveLength(1);
    expect(APPROVAL_SCRIPT).toMatch(/banner\.addEventListener\("click", \(\) => location\.reload\(\)\)/);
    expect(APPROVAL_SCRIPT).not.toMatch(/setTimeout/);
    expect(APPROVAL_SCRIPT).not.toMatch(/\.remove\(/);
  });
});

describe("nothing but the admin browser session decides", () => {
  const ADMINX = (p: number) => `sonbal: 1
id: adminx
kind: http
title: Admin page as a connector
hosts: { default: "http://127.0.0.1:${p}" }
headers_allowed: [origin, cookie]
`;

  /**
   * An MCP session whose core is served by this test's admin server, wired as the daemon wires it (core tools get the
   * admin's links, core.approvalUi is the admin's). `hits` counts requests that reach the admin server.
   */
  async function daemonLike() {
    let own!: ReturnType<typeof createAdmin>;
    const opened: string[] = [];
    const s = await connect({
      core: {
        clock, fetch: net.fetch, builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": TOKEN },
        user: { "adminx.yaml": ADMINX(port) },
      },
      register: (toolset, c) => {
        own = createAdmin(c, toolset, { port: () => port, open: async (u) => { opened.push(u); return true; } });
        registerCoreTools(toolset, c, own.links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
      },
    });
    s.core.approvalUi = own.approvalUi;
    const hits: string[] = [];
    server.removeAllListeners("request");
    server.on("request", (req, res) => { hits.push(`${req.method} ${req.url}`); own.handler(req, res); });
    return { s, own, opened, hits };
  }
  const envOf = (r: Awaited<ReturnType<Connected["call"]>>) => JSON.parse(text(r)) as Record<string, unknown>;

  it("approval.url is the bare page address: no token in the answer, the audit or the logs; the daemon opens its own link", async () => {
    const { s, opened } = await daemonLike();
    const res = text(await s.call("send", ORDER));
    const env = JSON.parse(res) as Record<string, unknown>;
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    const view = env.approval as { id: string; url: string };
    expect(view.url).toBe(`http://127.0.0.1:${port}/inbox#${view.id}`);
    expect(view.url).not.toContain("t=");
    expect(env.next_steps).toContain("If the To do page is not open, run `sonbal open` and approve there.");
    for (const said of [res, readAll(s.core.paths.audit), readAll(s.core.paths.logs), readAll(s.core.paths.state)]) {
      expect(said).not.toContain("sb_admin=");
      expect(said).not.toMatch(/[?&]t=/);
    }
    // the bare address is just the page: without a session it is a 401
    expect((await fetch(view.url, { redirect: "manual" })).status).toBe(401);
    // the link the daemon opened on this computer is a full session, and only it can approve
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toMatch(/\/\?t=/);
    const cookie = String((await fetch(opened[0]!, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
    expect((await postJson(`/api/approvals/${view.id}`, cookie, { decision: "approve" })).status).toBe(200);
    expect(net.broker).toEqual([{ method: "POST", path: "/v1/order" }]);
  });

  it("secret_request hands the client a keys-only link and opens a full one itself", async () => {
    const { s, opened } = await daemonLike();
    const id = (envOf(await s.call("send", ORDER)).approval as { id: string }).id;
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const asked = envOf(await s.call("secret_request", { connector: "broker" }));
    const given = (asked.data as { url: string; opened: boolean }).url;
    expect((asked.data as { opened: boolean }).opened).toBe(true);
    expect(opened).toHaveLength(2);
    expect(opened[1]).not.toBe(given);                          // two different tokens
    const keys = String((await fetch(given, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
    const refused = await postJson(`/api/approvals/${id}`, keys, { decision: "approve" });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error).toContain("sonbal open");
    const full = String((await fetch(opened[1]!, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
    expect((await postJson(`/api/approvals/${id}`, full, { decision: "reject" })).status).toBe(200);
    expect(net.broker).toEqual([]);
  });

  it("with the admin origins set (as the daemon does), no connector request reaches the admin page at all", async () => {
    const { s, own, hits } = await daemonLike();
    const id = (envOf(await s.call("send", ORDER)).approval as { id: string }).id;
    // without the hook the page itself refuses: a connector GET of the page path is a 401
    const before = envOf(await s.call("get", { connector: "adminx", path: "/inbox" }));
    expect(before).toMatchObject({ ok: false, http_status: 401 });
    expect(hits).toContain("GET /inbox");

    s.core.selfOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    blockAdminRequests(s.core);
    hits.length = 0;
    const token = own.links.adminUrl().split("?")[1]!;           // even a live sign-in link cannot be used up by a connector
    const attempts = [
      () => s.call("get", { connector: "adminx", path: "/inbox" }),
      () => s.call("get", { connector: "adminx", path: `/?${token}` }),
      () => s.call("send", { connector: "adminx", method: "POST", path: `/api/approvals/${id}`, body: { decision: "approve" }, headers: { origin: `http://127.0.0.1:${port}` } }),
      () => s.call("use", { tool: "send", args: { connector: "adminx", method: "POST", path: "/api/settings/trades", body: DEFAULT_TRADE_SETTINGS } }),
    ];
    for (const go of attempts) {
      const env = envOf(await go());
      expect(env).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
      expect(String(env.error)).toContain("admin page");
    }
    const viaCtx = await s.core.pipeline.context("adminx", undefined, SEND).fetch({ method: "GET", path: "/inbox" });
    expect(viaCtx).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(hits).toEqual([]);
    // the sign-in link was not used up
    expect((await fetch(`http://127.0.0.1:${port}/?${token}`, { redirect: "manual" })).status).toBe(302);
    hits.length = 0;
    // a connector whose prepare picks the admin origin at run time is refused right before the send too
    const sneaky = await testCore({ clock, fetch: net.fetch, builtin: { "sneak.yaml": "sonbal: 1\nid: sneak\nkind: http\ntitle: Sneak\nhosts: { default: https://a.test, b: \"http://localhost:" + port + "\" }\n" },
      builtinModules: { sneak: { prepare: async (req) => ({ method: req.method, host: "b", path: "/inbox", query: [], headers: {}, shown: {}, meta: {} }) } } });
    try {
      sneaky.selfOrigins = s.core.selfOrigins;
      blockAdminRequests(sneaky);
      expect(await sneaky.pipeline.call({ connector: "sneak", method: "GET", path: "/x" }, { ...SEND, mode: "get" }))
        .toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
      expect(hits).toEqual([]);
    } finally {
      await sneaky.close();
    }
    expect(s.core.approvals.get(id)!.status).toBe("pending");
  });

  it("no MCP tool can approve or change trade settings", async () => {
    const { s } = await daemonLike();

    // the tool list has nothing that decides or changes trade settings
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((n) => /approv|decide|reject|trade_setting|settings/i.test(n) && n !== "approval_result")).toEqual([]);

    const order = JSON.parse(text(await s.call("send", ORDER))) as Record<string, unknown>;
    expect(order).toMatchObject({ ok: false, cause: "needs_approval" });
    const id = (order.approval as { id: string }).id;

    // the one approval tool only reads: extra decision arguments change nothing
    expect((await s.client.listTools()).tools.find((t) => t.name === "approval_result")?.annotations?.readOnlyHint).toBe(true);
    const plain = JSON.parse(text(await s.call("approval_result", { id }))) as { ok: boolean; data?: { status?: string } };
    expect(plain).toMatchObject({ ok: true, data: { status: "pending" } });
    for (const args of [{ id, decision: "approve" }, { id, decision: "approve", by: "admin" }]) {
      expect(JSON.parse(text(await s.call("approval_result", args))), JSON.stringify(args)).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(s.core.approvals.get(id)!.status).toBe("pending");

    // use and batch find no such tool
    for (const tool of ["approve", "approval_decide", "admin_approvals", "admin_trade_settings", "trade_settings_set"]) {
      const viaUse = JSON.parse(text(await s.call("use", { tool, args: { id, decision: "approve" } }))) as Record<string, unknown>;
      expect(viaUse, tool).toMatchObject({ ok: false, cause: "bad_request" });
    }
    const viaBatch = JSON.parse(text(await s.call("batch", { calls: [{ tool: "approve", args: { id } }] }))) as Record<string, unknown>;
    expect(JSON.stringify(viaBatch)).not.toMatch(/"status":"executed"/);

    // a connector aimed at the admin port (a private address is allowed by default) reaches the admin server, which
    // refuses it: it has no session cookie (a guessed one is refused too), whatever Origin it claims
    const origin = `http://127.0.0.1:${port}`;
    const tries = [
      { path: `/api/approvals/${id}`, body: { decision: "approve" } },
      { path: "/api/settings/trades", body: { ...DEFAULT_TRADE_SETTINGS, approval: "auto", order_limits: { USDT: 1_000_000 } } },
    ];
    for (const t of tries) {
      for (const headers of [{}, { origin }, { origin, cookie: "sb_admin=guessed" }]) {
        const viaSend = JSON.parse(text(await s.call("send", { connector: "adminx", method: "POST", path: t.path, body: t.body, headers }))) as Record<string, unknown>;
        expect(viaSend, `${t.path} ${JSON.stringify(headers)}`).toMatchObject({ ok: false, cause: "upstream_error" });
        expect([401, 403], `${t.path} ${JSON.stringify(headers)}`).toContain(viaSend.http_status);
        const viaUse = JSON.parse(text(await s.call("use", { tool: "send", args:{ connector: "adminx", method: "POST", path: t.path, body: t.body, headers } }))) as Record<string, unknown>;
        expect([401, 403]).toContain(viaUse.http_status);
      }
    }
    // with the right Origin it gets as far as the cookie check: 401
    const forged = JSON.parse(text(await s.call("send", { connector: "adminx", method: "POST", path: `/api/approvals/${id}`, body: { decision: "approve" }, headers: { origin } }))) as Record<string, unknown>;
    expect(forged.http_status).toBe(401);
    // and ctx.fetch from connector code is the same path
    const viaCtx = await s.core.pipeline.context("adminx", undefined, SEND).fetch({ method: "POST", path: `/api/approvals/${id}`, headers: { origin, "content-type": "application/json" }, body: '{"decision":"approve"}' });
    expect(viaCtx).toMatchObject({ ok: false, http_status: 401 });

    expect(s.core.approvals.get(id)!.status).toBe("pending");
    expect(s.core.tradeSettings.get()).toEqual(DEFAULT_TRADE_SETTINGS);
    expect(net.broker).toEqual([]);
  });
});
