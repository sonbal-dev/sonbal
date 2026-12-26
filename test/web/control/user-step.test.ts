// The user's own input into a handed-over sign-in: what may be sent, to which tab, and never from a tab an AI drives.
import { describe, expect, it } from "vitest";
import { parseStepAction, stepPageDriven, userStep } from "../../../src/web/control/user-step.js";
import { STEP_MS, UserSteps } from "../../../src/server/user-steps.js";

const key = { client: "hub:app", name: "default" };
const core = (o: { waits?: boolean; urls?: string[] }) => ({ browserTools: {
  get: () => ({ loginContext: new Map(o.waits ? [[7, { site: "a", url: "https://a.example/login" }]] : []) }),
  list: () => [{ session: { owned: () => (o.urls ?? []).map((url) => ({ url })) } }],
} }) as never;

describe("userStep", () => {
  it("takes only looks, taps inside the picture, short text and three keys", () => {
    expect(parseStepAction({ kind: "tap", x: 0.5, y: 1 })).toEqual({ kind: "tap", x: 0.5, y: 1 });
    expect(parseStepAction({ kind: "submit" })).toEqual({ kind: "submit" });
    for (const a of [{ kind: "tap", x: 2, y: 0 }, { kind: "text", text: "" }, { kind: "text", text: "a".repeat(201) }, { kind: "key", key: "Control+L" }, { kind: "run" }, null]) expect(() => parseStepAction(a)).toThrow(/nothing was done/);
  });
  it("reaches only a tab whose sign-in waits for the user", async () => {
    expect(await userStep(core({}), key, 7, { kind: "look" })).toEqual({ problem: "finished" });
    expect(await userStep(core({ waits: true }), key, 8, { kind: "look" })).toEqual({ problem: "finished" });
  });
  it("takes no input while the page is open in a tab an AI drives", async () => {
    expect(stepPageDriven(["https://hub.example/step/abc"])).toBe(true);
    expect(stepPageDriven(["https://a.example/login", "about:blank", ""])).toBe(false);
    expect(await userStep(core({ waits: true, urls: ["https://hub.example/step/abc"] }), key, 7, { kind: "text", text: "x" })).toEqual({ problem: "driven" });
  });
});

describe("UserSteps", () => {
  it("keeps one address a tab for ten minutes", () => {
    let now = 0;
    const steps = new UserSteps({ now: () => now }), s = { nodeId: "a", pc: "pc-a", key, tab: 7, site: "a", asks: "captcha" };
    const one = steps.open(s);
    now = STEP_MS - 1;
    expect(steps.open(s).id).toBe(one.id);
    now += STEP_MS - 1;
    expect(steps.get(one.id)?.tab).toBe(7);
    now += 1;
    expect(steps.get(one.id)).toBeUndefined();
    expect(steps.open({ ...s, tab: 8 }).id).not.toBe(one.id);
  });
});
