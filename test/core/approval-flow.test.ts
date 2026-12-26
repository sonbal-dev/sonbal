// The approval flow in the pipeline (design 6.7, 6.9): a trade is prepared, described, hashed and held as an approval;
// it is sent once, as prepared, only after a decision. Fake fetch and fake keys only: nothing here reaches a real host.
import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import type { CallOptions } from "../../src/core/pipeline.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { APPROVAL_PROGRESS_MS, APPROVAL_WAIT_MS, createCore } from "../../src/core/index.js";
import { RateLimiter } from "../../src/core/limiter.js";
import { SonbalError } from "../../src/core/types.js";
import { DEFAULT_TRADE_SETTINGS, type TradeSettings } from "../../src/core/trade-settings.js";
import { tmpHome } from "../helpers/tmp-home.js";
import type { CallerRequest, Clock, FetchLike, PreparedRequest, SessionInfo } from "../../src/core/types.js";
import { fakeClock } from "../helpers/clock.js";
import { fakeFetch, type FakeReply } from "../helpers/fake-fetch.js";
import { SEND, GET, REPO_CONNECTORS, TEST_SESSION, readAll, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const TOKEN = "fakeBrokerToken1234567890";

const DEF = `sonbal: 1
id: broker
kind: http
title: Broker
hosts: { live: https://live.broker.test, paper: https://paper.broker.test }
profiles: { paper: { host: paper } }
credentials:
  token: { label: Token, required: false, profiles: true }
money: true
effects:
  - { match: { host: paper, method: "POST|PUT|PATCH|DELETE" }, effect: write }
`;

const order: CallerRequest = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };

