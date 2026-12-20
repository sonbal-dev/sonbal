import { describe, expect, it } from "vitest";
import { RUN_PARAMS, runBody } from "../../../src/web/control/engines/run-code.js";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
const run = (code: string, state: unknown = {}) => new AsyncFunction(...RUN_PARAMS, runBody(code))(null, null, null, { n: 2 }, state, null, []);

describe("browser_run code body", () => {
  it("lets the code declare a parameter's name and still return", async () => {
    expect(await run("const state = 5; return state + args.n;")).toBe(7);
    expect(await run("let page = 'x'; return page;")).toBe("x");
  });
  it("keeps the parameters when the code does not shadow them", async () => {
    const st: Record<string, number> = {};
    expect(await run("state.k = 1; return Object.keys(state);", st)).toEqual(["k"]);
    expect(st.k).toBe(1);
    expect(await run("function f() { return args.n * 3; } return f();")).toBe(6);
  });
});
