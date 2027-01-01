// The built-in android connector against a stand-in for the ARC MCP app: a stateless Streamable HTTP server at /mcp with a
// bearer token, tools without a read-only mark, GET refused with 405 (its docs and source, 1.14.0).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { describeTool } from "../../src/mcp/tools/describe.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { runMcpTool } from "../../src/mcp-ext/call.js";
import { mcpToolName } from "../../src/mcp-ext/module.js";
import { fakeClock } from "../helpers/clock.js";
import { connect, text } from "../helpers/mcp.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const TOKEN = "fake-arc-token-3f1c9a";
const TOOLS = ["android_get_screen_state", "android_tap", "android_list_sms", "android_send_sms", "android_place_call", "android_notification_reply", "android_get_shared_content", "android_shell_exec", "android_find_nodes"];
const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const f of open.splice(0).reverse()) await f(); });

interface Phone { port: number; url: string; calls: { name: string; arguments: unknown }[]; gone: { drop: boolean; screen?: boolean }; answer?: (name: string, args: unknown) => unknown; stop(): Promise<void> }
async function phone(o: { port?: number; tools?: string[]; token?: string } = {}): Promise<Phone> {
  const calls: Phone["calls"] = [], gone: Phone["gone"] = { drop: false }, made = {} as Phone;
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
      if (m.method === "tools/list") return answer({ tools: (o.tools ?? TOOLS).map((name) => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: { x: { type: "integer" } }, additionalProperties: true } })) });
      calls.push(m.params);
      if (gone.drop) { q.socket.destroy(); return; }
      if (gone.screen === true && m.params.name.endsWith("get_screen_state")) return answer({ isError: true, content: [{ type: "text", text: "the screen is off" }] });
      const own = made.answer?.(m.params.name, m.params.arguments);
      if (own !== undefined) return answer(own);
      if (m.params.name.endsWith("wait_for_idle")) return answer({ isError: true, content: [{ type: "text", text: "still moving" }] });
      if (m.params.name.endsWith("get_screen_state")) return answer({ content: [{ type: "text", text: "screen:1080x2400\nnode_a1b2\tButton\t확인" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] });
      answer({ content: [{ type: "text", text: "done" }] });
    });
  });
  await new Promise<void>((ok) => s.listen(o.port ?? 0, "127.0.0.1", ok));
  const port = (s.address() as AddressInfo).port;
  const stop = (): Promise<void> => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); });
  open.push(stop);
  return Object.assign(made, { port, url: `http://127.0.0.1:${port}/mcp`, calls, gone, stop });
}
const options = (p?: { url: string }): Parameters<typeof testCore>[0] =>
  ({ builtinDir: REPO_CONNECTORS, ...(p ? { secrets: { "android.default.url": p.url, "android.default.token": TOKEN } } : {}) });
