// Toolset.call as the tracked wrapper: still_running, late results, same-call hints, one progress path and the call
// ids in the audit log. Fake tools and fake timers: nothing waits for real.
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorModule } from "../../../src/connectors/api.js";
import type { Core } from "../../../src/core/index.js";
import type { ProgressUpdate } from "../../../src/core/pipeline.js";
import type { Clock, Envelope } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import type { Renderer } from "../../../src/web/render-types.js";
import { connect, text } from "../../helpers/mcp.js";
import { testCore, type TestCoreOptions } from "../../helpers/test-core.js";

const timerClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));
const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse(textOf(r)) as Record<string, unknown>;
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };

interface Rig { core: Core; toolset: Toolset; ran: Record<string, number>; answers: boolean[]; ctx(session: Session): ToolCtx }

/** A toolset with the core tools and fake tools: slow (a read taking `ms` of `ms`), wslow (the same, not a read), big (45 000 chars). */
async function rig(o: TestCoreOptions = {}): Promise<Rig> {
  const core = await testCore({ clock: timerClock, ...o });
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const ran: Record<string, number> = {};
  const slow = (name: string, readOnly: boolean, chars = 5): void => toolset.register({
    name, description: name, readOnly, input: { ms: { type: "integer" }, tag: { type: "string" } },
    async handler(a): Promise<Envelope> {
      ran[name] = (ran[name] ?? 0) + 1;
      await later(Number(a.ms ?? 0), undefined);
      return { ok: true, data: "x".repeat(chars) };
    },
  });
  slow("slow", true);
  slow("wslow", false);
  slow("big", true, 45_000);
  // ask (not a read) and rask (a read): answer needs_decision at once, then work on for `ms` (again: answer twice).
  const answers: boolean[] = [];
  const ask = (name: string, readOnly: boolean): void => toolset.register({
    name, description: name, readOnly, input: { ms: { type: "integer" }, again: { type: "boolean" } },
    async handler(a, t): Promise<Envelope> {
      const env: Envelope = { ok: false, cause: "needs_decision", dialog: { dialog_id: "dlg_1", type: "confirm" }, next_steps: ["browser_dialog answer {dialog_id, accept}"] };
      answers.push(t.answerNow?.(env) ?? false);
      if (a.again === true) answers.push(t.answerNow?.({ ok: false, cause: "needs_decision" }) ?? false);
      await later(Number(a.ms ?? 0), undefined);
      return { ok: true, data: `${name} answered later` };
    },
  });
  ask("ask", false);
  ask("rask", true);
  // Lists of 300 rows: a write's (effect write), a read that pages by call_result, and a plain read.
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: i, text: "row text ".repeat(4) }));
  toolset.register({ name: "wlist", description: "wlist", readOnly: false, view: true, input: {}, handler: async () => ({ ok: true, effect: "write", data: rows }) });
  toolset.register({ name: "rlist", description: "rlist", readOnly: true, view: true, pageByCallResult: true, input: {}, handler: async () => ({ ok: true, data: rows }) });
  toolset.register({ name: "plist", description: "plist", readOnly: true, view: true, input: {}, handler: async () => ({ ok: true, data: rows }) });
  // A write with no effect field of its own and no timer, for sequences of many write steps.
  toolset.register({ name: "wtiny", description: "wtiny", readOnly: false, input: {}, handler: async () => ({ ok: true, data: "w".repeat(300) }) });
  return { core, toolset, ran, answers, ctx: (session) => ({ session, requestId: 1, resent: false }) };
}
/** Waits (in real time: the audit write is real I/O) until the call's result is in. */
const ended = (r: Rig, id: unknown): Promise<void> => vi.waitFor(() => { expect(r.toolset.calls.get(String(id))?.finished).toBeDefined(); });
const session = (client: string, id = "s1", route: "local" | "remote" = "local"): Session => new Session({ id, client, route, capabilities: {} });

