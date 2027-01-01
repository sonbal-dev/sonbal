// Standalone mode (design 6.5): when the hub cannot be reached an attached PC answers on its own with a notice, or (with
// hub.fallback: fail) says the hub is unreachable; a request that may have run on the hub is never run again here. On
// return the PC's audit records of the period go to the hub's /node/audit once, stamped with the PC's name. Loopback only.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import { stuck } from "../helpers/stuck-state.js";
import { Fallback, auditUploader, keyIsOnHub, letGoOfTakenTabs, standaloneFile, standaloneNotice } from "../../src/attach/fallback.js";
import { BRAND } from "../../src/brand.js";
import type { AuditRecord } from "../../src/core/audit.js";
import type { Core } from "../../src/core/index.js";
import { handleConnection } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { AUDIT_UPLOAD_RECORDS } from "../../src/node-link.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { nodeHub, PUBLIC, type NodeHub } from "../helpers/node-hub.js";
import { ECHO, ECHO2, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
vi.mock("node:fs", async (l) => (await import("../helpers/stuck-state.js")).stuckFs(await l()));
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  stuck.on = false; stuck.copyFails = true; stuck.writes.length = 0;
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function hub(): Promise<NodeHub> {
  const h = await nodeHub();
  cleanup.push(() => h.close());
  return h;
}

const S = { client: "Claude Code", id: "s1", route: "local" as const };

describe("standalone notice", () => {
  it("is the spec's text with the cause", () => {
    expect(standaloneNotice("ECONNREFUSED 127.0.0.1:8080")).toBe("hub unreachable (ECONNREFUSED 127.0.0.1:8080); answered by this PC on its own");
  });
});

describe("a key asked for while the hub is away", () => {
  const signIn = { ok: false, cause: "not_configured", error: "slicktrip is not signed in", next_steps: ['oauth_connect("slicktrip") opens the server\'s sign-in page for the user; call again after they allow it.'] } as const;
  it("is on the hub, whichever tool asks: the user is not sent to a sign-in page", () => {
    const said = keyIsOnHub({ ...signIn, next_steps: [...signIn.next_steps] }, "the hub closed the stream");
    expect(said).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("on the hub, which cannot be reached right now (the hub closed the stream)") });
    expect(JSON.stringify(said)).not.toMatch(/oauth_connect|not signed in/);
  });
  it("other settings that are missing stay as they are", () => {
    const off = { ok: false, cause: "not_configured" as const, error: 'Connector "x" is disabled', next_steps: ['Remove "x" from connectors.disabled in the config file to use it.'] };
    expect(keyIsOnHub(off, "x")).toBe(off);
    const ok = { ok: true, data: 1 };
    expect(keyIsOnHub(ok, "x")).toBe(ok);
  });
});

describe("Fallback state file", () => {
  const make = (core: Core, onRepair?: (r: StateRepair) => void): Fallback =>
    new Fallback({ paths: core.paths, clock: core.clock, audit: core.audit, upload: async (r) => ({ added: r.length, skipped: 0 }), ...(onRepair ? { onRepair } : {}) });

  it("tries a hub that just went away every 5 s, and every 30 s after five minutes; anew the next time", async () => {
    const clock = fakeClock();
    const core = await testCore({ clock }); cleanup.push(() => core.close());
    const f = make(core);
    expect(f.retryCapS()).toBeUndefined();
    f.enter("ECONNREFUSED");
    expect(f.retryCapS()).toBe(5);
    clock.advance(4 * 60_000);
    f.enter("ECONNRESET");   // still the same absence
    clock.advance(61_000);
    expect(f.retryCapS()).toBe(30);
    await f.leave();
    f.enter("ECONNREFUSED");
    expect(f.retryCapS()).toBe(5);
  });

  it("writes go through writeDurable", async () => {
    const core = await testCore(); cleanup.push(() => core.close());
    make(core).enter("ECONNREFUSED");
    expect(stuck.writes).toContain(standaloneFile(core.paths));
  });

  it("a damaged standalone file is reported, not silently empty", async () => {
    const core = await testCore(); cleanup.push(() => core.close());
    const first = make(core); first.enter("ECONNREFUSED");
    const since = first.since!;
    const file = standaloneFile(core.paths);
    first.enter("ECONNRESET");   // the first save becomes .bak
    writeFileSync(file, Buffer.alloc(50));
    const repairs: StateRepair[] = [];
    expect(make(core, (r) => repairs.push(r)).since).toBe(since);   // restored from .bak
    expect(repairs).toHaveLength(1); expect(repairs[0]).toMatchObject({ file, kind: "restored" });
    writeFileSync(file, "{ torn"); writeFileSync(`${file}.bak`, "{ torn too");
    const reps2: StateRepair[] = [];
    expect(make(core, (r) => reps2.push(r)).since).toBeUndefined();
    expect(reps2).toHaveLength(1); expect(reps2[0]).toMatchObject({ kind: "reset" });
  });

  it("a damaged file that cannot be set aside is not written over", async () => {
    const core = await testCore(); cleanup.push(() => core.close());
    const file = standaloneFile(core.paths);
    writeFileSync(file, "garbage");
    stuck.on = true;
    const f = make(core);
    stuck.writes.length = 0;
    f.enter("ECONNREFUSED");
    expect(readFileSync(file, "utf8")).toBe("garbage");
    expect(stuck.writes).not.toContain(file);
    stuck.copyFails = false;
    f.enter("ECONNRESET");
    expect(JSON.parse(readFileSync(file, "utf8")).since).toBe(f.since);
  });
});

