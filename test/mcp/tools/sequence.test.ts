// sequence: calls in order, $ref between steps, stops at the first failure. Fake tools; nothing waits for real
// except the one test that crosses the answer budget (fake timers).
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import type { Clock, Envelope } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { testCore } from "../../helpers/test-core.js";

const timerClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));
const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const parsed = (r: CallToolResult): Record<string, any> => JSON.parse(textOf(r));
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const SECRET = "sk-test-secret-value-123456";

interface Rig { core: Core; toolset: Toolset; seen: Array<{ tool: string; args: Record<string, unknown> }>; ctx(over?: Partial<ToolCtx>): ToolCtx }

async function rig(): Promise<Rig> {
  const core = await testCore({ clock: timerClock });
  core.redactor.register(SECRET);
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const seen: Rig["seen"] = [];
  const fake = (name: string, readOnly: boolean, make: (a: Record<string, unknown>) => Envelope | Promise<Envelope>): void => toolset.register({
    name, description: name, readOnly, auditArgs: ["price", "token", "ms"],
    input: { price: { type: "number" }, token: { type: "string" }, ms: { type: "integer" } },
    async handler(a): Promise<Envelope> { seen.push({ tool: name, args: a }); return make(a); },
  });
  fake("quote", true, () => ({ ok: true, data: { price: 101, rows: [{ id: "a" }] } }));
  fake("leak", true, () => ({ ok: true, data: { token: SECRET } }));
  fake("place", false, (a) => ({ ok: true, data: { placed: a.price ?? null, token: a.token ?? null } }));
  fake("boom", true, () => ({ ok: false, error: "nope", cause: "upstream_error" }));
  fake("gate", false, () => ({ ok: false, error: "approve me", cause: "needs_approval" }));
  fake("pause", true, async (a) => { await later(Number(a.ms ?? 0), undefined); return { ok: true, data: "done" }; });
  const session = new Session({ id: "s1", client: "some-client", route: "local", capabilities: {} });
  return { core, toolset, seen, ctx: (over = {}) => ({ session, requestId: 1, resent: false, ...over }) };
}
const run = (r: Rig, calls: unknown, over: Partial<ToolCtx> = {}) => r.toolset.call("sequence", { calls }, r.ctx(over)).then(parsed);