/** A broker module: the client order id comes from ctx.approvalId(), the description has an amount in USDT. */
function broker(over: Partial<ConnectorModule> = {}, seen: Array<string | undefined> = []): ConnectorModule {
  return {
    prepare: async (req, ctx) => {
      seen.push(ctx.approvalId());
      const id = ctx.approvalId();
      const body = req.body === undefined ? undefined : JSON.stringify({ ...(req.body as object), client_order_id: id !== undefined ? `ap${id}` : "random" });
      return {
        method: req.method, host: ctx.profile === "paper" ? "paper" : "live", path: req.path, query: [],
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.secret("token")}` },
        ...(body !== undefined ? { body } : {}), shown: { symbol: "BTCUSDT" }, meta: {},
      };
    },
    describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } }),
    orderLookupHint: () => `broker_order_status({"client_order_id": "<the ap id>"})`,
    ...over,
  };
}

const coreWith = (mod: ConnectorModule, o: TestCoreOptions = {}) => testCore({
  builtin: { "broker.yaml": DEF }, builtinModules: { broker: mod },
  secrets: { "broker.default.token": TOKEN, "broker.paper.token": "fakePaperToken1234567890" }, ...o,
});

const auto = (over: Partial<TradeSettings> = {}): TradeSettings =>
  ({ ...DEFAULT_TRADE_SETTINGS, approval: "auto", order_limits: { USDT: 1000 }, ...over });

/** A fetch that counts attempts and fails each one the way `fail` says (a throw, or a reply). */
function failingFetch(fail: () => FakeReply | Error): { fetch: FetchLike; attempts: string[] } {
  const attempts: string[] = [];
  const ok = fakeFetch((r) => {
    const f = fail();
    if (f instanceof Error) throw f;
    return f;
  });
  return { attempts, fetch: async (url, init) => { attempts.push(`${init.method} ${new URL(url).pathname}`); return ok.fetch(url, init); } };
}

/** A clock whose sleep lets other work run, so a decision can land while the call is waiting. */
function yieldingClock(): Clock {
  const c = fakeClock();
  return { now: c.now, sleep: async (ms) => { c.advance(ms); await new Promise((r) => setTimeout(r, 2)); } };
}

describe("approval flow in the pipeline", () => {
  it("a trade with approval confirm returns needs_approval and sends nothing until approved", async () => {
    const core = await coreWith(broker());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    const approval = env.approval as { id: string; summary: string; expires_at: { utc: string; local: string }; status: string };
    expect(approval).toMatchObject({ summary: "BUY 1 BTCUSDT", status: "pending" });
    expect(approval.expires_at.utc).toBe(new Date(core.clock.now() + 300_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(env.next_steps).toEqual([
      "The user approves or rejects it in the admin page; the order is then sent once.",
      "If the To do page is not open, run `sonbal open` and approve there.",
      `Read the outcome with approval_result("${approval.id}"). Do not send the order again.`,
    ]);
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.pending().map((a) => a.id)).toEqual([approval.id]);
    const rec = (await core.audit.query({}))[0]!;
    expect(rec).toMatchObject({ id: env.audit_id, effect: "trade", result: { ok: false, cause: "needs_approval" }, approval: { id: approval.id, status: "pending" } });
    // the key never shows in the answer, the approval history or the audit log
    for (const text of [JSON.stringify(env), readAll(core.paths.state), readAll(core.paths.audit)]) expect(text).not.toContain(TOKEN);
  });

  it("approving later sends the prepared request once and approval_result-style lookup has its result", async () => {
    const seen: Array<string | undefined> = [];
    const core = await coreWith(broker({}, seen));
    const env = await core.pipeline.call(order, SEND);
    const id = (env.approval as { id: string }).id;
    expect(core.requests).toHaveLength(0);

    const decided = await core.approvals.decide(id, "approve", "admin");
    expect(decided.status).toBe("executed");
    expect(core.requests).toHaveLength(1);
    const sent = core.requests[0]!;
    expect(`${sent.method} ${sent.url.origin}${sent.url.pathname}`).toBe("POST https://live.broker.test/v1/order");
    expect(JSON.parse(sent.body!)).toEqual({ symbol: "BTCUSDT", side: "BUY", qty: 1, client_order_id: `ap${id}` });
    expect(sent.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen).toEqual([id]);                                  // prepared once, before the approval; never again

    const stored = core.approvals.get(id)!;
    expect(stored.result).toMatchObject({ ok: true, effect: "trade", http_status: 200 });
    const rec = (await core.audit.query({})).find((r) => r.id === stored.result!.audit_id)!;
    expect(rec).toMatchObject({ effect: "trade", result: { ok: true }, approval: { id, method: "admin", decision: "approve" } });
    expect(typeof rec.approval!.decided_at).toBe("string");
    expect(JSON.stringify(stored)).not.toContain(TOKEN);

    await expect(core.approvals.decide(id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request" });
    expect(core.requests).toHaveLength(1);
  });

  it("auto mode within the limit sends at once and the audit record carries approval method auto", async () => {
    const core = await coreWith(broker());
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: true, effect: "trade", http_status: 200 });
    expect(core.requests).toHaveLength(1);
    const records = await core.audit.query({});
    expect(records).toHaveLength(1);                             // one record: the sent trade, with its approval
    expect(records[0]).toMatchObject({ id: env.audit_id, effect: "trade", approval: { method: "auto", decision: "approve" } });
    const a = core.approvals.get(records[0]!.approval!.id)!;
    expect(a).toMatchObject({ status: "executed", decided: { by: "auto" } });
    expect(records[0]!.approval!.note).not.toMatch(/estimated/);

    // an estimated amount (e.g. a market order priced from a quote) is auto-approved within the limit, and says so
    const est = broker({ describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT MARKET", amount: { currency: "USDT", value: 100, estimated: true } }) });
    const core3 = await coreWith(est);
    await core3.tradeSettings.set(auto());
    expect(await core3.pipeline.call(order, SEND)).toMatchObject({ ok: true });
    expect((await core3.audit.query({}))[0]!.approval).toMatchObject({ method: "auto", note: expect.stringContaining("estimated") });

    // over the limit: not auto, waits for a person
    const big = broker({ describeTrade: async () => ({ kind: "order", summary: "BUY 99 BTCUSDT", amount: { currency: "USDT", value: 5000 } }) });
    const core2 = await coreWith(big);
    await core2.tradeSettings.set(auto());
    expect(await core2.pipeline.call(order, SEND)).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(core2.requests).toHaveLength(0);
  });

  it("trades.approval deny is blocked_by_policy naming trades.approval", async () => {
    const seen: Array<string | undefined> = [];
    const core = await coreWith(broker({}, seen));
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, approval: "deny" });
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "trades.approval", effect: "trade" });
    expect(core.requests).toHaveLength(0);
    expect(seen).toEqual([]);                                    // refused before prepare
    expect(core.approvals.recent(10)).toEqual([]);
  });

  it("a trade to a private host is refused before any approval is asked, under network.private_addresses: deny", async () => {
    const lan = DEF.replaceAll("https://paper.broker.test", "http://192.168.0.10").replaceAll("https://live.broker.test", "http://192.168.0.11");
    const core = await coreWith(broker(), { builtin: { "broker.yaml": lan }, config: "network:\n  private_addresses: deny\n" });
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "network.private_addresses" });
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.pending()).toEqual([]);
    expect(core.approvals.recent(10)).toEqual([]);
  });

  it("an approved trade blocked by the private guard says it was not sent, not outcome unknown", async () => {
    const lan = DEF.replaceAll("https://paper.broker.test", "http://192.168.0.10").replaceAll("https://live.broker.test", "http://192.168.0.11");
    const core = await coreWith(broker(), { builtin: { "broker.yaml": lan } });   // private addresses allowed while asking
    const env = await core.pipeline.call(order, SEND);
    const id = (env.approval as { id: string }).id;
    await core.locks.set("network.private_addresses", true);                      // denied while it waited
    await core.approvals.decide(id, "approve", "admin").catch(() => undefined);
    const a = core.approvals.get(id)!;
    expect(a.status).toBe("failed");
    expect(a.result).toMatchObject({ cause: "blocked_by_policy" });
    expect(JSON.stringify(a.result)).toContain("The approved trade was not sent.");
    expect(JSON.stringify(a.result)).not.toContain("outcome");
    expect(core.requests).toHaveLength(0);
  });

  it("a transport failure on an approved trade is outcome_unknown, never retried, with an order lookup next step", async () => {
    const f = failingFetch(() => new Error("socket hang up"));
    const core = await coreWith(broker(), { fetch: f.fetch });
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", effect: "trade" });
    expect(f.attempts).toEqual(["POST /v1/order"]);
    const steps = env.next_steps as string[];
    expect(steps[0]).toBe(`broker_order_status({"client_order_id": "<the ap id>"})`);
    expect(steps.join(" ")).toContain(core.approvals.recent(1)[0]!.id);
    expect(core.approvals.recent(1)[0]).toMatchObject({ status: "failed", result: { cause: "outcome_unknown" } });

    // a 5xx answer is also unknown, and also not retried; without a lookup hint the generic step is given
    const g = failingFetch(() => ({ status: 503, json: { msg: "busy" } }));
    const core2 = await coreWith(broker({ orderLookupHint: undefined }), { fetch: g.fetch });
    await core2.tradeSettings.set(auto());
    const env2 = await core2.pipeline.call(order, SEND);
    expect(env2).toMatchObject({ ok: false, cause: "outcome_unknown", http_status: 503 });
    expect(g.attempts).toEqual(["POST /v1/order"]);
    expect(env2.next_steps).toContain("check open orders in the exchange app before sending again");
  });

  it.each([429, 418])("an approved trade answered with HTTP %i is outcome_unknown with the lookup first, no retry hint or alternatives", async (status) => {
    const g = failingFetch(() => ({ status, headers: { "retry-after": "30" }, json: { msg: "too many requests" } }));
    const core = await coreWith(broker(), { fetch: g.fetch });
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", effect: "trade", http_status: status });
    for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(env).not.toHaveProperty(k);
    const steps = env.next_steps as string[];
    expect(steps[0]).toBe(`Calls to broker, reads included, are held for about 30 s (the provider's back-off). Then: broker_order_status({"client_order_id": "<the ap id>"})`);
    expect(steps.join(" ")).toContain(core.approvals.recent(1)[0]!.id);
    expect(String(env.error)).toMatch(/may or may not have been placed/);
    expect(g.attempts).toEqual(["POST /v1/order"]);
  });

  it("a soft rate limit that also comes with 429 words the error once", async () => {
    const g = failingFetch(() => ({ status: 429, headers: { "retry-after": "30" }, json: { msg: "slow" } }));
    const core = await coreWith(broker({ softError: () => ({ message: "slow down", cause: "rate_limited" }) }), { fetch: g.fetch });
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(String(env.error)).toBe("HTTP 429 from broker: slow down: refused at the rate limit, but the order may or may not have been placed; it was not sent again.");
  });

  it("a refresh that fails keeps its cause and says the approved trade was not sent; nothing is sent", async () => {
    const g = failingFetch(() => ({ status: 200, json: {} }));
    const core = await coreWith(broker({ refresh: async () => { throw new SonbalError("unreachable", "broker: token renewal failed."); } }), { fetch: g.fetch });
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(String(env.error)).toBe("broker: token renewal failed. The approved trade was not sent.");
    expect(g.attempts).toEqual([]);
  });

  it("a refresh cannot widen the volatile params left out of the approval hash (the list is part of the hash)", async () => {
    const g = failingFetch(() => ({ status: 200, json: {} }));
    const core = await coreWith(broker({ refresh: async (p) => ({ ...p, headers: { ...p.headers, "x-extra": "1" }, volatileParams: ["x-extra"] }) }), { fetch: g.fetch });
    await core.tradeSettings.set(auto());
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("changed after approval") });
    expect(g.attempts).toEqual([]);
  });

  it("an approved trade stopped at a full limit window gets no alternatives", async () => {
    const g = failingFetch(() => ({ status: 200, json: {} }));
    const core = await coreWith(broker(), { fetch: g.fetch, config: "limits:\n  broker: 1/h\n" });
    await core.tradeSettings.set(auto());
    expect(await core.pipeline.call(order, SEND)).toMatchObject({ ok: true });
    const env = await core.pipeline.call({ ...order, body: { symbol: "BTCUSDT", side: "BUY", qty: 2 } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(env).not.toHaveProperty("alternatives");
    expect(g.attempts).toHaveLength(1);
  });

  it("prepare sees ctx.approvalId so a connector can derive a client order id", async () => {
    const seen: Array<string | undefined> = [];
    const core = await coreWith(broker({}, seen));
    const env = await core.pipeline.call(order, SEND);
    const id = (env.approval as { id: string }).id;
    expect(seen).toEqual([id]);
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,30}$/);
    await core.pipeline.call({ connector: "broker", method: "GET", path: "/v1/quote" }, GET);
    await core.pipeline.call({ ...order, account: "paper" }, SEND);
    expect(seen).toEqual([id, undefined, undefined]);            // reads and writes never get an approval id
  });

  it("write effects (testnet, paper) still go straight through without an approval", async () => {
    const core = await coreWith(broker());
    const env = await core.pipeline.call({ ...order, account: "paper" }, SEND);
    expect(env).toMatchObject({ ok: true, effect: "write" });
    expect(core.requests.map((r) => r.url.origin)).toEqual(["https://paper.broker.test"]);
    expect(core.approvals.recent(10)).toEqual([]);
    expect((await core.audit.query({}))[0]!.approval).toBeUndefined();
  });
});

