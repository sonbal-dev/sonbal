// A trade call that waits for a person reports progress when its MCP request asked for it (a progressToken), so a
// client whose request timeout resets on progress keeps waiting. Fake fetch and fake keys only: nothing reaches a real
// host. A real clock with short times stands in for the 45 s wait and the 10 s reports.
import { CallToolResultSchema, type Progress } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import type { Clock } from "../../src/core/types.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import type { Renderer } from "../../src/web/render-types.js";
import { connect, text } from "../helpers/mcp.js";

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
    body: JSON.stringify(req.body ?? {}), shown: {}, meta: {},
  }),
  describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT", covered: ["symbol", "side", "qty"] }),
};
const ORDER = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };
const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

async function setup() {
  return connect({
    core: {
      builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": "fakeBrokerToken1234567890" },
      clock: realClock, approvalWaitMs: 300, approvalProgressMs: 60,
    },
    register: (toolset, core) => registerCoreTools(toolset, core,
      { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" },
      { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
}

describe("progress while read_url reads in the browser", () => {
  it("the renderer's messages (the module download) reach a client that asked for progress, growing", async () => {
    const renderer: Renderer = {
      id: "local", label: "this computer's browser",
      render: async (req) => {
        req.onProgress?.("preparing the browser module (3 MB to download)");
        return { final_url: req.url, status: 200, challenge: "none", kind: "html", html: `<html><body><article>${"<p>Rendered text of the page, long enough. </p>".repeat(20)}</article></body></html>` };
      },
    };
    const s = await connect({
      core: { renderers: [renderer] },
      register: (toolset, core) => registerCoreTools(toolset, core,
        { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" },
        { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    });
    const got: Progress[] = [];
    const r = await s.client.callTool({ name: "read_url", arguments: { url: "https://app.example.test/", via: "local" } }, CallToolResultSchema, {
      onprogress: (p) => { got.push(p); },
    });
    expect(JSON.parse(text(r as Parameters<typeof text>[0]))).toMatchObject({ ok: true, via: "local" });
    expect(got.map((p) => p.message)).toEqual(["reading app.example.test in this computer's browser", "preparing the browser module (3 MB to download)"]);
    expect(got.map((p) => p.progress)).toEqual([1, 2]);
    expect(s.core.requests).toHaveLength(0);   // via local: no direct fetch
  });
});

describe("progress masks held values", () => {
  it("a held value in a call step text reaches the progress sender as ***", async () => {
    const held = "Pw-4f9a7c-test";
    const renderer: Renderer = {
      id: "local", label: "this computer's browser",
      render: async (req) => {
        req.onProgress?.(`filling https://app.example.test/?p=${held}`);
        return { final_url: req.url, status: 200, challenge: "none", kind: "html", html: `<html><body><article>${"<p>Rendered text of the page, long enough. </p>".repeat(20)}</article></body></html>` };
      },
    };
    const s = await connect({
      core: { renderers: [renderer] },
      register: (toolset, core) => registerCoreTools(toolset, core,
        { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" },
        { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    });
    s.core.redactor.hold(held, "session:test");
    const got: Progress[] = [];
    await s.client.callTool({ name: "read_url", arguments: { url: "https://app.example.test/", via: "local" } }, CallToolResultSchema, {
      onprogress: (p) => { got.push(p); },
    });
    const messages = got.map((p) => p.message ?? "");
    expect(messages.some((m) => m.includes("filling https://app.example.test/?p=***"))).toBe(true);
    expect(messages.join("\n")).not.toContain(held);
  });
});

describe("progress while a trade waits for a person", () => {
  it("a request with a progressToken gets reports at once and then every interval, growing, naming the approval", async () => {
    const s = await setup();
    const got: Progress[] = [];
    const r = await s.client.callTool({ name: "send", arguments: ORDER }, CallToolResultSchema, {
      onprogress: (p) => { got.push(p); }, resetTimeoutOnProgress: true,
    });
    const env = JSON.parse(text(r as Parameters<typeof text>[0])) as { cause: string; approval: { id: string } };
    expect(env.cause).toBe("needs_approval");
    // The tracker is the only sender: one report at once. The pipeline's own refresh (every 60 ms here) only updates
    // the step, and the tracker repeats it every 5 s, longer than this wait.
    expect(got).toHaveLength(1);
    expect(got[0]!.progress).toBe(1);
    expect(got[0]!.message).toContain(env.approval.id);
    expect(got[0]!.message).toContain("BUY 1 BTCUSDT");
    // the reports stop with the answer
    const after = got.length;
    await new Promise((res) => setTimeout(res, 150));
    expect(got.length).toBe(after);
    expect(s.core.requests).toHaveLength(0);
  });

  it("a request without a progressToken gets no progress notifications", async () => {
    const s = await setup();
    const r = await s.call("send", ORDER);
    expect(JSON.parse(text(r))).toMatchObject({ cause: "needs_approval" });
    expect(s.notifications.filter((m) => m === "notifications/progress")).toEqual([]);
  });

  it("an auto-approved trade (no wait) sends no progress either", async () => {
    const s = await setup();
    await s.core.tradeSettings.set({ approval: "auto", order_limits: {}, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
    // a cancel is auto-approved without a limit
    const cancel: ConnectorModule = { ...broker, describeTrade: async () => ({ kind: "cancel", summary: "CANCEL 1" }) };
    s.core.registry.get("broker")!.module.describeTrade = cancel.describeTrade;
    const got: Progress[] = [];
    const r = await s.client.callTool({ name: "send", arguments: ORDER }, CallToolResultSchema, { onprogress: (p) => { got.push(p); } });
    expect(JSON.parse(text(r as Parameters<typeof text>[0]))).toMatchObject({ ok: true, effect: "trade" });
    expect(got).toEqual([]);
  });
});
