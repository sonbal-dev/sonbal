import { describe, expect, it } from "vitest";
import { PhaseRecorder, phases, phasesFrom, timed, withPhases } from "../../src/core/phases.js";
import { parseWireEnvelope } from "../../src/node-link.js";
import { ECHO, GET, testCore } from "../helpers/test-core.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("phase timings", () => {
  it("each call has its own recorder; timed adds up and leaves inner phases out of the outer one", async () => {
    const rec = new PhaseRecorder();
    await withPhases(rec, async () => {
      await timed("provider", async () => { await timed("wait_limit", () => sleep(30)); await sleep(30); }, ["wait_limit"]);
      await timed("provider", () => sleep(10));
      const inner = new PhaseRecorder();
      await withPhases(inner, () => timed("engine", () => sleep(5)));
      expect(inner.snapshot()?.engine).toBeGreaterThanOrEqual(4);
    });
    const s = rec.snapshot()!;
    expect(s.engine).toBeUndefined();
    expect(s.wait_limit!).toBeGreaterThanOrEqual(25);
    expect(s.provider!).toBeGreaterThanOrEqual(35);
    expect(s.provider!).toBeLessThan(s.wait_limit! + 60);
    // Outside a call: a throwaway recorder, nothing kept.
    await timed("code", () => sleep(1));
    expect(phases().snapshot()).toBeUndefined();
    expect(new PhaseRecorder().snapshot()).toBeUndefined();
  });

  it("phases from the wire keep known names with finite non-negative numbers only", () => {
    expect(phasesFrom({ engine: 12.4, code: -1, relay: "x", nope: 5, browser_start: Infinity })).toEqual({ engine: 12 });
    expect(phasesFrom([1])).toBeUndefined();
    expect(parseWireEnvelope({ ok: true, phases: { session_wait: 3000, x: 1 } }).phases).toEqual({ session_wait: 3000 });
  });

  it("a connector call's audit record carries wait_limit and provider", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken12345" }, respond: () => ({ status: 200, json: { a: 1 } }) });
    const env = await core.pipeline.call({ connector: "echo", method: "GET", path: "/x", params: {} }, GET);
    expect(env.ok).toBe(true);
    const rows = await core.audit.query({ limit: 10 });
    // Outside a tool call (the pipeline called directly) there is no recorder: no phases, nothing breaks.
    expect(rows[0]!.result?.phases).toBeUndefined();
    const rec = new PhaseRecorder();
    await withPhases(rec, () => core.pipeline.call({ connector: "echo", method: "GET", path: "/y", params: {} }, GET));
    const rec2 = (await core.audit.query({ limit: 10 })).find((r) => r.request?.url.includes("/y"))!;
    expect(Object.keys(rec2.result!.phases!).sort()).toEqual(["provider", "wait_limit"]);
    await core.close();
  });

  it("the parts of a render are kept beside the phases and do not add to them", () => {
    const rec = new PhaseRecorder();
    rec.add("render", 900); rec.addStage("load", 500); rec.addStage("scroll", 300); rec.addStage("scroll", 100.4); rec.addStage("collect", NaN);
    expect(rec.stages()).toEqual({ load: 500, scroll: 400 });
    expect(rec.snapshot()).toEqual({ render: 900 });
    expect(new PhaseRecorder().stages()).toBeUndefined();
    expect(rec.tried()).toBeUndefined();
    rec.addTried("local: the page asks to sign in");
    expect(rec.tried()).toEqual(["local: the page asks to sign in"]);
  });
});