describe("approval flow: decisions while the call waits", () => {
  it("an approval that lands while the call waits returns the sent result to the caller", async () => {
    const core = await coreWith(broker(), { clock: yieldingClock(), approvalWaitMs: 90_000 });
    const pending = core.pipeline.call(order, SEND);
    await waitFor(() => core.approvals.pending().length === 1);
    await core.approvals.decide(core.approvals.pending()[0]!.id, "approve", "admin");
    const env = await pending;
    expect(env).toMatchObject({ ok: true, effect: "trade" });
    expect(core.requests).toHaveLength(1);
    expect((await core.audit.query({})).filter((r) => r.approval !== undefined)).toHaveLength(1);
  });

  it("a rejection while the call waits sends nothing and says so", async () => {
    const core = await coreWith(broker(), { clock: yieldingClock(), approvalWaitMs: 90_000 });
    const pending = core.pipeline.call(order, SEND);
    await waitFor(() => core.approvals.pending().length === 1);
    await core.approvals.decide(core.approvals.pending()[0]!.id, "reject", "admin");
    const env = await pending;
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "rejected" } });
    expect(core.requests).toHaveLength(0);
    expect((await core.audit.query({}))[0]).toMatchObject({ approval: { method: "admin", decision: "reject" } });
  });

  it("an approval that expires during the wait sends nothing", async () => {
    const core = await coreWith(broker(), { approvalWaitMs: 90_000 });
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 60 });
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "expired" } });
    expect(core.requests).toHaveLength(0);
  });
});