describe("Fallback state file, held and cleared", () => {
  it("a held damaged file is copied aside before the cleared state removes it, and its .bak goes too", async () => {
    const core = await testCore(); cleanup.push(() => core.close());
    const file = standaloneFile(core.paths);
    const f = new Fallback({ paths: core.paths, clock: core.clock, audit: core.audit, upload: async (r) => ({ added: r.length, skipped: 0 }) });
    f.enter("ECONNREFUSED"); f.enter("ECONNRESET");   // file and .bak exist
    writeFileSync(file, "garbage");
    stuck.on = true;
    const g = new Fallback({ paths: core.paths, clock: core.clock, audit: core.audit, upload: async (r) => ({ added: r.length, skipped: 0 }) });
    g.enter("ECONNREFUSED");
    await g.leave();   // since is cleared: save() removes the state
    expect(readFileSync(file, "utf8")).toBe("garbage");   // copy-aside failed: the damaged file is untouched
    stuck.copyFails = false;
    g.enter("ECONNRESET");
    await g.leave();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file + ".bak")).toBe(false);
    expect(readdirSync(core.paths.state).some((n) => n.startsWith("hub-standalone.json.corrupt-"))).toBe(true);
  });
});

describe("Fallback", () => {
  it("enter keeps the first since across causes and survives a restart; leave clears it", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    const uploads: AuditRecord[][] = [];
    const make = (): Fallback => new Fallback({ paths: core.paths, clock, audit: core.audit, upload: async (r) => { uploads.push(r); return { added: r.length, skipped: 0 }; } });
    const f = make();
    expect(f.active).toBe(false);
    f.enter("ECONNREFUSED 127.0.0.1:1");
    const since = clock.now();
    clock.advance(5_000);
    f.enter("no signal from the hub for 45 s");
    expect(f).toMatchObject({ active: true, since, cause: "no signal from the hub for 45 s" });
    expect(existsSync(standaloneFile(core.paths))).toBe(true);
    await core.audit.write({ session: S, tool: "get", connector: "echo2", effect: "read" });

    // A restart in the middle: the next daemon still knows what to upload, but is not standalone until something fails.
    const g = make();
    expect(g).toMatchObject({ active: false, since });
    await g.leave();
    expect(g.since).toBeUndefined();
    expect(existsSync(standaloneFile(core.paths))).toBe(false);
    expect(uploads).toHaveLength(1);
  });

  it("a refusal (version, changed key) survives a plain enter from a relay going down; only leave or a new refused report changes it", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    const f = new Fallback({ paths: core.paths, clock, audit: core.audit, upload: async (r) => ({ added: r.length, skipped: 0 }) });
    f.enter("update the hub", true);
    f.enter("ECONNREFUSED 127.0.0.1:1");
    expect(f).toMatchObject({ active: true, refused: true, cause: "update the hub" });
    f.enter("the hub's key changed", true);
    expect(f).toMatchObject({ refused: true, cause: "the hub's key changed" });
    await f.leave();
    expect(f).toMatchObject({ active: false, refused: false });
    f.enter("ECONNREFUSED 127.0.0.1:1");
    expect(f).toMatchObject({ active: true, refused: false, cause: "ECONNREFUSED 127.0.0.1:1" });
  });

  it("a session answered here keeps the period open after leave; its close uploads the rest", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    const uploads: AuditRecord[][] = [];
    const f = new Fallback({ paths: core.paths, clock, audit: core.audit, upload: async (r) => { uploads.push(r); return { added: r.length, skipped: 0 }; } });
    f.enter("x");
    const close = f.openLocal();
    await core.audit.write({ session: S, effect: "read", note: "during" });
    clock.advance(1000);
    await f.leave();
    expect(f.since).toBe(clock.now());   // the local session is still open
    clock.advance(1000);
    await core.audit.write({ session: S, effect: "read", note: "after the return" });
    close();
    close();   // twice is once
    await waitFor(() => f.since === undefined);
    expect(uploads.map((b) => b.map((r) => r.note))).toEqual([["during"], ["after the return"]]);
  });

  it("the last local session closing during an upload: its records after that upload go up with the next one", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    const uploads: AuditRecord[][] = [];
    let release: (() => void) | undefined;
    const f = new Fallback({
      paths: core.paths, clock, audit: core.audit,
      upload: async (r) => {
        uploads.push(r);
        if (uploads.length === 1) await new Promise<void>((done) => { release = done; });
        return { added: r.length, skipped: 0 };
      },
    });
    f.enter("x");
    const close = f.openLocal();
    await core.audit.write({ session: S, effect: "read", note: "during" });
    clock.advance(1000);
    const first = f.leave();
    await waitFor(() => release !== undefined);   // the upload is under way
    clock.advance(1000);
    await core.audit.write({ session: S, effect: "read", note: "while uploading" });
    close();   // the last local session closes in the middle of the upload
    release!();
    await first;
    await waitFor(() => uploads.length === 2 && f.since === undefined);
    expect(uploads.map((b) => b.map((r) => r.note))).toEqual([["during"], ["while uploading"]]);
  });

  it("a session answered here after the return (a request the hub never got) starts a period of its own: its records go up when it closes", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    const uploads: AuditRecord[][] = [];
    const f = new Fallback({ paths: core.paths, clock, audit: core.audit, upload: async (r) => { uploads.push(r); return { added: r.length, skipped: 0 }; } });
    expect(f.active).toBe(false);
    const close = f.openLocal();
    expect(f.since).toBe(clock.now());
    expect(existsSync(standaloneFile(core.paths))).toBe(true);   // a restart in the middle still uploads
    clock.advance(1000);
    await core.audit.write({ session: S, effect: "read", note: "answered here" });
    close();
    await waitFor(() => f.since === undefined);
    expect(uploads.map((b) => b.map((r) => r.note))).toEqual([["answered here"]]);
  });

  it("a failed upload is tried again after the retry pause while the hub stays reachable", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    let tries = 0;
    const f = new Fallback({
      paths: core.paths, clock, audit: core.audit, retryMs: 20,
      upload: async (r) => { if (tries++ === 0) throw new Error("ECONNRESET"); return { added: r.length, skipped: 0 }; },
    });
    cleanup.push(() => f.stop());
    f.enter("x");
    await core.audit.write({ session: S, effect: "read" });
    await expect(f.leave()).rejects.toThrow(/ECONNRESET/);
    await waitFor(() => f.since === undefined);
    expect(tries).toBe(2);
  });

  it("a failed upload keeps since (and the records) for the next return", async () => {
    const clock = fakeClock(Date.UTC(2026, 10, 17, 23, 0));
    const core = await testCore({ clock });
    cleanup.push(() => core.close());
    let fail = true;
    const f = new Fallback({
      paths: core.paths, clock, audit: core.audit,
      upload: async (r) => { if (fail) throw new Error("ECONNRESET"); return { added: r.length, skipped: 0 }; },
    });
    f.enter("x");
    await core.audit.write({ session: S, tool: "get", connector: "echo2", effect: "read" });
    await expect(f.leave()).rejects.toThrow(/ECONNRESET/);
    expect(f.active).toBe(false);
    expect(f.since).toBeDefined();
    fail = false;
    await f.leave();
    expect(f.since).toBeUndefined();
  });
});