describe("Toolset.call: late results", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("the next call of the same session carries late_results once", async () => {
    const r = await rig();
    const s = session("some-client");
    const slow = r.toolset.call("slow", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const first = parsed(await slow);
    expect(first).toMatchObject({ ok: false, cause: "still_running", tool: "slow" });
    const id = first.call_id as string;
    await tick(20_000);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(Object.keys(next).slice(0, 2)).toEqual(["ok", "late_results"]);
    expect(next.late_results).toEqual([{ call_id: id, tool: "slow", ok: true, summary: expect.any(String), size: expect.any(Number) }]);
    const again = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(again.late_results).toBeUndefined();
  });

  it("an answer carries at most 10 late results and says how many more wait (late_more)", async () => {
    const r = await rig();
    const s = session("some-client");
    const slows = Array.from({ length: 12 }, (_, i) => r.toolset.call("slow", { ms: 70_000 + i, tag: String(i) }, r.ctx(s)));
    await tick(50_000);
    const ids = (await Promise.all(slows)).map((x) => parsed(x).call_id as string);
    await tick(20_100);
    for (const id of ids) await ended(r, id);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(Object.keys(next).slice(0, 3)).toEqual(["ok", "late_results", "late_more"]);
    expect((next.late_results as { call_id: string }[]).map((x) => x.call_id)).toEqual(ids.slice(0, 10));
    expect(next.late_more).toBe(2);
    const after = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect((after.late_results as { call_id: string }[]).map((x) => x.call_id)).toEqual(ids.slice(10));
    expect(after.late_more).toBeUndefined();
  });

  it("still_running itself carries the late result of an earlier call, right after ok", async () => {
    const r = await rig();
    const s = session("some-client");
    const a = r.toolset.call("slow", { ms: 55_000 }, r.ctx(s));
    await tick(50_000);
    const idA = parsed(await a).call_id;
    await tick(10_000);
    await ended(r, idA);
    const b = r.toolset.call("slow", { ms: 100_000 }, r.ctx(s));
    await tick(50_000);
    const env = parsed(await b);
    expect(Object.keys(env).slice(0, 3)).toEqual(["ok", "late_results", "cause"]);
    expect((env.late_results as { call_id: string }[])[0]!.call_id).toBe(idA);
  });

  it("the summary is at most 300 chars and size is the full length", async () => {
    const r = await rig();
    const s = session("some-client");
    const big = r.toolset.call("big", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await big).call_id as string;
    await tick(20_000);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    const late = (next.late_results as { summary: string; size: number }[])[0]!;
    const whole = textOf(r.toolset.calls.get(id)!.finished!.result);
    expect(late.summary).toBe(whole.slice(0, 300));
    expect(late.summary).toHaveLength(300);
    expect(late.size).toBe(whole.length);
    expect(whole.length).toBeGreaterThan(30_000);
  });

  it("a reconnected client (new session, same route and client within 10 min) gets the late result", async () => {
    const r = await rig();
    const slow = r.toolset.call("slow", { ms: 70_000 }, r.ctx(session("some-client", "old")));
    await tick(50_000);
    const id = parsed(await slow).call_id;
    await tick(20_000);
    r.toolset.calls.sessionEnded("old");
    const next = parsed(await r.toolset.call("help", {}, r.ctx(session("some-client", "new"))));
    expect((next.late_results as { call_id: string }[]).map((x) => x.call_id)).toEqual([id]);
  });

  it("a new session after more than 10 min does not get it, but the old session still does", async () => {
    const r = await rig();
    const slow = r.toolset.call("slow", { ms: 70_000 }, r.ctx(session("some-client", "old")));
    await tick(50_000);
    const id = parsed(await slow).call_id;
    await tick(20_000);
    await ended(r, id);
    r.toolset.calls.sessionEnded("old");
    await tick(11 * 60_000);
    expect(parsed(await r.toolset.call("help", {}, r.ctx(session("some-client", "new")))).late_results).toBeUndefined();
    expect(parsed(await r.toolset.call("help", {}, r.ctx(session("some-client", "old")))).late_results).toHaveLength(1);
  });

  it("a second live session of the same client does not take the late result", async () => {
    const r = await rig();
    const slow = r.toolset.call("slow", { ms: 70_000 }, r.ctx(session("some-client", "win-a")));
    await tick(50_000);
    const id = parsed(await slow).call_id;
    await tick(20_000);
    await ended(r, id);
    expect(parsed(await r.toolset.call("help", {}, r.ctx(session("some-client", "win-b")))).late_results).toBeUndefined();
    const own = parsed(await r.toolset.call("help", {}, r.ctx(session("some-client", "win-a"))));
    expect((own.late_results as { call_id: string }[]).map((x) => x.call_id)).toEqual([id]);
  });

  it("another client never sees it", async () => {
    const r = await rig();
    const slow = r.toolset.call("slow", { ms: 70_000 }, r.ctx(session("client-a")));
    await tick(50_000);
    const id = parsed(await slow).call_id;
    await tick(20_000);
    await ended(r, id);
    expect(parsed(await r.toolset.call("help", {}, r.ctx(session("client-b", "s2")))).late_results).toBeUndefined();
    expect(parsed(await r.toolset.call("help", {}, r.ctx(session("client-a", "s2", "remote")))).late_results).toBeUndefined();
  });
});

