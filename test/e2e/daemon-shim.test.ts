// Daemon + shim end to end: real dist/shim.mjs processes, real daemons in temporary homes, a fake upstream.
// Run with `npm run test:e2e` (builds first).
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { paths } from "../../src/core/paths.js";
import { handshake } from "../../src/daemon/probe.js";
import { encodeLine } from "../../src/daemon/wire.js";
import { PROTOCOL } from "../../src/version.js";
import { alive, cleanup, client, daemonPid, freshHome, SHIM, sleep, unusedPipe, upstream, waitFor, type Client } from "./helpers.js";

let a: Client;
let b: Client;

afterAll(cleanup);

describe("daemon and shim", () => {
  it("two shims started together share one daemon", async () => {
    [a, b] = [client("A"), client("B")];
    await Promise.all([a.init(), b.init()]);
    expect((await a.tool("status")).data.daemon.pid).toBe((await b.tool("status")).data.daemon.pid);
  });

  it("a key stored through A shows echo_ping to B via list_changed", async () => {
    await a.tool("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" });
    await waitFor(() => b.notifications.includes("notifications/tools/list_changed"));
    expect((await b.request("tools/list")).result.tools.map((t: any) => t.name)).toContain("echo_ping");
  });

  it("get through B succeeds and never prints the key", async () => {
    expect((await b.tool("get", { connector: "echo", path: "/items" })).ok).toBe(true);
    expect(b.raw.join("\n")).not.toContain("fakeEchoToken123456");
    expect(upstream.requests.at(-1)!.headers.authorization).toBe("Bearer fakeEchoToken123456");
  });

  it("parallel calls through both shims all succeed", async () => {
    const calls = [a, b, a, b, a, b].map((c, i) => c.tool("get", { connector: "echo", path: `/parallel/${i}` }));
    const results = await Promise.all(calls);
    expect(results.every((r) => r.ok === true)).toBe(true);
    for (let i = 0; i < 6; i++) expect(upstream.count("GET", `/parallel/${i}`)).toBe(1);
  });

  it("a killed daemon is replaced on the next call", async () => {
    const old = daemonPid();
    process.kill(old);
    expect((await a.tool("status")).data.daemon.pid).not.toBe(old);
  });

  it("in-flight writes become outcome_unknown, reads are re-run", async () => {
    const send = a.tool("send", { connector: "echo", method: "POST", path: "/slow" });
    const get = a.tool("get", { connector: "echo", path: "/slow-read" });
    await waitFor(() => upstream.count("POST", "/slow") === 1 && upstream.count("GET", "/slow-read") === 1);   // both in flight
    process.kill(daemonPid());
    expect((await send).cause).toBe("outcome_unknown");
    expect((await get).ok).toBe(true);
    await sleep(3000);
    expect(upstream.count("POST", "/slow")).toBe(1);
    expect(upstream.count("GET", "/slow-read")).toBe(2);   // the first daemon's attempt, then the re-run
  });

  it("stale state file pointing at a live foreign pid", async () => {
    const h = freshHome();   // no daemon has run here
    writeFileSync(join(h, "state", "daemon.json"), JSON.stringify({ pid: process.pid, version: "0", protocol: 1, pipe: unusedPipe(), httpPort: 0, token: "x", started: 0 }));
    writeFileSync(join(h, "state", "daemon.lock"), String(process.pid));
    const c = client("C", h);
    await c.init();
    expect((await c.tool("status")).data.daemon.pid).not.toBe(process.pid);
    await c.close();
  });

  it("an older daemon is told to stop and replaced by this shim's own", async () => {
    const h = freshHome();
    const p = paths(h);
    const pipe = unusedPipe();
    const seen: string[] = [];
    const socks = new Set<Socket>();
    // Answers a hello as a daemon one protocol older; closes its pipe when told to stop.
    const fake = createServer((s) => {
      socks.add(s);
      s.setEncoding("utf8");
      s.on("error", () => {});
      let buf = "";
      s.on("data", (chunk: string) => {
        buf += chunk;
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const m = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          const kind = m[BRAND.formatKey];
          seen.push(kind ?? m.method);
          if (kind === "hello") {
            s.write(`${JSON.stringify({ [BRAND.formatKey]: "welcome", daemonVersion: "0.0.1", protocol: PROTOCOL - 1, compatible: false, message: "older" })}\n`);
          } else if (kind === "stop") {
            fake.close();
            for (const x of socks) x.destroy();
          }
        }
      });
    });
    await new Promise<void>((resolve) => fake.listen(pipe, resolve));
    writeFileSync(p.daemonJson, JSON.stringify({ pid: process.pid, version: "0.0.1", protocol: PROTOCOL - 1, pipe, httpPort: 0, token: "fake-token", started: 0 }));
    writeFileSync(p.daemonLock, String(process.pid));
    const c = client("E", h);
    await c.init();
    expect(seen).toContain("stop");
    expect((await c.tool("status")).data.daemon.pid).not.toBe(process.pid);
    await c.close();
    fake.close();
  });

  it("every reconnect sends tools/list_changed once: another version has other tools, the same one may have listed them with its hub away", async () => {
    const h = freshHome();
    const p = paths(h);
    const pipe = unusedPipe();
    const versions = ["0.9.0", "0.9.1", "0.9.1"];   // one per hello: the second link is an upgraded daemon, the third the same
    let hellos = 0;
    const dropped = new Set<string>();
    const socks = new Set<Socket>();
    // A fake daemon: answers every request, but drops the link the first time it sees a tools/call named drop*.
    const fake = createServer((s) => {
      socks.add(s);
      s.setEncoding("utf8");
      s.on("error", () => {});
      let buf = "";
      const handle = (m: any): void => {
        if (m.id === undefined || typeof m.method !== "string") return;
        const name = m.params?.name;
        if (m.method === "tools/call" && typeof name === "string" && name.startsWith("drop") && !dropped.has(name)) {
          dropped.add(name);
          s.destroy();
          return;
        }
        const result = m.method === "tools/call" ? { content: [{ type: "text", text: "{\"ok\":true}" }] } : {};
        s.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n`);
      };
      s.on("data", (chunk: string) => {
        buf += chunk;
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const m = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          const kind = m[BRAND.formatKey];
          if (kind === "hello") {
            const daemonVersion = versions[Math.min(hellos++, versions.length - 1)];
            s.write(`${JSON.stringify({ [BRAND.formatKey]: "welcome", daemonVersion, protocol: PROTOCOL, compatible: true })}\n`);
          } else if (kind === "resent") handle(m.message);
          else if (kind === undefined) handle(m);
        }
      });
    });
    await new Promise<void>((resolve) => fake.listen(pipe, resolve));
    writeFileSync(p.daemonJson, JSON.stringify({ pid: process.pid, version: "0.9.0", protocol: PROTOCOL, pipe, httpPort: 0, token: "fake-token", started: 0 }));
    writeFileSync(p.daemonLock, String(process.pid));
    const c = client("V", h);
    await c.init();
    const listChanged = (): number => c.notifications.filter((n) => n === "notifications/tools/list_changed").length;
    expect(listChanged()).toBe(0);

    expect((await c.tool("drop1")).ok).toBe(true);      // answered by the upgraded daemon after the reconnect
    expect(hellos).toBe(2);
    await waitFor(() => listChanged() === 1);

    expect((await c.tool("drop2")).ok).toBe(true);      // the same version again
    expect(hellos).toBe(3);
    await waitFor(() => listChanged() === 2);
    await sleep(300);
    expect(listChanged()).toBe(2);
    await c.close();
    fake.close();
    for (const x of socks) x.destroy();
  });

  it("a client arriving while a stopped daemon still drains gets a fresh daemon", async () => {
    const h = freshHome();
    const g = client("G", h);
    await g.init();
    await g.tool("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" });
    await g.close();   // no shim of its own may restart the daemon below
    const old = daemonPid(h);
    // A bare pipe session keeps the stopped daemon busy for 4 s, then asks it to stop.
    const hs = (await handshake(paths(h), "local"))!;
    hs.socket.resume();
    const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-raw", version: "0" } };
    hs.socket.write(encodeLine({ jsonrpc: "2.0", id: 1, method: "initialize", params: init }));
    hs.socket.write(encodeLine({ jsonrpc: "2.0", method: "notifications/initialized" }));
    hs.socket.write(encodeLine({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo", path: "/drain" } } }));
    await waitFor(() => upstream.count("GET", "/drain") === 1);   // in flight
    hs.socket.write(encodeLine({ [BRAND.formatKey]: "stop" }));
    await waitFor(() => readFileSync(join(h, "logs", "daemon.log"), "utf8").includes("daemon stopping"));
    const k = client("H", h);   // its first start steps aside for the young lock; the shim starts once more after
    await k.init();
    expect((await k.tool("status")).data.daemon.pid).not.toBe(old);
    expect(upstream.count("GET", "/drain")).toBe(1);
    hs.socket.destroy();
    await k.close();
  });

  it("a cancelled request is not waited for when stdin closes", async () => {
    const x = client("X", freshHome());
    await x.init();
    await x.tool("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" });
    x.send({ jsonrpc: "2.0", id: "cancel-me", method: "tools/call", params: { name: "get", arguments: { connector: "echo", path: "/slow-cancel" } } });
    await waitFor(() => upstream.count("GET", "/slow-cancel") === 1);
    x.notify("notifications/cancelled", { requestId: "cancel-me", reason: "test" });
    const t0 = Date.now();
    await x.close();
    expect(Date.now() - t0).toBeLessThan(3000);   // not the 10 s drain: the server never answers a cancelled request
  });

  it("client lines on the shim's control channel are dropped", async () => {
    const x = client("Y");
    await x.init();
    const before = (await x.tool("status")).data.daemon.pid;
    x.send({ [BRAND.formatKey]: "stop" });
    await waitFor(() => x.stderr.join("").includes("dropped"));
    expect((await a.tool("status")).data.daemon.pid).toBe(before);
    expect(alive(before)).toBe(true);
    await x.close();
  });

  it("a missing daemon program gives each waiting request -32003 with the cause, at once", async () => {
    const h = freshHome();
    const lone = join(h, "workspace", "shim.mjs");   // a shim with no daemon.mjs next to it
    copyFileSync(SHIM, lone);
    const c = client("F", h, lone);
    const r = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-F", version: "0" } });
    expect(r.error.code).toBe(-32003);
    expect(r.error.message).toMatch(/^daemon unreachable: daemon program not found: .*daemon\.mjs$/);
    await c.close();
  });

  it("a daemon that exits at once fails fast after one more start", async () => {
    const h = freshHome();
    const dir = join(h, "workspace");
    copyFileSync(SHIM, join(dir, "shim.mjs"));
    writeFileSync(join(dir, "daemon.mjs"), "process.exit(1);\n");
    const c = client("I", h, join(dir, "shim.mjs"));
    const t0 = Date.now();
    const r = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e-I", version: "0" } });
    expect(r.error.code).toBe(-32003);
    expect(r.error.message).toMatch(/^daemon unreachable: .*exited without answering/);
    expect(Date.now() - t0).toBeLessThan(5000);   // not the full 10 s
    await c.close();
  });

  it("exits after the idle time once clients leave", async () => {
    const h = freshHome({ config: "daemon:\n  idle_exit_minutes: 0.05\n" });
    const c = client("D", h);
    await c.init();
    const pid = (await c.tool("status")).data.daemon.pid;
    await c.close();
    await waitFor(() => !alive(pid) && !existsSync(join(h, "state", "daemon.json")), 10_000);
  });

  it("shim bundle stays small and closed", () => {
    const SET = ["src/brand.ts", "src/version.ts", "src/core/paths.ts", "src/core/powershell.ts", "src/core/util.ts", "src/daemon/wire.ts", "src/daemon/spawn.ts",
      "src/daemon/probe.ts", "src/daemon/state.ts", "src/shim/client.ts", "src/shim/main.ts", "package.json"];
    const inputs = Object.keys(JSON.parse(readFileSync("dist/shim.meta.json", "utf8")).inputs);
    expect(inputs.filter((f) => !SET.includes(f))).toEqual([]);
    expect(statSync("dist/shim.mjs").size).toBeLessThanOrEqual(50 * 1024);
  });
});
