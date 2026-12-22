import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import { HubMcp } from "../../src/server/mcp-remote.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { type Connected, connect, text } from "../helpers/mcp.js";
import { fakePc, type SeenJob } from "../helpers/fake-pc.js";

const catalog = (extra: Record<string, unknown> = {}) => ({
  servers: [{
    id: "notes", title: "Notes", remote: true, state: "running", timeout_s: 1, ...extra, tools: [
      { name: "notes_search", tool: "search", description: "Search notes", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, effect: "read", listed: true },
      { name: "notes_send_order", tool: "send_order", description: "Place an order", inputSchema: { type: "object", properties: { qty: { type: "number" } } }, effect: "trade", listed: false },
    ],
  }],
});

// Jobs that wait past their deadline fail within 300 ms here.
const timers = { after: (f: () => void, ms: number) => { const h = setTimeout(f, Math.min(ms, 300)); return () => clearTimeout(h); }, every: () => () => {} };

interface World { c: Connected; jobs: JobHub; hub: HubMcp; nodes: NodeRecord[]; seen: Record<string, SeenJob[]> }
const worlds: World[] = [];
afterEach(async () => { for (const w of worlds.splice(0)) { w.jobs.closeAll(); await w.c.client.close(); await w.c.core.close(); } });

async function world(pcs: Array<{ id: string; name: string; online: boolean; last_request?: string; answer?: (j: SeenJob) => unknown }>): Promise<World> {
  const jobs = new JobHub({ timers: timers as never });
  const nodes: NodeRecord[] = pcs.map((p) => ({ id: p.id, name: p.name, token_hash: "0".repeat(64), paired_at: 0, version: "0.1.0", capabilities: ["mcp.call"], ...(p.last_request ? { last_request: p.last_request } : {}) }));
  const seen: Record<string, SeenJob[]> = {};
  let hub!: HubMcp;
  const c = await connect({
    route: "remote",
    core: { config: "timezone: Asia/Seoul\n", approvalWaitMs: 0 },
    register: (t: Toolset, core: Core) => {
      registerCoreTools(t, core, { secretUrl: () => "", open: async () => true, adminUrl: () => "", approvalUrl: () => "" }, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
      hub = new HubMcp(core, jobs, { list: () => nodes });
      core.hubMcp = hub;
    },
  });
  for (const p of pcs) {
    hub.setCatalog(p.id, catalog());
    if (p.online) {
      const node = nodes.find((n) => n.id === p.id)!;
      seen[p.id] = fakePc(jobs, p.id, (j) => {
        const r = p.answer?.(j) ?? { ok: true, source: "mcp:notes", data: `answer from ${p.name}` };
        return r === "silent" ? "silent" : { ok: true, data: r };
      }, node).jobs;
    }
  }
  const w = { c, jobs, hub, nodes, seen };
  worlds.push(w);
  return w;
}
const env = (r: { content: unknown }) => JSON.parse(text(r as never)) as Record<string, unknown>;

describe("hub: external MCP servers of attached PCs", () => {
  it("a stored catalog lists its listed tools and survives a hub restart", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true }]);
    const names = (await w.c.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("notes_search");
    expect(names).not.toContain("notes_send_order");
    const again = new HubMcp(w.c.core, w.jobs, { list: () => w.nodes });
    expect(again.tools().map((t) => t.name).sort()).toEqual(["notes_search", "notes_send_order"]);
  }, 30_000);

  it("a PC that sends the same catalog again (every connect does) changes nothing", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true }]);
    let changed = 0; w.c.core.registry.on("changed", () => changed++);
    w.hub.setCatalog("a", catalog());
    expect(changed).toBe(0);
    w.hub.setCatalog("a", { ...(catalog() as object), servers: [] });
    expect(changed).toBe(1);
  }, 30_000);

  it("runs on the PC; find names the PC; describe shows the schema", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true }]);
    expect(env(await w.c.call("notes_search", { q: "x" }))).toMatchObject({ ok: true, data: "answer from Desk", source: "mcp:notes@Desk" });
    expect(w.seen.a![0]).toMatchObject({ kind: "mcp.call", args: { connector: "notes", tool: "search", args: { q: "x" } } });
    const found = JSON.parse(text(await w.c.call("find", { query: "search notes" }))).data as Array<{ id: string; node?: string }>;
    expect(found.find((f) => f.id === "notes_search")).toMatchObject({ node: "Desk" });
    const d = JSON.parse(text(await w.c.call("describe", { connector: "notes", tool: "notes_search" }))).data;
    expect(d.tool.input_schema.required).toEqual(["q"]);
    expect(text(await w.c.call("use", { tool: "notes_search", args: {} }))).toMatch(/q is required/);
  }, 30_000);

  it("an offline PC keeps its tools; a call says which PC is off and never moves elsewhere", async () => {
    const w = await world([{ id: "a", name: "Desk", online: false, last_request: "2026-12-11T09:00:00Z" }, { id: "b", name: "Laptop", online: true, last_request: "2026-12-10T09:00:00Z" }]);
    expect((await w.c.client.listTools()).tools.map((t) => t.name)).toContain("notes_search");
    const r = env(await w.c.call("notes_search", { q: "x" }));
    expect(r).toMatchObject({ ok: false, cause: "unreachable" });
    expect(String(r.error)).toContain("Desk");
    expect(JSON.stringify(r.next_steps)).toContain('node: \\"Laptop\\"');
    expect(w.seen.b).toHaveLength(0);
    expect(env(await w.c.call("notes_search", { q: "x", node: "Laptop" }))).toMatchObject({ ok: true, data: "answer from Laptop" });
  }, 30_000);

  it("two PCs: the most recent first, then the one this session last used; node overrides", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true, last_request: "2026-12-11T09:00:00Z" }, { id: "b", name: "Laptop", online: true, last_request: "2026-12-10T09:00:00Z" }]);
    expect(env(await w.c.call("notes_search", { q: "1" })).data).toBe("answer from Desk");
    expect(env(await w.c.call("notes_search", { q: "2", node: "Laptop" })).data).toBe("answer from Laptop");
    expect(env(await w.c.call("notes_search", { q: "3" })).data).toBe("answer from Laptop");   // last used by this session
  }, 30_000);

  it("a PC that stops answering: a read is unreachable, nothing is retried on another PC", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true, last_request: "2026-12-11T09:00:00Z", answer: () => "silent" }, { id: "b", name: "Laptop", online: true }]);
    expect(env(await w.c.call("notes_search", { q: "x" }))).toMatchObject({ ok: false, cause: "unreachable" });
    expect(w.seen.b).toHaveLength(0);
  }, 30_000);

  it("a trade waits for the hub's approval, then the PC runs it once with the approval id", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true }]);
    const first = env(await w.c.call("use", { tool: "notes_send_order", args: { qty: 1 } }));
    expect(first).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(w.seen.a).toHaveLength(0);
    const id = (first.approval as { id: string }).id;
    const done = await w.c.core.approvals.decide(id, "approve", "admin");
    expect(done.status).toBe("executed");
    expect(w.seen.a).toHaveLength(1);
    expect(w.seen.a![0]!.args).toMatchObject({ tool: "send_order", approval_id: id });
  }, 30_000);

  it("I3: a session relayed from a PC runs on that PC first, and only it sees that PC's remote: false servers", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true, last_request: "2026-12-11T09:00:00Z" }, { id: "b", name: "Laptop", online: true, last_request: "2026-12-10T09:00:00Z" }]);
    const own = { id: "s-laptop", client: "Claude Code", route: "attached" as const, capabilities: {}, node: "b" };
    expect(w.hub.choose("notes_search", own).node.name).toBe("Laptop");
    const off = catalog({ id: "priv", remote: false });
    off.servers[0]!.tools = off.servers[0]!.tools.map((t) => ({ ...t, name: t.name.replace("notes_", "priv_") }));
    w.hub.setCatalog("b", { servers: [...catalog().servers, ...off.servers] });
    expect(w.hub.tools(own).map((t) => t.name)).toContain("priv_search");
    expect(w.hub.tools({ ...own, id: "other", node: "a" }).map((t) => t.name)).not.toContain("priv_search");
    expect(await w.hub.call({ session: own }, "priv_search", { q: "x" })).toMatchObject({ ok: true });
    expect(w.seen.b!.at(-1)!.args).toMatchObject({ connector: "priv", own_session: true });
    expect(await w.hub.call({ session: { ...own, id: "other", node: "a" } }, "priv_search", { q: "x" })).toMatchObject({ ok: false, cause: "blocked_by_policy" });
  }, 30_000);

  it("I5: a read whose PC stops answering names the PC", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true, answer: () => "silent" }]);
    const r = env(await w.c.call("notes_search", { q: "x" }));
    expect(r).toMatchObject({ ok: false, cause: "unreachable" });
    expect(String(r.error)).toContain("Desk");
  }, 30_000);

  it("a server turned off for the hub is refused by name", async () => {
    const w = await world([{ id: "a", name: "Desk", online: true }]);
    w.hub.setCatalog("a", { servers: [{ id: "notes", remote: false, state: "running", tools: [] }] });
    expect(text(await w.c.call("use", { tool: "notes_search", args: { q: "x" } }))).toMatch(/turned off for use through the hub/);
  }, 30_000);
});

