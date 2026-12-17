import { describe, expect, it } from "vitest";
import { NotCssSelector, PAGE_WAIT_DEFAULT_MS, probeExpression, urlMatches, waitInPage, type Probe } from "../../../src/web/control/page-wait.js";
import type { PageWait } from "../../../src/web/control/engines/ab-command.js";

/** A page whose probe answers come from `answers` in turn (the last repeats); time moves only by sleep. */
function page(answers: (Probe | Error)[], deadline = 1_000_000) {
  let now = 0;
  let i = 0;
  const seen: string[] = [];
  return {
    seen,
    elapsed: () => now,
    deps: {
      evaluate: async (expression: string): Promise<Probe> => {
        seen.push(expression);
        const a = answers[Math.min(i++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
        return a;
      },
      now: () => now,
      sleep: async (ms: number) => { now += ms; },
      deadline,
    },
  };
}

describe("waitInPage", () => {
  it("polls until the text is in the page", async () => {
    const p = page([{ value: false }, { value: false }, { value: true }]);
    expect(await waitInPage({ mode: "text", value: "Done" }, p.deps)).toEqual({ text: "Done", waited: "text" });
    expect(p.seen).toHaveLength(3);
    expect(p.seen[0]).toContain('includes("Done")');
  });

  it("tries again when a probe could not run (a navigation)", async () => {
    const p = page([new Error("Execution context was destroyed"), { value: true }]);
    expect(await waitInPage({ mode: "fn", value: "window.ok" }, p.deps)).toEqual({ waited: "fn" });
  });

  it("times out as the engine's wait does, after --timeout or its default", async () => {
    const p = page([{ value: false }]);
    await expect(waitInPage({ mode: "text", value: "x", timeoutMs: 1000 }, p.deps)).rejects.toMatchObject({ message: "Wait timed out after 1000ms" });
    expect(p.elapsed()).toBe(1000);
    const q = page([{ value: false }]);
    await expect(waitInPage({ mode: "text", value: "x" }, q.deps)).rejects.toMatchObject({ message: `Wait timed out after ${PAGE_WAIT_DEFAULT_MS}ms` });
  });

  it("says so when the command's time ends before the wait's", async () => {
    const p = page([{ value: false }], 3000);
    await expect(waitInPage({ mode: "text", value: "x", timeoutMs: 60_000 }, p.deps)).rejects.toMatchObject({ message: expect.stringContaining("the command's time ran out before the wait's 60000 ms") });
  });

  it("a --fn expression that throws ends the wait with the page's error", async () => {
    const p = page([{ exception: "ReferenceError: nope is not defined" }]);
    await expect(waitInPage({ mode: "fn", value: "nope" }, p.deps)).rejects.toMatchObject({ message: "the wait's expression threw: ReferenceError: nope is not defined" });
  });

  it("a selector the page does not take goes back to the engine", async () => {
    const p = page([{ exception: "SyntaxError: Failed to execute 'querySelector': 'a:has-text(x)' is not a valid selector." }]);
    await expect(waitInPage({ mode: "selector", value: "a:has-text(x)", state: "visible" }, p.deps)).rejects.toBeInstanceOf(NotCssSelector);
  });

  it("selector states", async () => {
    const run = (state: "visible" | "hidden" | "attached" | "detached", value: string) =>
      waitInPage({ mode: "selector", value: "#s", state, timeoutMs: 100 }, page([{ value }]).deps).then(() => true, () => false);
    expect(await run("visible", "visible")).toBe(true);
    expect(await run("visible", "hidden")).toBe(false);
    expect(await run("hidden", "hidden")).toBe(true);
    expect(await run("hidden", "detached")).toBe(true);
    expect(await run("hidden", "visible")).toBe(false);
    expect(await run("attached", "hidden")).toBe(true);
    expect(await run("attached", "detached")).toBe(false);
    expect(await run("detached", "detached")).toBe(true);
  });

  it("an address wait matches the pattern over the whole address", async () => {
    const p = page([{ value: "https://a.example/login" }, { value: "https://a.example/app/dash" }]);
    expect(await waitInPage({ mode: "url", value: "**/dash" }, p.deps)).toEqual({ url: "https://a.example/app/dash", waited: "url" });
  });

  it("stops when the call is cancelled", async () => {
    const c = new AbortController();
    c.abort(new Error("cancelled"));
    await expect(waitInPage({ mode: "text", value: "x" }, { ...page([{ value: false }]).deps, signal: c.signal })).rejects.toThrow("cancelled");
  });
});

describe("urlMatches", () => {
  it("takes globs over the whole address", () => {
    expect(urlMatches("**/dash", "https://a.example/app/dash")).toBe(true);
    expect(urlMatches("https://a.example/*", "https://a.example/x")).toBe(true);
    expect(urlMatches("https://a.example/*", "https://a.example/x/y")).toBe(false);
    expect(urlMatches("https://a.example/x?q=1", "https://a.example/x?q=1")).toBe(true);
    expect(urlMatches("**/dash", "https://a.example/dashboard")).toBe(false);
  });
});

describe("probeExpression", () => {
  it("quotes the value as data", () => {
    const w: PageWait = { mode: "text", value: '"); alert(1); ("' };
    expect(probeExpression(w)).toContain(JSON.stringify('"); alert(1); ("'));
  });
});