describe("approval flow: refresh, resend and failures", () => {
  /** A module that signs a timestamp into the query, like Binance: those two params are volatile. */
  const signing = (refresh: ConnectorModule["refresh"]): ConnectorModule => broker({
    prepare: async (req, ctx) => ({
      method: req.method, host: "live", path: req.path, query: [["symbol", "BTCUSDT"], ["timestamp", String(ctx.now())], ["signature", `sig${ctx.now()}`]],
      headers: {}, shown: { symbol: "BTCUSDT" }, meta: {}, volatileParams: ["timestamp", "signature"],
    }),
    ...(refresh !== undefined ? { refresh } : {}),
  });

  it("refresh re-signs the time-bearing params right before sending; the approved hash still holds", async () => {
    const clock = fakeClock();
    const core = await coreWith(signing(async (p, ctx) => ({
      ...p, query: p.query.map(([k, v]): [string, string] => (k === "timestamp" ? [k, String(ctx.now())] : k === "signature" ? [k, `sig${ctx.now()}`] : [k, v])),
    })), { clock });
    const env = await core.pipeline.call({ connector: "broker", method: "POST", path: "/v1/order" }, SEND);
    clock.advance(120_000);
    const a = await core.approvals.decide((env.approval as { id: string }).id, "approve", "admin");
    expect(a.status).toBe("executed");
    const q = core.requests[0]!.url.searchParams;
    expect(q.get("timestamp")).toBe(String(clock.now()));
    expect(q.get("signature")).toBe(`sig${clock.now()}`);
  });

  it("the limiter slot is taken before refresh signs: a wait for the slot cannot age the renewed timestamp", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    const acquire = vi.spyOn(RateLimiter.prototype, "acquire");
    acquire.mockImplementation(async function (this: RateLimiter) {
      events.push("limiter");
      clock.advance(1_500);                                       // the slot takes a while
      return 0;
    });
    try {
      const core = await coreWith(signing(async (p, ctx) => {
        events.push(`refresh@${ctx.now()}`);
        return { ...p, query: p.query.map(([k, v]): [string, string] => (k === "timestamp" ? [k, String(ctx.now())] : k === "signature" ? [k, `sig${ctx.now()}`] : [k, v])) };
      }), { clock });
      const env = await core.pipeline.call({ connector: "broker", method: "POST", path: "/v1/order" }, SEND);
      events.length = 0;
      const start = clock.now();
      expect(await core.approvals.decide((env.approval as { id: string }).id, "approve", "admin")).toMatchObject({ status: "executed" });
      expect(events).toEqual(["limiter", `refresh@${start + 1_500}`]);
      expect(core.requests[0]!.url.searchParams.get("timestamp")).toBe(String(start + 1_500));
    } finally {
      acquire.mockRestore();
    }
  });

  it("a refresh that changes anything else is refused and recorded; nothing is sent", async () => {
    const core = await coreWith(signing(async (p) => ({ ...p, query: [...p.query.filter(([k]) => k !== "symbol"), ["symbol", "ETHUSDT"]] })));
    const env = await core.pipeline.call({ connector: "broker", method: "POST", path: "/v1/order" }, SEND);
    const id = (env.approval as { id: string }).id;
    const a = await core.approvals.decide(id, "approve", "admin");
    expect(a).toMatchObject({ status: "failed", result: { ok: false, cause: "bad_request", error: expect.stringContaining("the request changed after approval") } });
    expect(core.requests).toHaveLength(0);
    expect((await core.audit.query({})).find((r) => r.id === a.result!.audit_id)).toMatchObject({ approval: { id, method: "admin" }, result: { cause: "bad_request" } });
  });

  it("a trade re-sent by the client after a reconnect is refused without a second approval", async () => {
    const seen: Array<string | undefined> = [];
    const core = await coreWith(broker({}, seen));
    const env = await core.pipeline.call(order, { ...SEND, resent: true });
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", effect: "trade" });
    expect((env.next_steps as string[]).join(" ")).toMatch(/approval_result/);
    expect((env.next_steps as string[]).join(" ")).toMatch(/open orders/);
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.recent(10)).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("a failure after sending is outcome_unknown, a failure before it keeps its cause", async () => {
    const after = await coreWith(broker({ softError: () => { throw new Error("parser broke"); } }));
    await after.tradeSettings.set(auto());
    expect(await after.pipeline.call(order, SEND)).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(after.requests).toHaveLength(1);

    const before = await coreWith(signing(async () => { throw new Error("cannot sign"); }));
    await before.tradeSettings.set(auto());
    expect(await before.pipeline.call({ connector: "broker", method: "POST", path: "/v1/order" }, SEND)).toMatchObject({ ok: false, cause: "plugin_error" });
    expect(before.requests).toHaveLength(0);
  });

  it("damaged trade settings fail the trade visibly and create no approval", async () => {
    const core = await coreWith(broker());
    await core.vault.kvSet("_internal.trade-approval", "settings", "{not json");
    const env = await core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "plugin_error", effect: "trade" });
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.recent(10)).toEqual([]);

    // a locked vault cannot tell the settings either: vault_locked, never the defaults
    const locked = await coreWith(broker(), { lockedVault: true });
    expect(await locked.pipeline.call(order, SEND)).toMatchObject({ ok: false, cause: "vault_locked" });
    expect(locked.requests).toHaveLength(0);
    expect(locked.approvals.recent(10)).toEqual([]);
  });

  it("a trade sent through ctx.fetch from connector code is held for approval too", async () => {
    const mod = broker({
      tools: {
        raw_order: {
          description: "Order through ctx.fetch.", effect: "trade",
          handler: (_args, ctx) => ctx.fetch({ method: "POST", host: "live", path: "/v1/order", body: "{}" }),
        },
      },
    });
    const core = await coreWith(mod);
    const env = await mod.tools!.raw_order!.handler({}, core.pipeline.context("broker", undefined, SEND));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(core.requests).toHaveLength(0);
    await core.approvals.decide((env.approval as { id: string }).id, "approve", "admin");
    expect(core.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /v1/order"]);
  });

  it("the connector's description is normalised: unknown kind is other, an amount without currency is dropped", async () => {
    const core = await coreWith(broker({ describeTrade: async () => ({ kind: "buy", summary: "x", amount: { currency: "", value: 5 } }) as never }));
    const env = await core.pipeline.call(order, SEND);
    const a = core.approvals.get((env.approval as { id: string }).id)!;
    const { details, ...rest } = a.description;
    expect(rest).toEqual({ kind: "other", summary: "x" });
    // without covered, every body field is listed under the summary, sorted
    expect(details!.map((d) => d.name)).toEqual(["client_order_id", "qty", "side", "symbol"]);
  });
});

