// The built-in android connector against a stand-in for the ARC MCP app: a stateless Streamable HTTP server at /mcp with a
// bearer token, tools without a read-only mark, GET refused with 405 (its docs and source, 1.14.0).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { describeTool } from "../../src/mcp/tools/describe.js";
import { mcpToolName } from "../../src/mcp-ext/module.js";
import { fakeClock } from "../helpers/clock.js";
import { connect, text } from "../helpers/mcp.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const TOKEN = "fake-arc-token-3f1c9a";
const TOOLS = ["android_get_screen_state", "android_tap", "android_list_sms", "android_send_sms", "android_place_call", "android_notification_reply", "android_get_shared_content", "android_shell_exec", "android_find_nodes"];
const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const f of open.splice(0).reverse()) await f(); });

interface Phone { port: number; url: string; calls: { name: string; arguments: unknown }[]; gone: { drop: boolean }; stop(): Promise<void> }
async function phone(o: { port?: number; tools?: string[]; token?: string } = {}): Promise<Phone> {
  const calls: Phone["calls"] = [], gone = { drop: false };
  const s: Server = createServer((q, r) => {
    let body = "";
    q.on("data", (d: Buffer) => { body += d.toString(); });
    q.on("end", () => {
      if (q.url !== "/mcp") { r.writeHead(404).end(); return; }
      if (q.method !== "POST") { r.writeHead(405, { allow: "POST" }).end(); return; }
      if (q.headers.authorization !== `Bearer ${o.token ?? TOKEN}`) { r.writeHead(401).end("Unauthorized"); return; }
      const m = JSON.parse(body) as { id?: number; method: string; params: { name: string; arguments: unknown; protocolVersion?: string } };
      if (m.id === undefined) { r.writeHead(202).end(); return; }
      const answer = (result: unknown): void => { r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); };
      if (m.method === "initialize") return answer({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "arc", version: "1.14.0" } });
      if (m.method === "tools/list") return answer({ tools: (o.tools ?? TOOLS).map((name) => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: { x: { type: "integer" } } } })) });
      calls.push(m.params);
      if (gone.drop) { q.socket.destroy(); return; }
      if (m.params.name.endsWith("get_screen_state")) return answer({ content: [{ type: "text", text: "screen:1080x2400\nnode_a1b2\tButton\t확인" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
      answer({ content: [{ type: "text", text: "done" }] });
    });
  });
  await new Promise<void>((ok) => s.listen(o.port ?? 0, "127.0.0.1", ok));
  const port = (s.address() as AddressInfo).port;
  const stop = (): Promise<void> => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); });
  open.push(stop);
  return { port, url: `http://127.0.0.1:${port}/mcp`, calls, gone, stop };
}
const options = (p?: { url: string }): Parameters<typeof testCore>[0] =>
  ({ builtinDir: REPO_CONNECTORS, ...(p ? { secrets: { "android.default.url": p.url, "android.default.token": TOKEN } } : {}) });
async function withClient(p: Phone): Promise<Awaited<ReturnType<typeof connect>>> {
  const c = await connect({ core: options(p)! });
  open.push(() => c.core.close());
  await loaded(c.core);
  return c;
}
async function withPhone(p?: { url: string }): Promise<Core> {
  const c = await testCore(options(p));
  open.push(() => c.close());
  return c;
}
const env = (r: Parameters<typeof text>[0]): any => JSON.parse(text(r));
const toolsOf = (c: Core): Record<string, { effect?: string; mcp?: { listed: boolean } }> => c.registry.get("android")!.module.tools as never;
const loaded = (c: Core): Promise<unknown> => waitFor(() => (c.mcpCatalog.get("android")?.tools.length ?? 0) > 0, 10_000);

