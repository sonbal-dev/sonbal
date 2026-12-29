// The line in a program's window on Windows (design 2026-12-28-wake-by-chat). The box is found by UI Automation, and the
// letters go to that window alone as messages: the window stays where it is, also minimized, and the user's keyboard,
// mouse and clipboard are not used. The script is ASCII; every word reaches it as base64 JSON in the environment.
import { BRAND } from "../../brand.js";
import { runPowerShell, type PowerShellResult } from "../../core/powershell.js";
import { UIA_BOOTSTRAP } from "../../web/extension/uia-pass.js";
import { readAnswer, type NudgeAnswer, type NudgePlace, type OpenWindow } from "./spec.js";

const ENV = `${BRAND.envPrefix}_NUDGE`;
/** What a send button is called, whole: "Send feedback" is another one. */
const SEND = "^(send|send message|submit|\uBCF4\uB0B4\uAE30|\uC804\uC1A1|\uBA54\uC2DC\uC9C0 \uBCF4\uB0B4\uAE30|\u9001\u4FE1|\u53D1\u9001|\u50B3\u9001|enviar|envoyer|senden|invia|g\u00F6nder)$";
const LIMITS = { in_use_ms: 60_000, idle_ms: 60_000, start_ms: 25_000, back_ms: 6000, still_ms: 3000, still_wait_ms: 30_000 };
const TIMEOUT_MS = 110_000;

const SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:${ENV})) | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class RoomNudge {
  delegate bool Each(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct Last { public uint Size; public uint Time; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct Mouse { public IntPtr Type; public int X; public int Y; public uint Data; public uint Flags; public uint Time; public IntPtr Extra; }
  [DllImport("user32.dll")] static extern uint SendInput(uint n, Mouse[] l, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Last l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", EntryPoint = "PostMessageW")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int what, out IntPtr l, out int n);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr l);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetApplicationUserModelId(IntPtr p, ref uint n, StringBuilder s);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr p, uint f, StringBuilder s, ref uint n);
  // WTSSessionInfoEx of this session: its flags are 0 while the screen is locked, 1 while it is not.
  public static bool Locked() {
    IntPtr l; int n;
    if (!WTSQuerySessionInformationW(IntPtr.Zero, -1, 25, out l, out n)) return false;
    try { return n >= 20 && Marshal.ReadInt32(l) == 1 && Marshal.ReadInt32(l, 16) == 0; } finally { WTSFreeMemory(l); }
  }
  public class Win { public IntPtr Handle; public string Id; public string Title; }
  static string IdOf(uint pid) {
    IntPtr p = OpenProcess(0x1000, false, pid);
    if (p == IntPtr.Zero) return null;
    try {
      uint n = 400; StringBuilder s = new StringBuilder(400);
      if (GetApplicationUserModelId(p, ref n, s) == 0) return "aumid:" + s;
      n = 1000; s = new StringBuilder(1000);
      return QueryFullProcessImageName(p, 0, s, ref n) ? "path:" + s : null;
    } finally { CloseHandle(p); }
  }
  public static List<Win> Windows() {
    List<Win> found = new List<Win>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int hidden;
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero || (DwmGetWindowAttribute(h, 14, out hidden, 4) == 0 && hidden != 0)) return true;
      StringBuilder s = new StringBuilder(300);
      if (GetWindowText(h, s, 300) == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string id = IdOf(pid);
      if (id != null) found.Add(new Win { Handle = h, Id = id, Title = s.ToString() });
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr InputOf(IntPtr top) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(top, delegate(IntPtr h, IntPtr l) {
      StringBuilder s = new StringBuilder(100); GetClassName(h, s, 100);
      if (s.ToString() != "InputSiteWindowClass") return true;
      found = h; return false;
    }, IntPtr.Zero);
    return found == IntPtr.Zero ? top : found;
  }
  // Windows lets a program in the background change the front only when the last input was its own: a mouse event that moves nothing.
  public static void Front(IntPtr h) { SendInput(1, new Mouse[] { new Mouse() }, Marshal.SizeOf(typeof(Mouse))); SetForegroundWindow(h); }
  public static bool HasFront(IntPtr h) { uint a, b; GetWindowThreadProcessId(h, out a); GetWindowThreadProcessId(GetForegroundWindow(), out b); return a == b; }
  public static long IdleMs() { Last l = new Last(); l.Size = 8; GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.Time; }
  public static void Type(IntPtr h, string s) { foreach (char c in s) { PostMessage(h, 0x102, (IntPtr)c, (IntPtr)1); System.Threading.Thread.Sleep(8); } }
  public static void Press(IntPtr h, int key, int scan) { PostMessage(h, 0x100, (IntPtr)key, (IntPtr)(scan << 16 | 1)); PostMessage(h, 0x101, (IntPtr)key, unchecked((IntPtr)(int)(0xC0000001 | (uint)scan << 16))); }
}
'@
$script:shown = [IntPtr]::Zero
function Out-Answer($o) { if ($script:shown -ne [IntPtr]::Zero) { [void][RoomNudge]::ShowWindow($script:shown, 7) }; [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $o -Compress -Depth 4)))); exit 0 }
function Out-No($why) { Out-Answer @{ ok = $false; why = $why } }
$AE = [System.Windows.Automation.AutomationElement]; $All = [System.Windows.Automation.TreeScope]::Descendants
if ($in.do -eq 'locked') { Out-Answer @{ ok = $true; locked = [RoomNudge]::Locked() } }
if ($in.do -eq 'windows') {
  $seen = @{}; $l = @()
  foreach ($w in [RoomNudge]::Windows()) { if (-not $seen[$w.Id]) { $seen[$w.Id] = $true; $l += @{ id = $w.Id; name = $w.Title } } }
  Out-Answer @{ ok = $true; windows = $l }
}
function Get-Win { [RoomNudge]::Windows() | Where-Object { $_.Id -eq $in.id } | Select-Object -First 1 }
function Get-Kind($root, $kind) { $root.FindAll($All, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $kind))) }
function Get-Box($root) { $f = $null; foreach ($e in (Get-Kind $root ([System.Windows.Automation.ControlType]::Edit))) { if ($e.Current.IsEnabled) { $f = $e } }; $f }
function Get-Chat($root) {
  $n = @(); $p = $null
  foreach ($e in $root.FindAll($All, (New-Object System.Windows.Automation.PropertyCondition($AE::IsSelectionItemPatternAvailableProperty, $true)))) {
    if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p) -and $p.Current.IsSelected -and $e.Current.Name) { $n += $e.Current.Name }
  }
  $s = $n -join ' / '; if ($s.Length -gt 200) { $s.Substring(0, 200) } else { $s }
}
function Get-Words($box) {
  $p = $null
  if ($box.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$p)) { return $p.DocumentRange.GetText(2000).TrimEnd([char]13, [char]10) }
  if ($box.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { return [string]$p.Current.Value }
  return $null
}
function Wait-Until([scriptblock]$f, [int]$ms) { $end = [DateTime]::UtcNow.AddMilliseconds($ms); do { if (& $f) { return $true }; Start-Sleep -Milliseconds 120 } while ([DateTime]::UtcNow -lt $end); return $false }

