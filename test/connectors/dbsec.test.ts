import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { resetBrokerTokens } from "../../src/connectors/broker/token.js";
import { render } from "../../src/core/envelope.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const KEY = "fakeDbAppKey0123456789";
const SECRET = "fakeDbAppSecret0123456789";
const DB_TOKEN = "db-token-abcdefghijklmnop";
const SECRETS = { "dbsec.default.app_key": KEY, "dbsec.default.app_secret": SECRET };
const PRICE = "/api/v1/quote/kr-stock/inquiry/price";

const ok = (r: Recorded) => {
  if (r.url.pathname === "/oauth2/token") return { status: 200, json: { access_token: DB_TOKEN, token_type: "Bearer", expires_in: 86400 } };
  if (r.url.pathname === "/oauth2/revoke") return { status: 200, json: {} };
  return { status: 200, json: { rsp_cd: "00000", rsp_msg: "ok", Out: { Prpr: "70000" } } };
};
const db = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: SECRETS, respond: ok, ...o });
type Core = Awaited<ReturnType<typeof testCore>>;
const tool = (core: Core, name: string, args: Record<string, unknown>, account?: string) =>
  core.registry.get("dbsec")!.module.tools![name]!.handler(args, core.pipeline.context("dbsec", account, { tool: `dbsec_${name}`, session: TEST_SESSION, mode: name === "order" || name === "cancel" ? "send" : "get" }));
const tokens = (core: Awaited<ReturnType<typeof db>>) => core.requests.filter((r) => r.url.pathname === "/oauth2/token");

describe("built-in connector dbsec", () => {
  beforeEach(() => resetBrokerTokens());

  it("issues one form-encoded token for concurrent calls, wraps params in In, and POSTs a read", async () => {
    const core = await db();
    const envs = await Promise.all([1, 2, 3].map((n) => core.pipeline.call({ connector: "dbsec", method: "GET", path: PRICE, params: { InputCondMrktDivCode: "J", InputIscd1: "00593" + n } }, GET)));
    for (const env of envs) expect(env, JSON.stringify({ e: env.error, c: env.cause, n: env.next_steps })).toMatchObject({ ok: true, effect: "read" });
    expect(tokens(core)).toHaveLength(1);
    const t = tokens(core)[0]!;
    expect(t.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(t.body))).toMatchObject({ grant_type: "client_credentials", appkey: KEY, appsecretkey: SECRET, scope: "oob" });
    const last = core.requests.at(-1)!;
    expect(last.method).toBe("POST");
    expect(last.url.host).toBe("openapi.dbsec.co.kr:8443");
    expect(last.headers.authorization).toBe(`Bearer ${DB_TOKEN}`);
    expect(JSON.parse(last.body!)).toEqual({ In: { InputCondMrktDivCode: "J", InputIscd1: expect.stringMatching(/^00593\d$/) } });
    expect(render(envs[0]!, {}, core.redactor)).not.toContain(DB_TOKEN);
  });

  it("classifies every order, revision and cancel path as a trade, and quotes and inquiries as reads", async () => {
    const core = await db();
    const paths = readFileSync(new URL("./fixtures/dbsec-paths.txt", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean);
    const origin = "https://openapi.dbsec.co.kr:8443";
    for (const path of paths) {
      const effect = core.effects.classify({ origin, method: "POST", path, connector: "dbsec" }).effect;
      const read = path.startsWith("/api/v1/quote/") || /^\/api\/v1\/trading\/[^/]+\/inquiry\//.test(path);
      expect([path, effect]).toEqual([path, read ? "read" : "trade"]);
    }
  });

  it("a get on an order path is refused before anything is sent past the token", async () => {
    const core = await db();
    const env = await core.pipeline.call({ connector: "dbsec", method: "GET", path: "/api/v1/trading/kr-stock/order", params: { IsuNo: "005930" } }, GET);
    expect(env.ok).toBe(false);
    expect(core.requests.filter((r) => r.url.pathname.includes("/order"))).toHaveLength(0);
  });

  it("refuses the token and WebSocket session paths", async () => {
    const core = await db();
    for (const path of ["/oauth2/token", "/OAUTH2/revoke", "/api/v1/x/../../oauth2/token", "/api/v1/websocket/disconnectSession"]) {
      const env = await core.pipeline.call({ connector: "dbsec", method: "POST", path }, SEND);
      expect([path, env.cause]).toEqual([path, "bad_request"]);
    }
    expect(core.requests).toHaveLength(0);
  });

  it("an order waits for approval as a trade, also on a paper profile, and is described for the approver", async () => {
    const core = await db({ secrets: { ...SECRETS, "dbsec.paper.app_key": "fakeDbPaperKey012345", "dbsec.paper.app_secret": "fakeDbPaperSecret0123" } });
    for (const account of [undefined, "paper"]) {
      const env = await tool(core, "order", { side: "buy", symbol: "005930", quantity: 2, order_type: "limit", price: 70000 }, account);
      expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
    }
    expect(core.requests.filter((r) => r.url.pathname === "/api/v1/trading/kr-stock/order")).toHaveLength(0);
    const pending = core.approvals.pending();
    expect(pending[0]!.description.summary).toMatch(/Buy 2 shares of 005930 at 70000 KRW/);
    expect(pending[0]!.description.amount).toEqual({ value: 140000, currency: "KRW" });
  });

  it("a paper profile never borrows the default (real) keys", async () => {
    const core = await db();
    const env = await core.pipeline.call({ connector: "dbsec", method: "GET", path: PRICE, account: "paper", params: { InputCondMrktDivCode: "J", InputIscd1: "005930" } }, GET);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
    expect(core.requests).toHaveLength(0);
  });

  it("on a token error it drops and revokes the token it sent, then issues a new one", async () => {
    let first = true;
    const core = await db({
      respond: (r) => {
        if (r.url.pathname === PRICE && first) { first = false; return { status: 200, json: { rsp_cd: "IGW00121", rsp_msg: "invalid token" } }; }
        return ok(r);
      },
    });
    const env = await core.pipeline.call({ connector: "dbsec", method: "GET", path: PRICE, params: { InputCondMrktDivCode: "J", InputIscd1: "005930" } }, GET);
    expect(env.ok).toBe(true);
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/oauth2/token", PRICE, "/oauth2/revoke", "/oauth2/token", PRICE]);
  });

  it("maps rate limit and key errors", async () => {
    const reply = (code: string) => (r: Recorded) => (r.url.pathname === PRICE ? { status: 200, json: { rsp_cd: code, rsp_msg: "x" } } : ok(r));
    const limited = await db({ respond: reply("IGW00201") });
    expect(await limited.pipeline.call({ connector: "dbsec", method: "GET", path: PRICE, params: { a: "1" } }, GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    resetBrokerTokens();
    const keys = await db({ respond: reply("IGW00103") });
    expect(await keys.pipeline.call({ connector: "dbsec", method: "GET", path: PRICE, params: { a: "2" } }, GET)).toMatchObject({ ok: false, cause: "not_configured" });
  });
});
