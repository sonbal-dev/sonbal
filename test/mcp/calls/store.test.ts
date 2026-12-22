// Restart persistence (RV5) and shim-resend matching: calls that answered still_running survive a restart as
// interrupted, and a resent request finds its first try instead of running again.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import type { Logger } from "../../../src/core/log.js";
import type { Clock, Envelope } from "../../../src/core/types.js";
import { CallStore, type PersistedCall } from "../../../src/mcp/calls/store.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { ECHO, testCore } from "../../helpers/test-core.js";

const timerClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));
const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse(textOf(r)) as Record<string, unknown>;
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const session = (client: string, id = "s1"): Session => new Session({ id, client, route: "local", capabilities: {} });
const log = (): Logger => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) as unknown as Logger;

const entry = (id: string, over: Partial<PersistedCall> = {}): PersistedCall => ({ id, tool: "send", clientKey: "local|c", readOnly: false, startedAt: Date.now(), ...over });

describe("CallStore", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(5_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("round-trips the list through core.kv", async () => {
    const core = await testCore({ clock: timerClock });
    const store = new CallStore(core.kv, log());
    expect(store.load()).toEqual([]);
    const list = [entry("call_a"), entry("call_b", { readOnly: true, tool: "get" })];
    await store.save(list);
    expect(new CallStore(core.kv, log()).load()).toEqual(list);
  });

  it("the stored list expires 24 h after its newest entry", async () => {
    const core = await testCore({ clock: timerClock });
    const store = new CallStore(core.kv, log());
    await store.save([entry("call_a")]);
    await tick(24 * 3_600_000 - 1);
    expect(store.load()).toHaveLength(1);
    await tick(2);
    expect(store.load()).toEqual([]);
  });

  it("a damaged kv file reads as empty without throwing, and the next save works", async () => {
    const core = await testCore({ clock: timerClock });
    mkdirSync(join(core.paths.state, "kv"), { recursive: true });
    writeFileSync(join(core.paths.state, "kv", "calls.json"), "{ torn");
    const l = log();
    const store = new CallStore(core.kv, l);
    expect(store.load()).toEqual([]);
    await store.save([entry("call_a")]);
    expect(store.load()).toHaveLength(1);
  });

  it("a stored value that is not a list, or holds malformed entries, is ignored", async () => {
    const core = await testCore({ clock: timerClock });
    await core.kv.set("calls", "open", JSON.stringify({ nope: 1 }));
    const l = log();
    expect(new CallStore(core.kv, l).load()).toEqual([]);
    expect(l.warn).toHaveBeenCalled();
    await core.kv.set("calls", "open", JSON.stringify([entry("call_ok"), { id: 5 }, null]));
    expect(new CallStore(core.kv, log()).load().map((c) => c.id)).toEqual(["call_ok"]);
  });

  it("expires 24 h after the newest entry's start, not after the save", async () => {
    const core = await testCore({ clock: timerClock });
    const store = new CallStore(core.kv, log());
    await store.save([entry("call_a", { startedAt: Date.now() - 23 * 3_600_000 }), entry("call_b", { startedAt: Date.now() - 22 * 3_600_000 })]);
    await tick(2 * 3_600_000 - 1);
    expect(store.load()).toHaveLength(2);
    await tick(2);
    expect(store.load()).toEqual([]);
  });

  it("a failed save is logged and does not throw", async () => {
    const l = log();
    const store = new CallStore({ get: () => undefined, set: async () => { throw new Error("disk full"); } }, l);
    await expect(store.save([entry("call_a")])).resolves.toBeUndefined();
    expect(l.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });

  it("saves run one at a time, in order", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const store = new CallStore({
      get: () => undefined,
      set: async (_n, _k, v) => { order.push(`start ${JSON.parse(v).length}`); if (order.length === 1) await gate; order.push(`end ${JSON.parse(v).length}`); },
    }, log());
    const a = store.save([entry("1")]);
    const b = store.save([entry("1"), entry("2")]);
    await tick(0);
    expect(order).toEqual(["start 1"]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  });
});

interface Rig { core: Core; toolset: Toolset; runs: Record<string, number>; ctx(session: Session, resent?: boolean): ToolCtx }

/** A toolset over `core`; a second one over the same core is a daemon restart. */
function rigOver(core: Core): Rig {
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const runs: Record<string, number> = {};
  const tool = (name: string, readOnly: boolean): void => toolset.register({
    name, description: name, readOnly, input: { ms: { type: "integer" } },
    async handler(a): Promise<Envelope> {
      runs[name] = (runs[name] ?? 0) + 1;
      await later(Number(a.ms ?? 0), undefined);
      return { ok: true, data: `${name} done`, ...(readOnly ? {} : { effect: "write" as const }) };
    },
  });
  tool("rd", true);
  tool("wr", false);
  return { core, toolset, runs, ctx: (s, resent = false) => ({ session: s, requestId: 1, resent }) };
}
const answerStill = async (r: Rig, s: Session, tool: string, ms: number): Promise<string> => {
  const call = r.toolset.call(tool, { ms }, r.ctx(s));
  await tick(50_000);
  const out = parsed(await call);
  expect(out.cause).toBe("still_running");
  return out.call_id as string;
};

describe("restart", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(5_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("a write that answered still_running is outcome_unknown after a restart", async () => {
    const core = await testCore({ clock: timerClock });
    const a = rigOver(core);
    const s = session("c");
    const id = await answerStill(a, s, "wr", 100_000);
    const b = rigOver(core);   // the restart
    const out = parsed(await b.toolset.call("call_result", { call_id: id }, b.ctx(session("c", "s2"))));
    expect(out).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(JSON.stringify(out.next_steps)).toContain("audit_query");
  });

  it("a read that answered still_running is safe to send again after a restart", async () => {
    const core = await testCore({ clock: timerClock });
    const a = rigOver(core);
    const id = await answerStill(a, session("c"), "rd", 100_000);
    const b = rigOver(core);
    const out = parsed(await b.toolset.call("call_result", { call_id: id }, b.ctx(session("c", "s2"))));
    expect(out).toMatchObject({ ok: false, cause: "bad_request", error: "The daemon restarted while this read ran; nothing is kept. It is safe to send it again." });
  });

  it("another client does not learn of the interrupted call", async () => {
    const core = await testCore({ clock: timerClock });
    const id = await answerStill(rigOver(core), session("c"), "wr", 100_000);
    const b = rigOver(core);
    const out = parsed(await b.toolset.call("call_result", { call_id: id }, b.ctx(session("other", "s2"))));
    expect(out.cause).toBe("bad_request");
    expect(String(out.error)).toContain("No call");
  });

  it("a call that ended inside its budget is never written", async () => {
    const core = await testCore({ clock: timerClock });
    const set = vi.spyOn(core.kv, "set");
    const a = rigOver(core);
    const call = a.toolset.call("wr", { ms: 1_000 }, a.ctx(session("c")));
    await tick(1_000);
    expect(parsed(await call).ok).toBe(true);
    await tick(0);
    expect(set).not.toHaveBeenCalled();
    expect(core.kv.get("calls", "open")).toBeUndefined();
  });

  it("a call that answered still_running and then finished leaves the stored list", async () => {
    const core = await testCore({ clock: timerClock });
    const a = rigOver(core);
    const id = await answerStill(a, session("c"), "wr", 60_000);
    expect(JSON.parse(core.kv.get("calls", "open")!)).toHaveLength(1);
    await tick(20_000);
    await vi.waitFor(() => { expect(a.toolset.calls.get(id)?.finished).toBeDefined(); });
    await vi.waitFor(() => { expect(JSON.parse(core.kv.get("calls", "open")!)).toEqual([]); });
    const b = rigOver(core);
    expect(parsed(await b.toolset.call("call_result", { call_id: id }, b.ctx(session("c", "s2")))).error).toContain("No call");
  });

  it("entries older than 24 h are dropped on load", async () => {
    const core = await testCore({ clock: timerClock });
    await core.kv.set("calls", "open", JSON.stringify([entry("call_old", { clientKey: "local|c", startedAt: Date.now() - 25 * 3_600_000 })]));
    const b = rigOver(core);
    expect(parsed(await b.toolset.call("call_result", { call_id: "call_old" }, b.ctx(session("c")))).error).toContain("No call");
  });
});

describe("resent requests", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(5_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("a resent write whose first try is still running gets still_running with the same call_id; the handler ran once", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const s = session("c");
    const first = r.toolset.call("wr", { ms: 200_000 }, r.ctx(s));
    await tick(10_000);   // the link broke here; the shim sends it again
    const again = parsed(await r.toolset.call("wr", { ms: 200_000 }, r.ctx(s, true)));
    expect(again.cause).toBe("still_running");
    const id = again.call_id as string;
    expect(r.runs.wr).toBe(1);
    await tick(40_000);
    expect(parsed(await first).call_id).toBe(id);
    const asked = r.toolset.call("call_result", { call_id: id }, r.ctx(s));
    await tick(20_000);
    expect(parsed(await asked).cause).toBe("still_running");
  });

  it("a resent write that finished gets its result; the handler ran once", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const s = session("c");
    const first = r.toolset.call("wr", { ms: 1_000 }, r.ctx(s));
    await tick(1_000);
    const own = textOf(await first);
    const again = await r.toolset.call("wr", { ms: 1_000 }, r.ctx(s, true));
    expect(textOf(again)).toBe(own);
    expect(r.runs.wr).toBe(1);
  });

  it("a resent write after a first try that answered still_running and then ended gets the result and marks it delivered", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const s = session("c");
    const id = await answerStill(r, s, "wr", 60_000);
    await tick(20_000);
    await vi.waitFor(() => { expect(r.toolset.calls.get(id)?.finished).toBeDefined(); });
    const again = parsed(await r.toolset.call("wr", { ms: 60_000 }, r.ctx(s, true)));
    expect(again).toMatchObject({ ok: true, data: "wr done" });
    expect(r.runs.wr).toBe(1);
    expect(r.toolset.calls.get(id)!.delivered).toBe(true);
  });

  it("a resend that answers still_running and whose first try then ends inside its budget leaves a late result", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const s = session("c");
    const first = r.toolset.call("wr", { ms: 20_000 }, r.ctx(s));
    await tick(10_000);
    const again = parsed(await r.toolset.call("wr", { ms: 20_000 }, r.ctx(s, true)));
    expect(again.cause).toBe("still_running");
    await tick(10_000);
    await first;
    const nextCall = r.toolset.call("rd", {}, r.ctx(s));
    await tick(0);
    const next = parsed(await nextCall);
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: again.call_id, tool: "wr", ok: true })]);
  });

  it("a resent request is matched only to a call of the same request id, and the match is logged", async () => {
    const core = await testCore({ clock: timerClock });
    const info = vi.spyOn(core.log, "info");
    const r = rigOver(core);
    const s = session("c");
    const first = r.toolset.call("wr", { ms: 1_000 }, { ...r.ctx(s), requestId: 7 });
    await tick(1_000);
    const own = parsed(await first);
    const other = r.toolset.call("wr", { ms: 1_000 }, { ...r.ctx(s, true), requestId: 8 });   // an identical call of another request
    await tick(1_000);
    expect(parsed(await other)).toMatchObject({ ok: true, data: own.data });   // not matched: the handler ran again
    expect(r.runs.wr).toBe(2);
    const same = await r.toolset.call("wr", { ms: 1_000 }, { ...r.ctx(s, true), requestId: 7 });
    expect(parsed(same)).toEqual(own);
    expect(r.runs.wr).toBe(2);
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/resent wr request matched to its first try call_/));
  });

  it("a resent request does not match a call of another session that has not ended", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const first = r.toolset.call("wr", { ms: 1_000 }, r.ctx(session("c", "s1")));
    await tick(1_000);
    await first;
    const other = r.toolset.call("wr", { ms: 1_000 }, r.ctx(session("c", "s2"), true));
    await tick(1_000);
    await other;
    expect(r.runs.wr).toBe(2);
    r.toolset.calls.sessionEnded("s1");
    await r.toolset.call("wr", { ms: 1_000 }, r.ctx(session("c", "s3"), true));
    expect(r.runs.wr).toBe(2);   // s1 ended just now: its first try is this request's
  });

  it("different arguments, another client or an older first try fall back to the pipeline rule", async () => {
    const r = rigOver(await testCore({ clock: timerClock }));
    const s = session("c");
    const run = async (client: Session, ms: number): Promise<void> => {
      const p = r.toolset.call("rd", { ms }, r.ctx(client, true));
      await tick(ms);
      await p;
    };
    const first = r.toolset.call("rd", { ms: 1_000 }, r.ctx(s));
    await tick(1_000);
    await first;
    expect(r.runs.rd).toBe(1);
    await run(s, 2_000);                    // other arguments: a resent read runs again (the rule)
    expect(r.runs.rd).toBe(2);
    await run(session("other", "s2"), 1_000);   // another client
    expect(r.runs.rd).toBe(3);
    await tick(11 * 60_000);
    await run(s, 1_000);                    // the first try is older than 10 minutes
    expect(r.runs.rd).toBe(4);
  });
});