describe("Toolset.call: same-call hints and the audit log", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("an identical write running is executed again and answered with a hint", async () => {
    const r = await rig();
    const s = session("some-client");
    const first = r.toolset.call("wslow", { ms: 10_000, tag: "a" }, r.ctx(s));
    await tick(1_000);
    const second = r.toolset.call("wslow", { tag: "a", ms: 10_000 }, r.ctx(s));
    await tick(10_000);
    const a = parsed(await first);
    const b = parsed(await second);
    expect(r.ran.wslow).toBe(2);
    expect(a.hints).toBeUndefined();
    const id = (await r.core.audit.query({ limit: 100 })).filter((x) => x.tool === "wslow").map((x) => x.call_id).filter((x) => x !== undefined);
    expect(b.hints).toEqual([expect.stringContaining("The same call is running (call_id ")]);
    expect(id).toHaveLength(2);
    expect(String((b.hints as string[])[0])).toContain(id.find((x) => (b.hints as string[])[0]!.includes(x!))!);
  });

  it("a write that ended less than 30 s ago is hinted too, with its age; after 30 s there is no hint", async () => {
    const r = await rig();
    const s = session("some-client");
    const first = r.toolset.call("wslow", { ms: 100, tag: "b" }, r.ctx(s));
    await tick(200);
    await first;
    const p = r.toolset.call("wslow", { ms: 100, tag: "b" }, r.ctx(s));
    await tick(200);
    expect((parsed(await p).hints as string[])[0]).toMatch(/^The same call ended \d+ s ago \(call_id call_[0-9a-f]{12}\)$/);
    await tick(31_000);
    const q = r.toolset.call("wslow", { ms: 100, tag: "b" }, r.ctx(s));
    await tick(200);
    expect(parsed(await q).hints).toBeUndefined();
  });

  it("an identical read gets no hint", async () => {
    const r = await rig();
    const s = session("some-client");
    const a = r.toolset.call("slow", { ms: 5_000, tag: "a" }, r.ctx(s));
    await tick(1_000);
    const b = r.toolset.call("slow", { ms: 5_000, tag: "a" }, r.ctx(s));
    await tick(5_000);
    expect(parsed(await a).hints).toBeUndefined();
    expect(parsed(await b).hints).toBeUndefined();
    expect(r.ran.slow).toBe(2);
  });

  it("another client's identical write is not the same call", async () => {
    const r = await rig();
    const a = r.toolset.call("wslow", { ms: 5_000 }, r.ctx(session("client-a")));
    await tick(1_000);
    const b = r.toolset.call("wslow", { ms: 5_000 }, r.ctx(session("client-b", "s2")));
    await tick(5_000);
    await a;
    expect(parsed(await b).hints).toBeUndefined();
  });

  it("audit records carry call_id, same_as for a repeated write, and late: true when finished after still_running", async () => {
    const r = await rig();
    const s = session("some-client");
    const w1 = r.toolset.call("wslow", { ms: 70_000, tag: "c" }, r.ctx(s));
    await tick(1_000);
    const w2 = r.toolset.call("wslow", { ms: 70_000, tag: "c" }, r.ctx(s));
    await tick(50_000);
    const id1 = parsed(await w1).call_id as string;
    const id2 = parsed(await w2).call_id as string;
    await tick(30_000);
    await ended(r, id1);
    await ended(r, id2);
    const recs = await vi.waitFor(async () => {
      const found = (await r.core.audit.query({ limit: 100 })).filter((x) => x.tool === "wslow");
      expect(found).toHaveLength(2);
      return found;
    });
    const first = recs.find((x) => x.call_id === id1)!;
    const second = recs.find((x) => x.call_id === id2)!;
    expect(first).toMatchObject({ late: true });
    expect(first.same_as).toBeUndefined();
    expect(second).toMatchObject({ late: true, same_as: id1 });
    expect(id1).toMatch(/^call_[0-9a-f]{12}$/);
  });
});