describe("audit upload to the hub", () => {
  it("records across local midnight go up once, stamped with the PC's name; a retry after a crash mid-upload adds nothing", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const clock = fakeClock(Date.UTC(2026, 10, 17, 14, 50));   // 23:50 in Seoul
    const core = await testCore({ clock, config: "timezone: Asia/Seoul\n" });
    cleanup.push(() => core.close());
    await core.audit.write({ session: S, tool: "get", connector: "echo2", effect: "read", note: "before standalone" });
    clock.advance(60_000);

    const upload = auditUploader({ hubBase: h.base, token: () => pc.device_token });
    let crashAfter = Infinity;   // batches sent before the "crash"
    let sent = 0;
    const f = new Fallback({
      paths: core.paths, clock, audit: core.audit, batchRecords: 2,
      upload: async (records) => {
        if (sent >= crashAfter) throw new Error("the PC stopped mid-upload");
        sent++;
        return upload(records);
      },
    });
    f.enter("ECONNREFUSED 127.0.0.1:1");
    const since = f.since!;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await core.audit.write({ session: S, tool: "get", connector: "echo2", effect: "read", note: `standalone ${i}` }));
      clock.advance(3 * 60_000);   // 23:51 ... 00:03: two day files
    }
    expect(readdirSync(core.paths.audit).filter((n) => n.endsWith(".jsonl")).sort()).toEqual(["2026-11-17.jsonl", "2026-11-18.jsonl"]);
    crashAfter = 1;
    await expect(f.leave()).rejects.toThrow(/mid-upload/);
    crashAfter = Infinity;
    await f.leave();

    const onHub = (await h.core.audit.query({ text: "Desk PC", limit: 100 })).filter((r) => r.origin === "Desk PC");
    expect(onHub.map((r) => r.pc_id).sort()).toEqual([...ids].sort());
    expect(onHub.every((r) => r.session.client === "Claude Code")).toBe(true);
    expect((await h.core.audit.query({ text: "before standalone" })).length).toBe(0);

    // The upload itself is on the hub's record, with the PC as the caller.
    const imports = await h.core.audit.query({ text: "node_audit" });
    expect(imports.length).toBeGreaterThanOrEqual(2);
    expect(imports[0]).toMatchObject({ tool: "node_audit", effect: "admin", session: { client: "Desk PC", route: "attached" } });

    // Everything again: the hub adds 0.
    expect(await upload(await core.audit.recordsSince(since))).toEqual({ added: 0, skipped: 5 });
  });

  it("/node/audit needs a device token and caps the record count", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const post = (body: unknown, token?: string) => fetch(`${h.base}/node/audit`, {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
    });
    expect((await post({ records: [] })).status).toBe(401);
    const many = Array.from({ length: AUDIT_UPLOAD_RECORDS + 1 }, (_, i) => ({ ts: new Date(0).toISOString(), id: `a_${i}`, session: S, effect: "read" }));
    expect((await post({ records: many }, pc.device_token)).status).toBe(413);
    expect((await post({ records: "x" }, pc.device_token)).status).toBe(400);
    const r = await post({ records: [{ ts: "2026-11-17T15:00:00.000Z", id: "a_ok1", session: S, effect: "read", origin: "Other" }, { id: "../x" }] }, pc.device_token);
    expect(await r.json()).toMatchObject({ ok: true, added: 1, skipped: 0, invalid: 1 });
    expect(await h.core.audit.query({ text: '"pc_id":"a_ok1"' })).toMatchObject([{ origin: "Desk PC", session: { node: pc.node_id } }]);
  });
});

