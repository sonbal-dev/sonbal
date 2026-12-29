// The memory from end to end (design 2026-12-26-how-memory): a slip two conversations make, the lesson the second keeps, the
// third that is told it before it calls.
import { describe, expect, it } from "vitest";
import { Toolset } from "../../src/mcp/toolset.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Session } from "../../src/mcp/session.js";
import { testCore, ECHO } from "../helpers/test-core.js";

async function made(): Promise<{ talk: () => (tool: string, args: Record<string, unknown>) => Promise<any>; told: () => string[] }> {
  const core = await testCore({ user: { "echo.yaml": ECHO } });
  const ts = new Toolset(core);
  registerCoreTools(ts, core, { adminUrl: () => "http://127.0.0.1:1/", secretUrl: () => "", approvalUrl: () => "", open: async () => true } as never, { pid: 1, version: "0", started: 0, sessions: () => [] } as never);
  let n = 0;
  return {
    talk: () => { const session = new Session({ id: `s${++n}`, client: "t", route: "local" } as never); return async (tool, args) => await ts.run(tool, args, { session, requestId: ++n, resent: false } as never) as any; },
    told: () => core.memory.sonbal.told().lessons,
  };
}
const BAD = { connector: "echo", nonsense: 1 }, GOOD = { connector: "echo" }, LESSON = "When looking up a connector, describe takes connector and search only.";

describe("remember", () => {
  it("a slip made in two conversations is asked about; its lesson is told to the next one at its first answer", async () => {
    const { talk, told } = await made(), one = talk(), two = talk(), three = talk();
    for (const c of [one, two]) expect((await c("describe", BAD)).ok).toBe(false);
    expect((await one("describe", GOOD)).remembered).toBeUndefined();
    const asked = await two("describe", GOOD);
    expect(asked.ok).toBe(true);
    expect(asked.remembered.learn).toContain('remember({about: "sonbal", lesson:');
    expect((await two("remember", { about: "sonbal", lesson: LESSON })).data).toEqual({ lessons: [LESSON] });
    expect(told()).toEqual([LESSON]);
    expect((await three("find", { query: "echo" })).remembered.lessons).toEqual([LESSON]);
    expect((await three("find", { query: "echo" })).remembered).toBeUndefined();
  });
  it("a batch says it once for its items", async () => {
    const { talk } = await made(), one = talk(), two = talk();
    for (const c of [one, two]) { await c("describe", BAD); await c("describe", GOOD); }
    await two("remember", { about: "sonbal", lesson: LESSON });
    const r = await talk()("batch", { calls: [{ tool: "describe", args: GOOD }, { tool: "describe", args: GOOD }] });
    expect(r.remembered.lessons).toEqual([LESSON]);
    expect(JSON.stringify(r.data)).not.toContain("remembered");
  });
  it("no lesson without a mistake got past here, unless it puts a line right; nor the user's rules for the general tools", async () => {
    const { talk, told } = await made(), c = talk();
    expect((await c("remember", { about: "sonbal", lesson: LESSON })).error).toContain("did not happen here");
    expect((await c("remember", { about: "sonbal", text: "Prices in won." })).ok).toBe(false);
    await c("describe", BAD); await c("describe", GOOD);
    expect((await c("remember", { about: "sonbal", lesson: LESSON })).ok).toBe(true);
    const now = "When looking up a connector, describe takes connector, search and tool.";
    expect((await talk()("remember", { about: "sonbal", forget: "describe takes", lesson: now })).data.lessons).toEqual([now]);
    expect(told()).toEqual([now]);
  });
  it("a useful line is not given up for another subject: both stand", async () => {
    const { talk, told } = await made(), a = talk(), b = talk();
    await a("describe", BAD); await a("describe", GOOD); await a("remember", { about: "sonbal", lesson: LESSON });
    await b("find", { nonsense: 1 }); await b("find", { query: "echo" });
    const other = "Long answers come in parts; follow next_offset until it is gone.";
    const r = await b("remember", { about: "sonbal", forget: "describe takes", lesson: other });
    expect(r.data.note).toContain("stays beside yours");
    expect(told().sort()).toEqual([other, LESSON].sort());
    expect((await talk()("remember", { about: "sonbal", forget: "describe takes", lesson: other })).error).toContain("something else");
    expect((await b("remember", { about: "sonbal", forget: "no such words", lesson: other })).ok).toBe(true);
    expect(told()).toHaveLength(2);
  });
});
