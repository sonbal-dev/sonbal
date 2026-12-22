import { describe, expect, it } from "vitest";
import { createMcpServer } from "../../src/mcp/server.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { ECHO, testCore } from "../helpers/test-core.js";

// Hub stall of 2026-12-22: with 64 open sessions, every change (a PC connecting, a renewed token) made each session build
// the whole tool list again, up to 50 s on the hub. The attached PCs then timed out and reconnected, which was a change again.
// The list's parts that do not depend on the session are now built once per change and shared.
const session = (id: string) => new Session({ id, route: "remote" } as never);

describe("tool list cache", () => {
  it("sessions share the tool definitions built once per change", async () => {
    const core = await testCore({ builtin: { "echo.yaml": ECHO } });
    const ts = new Toolset(core);
    let more = "one";
    ts.register({ name: "probe", description: "Probe.", input: {}, readOnly: true, describeMore: () => ` ${more}`, async handler() { return { ok: true, data: 1 } as never; } });
    const a = ts.list(session("a"));
    const b = ts.list(session("b"));
    expect(a.map((t) => t.name)).toEqual(b.map((t) => t.name));
    for (let i = 0; i < a.length; i++) expect(a[i]).toBe(b[i]);

    // A dynamic description follows a change signal.
    more = "two";
    ts.emit("changed");
    expect(ts.list(session("c")).find((t) => t.name === "probe")!.description).toBe("Probe. two");
  });

  it("a connector added later is listed after the registry change", async () => {
    const core = await testCore({ builtin: { "echo.yaml": ECHO }, config: "tools:\n  exposure: all\n" });
    const ts = new Toolset(core);
    const before = ts.list(session("a")).map((t) => t.name);
    core.registry.add("echo3", ECHO.replace("id: echo\n", "id: echo3\n"));
    const after = ts.list(session("a")).map((t) => t.name);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.some((n) => n.startsWith("echo3_"))).toBe(true);
  });

  it("64 sessions take one tool change without rebuilding the list 64 times", async () => {
    const core = await testCore({ builtin: { "echo.yaml": ECHO } });
    const ts = new Toolset(core);
    let built = 0;
    ts.register({ name: "probe", description: "Probe.", input: {}, readOnly: true, describeMore: () => { built++; return ""; }, async handler() { return { ok: true, data: 1 } as never; } });
    for (let i = 0; i < 64; i++) createMcpServer(core, ts, session(`s${i}`));
    built = 0;
    core.vault.emit("changed");
    expect(built).toBeLessThanOrEqual(1);
  });
});
