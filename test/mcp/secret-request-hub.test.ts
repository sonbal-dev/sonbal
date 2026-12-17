import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Core } from "../../src/core/index.js";
import type { Envelope, SessionInfo } from "../../src/core/types.js";
import { clientKey } from "../../src/mcp/calls/tracker.js";
import { liveUseOf } from "../../src/mcp/tools/browser/common.js";
import { hubBrowserCall } from "../../src/server/browser-forward.js";
import { Session } from "../../src/mcp/session.js";
import type { ToolCtx } from "../../src/mcp/toolset.js";
import type { AdminLinks } from "../../src/mcp/tools/common.js";
import { secretRequestTool } from "../../src/mcp/tools/secret-request.js";
import { BROWSER_CONTROL, SITE_REQUEST } from "../../src/node-link.js";
import { HubBrowsers } from "../../src/server/browser-route.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { refuseSiteOffDevice } from "../../src/web/control/secret-input.js";
import { testCore } from "../helpers/test-core.js";

class FakeRes extends EventEmitter {
  destroyed = false; writableEnded = false;
  writeHead(): this { return this; }
  write(): boolean { return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const node = (id: string): NodeRecord => ({ id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: [BROWSER_CONTROL, "browser.own", "open_url"], version: "0.1.0" });
const remote: SessionInfo = { id: "s1", client: "claude-ai", route: "remote", capabilities: {} };
const links: AdminLinks = {
  secretUrl: (c: string, p?: string) => `http://hub.invalid/secret/${c}/${p ?? ""}`, open: async () => false, adminUrl: () => "http://hub.invalid/admin", approvalUrl: () => "http://hub.invalid/approvals",
} as never;

const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); vi.restoreAllMocks(); });

async function setup(nodes: string[], hubBrowser = false) {
  const core = await testCore();
  cores.push(core);
  const jobs = new JobHub({ clock: core.clock });
  for (const id of nodes) jobs.connect(node(id), new FakeRes() as unknown as ServerResponse);
  core.nodeJobs = jobs;
  core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => hubBrowser, clock: core.clock });
  const sent: { nodeId: string; kind: string; args: Record<string, unknown> }[] = [];
  vi.spyOn(jobs, "send").mockImplementation(async (nodeId, kind, args) => {
    sent.push({ nodeId, kind, args: args as Record<string, unknown> });
    return kind === SITE_REQUEST ? { opened_on: "the-pcs-own-hostname", where: "extension" } : undefined;
  });
  const t: ToolCtx = { session: new Session(remote), requestId: 1, resent: false };
  const tool = secretRequestTool(core, links, true);
  return { core, sent, run: (a: Record<string, unknown>) => tool.handler(a, t) };
}

describe("secret_request(site:...) on a hub", () => {
  it("opens the entry page on the bound PC, with the hub's name for it, and the answer holds no link", async () => {
    const s = await setup(["a"]);
    const env = await s.run({ connector: "site:demo", url: "https://example.com/login?token=zzz" });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ nodeId: "a", kind: SITE_REQUEST, args: { site: "demo", url: "https://example.com" } });
    expect(env).toMatchObject({ ok: true, data: { opened: true, opened_on: "pc-a", where: "extension" } });
    expect(JSON.stringify(env)).not.toContain("hub.invalid");
    expect(JSON.stringify(env)).not.toContain("the-pcs-own-hostname");
    expect((env.next_steps as string[]).join(" ")).toContain("the entry page is open on pc-a; the value stays on that PC");
  });

  it("passes the fields asked for to the PC, and refuses a field a site sign-in does not have", async () => {
    const s = await setup(["a"]);
    await s.run({ connector: "site:demo", fields: ["password"] });
    expect(s.sent[0]).toMatchObject({ kind: SITE_REQUEST, args: { site: "demo", fields: ["password"] } });
    const env = await s.run({ connector: "site:demo", fields: ["pin"] });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(s.sent).toHaveLength(1);
  });

  it("goes to the PC the session's browser tools are bound to (a conversation-keyed session after use_node)", async () => {
    const s = await setup(["a", "b"]);
    const live = liveUseOf(s.core);
    Object.defineProperty(live, "metaKeys", { value: ["conversationId"] });
    const t: ToolCtx = { session: new Session(remote), requestId: 1, resent: false, meta: { conversationId: "conv-1" } };
    const local = async (): Promise<Envelope> => ({ ok: true, data: "local" });
    expect(await hubBrowserCall(s.core, t, "browser_tabs", { action: "use_node", node: "pc-b" }, local)).toMatchObject({ ok: true });
    const tool = secretRequestTool(s.core, links, true);
    const env = await tool.handler({ connector: "site:demo" }, t);
    expect(env).toMatchObject({ ok: true, data: { opened_on: "pc-b" } });
    expect(s.sent.filter((x) => x.kind === SITE_REQUEST).map((x) => x.nodeId)).toEqual(["b"]);
    // No stray "default" binding was made.
    expect(s.core.hubBrowsers!.bound({ client: clientKey(remote), name: "default" })).toBeUndefined();
  });

  it("an explicit session names the browser session it binds to", async () => {
    const s = await setup(["a", "b"]);
    s.core.hubBrowsers!.useNode({ client: clientKey(remote), name: "w1" }, remote, "pc-b");
    expect(await s.run({ connector: "site:demo", session: "w1" })).toMatchObject({ ok: true, data: { opened_on: "pc-b" } });
    expect(await s.run({ connector: "site:demo", session: "bad name" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("on the hub's own browser it stores in the hub vault, as on a local daemon", async () => {
    const s = await setup([], true);
    const env = await s.run({ connector: "site:demo" });
    expect(env.ok).toBe(true);
    expect(s.sent).toHaveLength(0);
    expect((env.data as { url: string }).url).toContain("/secret/site/demo");
  });

  it("with no backend it is no_browser", async () => {
    const s = await setup([]);
    expect(await s.run({ connector: "site:demo" })).toMatchObject({ ok: false, cause: "no_browser" });
  });

  it("a hub that has no browser routing keeps the J16 refusal", async () => {
    const s = await setup(["a"]);
    delete s.core.hubBrowsers;
    expect(await s.run({ connector: "site:demo" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("J16") });
  });
});

describe("refuseSiteOffDevice", () => {
  const text = "{{secret:site.demo.password}}";
  it("allows hub_browser only: every other off-device path still refuses", () => {
    expect(() => refuseSiteOffDevice("remote", text, "hub_browser")).not.toThrow();
    // An attached session never runs in the hub's browser (10.1): the second layer refuses it even so (J16).
    expect(() => refuseSiteOffDevice("attached", text, "hub_browser")).toThrow(/J16/);
    expect(() => refuseSiteOffDevice("attached", text, "device")).toThrow(/J16/);
    expect(() => refuseSiteOffDevice("remote", text, "device")).toThrow(/J16/);
    expect(() => refuseSiteOffDevice("remote", text)).toThrow(/J16/);
    expect(() => refuseSiteOffDevice("local", text)).not.toThrow();
  });
});