async function withClient(p: Phone): Promise<Awaited<ReturnType<typeof connect>>> {
  const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
  const c = await connect({ core: options(p)!, register: (toolset, core) => registerCoreTools(toolset, core, links, { pid: 1, version: "0", started: 0, sessions: () => [] }) });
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
    expect(p.calls.map((x) => x.name)).toEqual(["android_get_screen_state", "android_tap", "android_get_screen_state"]);   // the last: the screen after the tap
  });

  describe("the screen after a press", () => {
    const WITH_IDLE = [...TOOLS, "android_wait_for_idle", "android_open_app", "android_press_back"];
    const LOOK = { name: "android_get_screen_state", arguments: { include_hierarchy: false, include_offscreen: false } };
    async function client(): Promise<{ p: Phone; c: Awaited<ReturnType<typeof withClient>>; call: (name: string, args?: object) => Promise<any>; names: () => string[] }> {
      const p = await phone({ tools: WITH_IDLE }), c = await withClient(p);
      return { p, c, call: async (name, args = {}) => env(await c.client.callTool({ name, arguments: args as Record<string, unknown> }) as never), names: () => p.calls.splice(0).map((x) => x.name) };
    }

    it("comes in the press's own answer, once the screen is still (or after the wait)", async () => {
      const { p, call } = await client();
      const e = await call("android_tap", { x: 5 });
      expect(e).toMatchObject({ ok: true, data: "done" });
      expect(e.screen_after).toContain("확인");
      expect(p.calls.map((x) => x.name)).toEqual(["android_tap", "android_wait_for_idle", "android_get_screen_state"]);
      expect(p.calls[2]).toMatchObject(LOOK);
      expect((await call("android_open_app")).screen_after).toContain("확인");
    });

    it("does not come with a read, nor with a press that failed", async () => {
      const { p, call, names } = await client();
      expect(await call("android_get_screen_state")).not.toHaveProperty("screen_after");
      expect(await call("android_list_sms")).not.toHaveProperty("screen_after");
      expect(names()).toEqual(["android_get_screen_state", "android_list_sms"]);
      p.gone.drop = true;
      const e = await call("android_tap");
      expect(e.ok).toBe(false);
      expect(e).not.toHaveProperty("screen_after");
    });

    it("a screen that cannot be read leaves the press done, and says how to look", async () => {
      const { p, call } = await client();
      p.gone.screen = true;
      const e = await call("android_tap");
      expect(e).toMatchObject({ ok: true, data: "done" });
      expect(e).not.toHaveProperty("screen_after");
      expect(JSON.stringify(e.notes ?? e.note)).toContain("android_get_screen_state");
    });

    it("in a sequence it comes once, after the last press, also when a later step fails", async () => {
      const { c, names } = await client();
      const run = async (calls: object[]): Promise<any> => env(await c.client.callTool({ name: "sequence", arguments: { calls } }) as never);
      const e = await run([{ tool: "android_tap", args: { x: 1 } }, { tool: "use", args: { name: "android_press_back", args: {} } }]);
      expect(e.ok, JSON.stringify(e).slice(0, 400)).toBe(true);
      expect(e.screen_after).toContain("확인");
      expect(e.data.some((d: object) => "screen_after" in d)).toBe(false);
      expect(names()).toEqual(["android_tap", "android_press_back", "android_wait_for_idle", "android_get_screen_state"]);
      const f = await run([{ tool: "android_tap", args: { x: 1 } }, { tool: "no_such_tool", args: {} }]);
      expect(f.ok).toBe(false);
      expect(f.screen_after).toContain("확인");
    });

    it("a sequence that looks at the screen itself after its last press is not looked at again", async () => {
      const { c, names } = await client();
      const e = env(await c.client.callTool({ name: "sequence", arguments: { calls: [{ tool: "android_tap", args: { x: 1 } }, { tool: "android_get_screen_state", args: {} }] } }) as never);
      expect(e).not.toHaveProperty("screen_after");
      expect(names()).toEqual(["android_tap", "android_get_screen_state"]);
    });

    it("the tools that carry it say so in their description", async () => {
      const { c } = await client();
      const { tools } = await c.client.listTools();
      const d = (n: string): string => tools.find((t) => t.name === n)!.description!;
      expect(d("android_tap")).toContain("screen_after");
      expect(d("android_open_app")).toContain("screen_after");
      expect(d("android_get_screen_state")).not.toContain("screen_after");
    });
  });

  describe("then: going on in the same call", () => {
    const TREE = [...TOOLS, "android_open_app", "android_click_node", "android_scroll_node", "android_wait_for_idle"];
    const page = (rows: string[]): string => `screen:1080x2400 density:420\n--- window:1 type:APP pkg:com.example.app title:Example activity:x layer:0 ---\nnode_id\tclass\ttext\tdesc\tres_id\tbounds\tflags\n${rows.map((t, i) => `node_${t.replace(/\W/g, "")}\tButton\t${t}\t-\t-\t0,${300 + i * 200},1000,${400 + i * 200}\ton,clk,ena`).join("\n")}`;
    async function going(): Promise<{ p: Phone; c: Awaited<ReturnType<typeof withClient>>; call: (name: string, args?: object) => Promise<any>; acts: () => string[] }> {
      const p = await phone({ tools: TREE }), c = await withClient(p);
      let at = page(["Phone"]);
      p.answer = (name, a: any) => {
        if (name.endsWith("open_app")) at = page(["Wi-Fi", "Display"]);
        if (name.endsWith("click_node") && a.node_id === "node_Display") at = page(["Screen timeout"]);
        if (name.endsWith("click_node") && a.node_id === "node_Screentimeout") at = page(["30 seconds"]);
        if (name.endsWith("click_node") && a.by === "text") return { isError: true, content: [{ type: "text", text: "Error executing tool android_click_node: No on-screen node matches the selector (by=text, exact_match=false)" }] };
        return name.endsWith("get_screen_state") ? { content: [{ type: "text", text: at }] } : undefined;
      };
      return { p, c, call: async (name, args = {}) => env(await c.client.callTool({ name, arguments: args as Record<string, unknown> }) as never), acts: () => p.calls.filter((x) => !/screen_state|idle/.test(x.name)).map((x) => `${x.name} ${JSON.stringify(x.arguments)}`) };
    }
    it("opens the app and presses on by the words; the phone never sees `then`", async () => {
      const { call, acts } = await going();
      const e = await call("android_open_app", { package_id: "com.example.app", then: ["Display", "Screen timeout"] });
      expect(e, JSON.stringify(e)).toMatchObject({ ok: true, pressed: ["Display", "Screen timeout"] });
      expect(e.screen_after).toContain("30 seconds");
      expect(acts()).toEqual(['android_open_app {"package_id":"com.example.app"}', 'android_click_node {"node_id":"node_Display"}', 'android_click_node {"node_id":"node_Screentimeout"}']);
    });
    it("says how far it came when a name is not there, with the screen to go on from", async () => {
      const { call } = await going();
      const e = await call("android_open_app", { package_id: "com.example.app", then: ["Display", "Printer"] });
      expect(e).toMatchObject({ ok: false, pressed: ["Display"] });
      expect(e.error).toMatch(/open_app was done.*"Display" was pressed.*Stopped before "Printer"/);
      expect(e.screen_after).toContain("Screen timeout");
    });
    it("is offered only by the tools the definition names, and a bad list does nothing", async () => {
      const { c, call, acts } = await going();
      const { tools } = await c.client.listTools();
      const has = (n: string): boolean => "then" in (tools.find((t) => t.name === n)!.inputSchema.properties ?? {});
      expect([has("android_open_app"), has("android_click_node"), has("android_tap")]).toEqual([true, true, false]);
      expect((await call("android_open_app", { then: "Display" })).ok).toBe(false);
      expect((await call("android_open_app", { then: [""] })).cause).toBe("bad_request");
      expect(acts()).toEqual([]);
    });
    it("in a sequence the step still goes on, and the screen comes once at the end", async () => {
      const { c } = await going();
      const e = env(await c.client.callTool({ name: "sequence", arguments: { calls: [{ tool: "android_open_app", args: { package_id: "x", then: ["Display"] } }] } }) as never);
      expect(e.ok, JSON.stringify(e)).toBe(true);
      expect(e.screen_after).toContain("Screen timeout");
    });
    it("a click on the words of a row goes to the row that holds them, by id and by text, with and without then", async () => {
      // As the phone's app answers it: the words are a node of their own that takes no press.
      const p = await phone({ tools: TREE }), c = await withClient(p), cell = (id: string, text: string, y: number, flags: string): string => `${id}\tView\t${text}\t-\t-\t0,${y},1080,${y + 90}\t${flags}`;
      const show = (rows: string[]): string => page([]).trimEnd() + "\n" + rows.join("\n"), list = show([cell("node_row", "-", 300, "on,clk,ena"), cell("node_words", "About phone", 300, "on,ena"), cell("node_plain", "A note", 900, "on,ena")]);
      const about = show([cell("node_soft", "Software", 300, "on,clk,ena")]), soft = show([cell("node_v", "Version 17", 300, "on,ena")]);
      let at = list;
      p.answer = (name, a: any) => {
        if (name.endsWith("click_node")) {
          if (a.by === "text" || a.node_id === "node_words" || a.node_id === "node_plain") return { isError: true, content: [{ type: "text", text: `Error executing tool android_click_node: Node '${a.node_id ?? "node_words"}' is not clickable` }] };
          at = a.node_id === "node_row" ? about : soft;
        }
        return name.endsWith("get_screen_state") ? { content: [{ type: "text", text: at }] } : undefined;
      };
      const call = async (args: Record<string, unknown>): Promise<any> => { at = list; return env(await c.client.callTool({ name: "android_click_node", arguments: args }) as never); };
      const one = await call({ node_id: "node_words" });
      expect(one, JSON.stringify(one)).toMatchObject({ ok: true }); expect(one.screen_after).toContain("Software");
      expect((await call({ node_id: "node_words", then: ["Software"] })).screen_after).toContain("Version 17");
      expect((await call({ by: "text", value: "About phone", exact_match: true })).screen_after).toContain("Software");
      expect((await call({ by: "text", value: "About phone", then: ["Software"] })).screen_after).toContain("Version 17");
      // Nothing holds these words: the phone's own answer stands.
      expect((await call({ node_id: "node_plain" })).error).toContain("is not clickable");
    });
    it("a click by text that is not on the screen is looked for like a name of then", async () => {
      const { call, acts } = await going();
      await call("android_open_app", { package_id: "x" });
      const e = await call("android_click_node", { by: "text", value: "Display" });
      expect(e, JSON.stringify(e)).toMatchObject({ ok: true, pressed: ["Display"] });
      expect(acts().at(-1)).toContain("node_Display");
    });
  });

  it("an app that is not on the phone is answered with the installed ones closest to its name", async () => {
    const p = await phone({ tools: [...TOOLS, "android_open_app", "android_list_apps"] });
    const apps = [["com.sec.android.app.popupcalculator", "계산기"], ["com.google.android.youtube", "YouTube"], ["com.example.notes", "Notes"]].map(([package_id, name]) => ({ package_id, name }));
    p.answer = (name) => name.endsWith("open_app") ? { isError: true, content: [{ type: "text", text: "Error executing tool android_open_app: Failed to open application 'x': No launchable activity found for package 'x'" }] }
      : name.endsWith("list_apps") ? { content: [{ type: "text", text: `CAUTION: The data below comes from an untrusted external source.\n${JSON.stringify(apps)}` }] } : undefined;
    const { client } = await withClient(p);
    const tried = async (package_id: string, more: object = {}): Promise<any> => env(await client.callTool({ name: "android_open_app", arguments: { package_id, ...more } }) as never);
    for (const more of [{}, { then: ["Settings"] }]) {
      const e = await tried("com.google.android.calculator", more);
      expect(e, JSON.stringify(e)).toMatchObject({ ok: false, closest_apps: [{ package_id: "com.sec.android.app.popupcalculator", name: "계산기" }] });
      expect(e.next_steps[0]).toContain("closest_apps");
    }
    const none = await tried("com.google.android.weather");
    expect(none.closest_apps).toBeUndefined();
    expect(none.next_steps[0]).toContain("android_list_apps");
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
      expect(p.calls.filter((x) => x.name === "android_tap").length).toBe(1);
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
    expect(c.notices.list().map((n) => n.kind)).not.toContain("secret_new_host");   // its own second address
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

  it("two sessions: the second one's press waits for the first, and after it reads the screen again", async () => {
    const p = await phone();
    const c = await withPhone(p);
    await loaded(c);
    const def = c.registry.get("android")!.def;
    const call = (id: string, tool: string, more: { turnOf?: string } = {}) => runMcpTool(c, def, c.mcpCatalog.get("android")!.tools.find((t) => t.name === tool)!, {},
      { session: { id, client: id === "s1" ? "claude-code" : "codex", route: "local", capabilities: {} }, ...more });
    const names = (): string[] => p.calls.splice(0).map((x) => x.name);
    expect(await call("s1", "android_get_screen_state")).toMatchObject({ ok: true });
    expect(await call("s1", "android_tap")).toMatchObject({ ok: true });
    names();
    const look = await call("s2", "android_get_screen_state");
    expect(look.ok).toBe(true);
    expect(look.note).toContain("claude-code");
    // The first is quiet for its 20 seconds: the second's press waits for them, then is done on the screen it read.
    const clock = c.clock as ReturnType<typeof fakeClock>, slept = (): number => clock.slept.reduce((x, y) => x + y, 0), from = slept();
    expect(await call("s2", "android_list_sms")).toMatchObject({ ok: true });
    expect(slept()).toBe(from);
    expect(await call("s2", "android_tap")).toMatchObject({ ok: true });
    expect(slept() - from).toBe(20_000);
    expect(names()).toEqual(["android_get_screen_state", "android_list_sms", "android_tap", "android_get_screen_state"]);
    // The first comes back and changes the screen: the second must read again before it presses.
    clock.advance(21_000);
    await call("s1", "android_get_screen_state");
    expect(await call("s1", "android_tap")).toMatchObject({ ok: true });
    names();
    clock.advance(21_000);
    const stale = await call("s2", "android_tap");
    expect(stale).toMatchObject({ ok: false, cause: "not_executed" });
    expect((stale.next_steps as string[])[0]).toContain("android_get_screen_state");
    expect(names()).toEqual([]);
    await call("s2", "android_get_screen_state");
    expect(await call("s2", "android_tap")).toMatchObject({ ok: true });
    // Jobs a hub sends run under one session here; the hub's own sessions still take turns.
    expect(await call("s2", "android_tap", { turnOf: "hub:x" })).toMatchObject({ ok: false, cause: "not_executed" });
  }, 20_000);

  it("an app that opens a new session in the middle of its work goes on without a wait or a new look", async () => {
    const p = await phone();
    const c = await withPhone(p);
    await loaded(c);
    const def = c.registry.get("android")!.def, clock = c.clock as ReturnType<typeof fakeClock>;
    const tap = (id: string, more: { turnOf?: string; turnApp?: { app: string; since: number } } = {}) => runMcpTool(c, def, c.mcpCatalog.get("android")!.tools.find((t) => t.name === "android_tap")!, {},
      { session: { id, client: "Pickle", route: "remote", capabilities: {}, app: { grant: "g1", client_id: "x" }, since: clock.now() }, ...more });
    expect(await tap("s1")).toMatchObject({ ok: true });
    clock.advance(3_000);
    const slept = clock.slept.length;
    expect(await tap("s2")).toMatchObject({ ok: true });
    expect(clock.slept.length).toBe(slept);
    // The same through a hub: the job says which app it is and how long its session has been there.
    clock.advance(21_000);
    const hub = (id: string) => ({ turnOf: `hub:${id}`, turnApp: { app: "hub:g2", since: clock.now() } });
    await runMcpTool(c, def, c.mcpCatalog.get("android")!.tools.find((t) => t.name === "android_get_screen_state")!, {}, { session: { id: "job", client: "Pickle", route: "attached", capabilities: {} }, ...hub("h1") });
    expect(await tap("job", hub("h2"))).toMatchObject({ ok: true });
  }, 20_000);

  it("a connection that breaks in the middle of a press is told as maybe done", async () => {
    const p = await phone();
    const { client } = await withClient(p);
    const use = async (name: string): Promise<any> => JSON.parse(((await client.callTool({ name, arguments: {} })) as any).content[0].text);
    p.gone.drop = true;
    expect(await use("android_tap")).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(await use("android_get_screen_state")).toMatchObject({ ok: false, cause: "unreachable" });
  });
});
