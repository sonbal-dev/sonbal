import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../../src/core/index.js";
import type { SessionInfo } from "../../../src/core/types.js";
import { clientKey } from "../../../src/mcp/calls/tracker.js";
import { Session } from "../../../src/mcp/session.js";
import type { ToolCtx } from "../../../src/mcp/toolset.js";
import { browserSpec } from "../../../src/mcp/tools/browser/index.js";
import { tabsSpec } from "../../../src/mcp/tools/browser/tabs.js";
import { BROWSER_CONTROL } from "../../../src/node-link.js";
import { HubBrowsers } from "../../../src/server/browser-route.js";
import { JobHub } from "../../../src/server/jobs.js";
import type { NodeRecord } from "../../../src/server/nodes.js";
import { testCore } from "../../helpers/test-core.js";

class FakeRes extends EventEmitter {
  destroyed = false; writableEnded = false;
  writeHead(): this { return this; }
  write(): boolean { return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const node = (id: string): NodeRecord => ({ id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: [BROWSER_CONTROL, "browser.own"], version: "0.1.0" });
const remote: SessionInfo = { id: "s1", client: "claude-ai", route: "remote", capabilities: {} };
const key = { client: clientKey(remote), name: "default" };

const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); vi.restoreAllMocks(); });

async function setup(nodes: string[], answer: (tool: string, args: Record<string, unknown>) => unknown = () => ({ ok: true, data: { ok: 1 }, browser: "Chrome 157 (your browser)" })) {
  const core = await testCore();
  cores.push(core);
  const jobs = new JobHub({ clock: core.clock });
  const streams = new Map<string, FakeRes>();
  for (const id of nodes) { const r = new FakeRes(); streams.set(id, r); jobs.connect(node(id), r as unknown as ServerResponse); }
  core.nodeJobs = jobs;
  core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => false, clock: core.clock });
  const sent: { nodeId: string; tool: string; args: Record<string, unknown> }[] = [];
  vi.spyOn(jobs, "send").mockImplementation(async (nodeId, _kind, args) => {
    const a = args as { tool: string; args: Record<string, unknown> };
    sent.push({ nodeId, tool: a.tool, args: a.args });
    return answer(a.tool, a.args);
  });
  const spec = browserSpec(tabsSpec(core), core);
  const t: ToolCtx = { session: new Session(remote), requestId: 1, resent: false };
  return { core, sent, streams, call: (a: Record<string, unknown>) => spec.handler(a, t) };
}

describe("browser_tabs on a hub", () => {
  it("use_node ends the old PC session first, then rebinds", async () => {
    const s = await setup(["a", "b"]);
    const first = await s.call({ action: "list" });
    expect(first.ok).toBe(true);
    const old = s.sent[0]!.nodeId;
    const other = old === "a" ? "b" : "a";
    const env = await s.call({ action: "use_node", node: `pc-${other}` });
    expect(env).toMatchObject({ ok: true, data: { backend: { kind: "node", node: `pc-${other}` } } });
    expect(s.sent[1]).toMatchObject({ nodeId: old, tool: "browser_tabs", args: { action: "end" } });
    expect(s.core.hubBrowsers!.bound(key)).toMatchObject({ nodeId: other });
    await s.call({ action: "list" });
    expect(s.sent[2]!.nodeId).toBe(other);
    expect(env.hints).toEqual([expect.stringContaining("the tabs it opened there closed")]);
  });

  it("use_node on a session with no browser yet ends nothing and says nothing about old tabs", async () => {
    const s = await setup(["a", "b"]);
    const env = await s.call({ action: "use_node", node: "pc-b" });
    expect(env).toMatchObject({ ok: true, data: { backend: { kind: "node", node: "pc-b" } } });
    expect(JSON.stringify(env.hints ?? [])).not.toContain("old browser");
    expect(s.sent).toHaveLength(0);
  });

  it("use_node refuses an unknown name and changes nothing", async () => {
    const s = await setup(["a"]);
    await s.call({ action: "list" });
    const env = await s.call({ action: "use_node", node: "nope" });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(env.error)).toContain("pc-a");
    expect(s.sent).toHaveLength(1);
    expect(await s.call({ action: "use_node" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("use_node on a local daemon is bad_request", async () => {
    const core = await testCore();
    cores.push(core);
    const spec = browserSpec(tabsSpec(core), core);
    const t: ToolCtx = { session: new Session({ ...remote, route: "local" }), requestId: 1, resent: false };
    expect(await spec.handler({ action: "use_node", node: "x" }, t)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("use_node works on a hub") });
  });

  it("status answers with the PC offline, and says so", async () => {
    const s = await setup(["a"]);
    await s.call({ action: "list" });
    s.streams.get("a")!.end();
    const env = await s.call({ action: "status" });
    expect(env).toMatchObject({ ok: true, data: { backend: { kind: "node", node: "pc-a", online: false } } });
    expect(s.sent).toHaveLength(1);
  });

  it("status with the PC online adds the PC's status under the backend", async () => {
    const s = await setup(["a"], (tool, args) => (args.action === "status" ? { ok: true, data: { session: "default", backend: "Chrome 157 (your browser)", tabs: [{ tab: 1 }] }, next_steps: ["Check this first."] } : { ok: true, data: {} }));
    await s.call({ action: "list" });
    const env = await s.call({ action: "status" });
    expect(env).toMatchObject({ ok: true, data: { session: "default", tabs: [{ tab: 1 }], backend: { kind: "node", node: "pc-a", online: true, browser: "Chrome 157 (your browser)" } } });
    expect(s.sent[1]).toMatchObject({ tool: "browser_tabs", args: { action: "status" } });
  });

  it("status and end without a binding answer without picking a backend", async () => {
    const s = await setup(["a"]);
    expect(await s.call({ action: "status" })).toMatchObject({ ok: true, data: { backend: { kind: "none" } } });
    expect(await s.call({ action: "end" })).toMatchObject({ ok: true, data: { ended: false } });
    expect(s.sent).toHaveLength(0);
    expect(s.core.hubBrowsers!.bound(key)).toBeUndefined();
  });

  it("end forwards, then releases the binding", async () => {
    const s = await setup(["a"]);
    await s.call({ action: "list" });
    const env = await s.call({ action: "end" });
    expect(env.ok).toBe(true);
    expect(s.sent[1]).toMatchObject({ tool: "browser_tabs", args: { action: "end" } });
    expect(s.core.hubBrowsers!.bound(key)).toBeUndefined();
  });
});