describe("attached PC daemon in standalone mode", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Line = any;
  interface LineClient { send(o: unknown): void; until(pred: (l: Line) => boolean): Promise<Line>; close(): void }

  async function pcDaemon(h: NodeHub, token: string, o: { config?: string; fetch?: typeof fetch; graceMs?: number } = {}) {
    const core = await testCore({ user: { "echo2.yaml": ECHO2, "echo.yaml": ECHO }, ...(o.config ? { config: o.config } : {}) });
    cleanup.push(() => core.close());
    const toolset = new Toolset(core);
    registerCoreTools(toolset, core,
      { secretUrl: () => `${PUBLIC}/?t=keys`, open: async () => true, adminUrl: () => `${PUBLIC}/?t=admin`, approvalUrl: () => `${PUBLIC}/?t=approvals` },
      { pid: 1, version: VERSION, started: 0, sessions: () => [] });
    const fallback = new Fallback({ paths: core.paths, clock: core.clock, audit: core.audit, upload: auditUploader({ hubBase: h.base, token: () => token }), ...(o.graceMs !== undefined ? { graceMs: o.graceMs } : {}) });
    const lifecycle = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
    const sockets = new Set<Socket>();
    const server: Server = createServer((sock) => {
      sockets.add(sock);
      handleConnection(sock, {
        token: "good", core, toolset, lifecycle, onStop: () => {},
        daemon: { pid: 1, version: VERSION, started: 0, sessions: () => [] },
        hub: () => ({ base: h.base, token: () => token, fallback, ...(o.fetch ? { fetch: o.fetch } : {}) }),
      });
    });
    const addr = pipeAddress(core.paths);
    await new Promise<void>((r) => server.listen(addr, () => r()));
    cleanup.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => server.close(() => r())); });

    const open = (): Promise<LineClient> => new Promise((resolve, reject) => {
      const sock = createConnection(addr);
      const lines: Line[] = [];
      const waiters: Array<() => void> = [];
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          lines.push(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
        for (const w of waiters.splice(0)) w();
      });
      sock.on("error", () => {});
      sock.once("error", reject);
      sock.once("connect", () => resolve({
        send: (m) => sock.write(`${JSON.stringify(m)}\n`),
        close: () => sock.end(),
        async until(pred) {
          for (;;) {
            const at = lines.findIndex(pred);
            if (at >= 0) return lines.splice(at, 1)[0];
            await new Promise<void>((r) => waiters.push(r));
          }
        },
      }));
    });
    /** A shim connection that said hello and initialized as Claude Code. */
    const session = async (): Promise<LineClient> => {
      const c = await open();
      c.send({ [BRAND.formatKey]: "hello", token: "good", shimVersion: VERSION, protocol: PROTOCOL, route: "local", node: process.version, execPath: process.execPath });
      await c.until((l) => l[BRAND.formatKey] === "welcome");
      c.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "Claude Code", version: "1" } } });
      await c.until((l) => l.id === 1);
      c.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return c;
    };
    let next = 100;
    const call = async (c: LineClient, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const id = next++;
      c.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      const answer = await c.until((l) => l.id === id);
      return JSON.parse(answer.result.content[0].text) as Record<string, unknown>;
    };
    return { core: core as Core & { requests: typeof core.requests }, fallback, lifecycle, session, call };
  }

  const read = (path: string) => ({ connector: "echo2", path });

  it("hub down: the call is answered by this PC with the notice; the session stays local", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const d = await pcDaemon(h, pc.device_token);
    const c = await d.session();   // initialized through the hub
    await h.kill();
    await new Promise((r) => setTimeout(r, 100));

    const env = await d.call(c, "get", read("/one"));
    expect(env).toMatchObject({ ok: true });
    expect(env.notice).toMatch(/^hub unreachable \(ECONNREFUSED .*\); answered by this PC on its own$/);
    expect(d.fallback).toMatchObject({ active: true });
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
    // The replayed initialize named the client on this PC too.
    expect((await d.core.audit.query({ connector: "echo2" }))[0]!.session.client).toBe("Claude Code");

    // The next call goes straight to this PC (no second wait on the dead hub).
    const started = Date.now();
    expect(await d.call(c, "get", read("/two"))).toMatchObject({ ok: true, notice: expect.stringContaining("answered by this PC on its own") });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/one", "/two"]);
    await waitFor(() => d.lifecycle.inflight() === 0);
  });

  it("hub.fallback: fail answers unreachable with the cause and runs nothing here", async () => {
    const h = await hub();
    const pc = h.pair();
    const d = await pcDaemon(h, pc.device_token, { config: "hub:\n  fallback: fail\n" });
    const c = await d.session();
    await h.kill();
    await new Promise((r) => setTimeout(r, 100));
    const env = await d.call(c, "get", read("/one"));
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(env.error).toMatch(/^hub unreachable \(ECONNREFUSED /);
    expect(d.core.requests).toEqual([]);
  });

  it("a hub this PC refused (version, changed key): with fallback local sessions are answered here with that cause; with fail tool calls are refused, nothing relayed", async () => {
    const h = await hub();
    const pc = h.pair();
    const cause = "This PC runs Sonbal 0.2.0 and the hub runs 0.1.0; update the hub to attach this PC.";
    const local = await pcDaemon(h, pc.device_token);
    local.fallback.enter(cause, true);
    const c1 = await local.session();
    expect(await local.call(c1, "get", read("/one"))).toMatchObject({ ok: true, notice: `hub unreachable (${cause}); answered by this PC on its own` });

    const failing = await pcDaemon(h, pc.device_token, { config: "hub:\n  fallback: fail\n" });
    failing.fallback.enter(cause, true);
    const c2 = await failing.session();
    const env = await failing.call(c2, "get", read("/two"));
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(env.error).toBe(`hub refused (${cause}); hub.fallback is fail, so nothing was run`);
    expect(h.core.requests).toEqual([]);
    expect(failing.core.requests).toEqual([]);
  });

  it("fail mode: a refusal stays after the relay of an open session goes down (a plain enter does not lift it)", async () => {
    const h = await hub();
    const pc = h.pair();
    const cause = "the hub's key changed";
    const d = await pcDaemon(h, pc.device_token, { config: "hub:\n  fallback: fail\n" });
    d.fallback.enter(cause, true);
    d.fallback.enter("ECONNREFUSED 127.0.0.1:1");   // what connection.ts does when a relay goes down
    const c = await d.session();
    const env = await d.call(c, "get", read("/one"));
    expect(env.error).toBe(`hub refused (${cause}); hub.fallback is fail, so nothing was run`);
    expect(d.fallback).toMatchObject({ refused: true, cause });
    expect(h.core.requests).toEqual([]);
  });

  it("a request that may have reached the hub (maybe_ran) is answered outcome_unknown, never run again here", async () => {
    const h = await hub();
    const pc = h.pair();
    const resetting: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"tools/call"')) {
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      }
      return fetch(input, init);
    };
    const d = await pcDaemon(h, pc.device_token, { fetch: resetting });
    const c = await d.session();
    const env = await d.call(c, "send", { connector: "echo2", method: "POST", path: "/x" });
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(env.notice).toBeUndefined();
    expect(d.core.requests).toEqual([]);
    expect(h.core.requests).toEqual([]);
  });

  it("an initialize whose link broke on the way (maybe_ran) is safe to repeat: this PC answers the session on its own", async () => {
    const h = await hub();
    const pc = h.pair();
    const resetting: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"initialize"')) {
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      }
      return fetch(input, init);
    };
    const d = await pcDaemon(h, pc.device_token, { fetch: resetting });
    const c = await d.session();
    expect(await d.call(c, "get", read("/one"))).toMatchObject({ ok: true, notice: expect.stringContaining("answered by this PC on its own") });
    expect(h.core.requests).toEqual([]);
  });

  it("a reset then a refused connection on the same request is still maybe_ran: outcome_unknown, not run here", async () => {
    const h = await hub();
    const pc = h.pair();
    let calls = 0;
    const fail = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code} 127.0.0.1:1`), { code }) });
    const flaky: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"tools/call"')) throw fail(calls++ === 0 ? "ECONNRESET" : "ECONNREFUSED");
      return fetch(input, init);
    };
    const d = await pcDaemon(h, pc.device_token, { fetch: flaky });
    const c = await d.session();
    const env = await d.call(c, "send", { connector: "echo2", method: "POST", path: "/x" });
    expect(calls).toBe(2);
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(d.fallback.active).toBe(true);   // the relay went down
    expect(d.core.requests).toEqual([]);
    expect(h.core.requests).toEqual([]);
  });

  /** A tunnel in front of the hub: it passes requests on, or answers `status` with its error page while the hub is "down". */
  function tunnel(): { fetch: typeof fetch; status?: number; posts: number } {
    const g: { fetch: typeof fetch; status?: number; posts: number } = {
      posts: 0,
      fetch: async (input, init) => {
        if (g.status === undefined) return fetch(input, init);
        if (init?.method === "POST") g.posts++;
        return new Response(`<html><body><h1>Error 1033</h1>${"Cloudflare Tunnel error. ".repeat(50)}</body></html>`, { status: g.status, headers: { "content-type": "text/html" } });
      },
    };
    return g;
  }

  it("behind a tunnel, HTTP 502 twice: maybe sent, so outcome_unknown and nothing runs on the PC; the retry is marked resent", async () => {
    const h = await hub();
    const pc = h.pair();
    const bodies: string[] = [];
    const g = tunnel();
    const rec: typeof fetch = async (input, init) => {
      if (g.status !== undefined && init?.method === "POST" && typeof init.body === "string") bodies.push(init.body);
      return g.fetch(input, init);
    };
    const d = await pcDaemon(h, pc.device_token, { fetch: rec });
    const c = await d.session();
    expect(await d.call(c, "get", read("/relayed"))).toMatchObject({ ok: true });
    g.status = 502;
    const env = await d.call(c, "send", { connector: "echo2", method: "POST", path: "/x" });
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[1]!).params._meta["sonbal/resent"]).toBe(true);
    expect(d.core.requests).toEqual([]);
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/relayed"]);
  });

  it("behind a tunnel, HTTP 530 twice: never sent, so the call is still answered on this PC", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
    const c = await d.session();
    expect(await d.call(c, "get", read("/relayed"))).toMatchObject({ ok: true });
    g.status = 530;
    expect(await d.call(c, "get", read("/one"))).toMatchObject({ ok: true, notice: expect.stringContaining("HTTP 530") });
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
  });

  for (const status of [503, 530]) {
    it(`behind a tunnel, HTTP ${status} while the hub is down: an open session's next call is answered here with the notice`, async () => {
      const h = await hub();
      const pc = h.pair("Desk PC");
      const g = tunnel();
      const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
      const c = await d.session();
      expect(await d.call(c, "get", read("/relayed"))).toMatchObject({ ok: true });
      g.status = status;
      const env = await d.call(c, "get", read("/one"));
      expect(env).toMatchObject({ ok: true });
      expect(env.notice).toMatch(new RegExp(`^hub unreachable \\(HTTP ${status} from .*Error 1033.*\\); answered by this PC on its own$`));
      expect(String(env.notice).length).toBeLessThan(330);
      expect(d.fallback).toMatchObject({ active: true });
      expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
      expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/relayed"]);
    });
  }

  it("behind a tunnel, HTTP 504 while the hub is down: outcome_unknown, never run here", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
    const c = await d.session();
    g.status = 504;
    expect(await d.call(c, "send", { connector: "echo2", method: "POST", path: "/x" })).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(d.core.requests).toEqual([]);
  });

  it("the hub revoked this PC (401): the call is answered here, the notice says to attach again", async () => {
    const h = await hub();
    const pc = h.pair();
    const d = await pcDaemon(h, pc.device_token);
    const c = await d.session();
    h.nodes.revoke(pc.node_id);
    const env = await d.call(c, "get", read("/one"));
    expect(env).toMatchObject({ ok: true });
    expect(env.notice).toBe(`hub unreachable (the hub no longer accepts this PC (HTTP 401); run \`${BRAND.cli} attach ${h.base}\` again); answered by this PC on its own`);
  });

  it("standalone already (the job stream went down): an open relayed session's next request is answered here at once, without trying the hub", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
    const c = await d.session();
    expect(await d.call(c, "get", read("/relayed"))).toMatchObject({ ok: true });
    g.status = 530;
    d.fallback.enter("HTTP 530 from the hub's address");
    const started = Date.now();
    const env = await d.call(c, "get", read("/one"));
    expect(env).toMatchObject({ ok: true, notice: "hub unreachable (HTTP 530 from the hub's address); answered by this PC on its own" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(g.posts).toBe(0);
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
  });

  it("a session opened while standalone is local from the start; once back, new sessions relay and the records go up", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const d = await pcDaemon(h, pc.device_token);
    d.fallback.enter("no signal from the hub for 45 s");
    const local = await d.session();
    expect(await d.call(local, "get", read("/local"))).toMatchObject({ ok: true, notice: "hub unreachable (no signal from the hub for 45 s); answered by this PC on its own" });
    expect(h.core.requests).toEqual([]);
    expect(h.sessions.size).toBe(0);

    await d.fallback.leave();
    const relayed = await d.session();
    const back = await d.call(relayed, "get", read("/relayed"));
    expect(back).toMatchObject({ ok: true });
    expect(back.notice).toBeUndefined();
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/relayed"]);
    // The session opened while standalone goes back to the hub at its next request: no notice, the hub runs it.
    const rejoined = await d.call(local, "get", read("/rejoined"));
    expect(rejoined).toMatchObject({ ok: true });
    expect(rejoined.notice).toBeUndefined();
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/relayed", "/rejoined"]);
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/local"]);
    // Nothing local is open any more, so the period ends and its records go up.
    await waitFor(() => d.fallback.since === undefined);
    expect(d.fallback.localSessions).toBe(0);
    const uploaded = async () => (await h.core.audit.query({ connector: "echo2", limit: 10 })).filter((r) => r.origin === "Desk PC").map((r) => r.request?.url).sort();
    expect(await uploaded()).toEqual(["https://echo2.test/local"]);
  });

  it("a relayed session answered here while the hub was down goes back to the hub once it is back", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
    const c = await d.session();
    expect(await d.call(c, "get", read("/before"))).toMatchObject({ ok: true });
    g.status = 530;
    d.fallback.enter("HTTP 530 from the hub's address");
    expect(await d.call(c, "get", read("/down"))).toMatchObject({ ok: true, notice: "hub unreachable (HTTP 530 from the hub's address); answered by this PC on its own" });
    g.status = undefined;
    await d.fallback.leave();
    const back = await d.call(c, "get", read("/after"));
    expect(back).toMatchObject({ ok: true });
    expect(back.notice).toBeUndefined();
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/before", "/after"]);
    expect(d.core.requests.map((r) => r.url.pathname)).toEqual(["/down"]);
  });

  it("a hub that is back within the grace answers the call itself; the calls sent meanwhile keep their order", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch, graceMs: 2_000 });
    const c = await d.session();
    g.status = 530;
    d.fallback.enter("the hub closed the stream");
    const one = d.call(c, "get", read("/one")), two = d.call(c, "get", read("/two"));
    await new Promise((r) => setTimeout(r, 150));
    expect(d.core.requests).toHaveLength(0);
    g.status = undefined;
    await d.fallback.leave();
    expect((await one).notice).toBeUndefined();
    expect(await two).toMatchObject({ ok: true });
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/one", "/two"]);
    expect(d.core.requests).toHaveLength(0);
  });

  it("a hub that stays away is waited for once; a key it has is not called missing, and the tool list given meanwhile is renewed on the return", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch, graceMs: 300 });
    const c = await d.session();
    g.status = 530;
    const started = Date.now();
    const env = await d.call(c, "get", { connector: "echo", path: "/x" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    expect(env).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("echo's keys are on the hub, which cannot be reached right now") });
    const again = Date.now();
    expect(await d.call(c, "get", read("/two"))).toMatchObject({ ok: true, notice: expect.stringContaining("on its own") });
    expect(Date.now() - again).toBeLessThan(250);
    c.send({ jsonrpc: "2.0", id: 9_001, method: "tools/list" });
    await c.until((l) => l.id === 9_001);
    g.status = undefined;
    await d.fallback.leave();
    const changed = c.until((l) => l.method === "notifications/tools/list_changed");
    expect(await d.call(c, "get", read("/three"))).toMatchObject({ ok: true });
    await changed;
  });

  it("going back to the hub lets go of the user's tabs this client's browser sessions took here", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = tunnel();
    const d = await pcDaemon(h, pc.device_token, { fetch: g.fetch });
    const released: number[] = [];
    const tabs = [{ tabId: 7, how: "taken" }, { tabId: 8, how: "opened" }];
    (d.core as { control?: unknown }).control = { sessions: { list: () => [{ key: { client: "local|Claude Code", name: "work" }, ownedTabs: () => tabs, release: async (t: number) => { released.push(t); } }] } };
    const c = await d.session();
    g.status = 530;
    d.fallback.enter("HTTP 530 from the hub's address");
    await d.call(c, "get", read("/down"));
    expect(released).toEqual([]);
    g.status = undefined;
    await d.fallback.leave();
    await d.call(c, "get", read("/after"));
    await vi.waitFor(() => expect(released).toEqual([7]));
  });
});