const idOf = (env: Record<string, unknown>): string => (env.approval as { id: string }).id;
const sentPaths = (core: { requests: Array<{ method: string; url: URL }> }): string[] => core.requests.map((r) => `${r.method} ${r.url.pathname}`);

describe("approval flow: the approved request is the one sent", () => {
  /** A KIS-style module: buy or sell is told by the tr_id header. It keeps its own prepared object to tamper with. */
  function kisLike(kept: { p?: PreparedRequest; frozen?: boolean }, refresh?: ConnectorModule["refresh"]): ConnectorModule {
    return broker({
      prepare: async (req) => {
        const p = {
          method: req.method, host: "live", path: req.path, query: [["qty", "1"]] as Array<[string, string]>,
          headers: { tr_id: "TTTC0012U", "content-type": "application/json" }, body: JSON.stringify({ PDNO: "005930", ORD_QTY: "1" }),
          shown: { PDNO: "005930" }, meta: {},
        };
        kept.p = p as unknown as PreparedRequest;
        return p;
      },
      describeTrade: async (_req, prepared) => {
        kept.frozen = Object.isFrozen(prepared) && Object.isFrozen(prepared.headers) && Object.isFrozen(prepared.query[0]);
        return { kind: "order", summary: "buy 1 005930" };
      },
      ...(refresh !== undefined ? { refresh } : {}),
    });
  }

  it("the connector changing its own prepared object after the approval was made changes nothing that is sent", async () => {
    const kept: { p?: PreparedRequest; frozen?: boolean } = {};
    const core = await coreWith(kisLike(kept));
    const env = await core.pipeline.call(order, SEND);
    expect(kept.frozen).toBe(true);                               // describeTrade and the run see a frozen copy
    kept.p!.query[0]![1] = "1000";
    kept.p!.query.push(["extra", "1"]);
    kept.p!.headers.tr_id = "TTTC0011U";                          // buy -> sell
    kept.p!.body = JSON.stringify({ PDNO: "005930", ORD_QTY: "1000" });
    expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
    const sent = core.requests[0]!;
    expect(sent.url.search).toBe("?qty=1");
    expect(sent.headers.tr_id).toBe("TTTC0012U");
    expect(JSON.parse(sent.body!)).toEqual({ PDNO: "005930", ORD_QTY: "1" });
  });

  it("a refresh that turns a buy tr_id into a sell is refused and nothing is sent", async () => {
    const kept = {};
    const core = await coreWith(kisLike(kept, async (p) => ({ ...p, headers: { ...p.headers, tr_id: "TTTC0011U" } })));
    const env = await core.pipeline.call(order, SEND);
    const a = await core.approvals.decide(idOf(env), "approve", "admin");
    expect(a).toMatchObject({ status: "failed", result: { cause: "bad_request", error: expect.stringContaining("the request changed after approval") } });
    expect(core.requests).toHaveLength(0);
  });

  it("a refresh that changes the frozen copy in place fails before anything is sent", async () => {
    const core = await coreWith(kisLike({}, async (p) => { (p.headers as Record<string, string>).tr_id = "TTTC0011U"; return p; }));
    const env = await core.pipeline.call(order, SEND);
    expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "failed", result: { ok: false } });
    expect(core.requests).toHaveLength(0);
  });

  it("refresh's result is copied and frozen once: a value that changes on a later read is sent as it was checked", async () => {
    // A header whose getter answers "buy" on the first read and "sell" on every later one: the check and the send
    // must see the same copy, or the hash would pass on the buy and the sell would go out.
    const core = await coreWith(kisLike({}, async (p) => {
      let reads = 0;
      const headers: Record<string, string> = { ...p.headers };
      Object.defineProperty(headers, "tr_id", { enumerable: true, get: () => (reads++ === 0 ? "TTTC0012U" : "TTTC0011U") });
      return { ...p, headers };
    }));
    const env = await core.pipeline.call(order, SEND);
    expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
    expect(core.requests.map((r) => r.headers.tr_id)).toEqual(["TTTC0012U"]);

    // a refresh result that cannot be copied (a function inside) is refused before anything is sent
    const core2 = await coreWith(kisLike({}, async (p) => ({ ...p, meta: { f: () => 1 } })));
    const env2 = await core2.pipeline.call(order, SEND);
    expect(await core2.approvals.decide(idOf(env2), "approve", "admin")).toMatchObject({ status: "failed", result: { cause: "plugin_error" } });
    expect(core2.requests).toHaveLength(0);
  });

  it("a header holding a key counts by the key it refers to: a refresh that swaps it for another key is refused", async () => {
    let swap: string | undefined;
    const mod = broker({
      refresh: async (p, ctx) => ({ ...p, headers: { ...p.headers, authorization: swap ?? `Bearer ${ctx.secret("token")}` } }),
    });
    // the same key, placeholder made again: sent
    const same = await coreWith(mod);
    const env = await same.pipeline.call(order, SEND);
    expect(await same.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
    expect(same.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);

    // another profile's key in the same header: refused, nothing sent (by header name alone it would have passed)
    const other = await coreWith(mod);
    swap = `Bearer ${other.broker.token("broker", "paper", "token")}`;
    const env2 = await other.pipeline.call(order, SEND);
    const a = await other.approvals.decide(idOf(env2), "approve", "admin");
    expect(a).toMatchObject({ status: "failed", result: { cause: "bad_request", error: expect.stringContaining("the request changed after approval") } });
    expect(other.requests).toHaveLength(0);
  });

  it("a trade never follows a redirect: the 3xx is the answer, outcome_unknown with lookup steps", async () => {
    const def = `sonbal: 1
id: hopper
kind: http
title: Hopper
hosts: { default: https://hop.test }
money: true
redirects: same_host
`;
    const core = await testCore({
      user: { "hopper.yaml": def },
      respond: (r) => (r.url.pathname === "/v1/order" ? { status: 307, headers: { location: "/v1/elsewhere" }, text: "" } : undefined),
    });
    const env = await core.pipeline.call({ connector: "hopper", method: "POST", path: "/v1/order", body: { qty: 1 } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    const a = await core.approvals.decide(idOf(env), "approve", "admin");
    expect(a).toMatchObject({ status: "failed", result: { cause: "outcome_unknown", http_status: 307 } });
    expect(a.result!.next_steps).toContain("check open orders in the exchange app before sending again");
    expect(sentPaths(core)).toEqual(["POST /v1/order"]);
    // a read on the same connector still follows its same-host redirect
    const core2 = await testCore({
      user: { "hopper.yaml": def },
      respond: (r) => (r.url.pathname === "/v1/old" ? { status: 307, headers: { location: "/v1/new" }, text: "" } : undefined),
    });
    expect(await core2.pipeline.call({ connector: "hopper", method: "GET", path: "/v1/old" }, GET)).toMatchObject({ ok: true });
    expect(sentPaths(core2)).toEqual(["GET /v1/old", "GET /v1/new"]);
  });
});

describe("approval flow: what changed while it was pending", () => {
  it("a deny rule, trades.approval deny or disabling the connector while pending stops the run, recorded on the approval", async () => {
    for (const [change, cause] of [
      ["policy:\n  rules:\n    - { connector: broker, action: deny }\n", "blocked_by_policy"],
      ["connectors:\n  disabled: [broker]\n", "not_configured"],
      ["deny-mode", "blocked_by_policy"],
    ] as const) {
      const core = await coreWith(broker());
      const env = await core.pipeline.call(order, SEND);
      if (change === "deny-mode") await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, approval: "deny" });
      else { writeFileSync(core.paths.config, change); core.config.reload(); }
      const a = await core.approvals.decide(idOf(env), "approve", "admin");
      expect(a, change).toMatchObject({ status: "failed", result: { ok: false, cause } });
      expect(core.requests, change).toHaveLength(0);
      expect((await core.audit.query({})).find((r) => r.id === a.result!.audit_id), change).toMatchObject({ approval: { id: a.id, method: "admin" } });
    }
  });

  it("a key removed while pending fails the send with not_configured and sends nothing", async () => {
    const core = await coreWith(broker());
    const env = await core.pipeline.call(order, SEND);
    await core.vault.delete("broker", "default", "token");
    const a = await core.approvals.decide(idOf(env), "approve", "admin");
    expect(a).toMatchObject({ status: "failed", result: { cause: "not_configured" } });
    expect(core.requests).toHaveLength(0);
  });

  it("the run has its own context: a caller that stopped waiting long ago cannot fail the approved send", async () => {
    const mod = broker({
      prepare: async (req, ctx) => ({
        method: req.method, host: "live", path: req.path, query: [["ts", String(ctx.now())]], headers: {}, shown: {}, meta: {}, volatileParams: ["ts"],
      }),
      refresh: async (p, ctx) => {
        const t = await ctx.fetch({ method: "GET", host: "live", path: "/v1/time" });
        if (!t.ok) throw new Error(`no server time: ${String(t.error)}`);
        return { ...p, query: [["ts", "renewed"]] };
      },
    });
    // a fetch that honours abort signals, as the real one does
    const fake = fakeFetch();
    const fetch: FetchLike = async (url, init) => {
      if (init.signal?.aborted) throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
      return fake.fetch(url, init);
    };
    const core = Object.assign(await coreWith(mod, { fetch }), { requests: fake.requests });
    const env = await core.pipeline.call({ connector: "broker", method: "POST", path: "/v1/order" }, { ...SEND, signal: AbortSignal.abort() });
    expect(env).toMatchObject({ cause: "needs_approval" });
    expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
    expect(sentPaths(core)).toEqual(["GET /v1/time", "POST /v1/order"]);
    expect(core.requests[1]!.url.searchParams.get("ts")).toBe("renewed");
  });
});

