import { describe, expect, it } from "vitest";
import type { ToolSession } from "../../../src/web/control/tool-session.js";
import { withoutOverlays, withRows } from "../../../src/web/control/whose.js";

const session = (value: unknown, asked: string[] = []): ToolSession => ({ session: { command: async (_t: number, _m: string, p: { expression: string }) => { asked.push(p.expression); return { result: { value } }; } } }) as never;
const SNAP = '- heading "Shop" [level=1, ref=e1]\n- button "Add" [ref=e2]\n- button "Add" [ref=e3]\n- link "Help" [ref=e4]\n- button "Add" [disabled, ref=e5]';

describe("withoutOverlays", () => {
  it("leaves out what another extension draws beside the page, and nothing of the page", () => {
    const page = '- generic\n  - image\n  - link "Home" [ref=e1]\n    - image';
    expect(withoutOverlays(`${page}\n- generic\n  - image\n  - generic\n    - image`)).toBe(page);
    expect(withoutOverlays(page)).toBe(page);
    expect(withoutOverlays(`${page}\n- generic\n  - StaticText "Cookies?"`)).toContain("Cookies?");
    expect(withoutOverlays("- generic\n  - image")).toBe("- generic\n  - image");
  });
});

describe("withRows", () => {
  it("each of several controls with one name gets its row; a name that stands alone gets nothing", async () => {
    const asked: string[] = [];
    const out = await withRows(session([["Tea 5,000", 'The "big" cup', ""]], asked), 1, SNAP, 100);
    expect(out).toBe('- heading "Shop" [level=1, ref=e1]\n- button "Add" [ref=e2] hint="in:Tea 5,000"\n- button "Add" [ref=e3] hint="in:The \'big\' cup"\n- link "Help" [ref=e4]\n- button "Add" [disabled, ref=e5]');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('[{"role":"button","name":"Add","count":3}]');
  });
  it("another count on the page, rows that all say the same, or a page that does not answer leave the list as it is", async () => {
    for (const v of [[[]], [["a", "b"]], [["same", "same", "same"]], undefined]) expect(await withRows(session(v), 1, SNAP, 100)).toBe(SNAP);
    expect(await withRows({ session: { command: async () => { throw new Error("gone"); } } } as never, 1, SNAP, 100)).toBe(SNAP);
    const none: string[] = [];
    await withRows(session([], none), 1, '- button "A" [ref=e1]\n- button "B" [ref=e2]', 100);
    expect(none).toHaveLength(0);
  });
});
