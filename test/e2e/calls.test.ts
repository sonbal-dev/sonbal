// Call states end to end: a slow read answers still_running, its result arrives with the next call (late_results) and
// from call_result, a sequence passes a value with $ref, and status shows nothing left running. Real dist/shim.mjs and
// daemon in a temporary home with a one second wait budget; the upstream is the loopback fake from helpers.ts
// (a /drain path answers after 4 s). Run with `npm run test:e2e` (builds first).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanup, client, freshHome, sleep, upstream, type Client } from "./helpers.js";

let c: Client;
let callId = "";
let instructions = "";

beforeAll(async () => {
  const home = freshHome({ config: "calls:\n  budget:\n    default: { wait_s: 1, answer_s: 2 }\n" });
  c = client("calls", home);
  instructions = (await c.init()).instructions;
  await c.tool("secret_set", { connector: "echo", field: "token", value: "fakeEchoToken123456" });
});

afterAll(cleanup);

describe("call states", () => {
  it("the instructions and help tell what still_running means", async () => {
    const text = instructions;
    expect(text).toContain("still_running, do not send the call again");
    expect(text.length).toBeLessThanOrEqual(4096);
    const help = await c.tool("help", { topic: "calls" });
    expect(JSON.stringify(help)).toContain("call_result");
  });

  it("a slow read answers still_running with a call_id", async () => {
    const r = await c.tool("get", { connector: "echo", path: "/drain" });
    expect(r.ok).toBe(false);
    expect(r.cause).toBe("still_running");
    expect(r.call_id).toEqual(expect.any(String));
    callId = r.call_id;
    // while it runs, status lists it
    const s = await c.tool("status");
    expect(s.data.calls.running.map((x: any) => x.call_id)).toContain(callId);
  });

  it("the finished result comes with the next call as late_results", async () => {
    await sleep(3500);
    const h = await c.tool("help");
    expect(h.late_results?.[0]?.call_id).toBe(callId);
    expect(h.late_results[0].ok).toBe(true);
  });

  it("call_result returns the full answer", async () => {
    const r = await c.tool("call_result", { call_id: callId });
    expect(r.ok).toBe(true);
    expect(r.data.path).toBe("/drain");
  });

  it("a sequence of two reads passes a value with $ref", async () => {
    const r = await c.tool("sequence", {
      calls: [
        { tool: "get", args: { connector: "echo", path: "/items" } },
        { tool: "get", args: { connector: "echo", path: { $ref: "0.data.path" } } },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.ran).toBe(2);
    expect(upstream.count("GET", "/items")).toBe(2);
  });

  it("status shows no running call and nothing unreceived", async () => {
    const s = await c.tool("status");
    expect(s.data.calls.running).toEqual([]);
    expect(s.data.calls.unreceived).toEqual([]);
  });
});
