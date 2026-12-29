// call_result: the result of a call that answered still_running, read later by its call id.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import type { Clock, Envelope } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { SessionSecrets } from "../../../src/web/control/session-secrets.js";
import { testCore } from "../../helpers/test-core.js";

const timerClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const tick = async (ms: number): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
const later = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));
const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse(textOf(r)) as Record<string, unknown>;
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };

interface Rig { core: Core; toolset: Toolset; ctx(session: Session): ToolCtx }

async function rig(): Promise<Rig> {
  const core = await testCore({ clock: timerClock });
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const tool = (name: string, readOnly: boolean, chars: number, effect?: "write"): void => toolset.register({
    name, description: name, readOnly, input: { ms: { type: "integer" } }, view: true,
    async handler(a): Promise<Envelope> {
      await later(Number(a.ms ?? 0), undefined);
      return { ok: true, data: "x".repeat(chars), paging: "chars", ...(effect ? { effect } : {}) };
    },
  });
  tool("slow", true, 5);
  tool("wslow", false, 45_000, "write");
  tool("big", true, 45_000);
  toolset.register({
    name: "pic", description: "pic", readOnly: true, input: { ms: { type: "integer" } }, view: true,
    async handler(a): Promise<Envelope> {
      await later(Number(a.ms ?? 0), undefined);
      return { ok: true, data: "x".repeat(5), _images: [{ mime: "image/png", base64: "QUJD" }] };
    },
  });
  return { core, toolset, ctx: (session) => ({ session, requestId: 1, resent: false }) };
}
const ended = (r: Rig, id: unknown): Promise<void> => vi.waitFor(() => { expect(r.toolset.calls.get(String(id))?.finished).toBeDefined(); });
const session = (client: string, id = "s1"): Session => new Session({ id, client, route: "local", capabilities: {} });