describe("back on the hub: the tabs a session took while answered here are let go", () => {
  const fake = (client: string, tabs: Array<{ tabId: number; how: "taken" | "opened" }>) => {
    const released: number[] = [];
    return { released, s: { key: { client, name: "work" }, ownedTabs: () => tabs, release: async (t: number) => { released.push(t); } } };
  };

  it("lets go of the taken tabs of this client's sessions only, and leaves the tabs they opened", async () => {
    const mine = fake("local|Claude Code", [{ tabId: 1, how: "taken" }, { tabId: 2, how: "opened" }]);
    const hubs = fake("hub:Claude Code", [{ tabId: 3, how: "taken" }]);
    const other = fake("local|Codex", [{ tabId: 4, how: "taken" }]);
    const n = await letGoOfTakenTabs({ sessions: { list: () => [mine.s, hubs.s, other.s] } }, "local|Claude Code");
    expect(n).toBe(1);
    expect(mine.released).toEqual([1]);
    expect(hubs.released).toEqual([]);
    expect(other.released).toEqual([]);
  });

  it("does nothing without browser control, and a release that fails does not stop the others", async () => {
    expect(await letGoOfTakenTabs(undefined, "local|x")).toBe(0);
    const a = { key: { client: "local|x", name: "a" }, ownedTabs: () => [{ tabId: 1, how: "taken" as const }, { tabId: 2, how: "taken" as const }], release: vi.fn(async (t: number) => { if (t === 1) throw new Error("gone"); }) };
    expect(await letGoOfTakenTabs({ sessions: { list: () => [a] } }, "local|x")).toBe(1);
    expect(a.release).toHaveBeenCalledTimes(2);
  });
});