describe("sequence", () => {
  it("runs in order and passes $ref values", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "quote" }, { tool: "place", args: { price: { $ref: "0.data.price" } } }]);
    expect(out).toMatchObject({ ok: true, ran: 2, sequence_id: expect.stringMatching(/^seq_[0-9a-f]{12}$/) });
    expect(out.stopped_at).toBeUndefined();
    expect(r.seen.map((s) => s.tool)).toEqual(["quote", "place"]);
    expect(r.seen[1]!.args.price).toBe(101);
    expect(out.data.map((x: { i: number }) => x.i)).toEqual([0, 1]);
    expect(out.data[1]).toMatchObject({ tool: "place", ok: true, data: { placed: 101 } });
  });

  it("stops at the first failure and marks the rest not_executed", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "quote" }, { tool: "boom" }, { tool: "place" }, { tool: "place" }]);
    expect(out).toMatchObject({ ok: false, ran: 2, stopped_at: 1, cause: "upstream_error" });
    expect(out.stopped_because).toEqual(expect.any(String));
    expect(out.data[1]).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(out.data.slice(2)).toEqual([{ i: 2, tool: "place", ok: false, cause: "not_executed" }, { i: 3, tool: "place", ok: false, cause: "not_executed" }]);
    expect(r.seen.map((s) => s.tool)).toEqual(["quote", "boom"]);
  });

  it("an optional failing step does not stop it", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "boom", optional: true }, { tool: "place" }, { tool: "boom", optional: true }]);
    expect(out).toMatchObject({ ok: true, ran: 3 });
    expect(out.data.map((x: { ok: boolean }) => x.ok)).toEqual([false, true, false]);
  });

  it("stops on needs_approval and does not run later steps, even when optional", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "gate", optional: true }, { tool: "place" }]);
    expect(out).toMatchObject({ ok: false, ran: 1, stopped_at: 0 });
    expect(out.data[0]).toMatchObject({ cause: "needs_approval" });
    expect(out.data[1]).toMatchObject({ cause: "not_executed" });
    expect(r.seen.map((s) => s.tool)).toEqual(["gate"]);
  });

  it("$ref forward, out of range, into a not-run step, or a missing path -> bad_request at that step, nothing sent", async () => {
    for (const ref of ["1.data", "7.data", "0.data.nope"]) {
      const r = await rig();
      const out = await run(r, [{ tool: "quote" }, { tool: "place", args: { price: { $ref: ref } } }, { tool: "place" }]);
      expect(out, ref).toMatchObject({ ok: false, ran: 1, stopped_at: 1 });
      expect(out.data[1]).toMatchObject({ ok: false, cause: "bad_request" });
      expect(out.data[1].error).toContain(ref);
      expect(r.seen.map((s) => s.tool)).toEqual(["quote"]);
    }
    const r = await rig();   // a step that did not run (stopped earlier) cannot be referenced, and a first-step $ref is forward
    const first = await run(r, [{ tool: "place", args: { price: { $ref: "0.data" } } }]);
    expect(first).toMatchObject({ ok: false, stopped_at: 0 });
    expect(r.seen).toEqual([]);
  });

  it("a $ref that carries a registered key refuses that step: nothing is sent, the key is shown nowhere", async () => {
    const r = await rig();
    const res = await r.toolset.call("sequence", { calls: [{ tool: "leak" }, { tool: "place", args: { token: { $ref: "0.data.token" } } }] }, r.ctx());
    const out = parsed(res);
    expect(out).toMatchObject({ ok: false, stopped_at: 1 });
    expect(out.data[1]).toMatchObject({ cause: "bad_request", error: expect.stringContaining("a $ref carries a registered key; keys are not passed between steps") });
    expect(r.seen.map((s) => s.tool)).toEqual(["leak"]);
    expect(textOf(res)).not.toContain(SECRET);
    expect(JSON.stringify(await r.core.audit.query({ limit: 100 }))).not.toContain(SECRET);
    // also inside a larger value
    const r2 = await rig();
    const o2 = await run(r2, [{ tool: "leak" }, { tool: "place", args: { token: { $ref: "0.data" } } }]);
    expect(o2.data[1]).toMatchObject({ cause: "bad_request" });
    expect(r2.seen.map((s) => s.tool)).toEqual(["leak"]);
  });

  it("a later step that did not run after a write cannot promise a safe resend; a first-step not_executed can", async () => {
    const r = await rig();
    r.toolset.register({ name: "busy", description: "busy", readOnly: true, input: {}, handler: async () => ({ ok: false, error: "line busy", cause: "not_executed", next_steps: ["It is safe to send this call again."] }) });
    const out = await run(r, [{ tool: "place", args: { price: 5 } }, { tool: "busy" }, { tool: "quote" }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 1, cause: "upstream_error" });
    expect(out.error).toContain("Step 0 ran");
    expect(out.next_steps).toEqual(["Step 0 ran; send only the steps from 1 on (check the audit log first)."]);
    expect(JSON.stringify(out.next_steps)).not.toContain("safe to send");
    const first = await run(r, [{ tool: "busy" }, { tool: "quote" }]);
    expect(first).toMatchObject({ ok: false, stopped_at: 0, cause: "not_executed", next_steps: ["It is safe to send this call again."] });
  });

  it("a needs_approval stop after a write keeps the step's own advice and never says to send the step again", async () => {
    const r = await rig();
    r.toolset.register({ name: "gate2", description: "g", readOnly: false, input: {}, handler: async () => ({ ok: false, error: "approve", cause: "needs_approval", next_steps: ["Read the outcome with approval_result(abc)."] }) });
    const out = await run(r, [{ tool: "place" }, { tool: "gate2" }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 1, cause: "needs_approval" });
    expect(out.next_steps).toEqual(["Step 0 ran.", "Read the outcome with approval_result(abc)."]);
    expect(JSON.stringify(out.next_steps)).not.toContain("send only the steps");
  });

  it("a step refused before sending does not count as ran: a later not_executed keeps its safe-resend advice", async () => {
    const r = await rig();
    r.toolset.register({ name: "busy", description: "busy", readOnly: true, input: {}, handler: async () => ({ ok: false, error: "line busy", cause: "not_executed", next_steps: ["It is safe to send this call again."] }) });
    const out = await run(r, [{ tool: "quote", args: { max_chars: 1 }, optional: true }, { tool: "busy" }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 1, cause: "not_executed", next_steps: ["It is safe to send this call again."] });
  });

  it("a number carrying a registered key through $ref is refused too", async () => {
    const r = await rig();
    r.core.redactor.register("987654321012");
    r.toolset.register({ name: "num", description: "n", readOnly: true, input: {}, handler: async () => ({ ok: true, data: { n: 987654321012 } }) });
    const res = await r.toolset.call("sequence", { calls: [{ tool: "num" }, { tool: "place", args: { price: { $ref: "0.data.n" } } }] }, r.ctx());
    expect(textOf(res)).toContain("a $ref carries a registered key");   // the masked number makes the answer text not JSON
    expect(r.seen).toEqual([]);
  });

  it("the description says view options go next to calls", async () => {
    const r = await rig();
    expect(r.toolset.list(r.ctx().session).find((x) => x.name === "sequence")!.description).toMatch(/view options.*next to calls, not inside a step/i);
  });

  it("a nested sequence through use is refused and runs nothing", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "use", args: { tool: "sequence", args: { calls: [{ tool: "quote" }] } } }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 0 });
    expect(JSON.stringify(out.data[0])).toContain("cannot contain another sequence");
    expect(r.seen).toEqual([]);
  });

  it("view options inside a step's args are refused for that step", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "quote", args: { max_chars: 10 } }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 0 });
    expect(out.data[0]).toMatchObject({ cause: "bad_request" });
    expect(r.seen).toEqual([]);
  });

  it("an outcome_unknown step stops the sequence even when optional", async () => {
    const r = await rig();
    r.toolset.register({ name: "unsure", description: "u", readOnly: false, input: {}, handler: async () => ({ ok: false, error: "?", cause: "outcome_unknown" }) });
    const out = await run(r, [{ tool: "unsure", optional: true }, { tool: "quote" }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 0, cause: "outcome_unknown" });
    expect(r.seen).toEqual([]);
  });

  it("every step's audit record carries the same sequence_id", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "quote" }, { tool: "place", args: { price: 1 } }, { tool: "quote" }]);
    const recs = (await r.core.audit.query({ limit: 100 })).filter((x) => ["quote", "place"].includes(x.tool ?? ""));
    expect(recs).toHaveLength(3);
    for (const x of recs) expect(x.sequence_id).toBe(out.sequence_id);
    expect(new Set(recs.map((x) => x.call_id)).size).toBe(1);   // all steps belong to the one tracked call
  });

  it("refuses a nested sequence step, and other tools are not refused", async () => {
    const r = await rig();
    const out = await run(r, [{ tool: "quote" }, { tool: "sequence", args: { calls: [{ tool: "quote" }] } }, { tool: "quote" }]);
    expect(out).toMatchObject({ ok: false, stopped_at: 1 });
    expect(out.data[1]).toMatchObject({ cause: "bad_request" });
    expect(r.seen).toHaveLength(1);
  });

  it("takes 1 to 20 calls with a tool name each", async () => {
    const r = await rig();
    expect(await run(r, [])).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await run(r, Array.from({ length: 21 }, () => ({ tool: "quote" })))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await run(r, [{ tool: "quote" }, { args: {} }])).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.seen).toEqual([]);
  });

  it("is listed without readOnlyHint and is a core tool name", async () => {
    const r = await rig();
    const t = r.toolset.list(r.ctx().session).find((x) => x.name === "sequence")!;
    expect(t.annotations?.readOnlyHint).toBe(false);
    const { CORE_TOOL_NAMES } = await import("../../../src/mcp/toolset.js");
    expect(CORE_TOOL_NAMES).toContain("sequence");
  });

  describe("a resent request not matched to its first try", () => {
    it("with a step that is not read-only answers outcome_unknown and runs nothing", async () => {
      const r = await rig();
      const out = await run(r, [{ tool: "quote" }, { tool: "place" }], { resent: true });
      expect(out).toMatchObject({ ok: false, cause: "outcome_unknown", next_steps: ["Check the audit log (audit_query) for sequence steps before sending it again."] });
      expect(r.seen).toEqual([]);
    });
    it("of read-only steps runs again", async () => {
      const r = await rig();
      const out = await run(r, [{ tool: "quote" }, { tool: "quote" }], { resent: true });
      expect(out).toMatchObject({ ok: true, ran: 2 });
      expect(r.seen).toHaveLength(2);
    });
  });
});

describe("sequence past the answer budget", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("still_running lists the finished steps and the running one", async () => {
    const r = await rig();
    const p = r.toolset.call("sequence", { calls: [{ tool: "quote" }, { tool: "pause", args: { ms: 70_000 } }, { tool: "place" }] }, r.ctx());
    // The audit write of each step is real I/O: wait for it before moving the clock on.
    await vi.waitFor(() => { expect(r.seen.map((x) => x.tool)).toEqual(["quote", "pause"]); });
    await vi.advanceTimersByTimeAsync(51_000);
    const first = parsed(await p);
    expect(first).toMatchObject({ ok: false, cause: "still_running", tool: "sequence", ran: 2, sequence_id: expect.stringMatching(/^seq_/) });
    expect(first.done).toEqual([expect.objectContaining({ i: 0, tool: "quote", ok: true })]);
    expect(first.running).toEqual({ i: 1, tool: "pause" });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(async () => {
      const final = parsed(await r.toolset.call("call_result", { call_id: first.call_id }, r.ctx()));
      expect(final).toMatchObject({ ok: true, ran: 3 });
    });
  });
});
