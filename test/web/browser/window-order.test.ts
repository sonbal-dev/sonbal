import { describe, expect, it } from "vitest";
import type { PowerShellResult, PowerShellRunner } from "../../../src/core/powershell.js";
import { sendBehind } from "../../../src/web/browser/window-order.js";

/** A PowerShell runner that records each script and answers with `answer`. */
function fakeRunner(answer: PowerShellResult): { run: PowerShellRunner; scripts: string[] } {
  const scripts: string[] = [];
  const run: PowerShellRunner = async (script) => { scripts.push(script); return answer; };
  return { run, scripts };
}
const ok = (line: string): PowerShellResult => ({ code: 0, stdout: `${line}\r\n`, stderr: "" });

/**
 * The script's answer: how many windows it moved, the foreground before and after, and the visible top-level windows
 * from the top of the z-order down, each as [handle, kind]: "m" the browser's, "o" an ordinary window, "s" one that does
 * not count (cloaked, a tool window, the desktop).
 */
type Z = Array<[number, "m" | "o" | "s"]>;
const answer = (o: { moved: number; fgBefore?: number; fgAfter?: number; z: Z }): PowerShellResult =>
  ok(JSON.stringify({ moved: o.moved, fgBefore: o.fgBefore ?? 10, fgAfter: o.fgAfter ?? o.fgBefore ?? 10, z: o.z }));

const COVER = 10;
const TASKBAR: [number, "s"] = [1, "s"];
const DESKTOP: [number, "s"] = [99, "s"];
/** As launched (F8's control run): the browser just under the foreground window, above every other user window. */
const LAUNCHED: Z = [TASKBAR, [COVER, "o"], [50, "m"], [20, "o"], [21, "o"], DESKTOP];
/** After the move: the browser's windows below every ordinary window (the desktop and cloaked windows do not count). */
const MOVED: Z = [TASKBAR, [COVER, "o"], [20, "o"], [21, "o"], [30, "s"], DESKTOP, [50, "m"], [51, "m"]];

describe("sendBehind", () => {
  it("names the pid, Chrome's window class, HWND_BOTTOM and the three flags (no move, no size, no activation) in its script", async () => {
    const { run, scripts } = fakeRunner(answer({ moved: 2, fgBefore: COVER, z: MOVED }));
    expect(await sendBehind(4321, { run, platform: "win32" })).toEqual({ moved: 2, verified: true });
    expect(scripts).toHaveLength(1);
    const s = scripts[0]!;
    expect(s).toContain("4321");
    expect(s).toContain("Chrome_WidgetWin_1");
    expect(s).toMatch(/HWND_BOTTOM\s*=\s*new IntPtr\(1\)/);
    expect(s).toMatch(/SWP_NOSIZE\s*=\s*0x0001/);
    expect(s).toMatch(/SWP_NOMOVE\s*=\s*0x0002/);
    expect(s).toMatch(/SWP_NOACTIVATE\s*=\s*0x0010/);
    expect(s).toContain("SetWindowPos(h, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)");
    // What does not count as a window the user sees: cloaked windows, tool windows and the desktop.
    expect(s).toContain("DWMWA_CLOAKED");
    expect(s).toContain("WS_EX_TOOLWINDOW");
    expect(s).toContain("Progman");
  });

  it("verified only when the browser's windows are below every ordinary window: the z-order as launched is not, after the move it is", async () => {
    expect(await sendBehind(4321, { run: fakeRunner(answer({ moved: 1, fgBefore: COVER, z: LAUNCHED })).run, platform: "win32" }))
      .toEqual({ moved: 1, verified: false });
    expect(await sendBehind(4321, { run: fakeRunner(answer({ moved: 2, fgBefore: COVER, z: MOVED })).run, platform: "win32" }))
      .toEqual({ moved: 2, verified: true });
  });

  it("one ordinary window left below a browser window is not verified", async () => {
    const z: Z = [[COVER, "o"], [50, "m"], [20, "o"], [51, "m"]];
    expect(await sendBehind(4321, { run: fakeRunner(answer({ moved: 2, fgBefore: COVER, z })).run, platform: "win32" }))
      .toEqual({ moved: 2, verified: false });
  });

  it("not verified when the foreground changed, is the browser's, is none, or when the browser has no window", async () => {
    const cases: Array<Parameters<typeof answer>[0]> = [
      { moved: 2, fgBefore: COVER, fgAfter: 20, z: MOVED },
      { moved: 2, fgBefore: 50, z: MOVED },
      { moved: 2, fgBefore: 0, z: MOVED },
      { moved: 0, fgBefore: COVER, z: [TASKBAR, [COVER, "o"], [20, "o"], DESKTOP] },
    ];
    for (const c of cases) {
      expect(await sendBehind(4321, { run: fakeRunner(answer(c)).run, platform: "win32" })).toEqual({ moved: c.moved, verified: false });
    }
  });

  it("a foreground window that does not count (the taskbar) must still be above the browser's windows", async () => {
    const z: Z = [[50, "m"], TASKBAR, [20, "o"]];
    expect(await sendBehind(4321, { run: fakeRunner(answer({ moved: 1, fgBefore: 1, z })).run, platform: "win32" }))
      .toEqual({ moved: 1, verified: false });
    const below: Z = [TASKBAR, [20, "o"], [50, "m"]];
    expect(await sendBehind(4321, { run: fakeRunner(answer({ moved: 1, fgBefore: 1, z: below })).run, platform: "win32" }))
      .toEqual({ moved: 1, verified: true });
  });

  it("a failed script, an answer that is not JSON, one without the z-order, or a verdict from the script itself is not verified", async () => {
    for (const a of [
      { code: 1, stdout: "", stderr: "Add-Type failed" },
      { code: null, stdout: "", stderr: "" },
      ok("not json"),
      ok(JSON.stringify({ moved: "2", fgBefore: COVER, fgAfter: COVER, z: MOVED })),
      // The verdict is computed here from the z-order, never taken from the script.
      ok(JSON.stringify({ moved: 2, verified: true })),
      ok(JSON.stringify({ moved: 2, fgBefore: COVER, fgAfter: COVER, z: [[COVER, "x"]] })),
      { code: 1, stdout: JSON.stringify({ moved: 2, fgBefore: COVER, fgAfter: COVER, z: MOVED }), stderr: "" },
    ]) {
      expect(await sendBehind(4321, { run: fakeRunner(a).run, platform: "win32" })).toEqual({ moved: 0, verified: false });
    }
  });

  it("a runner that throws is not verified (sendBehind never rejects)", async () => {
    const run: PowerShellRunner = async () => { throw new Error("spawn failed"); };
    expect(await sendBehind(4321, { run, platform: "win32" })).toEqual({ moved: 0, verified: false });
  });

  it("off Windows nothing runs", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const { run, scripts } = fakeRunner(answer({ moved: 2, fgBefore: COVER, z: MOVED }));
      expect(await sendBehind(4321, { run, platform })).toEqual({ moved: 0, verified: false });
      expect(scripts).toEqual([]);
    }
  });

  it("a pid that is not a positive integer runs nothing", async () => {
    for (const pid of [0, -5, 1.5, Number.NaN]) {
      const { run, scripts } = fakeRunner(answer({ moved: 2, fgBefore: COVER, z: MOVED }));
      expect(await sendBehind(pid, { run, platform: "win32" })).toEqual({ moved: 0, verified: false });
      expect(scripts).toEqual([]);
    }
  });
});