$w = Get-Win; $started = $false
if ($null -eq $w) {
  if (-not $in.start) { Out-No 'not_running' }
  $at = $in.id.IndexOf(':'); $what = $in.id.Substring($at + 1)
  try { if ($in.id.StartsWith('aumid:')) { Start-Process explorer.exe ('shell:AppsFolder\' + $what) } else { Start-Process -FilePath $what -WindowStyle Minimized } } catch { Out-No 'not_started' }
  $script:found = $null
  if (-not (Wait-Until { $script:found = Get-Win; $null -ne $script:found } $in.start_ms)) { Out-No 'not_started' }
  $w = $script:found; $started = $true
}
$h = $w.Handle; $root = $AE::FromHandle($h)
$script:box = Get-Box $root
if ($null -eq $script:box -and $started) { [void](Wait-Until { $script:box = Get-Box $root; $null -ne $script:box } $in.start_ms) }
if ($started) { Start-Sleep -Milliseconds 1500; [void][RoomNudge]::ShowWindow($h, 7); $script:box = Get-Box $root }
# Older programs hide their controls while minimized: shown without the focus for the moment, minimized again at the end.
if ($null -eq $script:box -and [RoomNudge]::IsIconic($h)) { $script:shown = $h; [void][RoomNudge]::ShowWindow($h, 4); [void](Wait-Until { $script:box = Get-Box $root; $null -ne $script:box } 3000) }
if ($null -eq $script:box) { Out-No 'no_box' }
if (-not (Wait-Until { [RoomNudge]::GetForegroundWindow() -ne $h -or [RoomNudge]::IdleMs() -ge $in.idle_ms } $in.in_use_ms)) { Out-No 'in_use' }
$box = $script:box; $chat = [string](Get-Chat $root)
if ($null -ne $in.chat -and $in.chat -cne $chat) { Out-No 'other_chat' }
$had = Get-Words $box
if ($null -eq $had) { Out-No 'no_box' }
# The line itself may stand there: a program that could not send it (just awake after hours) puts it back.
$there = $had.Trim() -ceq $in.line
if ($had -ne '' -and -not $there) { Out-No 'draft' }
$to = [IntPtr]$box.Current.NativeWindowHandle; if ($to -eq [IntPtr]::Zero) { $to = [RoomNudge]::InputOf($h) }
$v = $null; $set = $box.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$v) -and -not $v.Current.IsReadOnly
function Clear-Mine { if ($set) { $v.SetValue('') } else { $n = (Get-Words $box).Length; for ($i = 0; $i -lt $n; $i++) { [RoomNudge]::Press($to, 8, 14) } } }
$front = [RoomNudge]::GetForegroundWindow(); $was = [RoomNudge]::HasFront($h)
# Pressing its button can bring the program forward as well.
function Give-Back { for ($i = 0; $i -lt 5 -and -not $was -and [RoomNudge]::HasFront($h); $i++) { [RoomNudge]::Front($front); Start-Sleep -Milliseconds 60 } }
# Letters go where the cursor of that window is. In one that nobody has used since it started there is none: it comes to the
# front for a moment, once the user's hands are still, gets its cursor and the line, and what was in front comes back.
function Type-InFront {
  if ([RoomNudge]::Locked()) { Out-No 'locked' }   # nothing comes to the front of a locked screen
  if (-not (Wait-Until { [RoomNudge]::IdleMs() -ge $in.still_ms } $in.still_wait_ms)) { Out-No 'in_use' }
  $min = [RoomNudge]::IsIconic($h)
  try {
    if ($min) { [void][RoomNudge]::ShowWindow($h, 4); Start-Sleep -Milliseconds 150 }
    $script:box = $null
    if (-not (Wait-Until { $script:box = Get-Box $root; $null -ne $script:box } 2000)) { return }
    $script:box.SetFocus()
    if (-not (Wait-Until { $script:box.Current.HasKeyboardFocus } 1500)) { return }
    if ((Get-Words $script:box) -ne '' -or [string](Get-Chat $root) -cne $chat) { return }
    [RoomNudge]::Type($to, $in.line)
    [void](Wait-Until { (Get-Words $script:box) -ceq $in.line } 1500)
  } finally {
    Give-Back
    if ($min) { [void][RoomNudge]::ShowWindow($h, 7) }
  }
}
if (-not $there) {
  if ($set) { $v.SetValue($in.line) }
  else {
    [RoomNudge]::Type($to, $in.line.Substring(0, 1))
    if (Wait-Until { (Get-Words $box) -ceq $in.line.Substring(0, 1) } 800) { [RoomNudge]::Type($to, $in.line.Substring(1)) }
    elseif ((Get-Words $box) -eq '') { Type-InFront; if ($null -ne $script:box) { $box = $script:box } }
  }
}
if (-not (Wait-Until { (Get-Words $box).Trim() -ceq $in.line } 2500)) { Clear-Mine; Out-No 'not_as_written' }
Start-Sleep -Milliseconds 250
if ([string](Get-Chat $root) -cne $chat) { Clear-Mine; Out-No 'other_chat' }
function Send-It {
$send = $null
foreach ($e in (Get-Kind $root ([System.Windows.Automation.ControlType]::Button))) { if ($e.Current.IsEnabled -and $e.Current.Name -match $in.send) { $send = $e } }
$p = $null
if ($null -ne $send -and $send.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke() } else { [RoomNudge]::Press($to, 13, 28) }
}
# Sent once the box is empty and stays so: a send that fails brings the words back after a while.
for ($i = 0; $i -lt 3; $i++) {
  Send-It
  Start-Sleep -Milliseconds 100; Give-Back
  if (-not (Wait-Until { (Get-Words $box) -eq '' } 4000)) { break }
  if (-not (Wait-Until { (Get-Words $box).Trim() -ceq $in.line } $in.back_ms)) { Give-Back; Out-Answer @{ ok = $true; chat = $chat } }
  Start-Sleep -Milliseconds 1500
}
if ((Get-Words $box).Trim() -ceq $in.line) { Clear-Mine; Out-No 'not_sent' }
Out-Answer @{ ok = $true; chat = $chat; unsure = $true }
`;

type Run = (script: string, o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number }) => Promise<PowerShellResult>;
async function ask(input: Record<string, unknown>, run: Run): Promise<unknown> {
  const r = await run(UIA_BOOTSTRAP, { stdin: Buffer.from(SCRIPT, "utf8").toString("base64"), env: { [ENV]: Buffer.from(JSON.stringify(input), "utf8").toString("base64") }, timeoutMs: TIMEOUT_MS });
  try { return JSON.parse(Buffer.from(r.stdout.trim(), "base64").toString("utf8")); } catch { return { ok: false, why: "failed", detail: (r.stderr.replace(/<[^>]*>|_x000D__x000A_/g, " ").replace(/\s+/g, " ").trim() || `exit ${r.code}`).slice(0, 200) }; }
}

/** The programs with a window open now, one each. */
export async function openWindows(run: Run = runPowerShell): Promise<OpenWindow[]> {
  const r = await ask({ do: "windows" }, run) as { windows?: unknown };
  const l = Array.isArray(r.windows) ? r.windows : r.windows !== undefined ? [r.windows] : [];
  return (l as OpenWindow[]).filter((w) => typeof w?.id === "string" && typeof w.name === "string").map((w) => ({ id: w.id, name: w.name.slice(0, 80) }));
}
/** Whether this computer's screen is locked now; false when it does not tell. */
export async function screenLocked(run: Run = runPowerShell): Promise<boolean> {
  return (await ask({ do: "locked" }, run) as { locked?: unknown }).locked === true;
}
export async function sayInWindow(place: Extract<NudgePlace, { kind: "window" }>, line: string, chat: string | undefined, run: Run = runPowerShell): Promise<NudgeAnswer> {
  return readAnswer(await ask({ do: "say", id: place.id, start: place.start, line, send: SEND, ...LIMITS, ...(chat !== undefined ? { chat } : {}) }, run));
}
