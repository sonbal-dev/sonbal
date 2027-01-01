// Sonbal's own browser windows open behind everything else (Windows). Chrome opens an unfocused window right under the
// active one and above all others, so a window the size of the screen covered whatever the user had on another monitor
// each time a page was read or a browser session began (2026-12-25, the user's report). Chrome has no way to ask for the
// bottom, so a small helper does it: told that a window is about to open, it watches for a new browser window that does
// not have the focus and sends it to the bottom of the pile at once, without moving the focus. A window the user opens has
// the focus and is left alone. A link that opens a tab brings the session's window up again when the user is in Chrome too
// (2026-12-31, the user's report): one sent back before goes back again, unless the user has brought it up themselves.
// The helper starts with the first window and ends after a while without one.
import { spawn, type ChildProcess } from "node:child_process";

/** How long a new window is watched for after the word. */
export const WATCH_MS = 6_000;
/** A pop-up is told of after it opened: windows first seen this long before the word are meant too, and are watched for this long. */
const BACK_MS = 2_500, BACK_WATCH_MS = 2_000;
/** A new window that keeps the focus this long is the user's: it is left alone. */
const FRESH_MS = 3_000;
/** A session's window that has the focus this long, with nothing going on, was brought up by the user: it stays where they put it. */
const THEIRS_MS = 1_000;
/** The helper ends by itself after this long without a word and without a window it sent back. */
const IDLE_MS = 600_000;
/** How long a call waits for the helper to be watching: its first start takes most of a second. */
export const READY_MS = 1_500;

const SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class BehindKeeper {
  delegate bool Each(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  static readonly object Gate = new object();
  static readonly Dictionary<uint, bool> Browsers = new Dictionary<uint, bool>();
  // Each browser window and when it was first seen (0: before the helper started); those already sent back.
  static readonly Dictionary<IntPtr, long> Seen = new Dictionary<IntPtr, long>();
  static readonly HashSet<IntPtr> Sent = new HashSet<IntPtr>();
  // Windows sent back that a page may just have brought up; those the user brought up; since when one has the focus.
  static readonly HashSet<IntPtr> Again = new HashSet<IntPtr>();
  static readonly HashSet<IntPtr> Theirs = new HashSet<IntPtr>();
  static IntPtr front = IntPtr.Zero;
  static long frontAt = 0;
  static long until = 0, last = 0, from = 0;
  static long Now() { return DateTime.UtcNow.Ticks / 10000; }
  static bool Browser(uint pid) {
    bool b;
    if (Browsers.TryGetValue(pid, out b)) return b;
    try { string n = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); b = n == "chrome" || n == "msedge"; } catch { b = false; }
    Browsers[pid] = b;
    return b;
  }
  // The browser's top-level windows: not its menus and bubbles, which are small or belong to a window.
  static List<IntPtr> Windows() {
    List<IntPtr> found = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      StringBuilder s = new StringBuilder(64);
      GetClassName(h, s, 64);
      if (s.ToString() != "Chrome_WidgetWin_1") return true;
      Rect r;
      if (!GetWindowRect(h, out r) || r.R - r.L < 400 || r.B - r.T < 300) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (Browser(pid)) found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found;
  }
  static List<IntPtr> Look(long now) {
    List<IntPtr> all = Windows();
    foreach (IntPtr h in all) if (!Seen.ContainsKey(h)) Seen[h] = now;
    // A closed window's handle may be given to a new one.
    if (Seen.Count > all.Count) foreach (IntPtr h in new List<IntPtr>(Seen.Keys)) if (!all.Contains(h)) { Seen.Remove(h); Sent.Remove(h); Again.Remove(h); Theirs.Remove(h); }
    return all;
  }
  static void Listen() {
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      int ms, back = 0;
      string[] w = line.Trim().Split(' ');
      if (!int.TryParse(w[0], out ms) || (w.Length > 1 && !int.TryParse(w[1], out back))) continue;
      lock (Gate) {
        long now = Now();
        // A window still on its way from the word before must not pass for one that was there.
        if (now >= until) { Look(now); from = now + 1; }
        // A pop-up that is there already: windows first seen up to this long ago are meant too.
        if (back > 0) { from = Math.Min(from, now - back); foreach (IntPtr h in Sent) if (!Theirs.Contains(h)) Again.Add(h); }
        until = Math.Max(until, now + ms);
        last = now;
      }
      Console.Out.WriteLine("ok");
      Console.Out.Flush();
    }
    Environment.Exit(0);
  }
  // HWND_BOTTOM; SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE.
  static void Down(IntPtr h) {
    SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x13);
    Console.Out.WriteLine("behind");
    Console.Out.Flush();
  }
  public static void Run(int idle) {
    last = Now();
    Look(0);
    Thread t = new Thread(Listen);
    t.IsBackground = true;
    t.Start();
    while (Now() - last < idle || Sent.Count > 0) {
      bool watching;
      lock (Gate) {
        long now = Now();
        watching = now < until;
        IntPtr fg = GetForegroundWindow();
        if (fg != front) { front = fg; frontAt = now; }
        if (!watching) Again.Clear();
        foreach (IntPtr h in Look(now)) {
          if (Sent.Contains(h)) {
            // Up again after a page's link: down once it has lost the focus, each time it had it.
            if (h == fg) { if (!watching && now - frontAt > ${THEIRS_MS}) Theirs.Add(h); else if (watching && !Theirs.Contains(h)) Again.Add(h); }
            else if (Again.Remove(h)) Down(h);
            continue;
          }
          // One that has the focus is looked at again: a pop-up gives it back a moment later, the user's own window keeps it.
          if (watching && Seen[h] >= from && now - Seen[h] < ${FRESH_MS} && h != fg) {
            Sent.Add(h);
            Down(h);
          }
        }
      }
      Thread.Sleep(watching ? 8 : 200);
    }
  }
}
'@
[Console]::Out.WriteLine('up')
[BehindKeeper]::Run(${IDLE_MS})
`;

type Child = Pick<ChildProcess, "kill" | "stdin" | "stdout" | "on" | "exitCode">;

export class WindowsBehind {
  private child: Child | undefined;
  private waiting: Array<() => void> = [];
  /** How many windows were sent back (for the log and tests). */
  moved = 0;

  constructor(private readonly o: { platform?: NodeJS.Platform; start?: () => Child; log?: { info(m: string): void } } = {}) {}

  private start(): Child {
    const c = this.o.start?.() ?? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let rest = "";
    c.stdout?.on("data", (d: Buffer | string) => {
      const lines = (rest + String(d)).split(/\r?\n/);
      rest = lines.pop() ?? "";
      for (const l of lines) {
        if (l === "ok") this.waiting.shift()?.();
        else if (l === "behind") this.moved++;
      }
    });
    const gone = (): void => { if (this.child === c) this.child = undefined; const w = this.waiting; this.waiting = []; for (const f of w) f(); };
    c.on("error", gone);
    c.on("exit", gone);
    c.stdin?.on("error", () => { /* it ended by itself just now: the next word starts another */ });
    return c;
  }

  /** A browser window may open within WATCH_MS: resolves once the helper watches, or after READY_MS. Never rejects. */
  async expect(): Promise<void> {
    if ((this.o.platform ?? process.platform) !== "win32") return;
    try {
      const c = this.child ??= this.start();
      await new Promise<void>((done) => {
        const t = setTimeout(done, READY_MS);
        t.unref?.();
        this.waiting.push(() => { clearTimeout(t); done(); });
        c.stdin!.write(`${WATCH_MS}\n`);
      });
    } catch { /* the window opens where Chrome puts it */ }
  }

  /** A page a session drives opened a window a moment ago: it goes behind too. Nothing when no helper runs (one starts with the first window). */
  back(): void {
    if (this.child === undefined) return;
    this.waiting.push(() => { /* its "ok" is this word's */ });
    try { this.child.stdin!.write(`${BACK_WATCH_MS} ${BACK_MS}\n`); } catch { /* it ended by itself just now */ }
  }

  close(): void { const c = this.child; this.child = undefined; try { c?.stdin?.end(); c?.kill(); } catch { /* gone */ } }
}