describe("hub route /node/mcp-catalog", () => {
  it("stores a PC's catalog; over 4 MB is refused with 413 and the limit", async () => {
    const { nodeHub } = await import("../helpers/node-hub.js");
    const h = await nodeHub();
    try {
      const { device_token, node_id } = h.pair("Desk");
      const post = (body: string) => fetch(`${h.base}/node/mcp-catalog`, { method: "POST", headers: { authorization: `Bearer ${device_token}`, "content-type": "application/json" }, body });
      expect((await post(JSON.stringify(catalog()))).status).toBe(200);
      expect(h.core.hubMcp!.tools().map((t) => t.node.id)).toContain(node_id);
      const big = await post(JSON.stringify({ servers: [], pad: "x".repeat(4 * 1024 * 1024 + 10) }));
      expect(big.status).toBe(413);
      expect(JSON.stringify(await big.json())).toContain(String(4 * 1024 * 1024));
    } finally { await h.close(); }
  }, 30_000);
});

describe("final review fixes (catalog)", () => {
  it("one server with a long or bad id does not make the hub refuse the PC's other servers", async () => {
    const { parseCatalog } = await import("../../src/server/mcp-remote.js");
    const good = catalog().servers[0]!;
    const c = parseCatalog({ servers: [good, { ...good, id: "x".repeat(80) }, { id: "Bad Id", tools: [] }] });
    expect(c.servers.map((s) => s.id)).toEqual(["notes", "x".repeat(80)]);
  });
});