describe("call_result", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it("is a core tool, read-only, with view options", async () => {
    const r = await rig();
    const t = r.toolset.list(session("c")).find((x) => x.name === "call_result");
    expect(t?.annotations?.readOnlyHint).toBe(true);
    expect(JSON.stringify(t?.inputSchema)).toContain("max_chars");
    expect(t?.description?.endsWith("Use it after still_running instead of sending the call again.")).toBe(true);
  });

  it("answers still_running with the current step while the call runs", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 100_000 }, r.ctx(s));
    await tick(50_000);
    const first = parsed(await call);
    const id = first.call_id as string;
    const asked = r.toolset.call("call_result", { call_id: id }, r.ctx(s));
    await tick(20_000);
    expect(parsed(await asked)).toMatchObject({ ok: false, cause: "still_running", call_id: id, tool: "slow" });
  });

  it("waits as long as wait_s says, never longer than the client's own limit", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 300_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    const waited = vi.spyOn(r.toolset.calls, "settled").mockResolvedValue();
    const ms = async (args: Record<string, unknown>): Promise<number> => {
      expect(parsed(await r.toolset.call("call_result", { call_id: id, ...args }, r.ctx(s)))).toMatchObject({ ok: false, cause: "still_running", call_id: id });
      return waited.mock.lastCall![1];
    };
    const most = await ms({});
    expect(await ms({ wait_s: 0 })).toBe(0);
    expect(await ms({ wait_s: 3 })).toBe(3_000);
    expect(await ms({ wait_s: 600 })).toBe(most);
  });

  it("waits for a call that is about to end instead of answering still_running at once", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 60_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    const asked = r.toolset.call("call_result", { call_id: id }, r.ctx(s));
    await tick(11_000);
    expect(parsed(await asked).ok).toBe(true);
  });

  it("returns the finished result as the call would have answered, and marks it delivered", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    const rec = r.toolset.calls.get(id)!;
    const got = await r.toolset.call("call_result", { call_id: id }, r.ctx(s));
    expect(textOf(got)).toBe(textOf(rec.finished!.result));
    expect(rec.delivered).toBe(true);
    expect(parsed(await r.toolset.call("help", {}, r.ctx(s))).late_results).toBeUndefined();
  });

  it("a value a session held stays masked in call_result after the session released it: offset, fields and save (I3)", async () => {
    const r = await rig();
    const HELD = "Held-autofill-Pw-735";
    const secrets = new SessionSecrets(r.core.redactor, "browser-1");
    r.toolset.register({
      name: "snap", description: "snap", readOnly: true, input: { ms: { type: "integer" } }, view: true,
      async handler(a): Promise<Envelope> {
        secrets.hold(HELD, "autofill");
        await later(Number(a.ms ?? 0), undefined);
        return { ok: true, data: { rows: Array.from({ length: 400 }, (_, i) => ({ i, text: `row ${i} ${HELD} ${"y".repeat(60)}` })) } };
      },
    });
    const s = session("c");
    const call = r.toolset.call("snap", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    expect(textOf(r.toolset.calls.get(id)!.finished!.result)).not.toContain(HELD);
    // The browser session ends: its holder lets the value go.
    secrets.release();
    expect(r.core.redactor.redact(HELD)).toBe(HELD);
    for (const view of [{ offset: 5 }, { max_chars: 2000 }, { fields: ["text"] }, { where: { i: [1, 2] } }, {}]) {
      expect(textOf(await r.toolset.call("call_result", { call_id: id, ...view }, r.ctx(s))), JSON.stringify(view)).not.toContain(HELD);
    }
    const saved = parsed(await r.toolset.call("call_result", { call_id: id, save: "snap.json" }, r.ctx(s)));
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
    const file = readFileSync(join(r.core.paths.workspace, "snap.json"), "utf8");
    expect(file).toContain("row 1");
    expect(file).not.toContain(HELD);
  });

  it("pages a finished read with max_chars and gives next_offset", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("big", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    const out = parsed(await r.toolset.call("call_result", { call_id: id, max_chars: 2000 }, r.ctx(s)));
    expect(out.call_id).toBe(id);
    expect((out.page as { next_offset?: number }).next_offset).toBeGreaterThan(0);
    expect(textOf(await r.toolset.call("call_result", { call_id: id, max_chars: 2000 }, r.ctx(s))).length).toBeLessThan(6000);
  });

  it("a write's result is never paged by sending again (noRepeat): the hint names call_result of the same call", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("wslow", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    const out = parsed(await r.toolset.call("call_result", { call_id: id, max_chars: 2000 }, r.ctx(s)));
    const page = out.page as { next_offset: number; hint: string };
    expect(page.next_offset).toBeGreaterThan(0);
    expect(page.hint).toContain("write");
    expect(page.hint).toContain(`call_result {"call_id": "${id}", "offset": ${page.next_offset}}`);
    expect(page.hint).not.toContain("offset=");
  });

  it("a call that saved its own answer names its file when it is asked for a part or a save, and writes nothing again", async () => {
    const r = await rig();
    r.toolset.register({
      name: "saver", description: "saver", readOnly: true, input: {}, view: true,
      async handler(): Promise<Envelope> { await later(60_000, undefined); return { ok: true, data: { saved: "/work/all.json", rows: 900, bytes: 12_000 } }; },
    });
    const s = session("c");
    const call = r.toolset.call("saver", {}, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id;
    await tick(20_000);
    await ended(r, id);
    for (const view of [{ save: "again.json" }, { offset: 100 }]) {
      const out = parsed(await r.toolset.call("call_result", { call_id: id, ...view }, r.ctx(s)));
      expect(out.data).toMatchObject({ saved: "/work/all.json", rows: 900 });
      expect(out.note).toContain("the call saved its whole answer to /work/all.json");
    }
  });

  it("audit_query pages its records, not a longer list inside one of them", async () => {
    const r = await rig();
    const rec = (n: number): unknown => ({ audit_id: `a${n}`, tool: "get", ok: true, args: { wanted: Array.from({ length: 400 }, (_, i) => `field number ${i}`) } });
    vi.spyOn(r.core.audit, "query").mockResolvedValue([rec(1), rec(2), rec(3)] as never);
    const out = parsed(await r.toolset.call("audit_query", { max_chars: 12_000 }, r.ctx(session("c"))));
    expect(out.page).toMatchObject({ total: 3 });
    expect((out.data as { audit_id: string }[])[0]?.audit_id).toBe("a1");
  });

  it("another client gets the unknown-id answer", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    const out = parsed(await r.toolset.call("call_result", { call_id: id }, r.ctx(session("other", "s2"))));
    expect(out).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(out.error)).not.toContain("still");
  });

  it("an unknown id is bad_request", async () => {
    const r = await rig();
    const out = parsed(await r.toolset.call("call_result", { call_id: "call_nope" }, r.ctx(session("c"))));
    expect(out).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a call older than 30 minutes is unknown and points to the audit record", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("slow", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const out = parsed(await r.toolset.call("call_result", { call_id: id }, r.ctx(s)));
    expect(out).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(out.error)).toContain(`audit_query {"text": "${id}"}`);
  });

  it("keeps image blocks when read with view options", async () => {
    const r = await rig();
    const s = session("c");
    const call = r.toolset.call("pic", { ms: 70_000 }, r.ctx(s));
    await tick(50_000);
    const id = parsed(await call).call_id as string;
    await tick(30_000);
    await ended(r, id);
    const out = await r.toolset.call("call_result", { call_id: id, max_chars: 2000 }, r.ctx(s));
    expect(out.content.filter((c) => c.type === "image")).toEqual([{ type: "image", data: "QUJD", mimeType: "image/png" }]);
  });
});