describe("a resent write that finds no first try is outcome_unknown through the pipeline", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(5_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  const SENDARGS = { connector: "echo", path: "/v1/items", method: "POST", body: { a: 1 } };
  const echoRig = async (): Promise<Rig & { core: Awaited<ReturnType<typeof testCore>> }> => {
    const core = await testCore({ clock: timerClock, user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    return { ...rigOver(core), core };
  };
  const sent = async (r: Rig, args: unknown, s: Session, resent: boolean, requestId = 1): Promise<Record<string, unknown>> =>
    parsed(await r.toolset.call("send", args, { ...r.ctx(s, resent), requestId }));

  it("other arguments, another request id, an older first try and a restart", async () => {
    const r = await echoRig();
    const s = session("c");
    expect(await sent(r, SENDARGS, s, false)).toMatchObject({ ok: true });
    expect(r.core.requests).toHaveLength(1);
    const unknown = (o: Record<string, unknown>): void => { expect(o).toMatchObject({ ok: false, cause: "outcome_unknown" }); expect(r.core.requests).toHaveLength(1); };
    unknown(await sent(r, { ...SENDARGS, body: { a: 2 } }, s, true));    // other arguments
    unknown(await sent(r, SENDARGS, s, true, 2));                         // another request id
    const b = { ...rigOver(r.core) };                                     // a restart: no record of the first try
    unknown(await sent(b, SENDARGS, session("c", "s2"), true));
    await tick(11 * 60_000);
    unknown(await sent(r, SENDARGS, s, true));                            // the first try is older than 10 minutes
  });

  it("the same request id finds its first try: nothing is sent again", async () => {
    const r = await echoRig();
    const s = session("c");
    const own = await sent(r, SENDARGS, s, false);
    expect(await sent(r, SENDARGS, s, true)).toEqual(own);
    expect(r.core.requests).toHaveLength(1);
  });
});