describe("Toolset.call: read_url past the answer budget", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("answers still_running at 50 s with its steps, goes on, and the late result has the render step with its stages", async () => {
    const html = `<html><body><article>${"<p>Rendered text of the page, long enough. </p>".repeat(20)}</article></body></html>`;
    let started = false;
    const renderer: Renderer = {
      id: "local", label: "this computer's browser",
      render: async (req) => {
        started = true;
        req.onProgress?.("rendering app.example.test");
        await later(60_000, undefined);
        return { final_url: req.url, status: 200, challenge: "none", kind: "html", html, stages: [{ stage: "load", ms: 1_000 }, { stage: "wait_text", ms: 58_000, chars: 812 }] };
      },
    };
    const r = await rig({ renderers: [renderer], respond: () => ({ status: 200, text: "<html><body>Loading...</body></html>", headers: { "content-type": "text/html" } }) });
    const s = session("some-client");
    const read = r.toolset.call("read_url", { url: "https://app.example.test/", render: "always" }, r.ctx(s));
    await vi.waitFor(() => { expect(started).toBe(true); });   // real I/O comes first; the render's 60 s then run on the fake clock
    await tick(50_000);
    const first = parsed(await read);
    expect(first).toMatchObject({ ok: false, cause: "still_running", tool: "read_url" });
    const steps = first.steps as { step: string }[];
    expect(steps.length).toBeGreaterThan(0);
    expect(first.step).toEqual(expect.stringContaining("app.example.test"));
    await tick(15_000);
    await ended(r, first.call_id);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    const late = (next.late_results as { call_id: string; ok: boolean; summary: string }[])[0]!;
    expect(late).toMatchObject({ call_id: first.call_id, ok: true });
    const full = await r.toolset.calls.get(first.call_id as string)!.finished!;
    const env = full.env as unknown as { steps: { step: string; stages?: unknown[] }[]; via: string };
    expect(env.via).toBe("local");
    const render = env.steps.find((x) => x.step === "render")!;
    expect(render.stages).toEqual([{ stage: "load", ms: 1_000 }, { stage: "wait_text", ms: 58_000, chars: 812 }]);
  });
});

describe("Toolset.call: one progress path", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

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

  it("a waiting trade reports its approval step through the tracker only (one notification every 5 s)", async () => {
    const r = await rig({ builtin: { "broker.yaml": DEF }, builtinModules: { broker }, secrets: { "broker.default.token": "fakeBrokerToken1234567890" }, approvalWaitMs: 12_000 });
    const got: ProgressUpdate[] = [];
    const call = r.toolset.call("send", ORDER, { ...r.ctx(session("some-client")), progress: (p) => { got.push(p); } });
    await tick(10_500);
    expect(got).toHaveLength(3);                                    // at once, then at 5 s and 10 s
    expect(got.map((p) => p.progress)).toEqual([1, 2, 3]);
    for (const p of got) expect(p.message).toContain("BUY 1 BTCUSDT");
    await tick(2_000);
    expect(parsed(await call)).toMatchObject({ cause: "needs_approval" });
    const after = got.length;
    await tick(20_000);
    expect(got).toHaveLength(after);                                // nothing after the answer
  });

  it("an in-chat approval is not asked once the call answered still_running", async () => {
    // The connector's prepare takes 60 s: the call answers still_running at 50 s and reaches the approval at 60 s.
    const slowBroker: ConnectorModule = { ...broker, prepare: async (req, ctx) => { await later(60_000, undefined); return broker.prepare!(req, ctx); } };
    const s = await connect({
      core: { builtin: { "broker.yaml": DEF }, builtinModules: { broker: slowBroker }, secrets: { "broker.default.token": "fakeBrokerToken1234567890" }, clock: timerClock, approvalWaitMs: 5_000 },
      client: { capabilities: { elicitation: {} } },
      register: (toolset, core) => registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    });
    const call = s.client.callTool({ name: "send", arguments: ORDER }, CallToolResultSchema, { timeout: 1_000_000 });
    await tick(50_000);
    expect(JSON.parse(textOf(await call as CallToolResult))).toMatchObject({ cause: "still_running" });
    await tick(15_000);
    expect(s.received.map((x) => x.method)).not.toContain("elicitation/create");
  });
});

