// A picture of a page that goes on to another one while it is painted over (seen on sites whose first page redirects).
import { describe, expect, it } from "vitest";
import { maskTab } from "../../../src/web/control/shot-mask.js";
import type { ToolSession } from "../../../src/web/control/tool-session.js";

const REGION = { x: 0, y: 0, width: 100, height: 100 };

/** A tab whose first `goes` pages are gone by the time a script runs in them. */
function tab(goes: number, hides = false) {
  let doc = 0, gone = false;
  const session = {
    filterHides: hides,
    frames: () => [{}],
    textFilter: () => async (texts: string[]) => ({ cuts: texts.map(() => []) }),
    async command(_tab: number, method: string, params: { expression?: string }) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main", loaderId: String(++doc) } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: doc };
      if (doc <= goes || gone) throw new Error("Cannot find context with specified id");
      return { result: { value: params.expression?.includes(".hide(") ? [] : true } };
    },
  };
  return { ts: { session } as unknown as ToolSession, leave: () => { gone = true; }, pages: () => doc };
}

describe("the context filter on a picture of a page that moves on", () => {
  it("begins again on the page that comes next", async () => {
    const t = tab(2);
    const mask = await maskTab(t.ts, 1, REGION);
    expect(mask?.notes).toEqual([]);
    expect(t.pages()).toBe(3);
  });

  it("says so when the page never stays", async () => {
    const mask = await maskTab(tab(99).ts, 1, REGION);
    expect(mask?.notes[0]).toContain("could not look at this page");
    await expect(maskTab(tab(99, true).ts, 1, REGION)).rejects.toThrow("no image is given");
  });

  it("tells whether the page that was painted over is still there", async () => {
    const t = tab(0);
    const mask = await maskTab(t.ts, 1, REGION);
    expect(await mask?.held()).toBe(true);
    t.leave();
    expect(await mask?.held()).toBe(false);
  });
});