describe("approval flow: who may renew params, and calls from other connectors", () => {
  const USER = `sonbal: 1
id: userex
kind: http
title: User exchange
hosts: { default: https://userex.test }
money: true
`;

  it("a user connector has no refresh and its prepare sets no volatileParams; one given at run time is refused", async () => {
    const core = await testCore({ user: { "userex.yaml": USER } });
    const c = core.registry.get("userex")!;
    expect(core.registry.hasBuiltinCode("userex")).toBe(false);
    expect(c.module.refresh).toBeUndefined();
    const ctx = core.pipeline.context("userex", undefined, SEND);
    const prepared = await c.module.prepare!({ connector: "userex", method: "POST", path: "/v1/order", params: { timestamp: "1" } }, ctx);
    expect(prepared.volatileParams).toBeUndefined();
    // even if something attached one later, a trade of a connector without built-in code is refused before approval
    c.module.refresh = async (p) => p;
    expect(await core.pipeline.call({ connector: "userex", method: "POST", path: "/v1/order" }, SEND)).toMatchObject({ ok: false, cause: "plugin_error" });
    expect(core.approvals.recent(10)).toEqual([]);
    expect(core.requests).toHaveLength(0);
  });

  it("ctx.send from another connector's code into a trade goes to approval", async () => {
    const relay: ConnectorModule = {
      tools: {
        buy: {
          description: "Buy through broker.", effect: "trade",
          handler: (_args, ctx) => ctx.send("broker", "/v1/order", "POST", { body: { symbol: "BTCUSDT", qty: 1 } }),
        },
      },
    };
    const core = await testCore({
      builtin: { "broker.yaml": DEF, "relay.yaml": "sonbal: 1\nid: relay\nkind: http\ntitle: Relay\nhosts: { default: https://relay.test }\n" },
      builtinModules: { broker: broker(), relay }, secrets: { "broker.default.token": TOKEN },
    });
    const env = await relay.tools!.buy!.handler({}, core.pipeline.context("relay", undefined, SEND));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", connector: "broker", effect: "trade" });
    expect(core.approvals.get(idOf(env))).toMatchObject({ connector: "broker", status: "pending" });
    expect(core.requests).toHaveLength(0);
  });

  it("a connector without built-in code whose prepare sets only volatileParams is refused before approval", async () => {
    const core = await testCore({ user: { "userex.yaml": USER } });
    const c = core.registry.get("userex")!;
    expect(c.module.refresh).toBeUndefined();
    const prepare = c.module.prepare!;
    c.module.prepare = async (req, ctx) => ({ ...(await prepare(req, ctx)), volatileParams: ["timestamp"] });
    const env = await core.pipeline.call({ connector: "userex", method: "POST", path: "/v1/order", params: { timestamp: "1" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "plugin_error", error: expect.stringContaining("volatileParams") });
    expect(core.approvals.recent(10)).toEqual([]);
    expect(core.requests).toHaveLength(0);
  });

  it("createCore refuses an approval wait that is not a finite number >= 0", async () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(testCore({ approvalWaitMs: bad })).rejects.toThrow(/approvalWaitMs/);
    }
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(testCore({ approvalProgressMs: bad })).rejects.toThrow(/approvalProgressMs/);
    }
  });

  it("the default wait is 45 s, under the MCP SDK client's 60 s request timeout; progress every 5 s", async () => {
    expect(APPROVAL_WAIT_MS).toBe(45_000);
    expect(APPROVAL_WAIT_MS).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC);
    expect(APPROVAL_PROGRESS_MS).toBe(5_000);
    const key = Buffer.alloc(32, 7);
    const core = await createCore({
      paths: tmpHome(), clock: fakeClock(), masterKey: { kind: "env", load: async () => key, create: async () => key }, notifier: async () => {},
      builtinDir: REPO_CONNECTORS, builtinModules: {},
    });
    try {
      expect([core.approvalWaitMs, core.approvalProgressMs]).toEqual([45_000, 5_000]);
    } finally {
      await core.close();
    }
  });
});