describe("Toolset.call: answer now, keep working", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("answerNow renders the envelope with call_id; one audit record at the end, with late: true", async () => {
    const r = await rig();
    const s = session("some-client");
    const first = parsed(await r.toolset.call("ask", { ms: 10_000, again: true }, r.ctx(s)));
    const id = first.call_id as string;
    expect(Object.keys(first).slice(0, 3)).toEqual(["ok", "cause", "call_id"]);
    expect(first).toMatchObject({ ok: false, cause: "needs_decision", dialog: { dialog_id: "dlg_1", type: "confirm" }, next_steps: ["browser_dialog answer {dialog_id, accept}"] });
    expect(id).toMatch(/^call_[0-9a-f]{12}$/);
    expect(r.answers).toEqual([true, false]);
    expect(r.toolset.calls.get(id)!.tool).toBe("ask");
    expect((await r.core.audit.query({ limit: 100 })).filter((x) => x.tool === "ask")).toEqual([]);   // nothing is recorded early
    await tick(10_000);
    await ended(r, id);
    const recs = await vi.waitFor(async () => {
      const found = (await r.core.audit.query({ limit: 100 })).filter((x) => x.tool === "ask");
      expect(found).toHaveLength(1);
      return found;
    });
    expect(recs[0]).toMatchObject({ call_id: id, late: true, result: { ok: true } });
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(next.late_results).toEqual([{ call_id: id, tool: "ask", ok: true, summary: expect.stringContaining("ask answered later"), size: expect.any(Number) }]);
    expect(parsed(await r.toolset.call("call_result", { call_id: id }, r.ctx(s)))).toMatchObject({ ok: true, data: "ask answered later" });
  });

  it("inside a sequence, a step's answerNow answers the sequence with step and call_id; the sequence goes on, and its full answer arrives as a late result", async () => {
    const r = await rig();
    const s = session("some-client");
    const first = parsed(await r.toolset.call("sequence", { calls: [{ tool: "help" }, { tool: "ask", args: { ms: 10_000 } }, { tool: "wslow", args: { ms: 1_000 } }] }, r.ctx(s)));
    const id = first.call_id as string;
    expect(Object.keys(first).slice(0, 4)).toEqual(["ok", "cause", "step", "call_id"]);
    expect(first).toMatchObject({ ok: false, cause: "needs_decision", step: "step 2/3: ask", dialog: { dialog_id: "dlg_1" } });
    expect(r.toolset.calls.get(id)!.tool).toBe("sequence");
    await tick(10_000);
    await vi.waitFor(() => { expect(r.ran.wslow).toBe(1); });          // the sequence went on after the early answer
    await tick(1_000);
    await ended(r, id);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: id, tool: "sequence", ok: true })]);
    const whole = parsed(await r.toolset.call("call_result", { call_id: id }, r.ctx(s)));
    expect(whole).toMatchObject({ ok: true, ran: 3 });
    expect(whole.data).toEqual([
      expect.objectContaining({ i: 0, tool: "help", ok: true }),
      expect.objectContaining({ i: 1, tool: "ask", ok: true, data: "ask answered later" }),
      expect.objectContaining({ i: 2, tool: "wslow", ok: true }),
    ]);
    const seq = await vi.waitFor(async () => {
      const found = (await r.core.audit.query({ limit: 100 })).filter((x) => x.tool === "sequence");
      expect(found).toHaveLength(1);
      return found[0]!;
    });
    expect(seq).toMatchObject({ call_id: id, late: true });
  });

  it("inside a batch, likewise; the other items' results come with the late result", async () => {
    const r = await rig();
    const s = session("some-client");
    const first = parsed(await r.toolset.call("batch", { calls: [{ tool: "slow", args: { ms: 5_000 } }, { tool: "rask", args: { ms: 10_000 } }] }, r.ctx(s)));
    const id = first.call_id as string;
    expect(first).toMatchObject({ ok: false, cause: "needs_decision", step: "item 2/2: rask", dialog: { dialog_id: "dlg_1" } });
    expect(r.toolset.calls.get(id)!.tool).toBe("batch");
    await tick(10_000);
    await ended(r, id);
    const next = parsed(await r.toolset.call("help", {}, r.ctx(s)));
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: id, tool: "batch", ok: true })]);
    const whole = parsed(await r.toolset.call("call_result", { call_id: id }, r.ctx(s)));
    expect(whole.data).toEqual([
      expect.objectContaining({ i: 0, tool: "slow", ok: true, data: "xxxxx" }),
      expect.objectContaining({ i: 1, tool: "rask", ok: true, data: "rask answered later" }),
    ]);
  });

  it("a write's paging hint points to call_result with the offset; so does a pageByCallResult read", async () => {
    const r = await rig();
    const s = session("some-client");
    for (const tool of ["wlist", "rlist"]) {
      const out = parsed(await r.toolset.call(tool, { max_chars: 2000 }, r.ctx(s)));
      const page = out.page as { next_offset: number; hint: string };
      expect(page.next_offset).toBeGreaterThan(0);
      const rec = (await r.core.audit.query({ limit: 100 })).find((x) => x.tool === tool)!;
      const id = rec.call_id!;
      expect(page.hint).toContain(`call_result {"call_id": "${id}", "offset": ${page.next_offset}}`);
      expect(page.hint).not.toContain("offset=");
      // The kept answer pages on: the next part, and its hint names the same call again.
      const two = parsed(await r.toolset.call("call_result", { call_id: id, offset: page.next_offset, max_chars: 2000 }, r.ctx(s)));
      const next = two.page as { offset: number; next_offset: number; hint: string };
      expect(next.offset).toBe(page.next_offset);
      expect(next.hint).toContain(`call_result {"call_id": "${id}", "offset": ${next.next_offset}}`);
    }
    expect(String((parsed(await r.toolset.call("wlist", { max_chars: 2000 }, r.ctx(s))).page as { hint: string }).hint)).toContain("write");
    // A plain read still pages by calling it again.
    const plain = parsed(await r.toolset.call("plist", { max_chars: 2000 }, r.ctx(s)));
    expect((plain.page as { hint: string }).hint).toContain("offset=next_offset");
  });

  it("a long sequence answer with write steps pages by call_result, never by sending the sequence again", async () => {
    const r = await rig();
    const s = session("some-client");
    const out = parsed(await r.toolset.call("sequence", { calls: Array.from({ length: 20 }, () => ({ tool: "wtiny" })), max_chars: 2000 }, r.ctx(s)));
    expect(out).toMatchObject({ ok: true, ran: 20 });
    const page = out.page as { next_offset: number; hint: string };
    expect(page.next_offset).toBeGreaterThan(0);
    const id = (await r.core.audit.query({ limit: 100 })).find((x) => x.tool === "sequence")!.call_id!;
    expect(page.hint).toContain(`call_result {"call_id": "${id}", "offset": ${page.next_offset}}`);
    expect(page.hint).not.toContain("offset=");
    expect(r.toolset.calls.get(id)!.tool).toBe("sequence");
  });

  it("a pageByCallResult tool run through use keeps the call_result hint", async () => {
    const r = await rig();
    const s = session("some-client");
    const out = parsed(await r.toolset.call("use", { tool: "rlist", args: { max_chars: 2000 } }, r.ctx(s)));
    const page = out.page as { next_offset: number; hint: string };
    expect(page.next_offset).toBeGreaterThan(0);
    // use's one audit record is the inner tool's (it carries the audit_id), with the use call's id.
    const id = (await r.core.audit.query({ limit: 100 })).find((x) => x.tool === "rlist")!.call_id!;
    expect(r.toolset.calls.get(id)!.tool).toBe("use");
    expect(page.hint).toContain(`call_result {"call_id": "${id}", "offset": ${page.next_offset}}`);
  });

  it("meta reaches the handler and is not in the audit note", async () => {
    let seen: Record<string, unknown> | undefined;
    const c = await connect({
      core: { clock: timerClock },
      register: (toolset) => toolset.register({
        name: "metaecho", description: "metaecho", readOnly: true, auditArgs: ["tag"], input: { tag: { type: "string" } },
        async handler(_a, t) { seen = t.meta; return { ok: true, data: "seen" }; },
      }),
    });
    const r = await c.client.callTool({ name: "metaecho", arguments: { tag: "x" }, _meta: { "example/conversation": "conv-meta-value-7f3a" } }, CallToolResultSchema);
    expect(JSON.parse(text(r as CallToolResult))).toMatchObject({ ok: true, data: "seen" });
    expect(seen).toMatchObject({ "example/conversation": "conv-meta-value-7f3a" });
    const recs = await vi.waitFor(async () => {
      const found = (await c.core.audit.query({ limit: 100 })).filter((x) => x.tool === "metaecho");
      expect(found).toHaveLength(1);
      return found;
    });
    expect(recs[0]!.note).toBe('args {"tag":"x"}');
    expect(JSON.stringify(recs)).not.toContain("conv-meta-value-7f3a");
  });
});
