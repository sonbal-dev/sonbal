// approval_result: a read-only view of how a trade approval ended. It never decides anything. Fake fetch, fake keys
// and a fake clock only.
import { describe, expect, it } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { ApprovalStore } from "../../src/core/approvals.js";
import type { Envelope } from "../../src/core/types.js";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { connect, text, type Connected } from "../helpers/mcp.js";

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
const broker: ConnectorModule = {
  prepare: async (req, ctx) => ({
    method: req.method, host: "live", path: req.path, query: [],
    headers: { "content-type": "application/json", authorization: `Bearer ${ctx.secret("token")}` },
    body: JSON.stringify(req.body ?? {}), shown: { symbol: "BTCUSDT" }, meta: {},
  }),
  describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } }),
};
const ORDER = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };

async function setup() {
  const clock = fakeClock();
  const s = await connect({
    core: { clock, builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": TOKEN }, approvalWaitMs: 0 },
    register: (toolset, core) => registerCoreTools(toolset, core,
      { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" },
      { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
  return { s, clock };
}

const envOf = async (s: Connected, id: string): Promise<Record<string, any>> => JSON.parse(text(await s.call("approval_result", { id })));
const placeOrder = async (s: Connected): Promise<string> => {
  const env = JSON.parse(text(await s.call("send", ORDER))) as { cause: string; approval: { id: string } };
  expect(env.cause).toBe("needs_approval");
  return env.approval.id;
};
/** An approval made straight in the store, whose request runs `run`. */
function make(s: Connected, clock: ReturnType<typeof fakeClock>, run: () => Promise<Envelope>) {
  return s.core.approvals.create({
    connector: "broker", tool: "send", session: { client: "test", route: "local" },
    description: { kind: "order", summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } },
    hash: "h", expires: clock.now() + 300_000,
  }, run).id;
}

describe("approval_result", () => {
  it("is read-only and is not a way to decide: it takes only an id", async () => {
    const { s } = await setup();
    const tool = (await s.client.listTools()).tools.find((t) => t.name === "approval_result")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(["id"]));
    expect(Object.keys((tool.inputSchema as { properties: object }).properties).filter((k) => /decision|approve|reject|by/i.test(k))).toEqual([]);
  });

  it("pending: shows the summary, kind, amount and expiry, with a next step to run the open command; calling it decides nothing", async () => {
    const { s } = await setup();
    const id = await placeOrder(s);
    const r = await envOf(s, id);
    expect(r).toMatchObject({ ok: true, data: { id, status: "pending", summary: "BUY 1 BTCUSDT", kind: "order", amount: { currency: "USDT", value: 100 } } });
    expect(r.data.created.utc).toBe("2023-11-14T22:13:20Z");
    expect(r.data.expires.utc).toBe("2023-11-14T22:18:20Z");
    expect(r.data.decided).toBeUndefined();
    expect(r.data.next_steps.join(" ")).toContain("`sonbal open`");
    // asking again still decides nothing, and nothing was sent
    await envOf(s, id);
    expect(s.core.approvals.get(id)!.status).toBe("pending");
    expect(s.core.requests).toEqual([]);
  });

  it("approved and executed: who decided and the stored answer, without the key", async () => {
    const { s } = await setup();
    const id = await placeOrder(s);
    await s.core.approvals.decide(id, "approve", "admin");
    const r = await envOf(s, id);
    expect(r.data).toMatchObject({ id, status: "executed", decided: { by: "admin", decision: "approve" } });
    expect(r.data.decided.at.utc).toBeTypeOf("string");
    expect(r.data.result.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("rejected: nothing was sent, with the rule not to send it again", async () => {
    const { s } = await setup();
    const id = await placeOrder(s);
    await s.core.approvals.decide(id, "reject", "chat");
    const r = await envOf(s, id);
    expect(r.data).toMatchObject({ status: "rejected", decided: { by: "chat", decision: "reject" } });
    expect(r.data.result).toBeUndefined();
    expect(r.data.next_steps.join(" ")).toContain("nothing was sent");
  });

  it("expired: says so", async () => {
    const { s, clock } = await setup();
    const id = await placeOrder(s);
    clock.advance(301_000);
    const r = await envOf(s, id);
    expect(r.data).toMatchObject({ status: "expired" });
    expect(r.data.note).toContain("nothing was sent");
    expect(r.data.next_steps.join(" ")).toContain("new approval");
  });

  it("failed: the failed answer comes back as it was stored", async () => {
    const { s, clock } = await setup();
    const id = make(s, clock, async () => ({ ok: false, cause: "outcome_unknown", error: "no clear answer", next_steps: ["Check open orders."] }));
    await s.core.approvals.decide(id, "approve", "admin");
    const r = await envOf(s, id);
    expect(r.data).toMatchObject({ status: "failed", result: { ok: false, cause: "outcome_unknown", next_steps: ["Check open orders."] } });
  });

  it("after a restart only the summary is left, and a next step names audit_query with the audit id", async () => {
    const { s, clock } = await setup();
    const id = make(s, clock, async () => ({ ok: true, data: { orderId: "9" }, source: "broker", retrieved_at: "x", audit_id: "au-123" }));
    await s.core.approvals.decide(id, "approve", "admin");
    s.core.approvals = new ApprovalStore(s.core.paths, clock, s.core.redactor);
    const r = await envOf(s, id);
    expect(r.data).toMatchObject({ status: "executed", result: { ok: true, audit_id: "au-123" } });
    expect(r.data.result.data).toBeUndefined();
    expect(r.data.next_steps).toContain('Read the full answer with audit_query {"id": "au-123"}.');
  });

  it("an unknown id is bad_request", async () => {
    const { s } = await setup();
    expect(await envOf(s, "nope")).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("the toolset adds the view options (fields, where, max_chars)", async () => {
    const { s } = await setup();
    const tool = (await s.client.listTools()).tools.find((t) => t.name === "approval_result")!;
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(["fmt", "max_chars", "save"]));
  });
});

describe("approval docs", () => {
  it("the approvals topic describes the flow as built; instructions stay within the limit and point to it", () => {
    const t = HELP_TOPICS.approvals!;
    for (const part of ["auto", "confirm", "deny", "45 seconds", "progress", "5 minutes", "approval_result", "outcome_unknown", "testnet", "sonbal open", "only in the admin page", "audit_query",
      "possible duplicate", "## Limits", "browser-automation agent", "click Approve", "--no-open", "Keep the mode on confirm"]) {
      expect(t, part).toContain(part);
    }
    expect(HELP_TOPICS.writes).toContain('help("approvals")');
    expect(INSTRUCTIONS).toContain("approval_result");
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
  });
});

describe("approval_result after a restart of a waiting approval", () => {
  it("the expired next step says the daemon restarted", async () => {
    const { s, clock } = await setup();
    const id = make(s, clock, async () => ({ ok: true }));
    s.core.approvals = new ApprovalStore(s.core.paths, clock, s.core.redactor);
    const r = await envOf(s, id);
    expect(r.data.status).toBe("expired");
    expect(r.data.next_steps.join(" ")).toContain("daemon restarted");
    expect(r.data.next_steps.join(" ")).not.toContain("before a decision");
  });
});