describe("the android connector", () => {
  it("lists the phone's tools under their own names, reads as reads, and what reaches another person as needing approval", async () => {
    const c = await withPhone(await phone());
    await loaded(c);
    const t = toolsOf(c);
    expect(Object.keys(t).sort()).toEqual(TOOLS.map((n) => n.slice("android_".length)).sort());
    const effect = (e: string): string[] => Object.keys(t).filter((k) => t[k]!.effect === e).sort();
    expect(effect("read")).toEqual(["find_nodes", "get_screen_state", "list_sms"]);
    expect(effect("trade")).toEqual(["notification_reply", "place_call", "send_sms"]);
    expect(effect("write")).toEqual(["get_shared_content", "shell_exec", "tap"]);
    expect(t.get_screen_state!.mcp!.listed).toBe(true);
    expect(t.shell_exec!.mcp!.listed).toBe(false);
    expect(mcpToolName("android", "android_tap")).toBe("android_tap");
    expect(mcpToolName("android", "android_pixel7_tap")).toBe("android_pixel7_tap");
    expect(mcpToolName("notes", "search")).toBe("notes_search");
  });

  it("a client reads the screen with its picture and taps; an SMS waits for the approval and is not sent before", async () => {
    const p = await phone();
    const { client } = await withClient(p);
    const env = async (name: string, args: object): Promise<{ e: any; r: any }> => {
      const r = await client.callTool({ name, arguments: args as Record<string, unknown> }) as any;
      return { r, e: JSON.parse(r.content[0].text) };
    };
    const s = await env("android_get_screen_state", {});
    expect(s.e, JSON.stringify(s.e)).toMatchObject({ ok: true });
    expect(s.e.data).toContain("확인");
    expect(s.r.content.some((b: { type: string }) => b.type === "image")).toBe(true);
    expect((await env("android_tap", { x: 5 })).e).toMatchObject({ ok: true, data: "done" });
    expect((await env("android_send_sms", {})).e).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(p.calls.map((x) => x.name)).toEqual(["android_get_screen_state", "android_tap"]);
  });

  it("without an address nothing is called, and the answer says how to connect", async () => {
    const c = await withPhone();
    expect(c.registry.usable("android")).toBe(false);
    const e = await c.mcp.call("android", "android_tap", {}, { timeoutMs: 5_000, session: { client: "t", id: "t", route: "local" } as never }).catch((x: unknown) => x) as { cause: string };
    expect(e.cause).toBe("not_configured");
  });

  it("a phone that went away keeps its tools, says to start the app, and works again once it is back", async () => {
    const p = await phone();
    const c = await withPhone(p);
    await loaded(c);
    const session = { client: "t", id: "t", route: "local" } as never;
    const tap = (): Promise<unknown> => c.mcp.call("android", "android_tap", { x: 1 }, { timeoutMs: 5_000, session });
    await tap();
    await p.stop();
    const e = await tap().catch((x: unknown) => x) as { cause: string; extra: { next_steps: string[] } };
    expect(e.cause).toBe("unreachable");
    expect(e.extra.next_steps[0]).toMatch(/press Start/);
    await c.mcpCatalog.refresh("android");
    expect(c.mcpCatalog.get("android")).toMatchObject({ error: expect.stringMatching(/./) });
    expect(Object.keys(toolsOf(c))).toContain("tap");
    await phone({ port: p.port });
    await tap();
  });

  it.each(["describe", "a tool"])("a phone whose app was off at first is asked again at once by %s, not at the next turn", async (by) => {
    const port = await new Promise<number>((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => ok(p)); }); });
    const c = await connect({ core: options({ url: `http://127.0.0.1:${port}/mcp` })! });
    open.push(() => c.core.close());
    await waitFor(() => c.core.mcpCatalog.get("android")?.error !== undefined, 10_000);
    const off = env(await c.call("android_tap", { x: 1 }));
    expect(off).toMatchObject({ ok: false, cause: "unreachable" });
    expect(off.next_steps[0]).toMatch(/press Start/);
    const p = await phone({ port });
    if (by === "describe") {
      const d = await describeTool(c.core).handler({ connector: "android" }, { session: { info: c.session.info } } as never) as any;
      expect(d, JSON.stringify(d).slice(0, 600)).toMatchObject({ ok: true });
      expect((d.data as { tools: unknown[]; tools_error?: string }).tools.length).toBe(TOOLS.length);
      expect((d.data as { tools_error?: string }).tools_error).toBeUndefined();
    } else {
      expect(env(await c.call("android_tap", { x: 1 }))).toMatchObject({ ok: true });
      expect(p.calls.length).toBe(1);
    }
  });

  it("another address or token entered is used from the next call on; a refused token says to enter it again", async () => {
    const first = await phone(), second = await phone({ token: "another-token-77aa" });
    const c = await withPhone(first);
    await loaded(c);
    const session = { client: "t", id: "t", route: "local" } as never;
    const tap = (): Promise<unknown> => c.mcp.call("android", "android_tap", { x: 1 }, { timeoutMs: 5_000, session });
    await tap();
    await c.vault.set("android", "default", "url", second.url, { source: "admin" as never, secret: false });
    const e = await tap().catch((x: unknown) => x) as { cause: string; message: string; extra: { next_steps: string[] } };
    expect(e).toMatchObject({ cause: "not_configured", message: expect.stringContaining("401") });
    expect(e.extra.next_steps.join(" ")).toContain('secret_request("android")');
    await c.vault.set("android", "default", "token", "another-token-77aa", { source: "admin" as never, secret: true });
    await tap();
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    await c.vault.set("android", "default", "url", "my phone", { source: "admin" as never, secret: false });
    expect(await tap().catch((x: unknown) => x)).toMatchObject({ cause: "not_configured", message: expect.stringContaining("not a web address") });
  });

  it("with a second address: used while the first is away, and the first again once it is back", async () => {
    const vpn = await phone(), tunnel = await phone();
    const clock = fakeClock();
    const c = await testCore({ ...options(vpn), clock, secrets: { "android.default.url": vpn.url, "android.default.token": TOKEN, "android.default.second_url": tunnel.url } });
    open.push(() => c.close());
    await loaded(c);
    const session = { client: "t", id: "t", route: "local" } as never;
    const tap = (): Promise<unknown> => c.mcp.call("android", "android_tap", { x: 1 }, { timeoutMs: 5_000, session });
    await tap();
    expect([vpn.calls.length, tunnel.calls.length]).toEqual([1, 0]);
    expect(c.mcp.state("android").address).toBe("first");
    await vpn.stop();
    clock.advance(6_000);
    await Promise.all([tap(), tap()]);
    expect(tunnel.calls.length).toBe(2);
    expect(c.mcp.state("android").address).toBe("second");
    const back = await phone({ port: vpn.port });
    await tap();                       // within the minute: no look at the first
    expect(back.calls.length).toBe(0);
    clock.advance(61_000);
    await tap();                       // looks in the background, answers from the second
    expect(tunnel.calls.length).toBe(4);
    await waitFor(async () => { await tap(); return back.calls.length > 0; }, 5_000);
    expect(c.mcp.state("android").address).toBe("first");
    await back.stop(); await tunnel.stop();
    clock.advance(6_000);
    expect(await tap().catch((x: unknown) => x)).toMatchObject({ cause: "unreachable" });
    await phone({ port: tunnel.port });
    await tap();
  });

  it("a connection that breaks in the middle of a press is told as maybe done", async () => {
    const p = await phone();
    const { client } = await withClient(p);
    const use = async (name: string): Promise<any> => JSON.parse(((await client.callTool({ name, arguments: {} })) as any).content[0].text);
    p.gone.drop = true;
    expect(await use("android_tap")).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(await use("android_get_screen_state")).toMatchObject({ ok: false, cause: "unreachable" });
  });
});