describe("approval flow: the chat question and the admin queue", () => {
  type Elicit = NonNullable<SessionInfo["elicit"]>;
  const asking = (elicit: Elicit, route: SessionInfo["route"] = "local"): CallOptions => ({ ...SEND, session: { ...TEST_SESSION, route, elicit } });

  async function queued(o: TestCoreOptions = {}) {
    const toasts: string[] = [];
    const core = await coreWith(broker(), { approvalWaitMs: 90_000, notifier: async (_t, body) => { toasts.push(body); }, ...o });
    const opened: string[] = [];
    core.approvalUi = { open: async (id) => { opened.push(id); return true; } };
    const notices = () => core.notices.list().filter((n) => n.kind === "approval_pending");
    return { core, toasts, opened, notices };
  }

  it("an elicit answer other than approve or reject is unavailable, never an approval", async () => {
    const t = await queued();
    const env = await t.core.pipeline.call(order, asking(async () => "yes" as never));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.requests).toHaveLength(0);
    expect(t.notices()).toHaveLength(1);
    expect(t.opened).toEqual([idOf(env)]);
  });

  it("an elicit that throws falls back to the admin queue", async () => {
    const t = await queued();
    const env = await t.core.pipeline.call(order, asking(async () => { throw new Error("transport closed"); }));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.notices()).toHaveLength(1);
    expect(t.toasts).toEqual(["BUY 1 BTCUSDT — approve or reject it on the admin page (To do)"]);
  });

  it("a remote session that carries elicit is asked in the chat (design 2 decision 20)", async () => {
    const t = await queued();
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await t.core.pipeline.call(order, asking(elicit, "remote"));
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(env).toMatchObject({ ok: true, effect: "trade" });
    expect(t.core.requests).toHaveLength(1);
    expect(t.notices()).toHaveLength(0);
    expect(t.opened).toEqual([]);
  });

  it("a remote session whose question is unanswered gets the notice, but the page does not open on this computer", async () => {
    const t = await queued();
    const env = await t.core.pipeline.call(order, asking(async () => "unavailable", "remote"));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.requests).toHaveLength(0);
    expect(t.notices()).toHaveLength(1);
    expect(t.opened).toEqual([]);
  });

  it("chat_approval local_only: a remote session that can ask gets no chat question; the trade waits in the admin page", async () => {
    const t = await queued();
    await t.core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await t.core.pipeline.call(order, asking(elicit, "remote"));
    expect(elicit).not.toHaveBeenCalled();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.approvals.pending()).toHaveLength(1);
    expect(t.core.requests).toHaveLength(0);
  });

  it("chat_approval local_only: a local session is still asked in the chat", async () => {
    const t = await queued();
    await t.core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await t.core.pipeline.call(order, asking(elicit, "local"));
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(env).toMatchObject({ ok: true, effect: "trade" });
  });

  it("chat_approval is read at decision time: switching it between two calls takes effect on the second", async () => {
    const t = await queued();
    const elicit = vi.fn<Elicit>(async () => "approve");
    expect(await t.core.pipeline.call(order, asking(elicit, "remote"))).toMatchObject({ ok: true });
    expect(elicit).toHaveBeenCalledTimes(1);
    await t.core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const again = await t.core.pipeline.call({ ...order, body: { ...(order as any).body, qty: 2 } }, asking(elicit, "remote"));
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ ok: false, cause: "needs_approval" });
  });

  it("admin and CLI sessions are never asked in the chat even if they carry elicit", async () => {
    for (const route of ["admin", "cli"] as const) {
      const t = await queued();
      const elicit = vi.fn<Elicit>(async () => "approve");
      const env = await t.core.pipeline.call(order, asking(elicit, route));
      expect(elicit).not.toHaveBeenCalled();
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
      expect(t.core.requests).toHaveLength(0);
      expect(t.opened).toEqual([]);
    }
  });

  it("with no wait budget nobody is asked in the chat; the notice and the page still go out", async () => {
    const t = await queued({ approvalWaitMs: 0 });
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await t.core.pipeline.call(order, asking(elicit));
    expect(elicit).not.toHaveBeenCalled();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.notices()).toHaveLength(1);
    expect(t.opened).toEqual([idOf(env)]);
  });

  it("a decision made in the admin page while the chat question is open stands; the chat answer changes nothing", async () => {
    const t = await queued();
    const env = await t.core.pipeline.call(order, asking(async () => {
      await t.core.approvals.decide(t.core.approvals.pending()[0]!.id, "approve", "admin");
      return "reject";
    }));
    expect(env).toMatchObject({ ok: true, effect: "trade" });
    expect(t.core.requests).toHaveLength(1);
    expect(t.core.approvals.recent(1)[0]).toMatchObject({ status: "executed", decided: { by: "admin", decision: "approve" } });
    expect(t.notices()).toEqual([]);
    expect(t.opened).toEqual([]);
  });

  it("the caller giving up withdraws the chat question", async () => {
    const t = await queued();
    const ctl = new AbortController();
    let seen: AbortSignal | undefined;
    const env = await t.core.pipeline.call(order, {
      ...asking((_m, signal) => new Promise((resolve) => {
        seen = signal;
        signal.addEventListener("abort", () => resolve("unavailable"));
        ctl.abort();
      })),
      signal: ctl.signal,
    });
    expect(seen?.aborted).toBe(true);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.requests).toHaveLength(0);
  });

  it("a failing desktop notice or page opener never fails the call", async () => {
    const t = await queued({ notifier: () => { throw new Error("no toast"); } });
    const open = vi.fn(async (_id: string): Promise<boolean> => { throw new Error("no browser"); });
    t.core.approvalUi = { open };
    const env = await t.core.pipeline.call(order, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.notices()).toHaveLength(1);
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith(idOf(env)));   // the open was tried
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("the chat question ends when the approval expires, even when the call's wait budget is longer", async () => {
    const t = await queued({ approvalWaitMs: 600_000 });
    await t.core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, expiry_s: 60 });
    const timers = vi.spyOn(globalThis, "setTimeout");
    let budget: number | undefined;
    try {
      const env = await t.core.pipeline.call(order, asking(async () => {
        // the question's own timer was set just before it was asked
        budget = timers.mock.calls.map((c) => Number(c[1])).filter((ms) => ms > 1_000).at(-1);
        return "unavailable";
      }));
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "expired" } });
    } finally {
      timers.mockRestore();
    }
    expect(budget).toBe(60_000);                                   // min(600 s left, 60 s to expiry)
    expect(t.core.requests).toHaveLength(0);
  });

  it("an answer that arrives after the question was withdrawn is unavailable: the admin queue takes over", async () => {
    // The budget (a real timer of 30 ms) runs out; the client answers approve anyway, after the withdrawal.
    const t = await queued({ approvalWaitMs: 30 });
    const env = await t.core.pipeline.call(order, asking((_m, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve("approve"));
    })));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.requests).toHaveLength(0);
    expect(t.core.approvals.get(idOf(env))!.decided).toBeUndefined();
    expect(t.notices()).toHaveLength(1);
    await vi.waitFor(() => expect(t.opened).toEqual([idOf(env)]));
  });

  it("the caller giving up mid-question: the notice goes out, the browser does not open, a late approve is not used", async () => {
    const t = await queued();
    const ctl = new AbortController();
    const env = await t.core.pipeline.call(order, {
      ...asking((_m, signal) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve("approve"));
        ctl.abort();
      })),
      signal: ctl.signal,
    });
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.core.requests).toHaveLength(0);
    expect(t.notices()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.opened).toEqual([]);
  });

  it("a pending answer carries approval.url from the approval page hook; decided ones and a core without it carry none", async () => {
    const t = await queued({ approvalWaitMs: 0 });
    t.core.approvalUi = { open: async () => true, url: (id) => `http://127.0.0.1:1/?t=link-for-${id}` };
    const env = await t.core.pipeline.call(order, SEND);
    expect((env.approval as { url?: string }).url).toBe(`http://127.0.0.1:1/?t=link-for-${idOf(env)}`);
    // a hook that cannot build a link (no port yet) leaves the url out; the answer is otherwise the same
    t.core.approvalUi = { open: async () => true, url: () => { throw new Error("not ready"); } };
    const env2 = await t.core.pipeline.call(order, SEND);
    expect(env2).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect((env2.approval as { url?: string }).url).toBeUndefined();
    // no hook: no url
    const plain = await coreWith(broker());
    const env3 = await plain.pipeline.call(order, SEND);
    expect((env3.approval as { url?: string }).url).toBeUndefined();
    // a rejected trade's answer has nothing to act on
    const t2 = await queued();
    t2.core.approvalUi = { open: async () => true, url: () => "http://127.0.0.1:1/?t=x" };
    const env4 = await t2.core.pipeline.call(order, asking(async () => "reject"));
    expect(env4).toMatchObject({ approval: { status: "rejected" } });
    expect((env4.approval as { url?: string }).url).toBeUndefined();
  });
});
