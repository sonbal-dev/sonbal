// `then` of the browser tools (design 2026-12-26-press-next): how its steps are read, and what is refused before anything runs.
import { describe, expect, it } from "vitest";
import { callLimitMs } from "../../../src/mcp/tools/browser/common.js";
import { stepsOf } from "../../../src/mcp/tools/browser/then.js";

describe("then", () => {
  it("words to press, words to type into the search box or a named field", () => {
    expect(stepsOf(["Visit ", "type: sun dial", "Type into Station name: 강남: 역", "Type approval"])).toEqual([{ press: "Visit" }, { type: "sun dial" }, { type: "강남: 역", into: "Station name" }, { press: "Type approval" }]);
    expect(stepsOf(undefined)).toEqual([]);
  });
  it("anything else is refused with an example", () => {
    expect(stepsOf([])).toEqual([]);
    for (const bad of ["Visit", [""], [3], Array(9).fill("x")]) expect(() => stepsOf(bad), JSON.stringify(bad)).toThrow(/nothing was done/);
  });
  it("the hub waits for every step", () => {
    expect(callLimitMs("browser_tabs", { action: "new", url: "x", then: ["a", "b"] })).toBe(90_000);
    expect(callLimitMs("browser", { then: ["a", "b"] })).toBe(60_000);
    expect(callLimitMs("browser", { cmds: ["x", "y"], then: ["a"], timeout_ms: 1_000 })).toBe(3_000);
    expect(callLimitMs("browser_read", {})).toBe(30_000);
  });
});
