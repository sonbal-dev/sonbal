// In-chat approval (design 6.7 steps 3 and 4; design 2 decision 20): a local or remote client that declared elicitation
// is asked in the chat; everyone else, and anyone whose question could not be answered, gets the admin-page queue with a
// desktop notice (the page opens by itself only for a local session).
// Fake fetch, fake keys and a fake clock only: nothing here reaches a real host.
import { ElicitRequestSchema, type ElicitRequest, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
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
const SCHEMA = { type: "object", properties: { decision: { type: "string", enum: ["approve", "reject"], title: "Decision" } }, required: ["decision"] };
// The fake clock starts at 2023-11-14T22:13:20Z; the approval expires 5 minutes later, shown in the configured zone.
// Every body field the summary does not state is named in the question too (the module names none as covered).
const MESSAGE = "Approve this trade? BUY 1 BTCUSDT (expires 2023-11-15T07:18:20+09:00). Also sent: qty=1; side=BUY; symbol=BTCUSDT. It is sent once, as shown.";

type Answer = (req: ElicitRequest, extra: { signal: AbortSignal }) => ElicitResult | Promise<ElicitResult>;

interface Setup {
  s: Connected;
  clock: ReturnType<typeof fakeClock>;
  asked: ElicitRequest[];
  toasts: string[];
  opened: string[];
  send(): Promise<Record<string, unknown>>;
}

async function setup(o: { elicitation?: boolean; route?: "local" | "remote"; answer?: Answer; waitMs?: number } = {}): Promise<Setup> {
  const clock = fakeClock();
  const toasts: string[] = [];
  const s = await connect({
    core: {
      builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": TOKEN }, clock,
      approvalWaitMs: o.waitMs ?? 90_000, config: "timezone: Asia/Seoul\n", notifier: async (_title, body) => { toasts.push(body); },
    },
    register: (toolset, core) => registerCoreTools(toolset, core,
      { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" },
      { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    client: { capabilities: o.elicitation === false ? {} : { elicitation: {} } },
    route: o.route ?? "local",
  });
  const opened: string[] = [];
  s.core.approvalUi = { open: vi.fn(async (id: string) => { opened.push(id); return true; }) };
  const asked: ElicitRequest[] = [];
  if (o.elicitation !== false) {
    s.client.setRequestHandler(ElicitRequestSchema, async (req, extra) => {
      asked.push(req);
      return (o.answer ?? (() => ({ action: "cancel" })))(req, extra);
    });
  }
  return { s, clock, asked, toasts, opened, send: async () => JSON.parse(text(await s.call("send", ORDER))) as Record<string, unknown> };
}

const pendingNotices = (s: Connected) => s.core.notices.list().filter((n) => n.kind === "approval_pending");

describe("in-chat approval through elicitation", () => {
  it("a local client that approves in the chat gets the sent result; asked once with the summary and expiry", async () => {
    const t = await setup({ answer: () => ({ action: "accept", content: { decision: "approve" } }) });
    expect(typeof t.s.session.info.elicit).toBe("function");
    const env = await t.send();
    expect(env).toMatchObject({ ok: true, effect: "trade" });
    expect(env.http_status).toBeUndefined();   // 200 on success is left out of the rendered answer
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0]!.params).toMatchObject({ message: MESSAGE, requestedSchema: SCHEMA });
    expect(t.s.core.requests).toHaveLength(1);
    const a = t.s.core.approvals.recent(1)[0]!;
    expect(a).toMatchObject({ status: "executed", decided: { by: "chat", decision: "approve" } });
    const rec = (await t.s.core.audit.query({})).find((r) => r.approval !== undefined)!;
    expect(rec.approval).toMatchObject({ id: a.id, method: "chat", decision: "approve" });
    // answered in the chat: no admin-page notice, no page opened
    expect(pendingNotices(t.s)).toEqual([]);
    expect(t.toasts).toEqual([]);
    expect(t.opened).toEqual([]);
    expect(JSON.stringify(t.asked)).not.toContain(TOKEN);
  });

  it("a client that can be asked gets one ping at initialized, so the chat question is never request id 0", async () => {
    const t = await setup({ answer: () => ({ action: "cancel" }) });
    await vi.waitFor(() => expect(t.s.received).toEqual([{ method: "ping", id: 0 }]));
    await t.send();
    const question = t.s.received.filter((r) => r.method === "elicitation/create");
    expect(question).toHaveLength(1);
    expect(question[0]!.id).not.toBe(0);
    expect(t.s.received.filter((r) => r.method === "ping")).toHaveLength(1);
    // a client that cannot be asked is not pinged
    const quiet = await setup({ elicitation: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(quiet.s.received).toEqual([]);
  });

  it("reject in the chat, or declining the question, rejects the trade and sends nothing", async () => {
    for (const answer of [() => ({ action: "accept" as const, content: { decision: "reject" } }), () => ({ action: "decline" as const })]) {
      const t = await setup({ answer });
      const env = await t.send();
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "rejected" } });
      expect(t.s.core.requests).toHaveLength(0);
      expect(t.s.core.approvals.recent(1)[0]).toMatchObject({ status: "rejected", decided: { by: "chat", decision: "reject" } });
      expect(pendingNotices(t.s)).toEqual([]);
      expect(t.opened).toEqual([]);
    }
  });

  it("cancel falls back to the admin queue: one notice with a desktop toast, the approval page opened once, then the wait", async () => {
    const t = await setup({ answer: () => ({ action: "cancel" }) });
    const env = await t.send();
    expect(t.asked).toHaveLength(1);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    const id = (env.approval as { id: string }).id;
    expect(t.s.core.requests).toHaveLength(0);
    const notices = pendingNotices(t.s);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "approval_pending", connector: "broker", message: "BUY 1 BTCUSDT — approve or reject it on the admin page (To do)" });
    expect(t.toasts).toEqual(["BUY 1 BTCUSDT — approve or reject it on the admin page (To do)"]);
    expect(t.opened).toEqual([id]);
    // the approval stays pending for the admin page; it can still be approved there
    expect(t.s.core.approvals.pending().map((a) => a.id)).toEqual([id]);
  });

  it("an error or an answer without a decision is never an approval: the admin queue takes over", async () => {
    const answers: Answer[] = [
      () => { throw new Error("client broke"); },
      () => ({ action: "accept" }),                                       // accept with no content
      () => ({ action: "accept", content: { decision: "APPROVE" } }),     // outside the enum
      () => ({ action: "accept", content: { decision: "yes" } }),
    ];
    for (const answer of answers) {
      const t = await setup({ answer });
      const env = await t.send();
      expect(t.asked).toHaveLength(1);
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
      expect(t.s.core.requests).toHaveLength(0);
      expect(t.s.core.approvals.recent(1)[0]!.decided).toBeUndefined();
      expect(pendingNotices(t.s)).toHaveLength(1);
      expect(t.opened).toHaveLength(1);
    }
  });

  it("a remote session whose client declared elicitation is asked in the chat like a local one (design 2 decision 20)", async () => {
    const t = await setup({ route: "remote", answer: () => ({ action: "accept", content: { decision: "approve" } }) });
    expect(t.s.session.info.capabilities.elicitation).toBe(true);
    expect(typeof t.s.session.info.elicit).toBe("function");
    const env = await t.send();
    expect(t.asked).toHaveLength(1);
    expect(t.asked[0]!.params).toMatchObject({ message: MESSAGE, requestedSchema: SCHEMA });
    expect(env).toMatchObject({ ok: true, effect: "trade" });
    expect(t.s.core.approvals.recent(1)[0]).toMatchObject({ status: "executed", decided: { by: "chat", decision: "approve" } });
    expect(pendingNotices(t.s)).toEqual([]);
    expect(t.opened).toEqual([]);
  });

  it("a remote session whose question is not answered goes to the admin queue; the page never opens on this computer", async () => {
    const t = await setup({ route: "remote" });   // the client cancels
    const env = await t.send();
    expect(t.asked).toHaveLength(1);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.s.core.requests).toHaveLength(0);
    expect(pendingNotices(t.s)).toHaveLength(1);
    expect(t.toasts).toHaveLength(1);
    expect(t.opened).toEqual([]);
  });

  it("a remote session without elicitation goes to the admin queue; nothing opens on this computer", async () => {
    const t = await setup({ route: "remote", elicitation: false });
    expect(t.s.session.info.elicit).toBeUndefined();
    const env = await t.send();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(pendingNotices(t.s)).toHaveLength(1);
    expect(t.opened).toEqual([]);
  });

  it("a client without elicitation goes straight to the admin queue with a notice and the page", async () => {
    const t = await setup({ elicitation: false });
    expect(t.s.session.info.capabilities.elicitation).toBe(false);
    expect(t.s.session.info.elicit).toBeUndefined();
    const start = t.clock.now();
    const env = await t.send();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(pendingNotices(t.s)).toHaveLength(1);
    expect(t.opened).toEqual([(env.approval as { id: string }).id]);
    expect(t.clock.now() - start).toBe(90_000);                        // the whole budget went to the admin wait
  });

  it("the wait budget includes the time spent on the chat question", async () => {
    let t: Setup | undefined;
    t = await setup({ answer: () => { t!.clock.advance(60_000); return { action: "cancel" }; } });
    const start = t.clock.now();
    const env = await t.send();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.clock.now() - start).toBe(90_000);                        // 60 s in the chat + 30 s in the admin wait, not 150 s
    expect(t.clock.slept.reduce((x, y) => x + y, 0)).toBe(30_000);
  });

  it("the chat question is withdrawn when the budget runs out, and the admin queue takes over", async () => {
    // The client never answers by itself. The question is never request id 0 (a ping goes first), so the SDK client
    // honours the cancellation: its handler sees the abort.
    let withdrawn = false;
    const t = await setup({
      waitMs: 50,
      answer: (_req, extra) => new Promise<ElicitResult>((resolve) => {
        extra.signal.addEventListener("abort", () => { withdrawn = true; resolve({ action: "cancel" }); });
        setTimeout(() => resolve({ action: "accept", content: { decision: "approve" } }), 300);   // too late: ignored
      }),
    });
    const env = await t.send();
    expect(t.asked).toHaveLength(1);
    expect(t.s.notifications).toContain("notifications/cancelled");
    await vi.waitFor(() => expect(withdrawn).toBe(true));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect(t.s.core.requests).toHaveLength(0);
    expect(pendingNotices(t.s)).toHaveLength(1);
    expect(t.opened).toHaveLength(1);
    // the late approve in the chat changes nothing: it still waits for the admin page
    await new Promise((r) => setTimeout(r, 350));
    expect(t.s.core.approvals.get((env.approval as { id: string }).id)).toMatchObject({ status: "pending" });
    expect(t.s.core.requests).toHaveLength(0);
  });
});
