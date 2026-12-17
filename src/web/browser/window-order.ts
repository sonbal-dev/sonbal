// The dedicated window's place among the user's windows (Task 26). Launched visible for a browser control session, the
// window comes up above the user's windows without the keyboard focus (J7). On Windows it is sent to the bottom of the
// z-order at once, without activation, so every window of the user stays above it; Chrome keeps painting it there
// (RENDER_ALWAYS_FEATURES/FLAGS in session.ts turn its occlusion tracking and backgrounding off).
import { runPowerShell, type PowerShellRunner } from "../../core/powershell.js";

/** How long the script waits for the browser's first visible window, when it has none yet. */
const WINDOW_WAIT_MS = 3_000;
/** After the move, how long the script waits before it reads the z-order (a window raising itself again shows then). */
const SETTLE_MS = 300;
/** The whole script, the C# compilation of Add-Type included. */
const SCRIPT_TIMEOUT_MS = 15_000;

/** What sendBehind did: how many windows it moved, and whether every one of them is now below the user's windows. */
export interface SentBehind { moved: number; verified: boolean }

const NOT_SENT: SentBehind = { moved: 0, verified: false };

/**
 * A visible top-level window, from the script: "m" one of the browser's (Chrome_WidgetWin_1 of the pid), "o" an
 * ordinary window, "s" one that does not count as a window the user sees (cloaked, a tool window, the desktop, another
 * window of the pid).
 */
type Kind = "m" | "o" | "s";
/** The script's answer: the windows it moved, the foreground before and after, and the z-order after (top first). */
interface Snapshot { moved: number; fgBefore: number; fgAfter: number; z: Array<[number, Kind]> }

/**
 * The script for one pid. Output: one JSON line, the Snapshot. The verdict is not the script's: `behindAll` makes it
 * from the snapshot.
 */
function script(pid: number): string {
  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class SonbalWindowOrder {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_NOACTIVATE = 0x0010;
  const int GWL_EXSTYLE = -20;
  const int WS_EX_TOOLWINDOW = 0x00000080;
  const int DWMWA_CLOAKED = 14;
  // The top-level windows, from the top of the z-order down (the order EnumWindows walks them in).
  static List<IntPtr> TopLevel() {
    List<IntPtr> all = new List<IntPtr>();
    EnumWindows(delegate (IntPtr h, IntPtr l) { all.Add(h); return true; }, IntPtr.Zero);
    return all;
  }
  static string ClassOf(IntPtr h) { StringBuilder name = new StringBuilder(64); GetClassName(h, name, name.Capacity); return name.ToString(); }
  static uint ProcessOf(IntPtr h) { uint owner; return GetWindowThreadProcessId(h, out owner) == 0 ? 0 : owner; }
  static bool IsBrowsers(IntPtr h, uint pid) { return IsWindowVisible(h) && ProcessOf(h) == pid && ClassOf(h) == "Chrome_WidgetWin_1"; }
  static List<IntPtr> Browsers(uint pid) {
    List<IntPtr> mine = new List<IntPtr>();
    foreach (IntPtr h in TopLevel()) { if (IsBrowsers(h, pid)) mine.Add(h); }
    return mine;
  }
  // m: the browser's window; s: one the user does not see as a window (cloaked, e.g. on another virtual desktop or a
  // suspended app; a tool window; the desktop; another window of the pid); o: an ordinary window.
  static char KindOf(IntPtr h, uint pid) {
    if (IsBrowsers(h, pid)) return 'm';
    int cloaked;
    if (DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return 's';
    if ((GetWindowLong(h, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) return 's';
    string c = ClassOf(h);
    if (c == "Progman" || c == "WorkerW" || ProcessOf(h) == pid) return 's';
    return 'o';
  }
  public static string Run(uint pid, int waitMs, int settleMs) {
    IntPtr fg = GetForegroundWindow();
    List<IntPtr> mine = Browsers(pid);
    for (int waited = 0; mine.Count == 0 && waited < waitMs; waited += 100) { Thread.Sleep(100); mine = Browsers(pid); }
    int moved = 0;
    foreach (IntPtr h in mine) {
      if (SetWindowPos(h, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)) moved++;
    }
    if (moved > 0) Thread.Sleep(settleMs);
    StringBuilder z = new StringBuilder();
    foreach (IntPtr h in TopLevel()) {
      if (!IsWindowVisible(h)) continue;
      if (z.Length > 0) z.Append(',');
      z.Append('[').Append(h.ToInt64()).Append(",\\"").Append(KindOf(h, pid)).Append("\\"]");
    }
    return "{\\"moved\\":" + moved + ",\\"fgBefore\\":" + fg.ToInt64() + ",\\"fgAfter\\":" + GetForegroundWindow().ToInt64() + ",\\"z\\":[" + z + "]}";
  }
}
'@
[Console]::Out.WriteLine([SonbalWindowOrder]::Run([uint32]${pid}, ${WINDOW_WAIT_MS}, ${SETTLE_MS}))
`;
}

const isHandle = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** The script's Snapshot line; undefined for anything else. */
function parse(stdout: string): Snapshot | undefined {
  for (const line of stdout.split(/\r?\n/).reverse()) {
    let v: Partial<Record<keyof Snapshot, unknown>>;
    try { v = JSON.parse(line.trim()) as typeof v; } catch { continue; }
    if (!v || typeof v !== "object") continue;
    const { moved, fgBefore, fgAfter, z } = v;
    if (!isHandle(moved) || moved < 0 || !isHandle(fgBefore) || !isHandle(fgAfter) || !Array.isArray(z)) continue;
    const ok = z.every((w): w is [number, Kind] => Array.isArray(w) && w.length === 2 && isHandle(w[0]) && (w[1] === "m" || w[1] === "o" || w[1] === "s"));
    if (ok) return { moved, fgBefore, fgAfter, z };
  }
  return undefined;
}

/**
 * Whether the browser is behind the user's windows: the foreground is the window from before the move and not the
 * browser's, it is above the browser's windows, and below the topmost browser window there is no ordinary window (every
 * browser window is under all of them). A browser without a visible window is not verified.
 */
function behindAll(s: Snapshot): boolean {
  if (s.fgBefore === 0 || s.fgAfter !== s.fgBefore) return false;
  const first = s.z.findIndex(([, k]) => k === "m");
  const fgAt = s.z.findIndex(([h]) => h === s.fgBefore);
  if (first < 0 || fgAt < 0 || s.z[fgAt]![1] === "m" || fgAt > first) return false;
  return !s.z.slice(first).some(([, k]) => k === "o");
}

/**
 * Sends every visible top-level window of the browser process `pid` to the bottom of the z-order without activating it
 * (SetWindowPos with HWND_BOTTOM, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE), then reads the z-order back (behindAll).
 * Windows only; elsewhere, or for a pid that is not a positive 32-bit integer, nothing runs and it answers
 * `{moved: 0, verified: false}`. Never rejects: a failed run is not verified.
 */
export async function sendBehind(pid: number, o: { run?: PowerShellRunner; platform?: NodeJS.Platform } = {}): Promise<SentBehind> {
  if ((o.platform ?? process.platform) !== "win32" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return NOT_SENT;
  try {
    const r = await (o.run ?? runPowerShell)(script(pid), { timeoutMs: SCRIPT_TIMEOUT_MS });
    const s = r.code === 0 ? parse(r.stdout) : undefined;
    return s ? { moved: s.moved, verified: behindAll(s) } : NOT_SENT;
  } catch {
    return NOT_SENT;
  }
}
