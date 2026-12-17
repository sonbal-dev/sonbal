// The daemon passes a Chrome warning the extension's work tab shows (W6 Task 20, branches H-B and C-B): Windows UI
// Automation, through Windows PowerShell, presses the warning's own buttons as a person would. The extension cannot:
// HTTPS-First's warning is a dialog of the browser itself, and the extension's debugger has no certificate commands.
//
// Only in the extension's own pass window, proven by its first tab (named WORK_WINDOW_TITLE with the pass's nonce) and
// by its having exactly two tabs (that marker and the read's), never another browser window or app. HTTPS-First's dialog
// hides the rest of its window from UI Automation (seen in the e2e test), so for it the extension shows the marker and
// the daemon proves the window with it (an ask that only proves, proveOnly, or one that then selects the read's tab there
// by UI Automation); the press comes with that window's handle and process, once the extension shows the read's tab
// with its dialog, and is made once per ask. More than one Continue in the window (Chrome can keep another tab's dialog
// in its UI, and a dialog does not name its site) is never pressed. A certificate warning is a page and its
// window shows the marker tab as it is. Only two warnings, found
// positively by their controls (Task 1):
// - HTTPS-First: the button "사이트로 이동" / "Continue to site" (Invoke);
// - a certificate warning: the page titled "개인 정보 보호 오류" / "Privacy error" in a window that shows the site,
//   "고급" / "Advanced" (ExpandCollapse), then the link "<host>(안전하지 않음)" / "Proceed to <host> (unsafe)" (Invoke).
// Safe Browsing's warning (its title "보안 오류" / "Security error", its buttons "세부정보" / "Details" and "위험" /
// "Dangerous") is never passed: seeing any of it ends the pass. Only controls on screen are pressed (a window's raw tree
// also holds its other tabs' hidden documents). A Chrome in another UI language is not passed.
//
// The script is one constant text: the page's title and host reach it only through the environment, never in its
// text. Pressing brings the browser window to the front; the window that was in front before is given back at once. A
// certificate warning's window is raised before it is walked (B1 Task 17b): covered, Chrome shows UI Automation no page
// content, so the warning's controls could not be found. HTTPS-First's dialog is browser UI and is found covered.
import { BRAND } from "../../brand.js";
import { runPowerShell, type PowerShellResult } from "../../core/powershell.js";
import { PRIVACY_ERROR_TITLES, SAFE_BROWSING_TITLES, type WarningKind } from "../render-types.js";
import { NO_DIALOG, WORK_WINDOW_TITLE } from "./wire.js";

/** Runs a PowerShell script (src/core/powershell.ts, or a fake in tests). */
export type PowerShellRunner = (script: string, o?: { env?: Record<string, string>; stdin?: string; timeoutMs?: number }) => Promise<PowerShellResult>;

export interface UiaPassOptions {
  kind: WarningKind;
  /** The work tab's title: the browser window's name starts with it (it is the window's active tab). */
  windowTitle: string;
  /** The host of the page the warning is for (the certificate warning's proceed link names it). */
  host: string;
  /** The whole pass ends within this time (the read's time left bounds it). */
  timeoutMs: number;
  /** The title of the work window's first tab for this pass (workWindowTitle(nonce)), which proves the work window. */
  marker: string;
  /** The second ask of an HTTPS-First pass: the window its first ask proved (UiaPassResult.handle). */
  handle?: number;
  /** HTTPS-First's first ask: only prove the work window (no_dialog with its handle); nothing is selected or pressed. */
  proveOnly?: boolean;
  /** With `handle`: the process the proven window belonged to (UiaPassResult.pid); another process's window is not used. */
  pid?: number;
}
export interface UiaPassResult {
  ok: boolean;
  /** Why it was not passed. */
  why?: string;
  /** After a press: whether the window that was in front before is in front again. */
  restored?: boolean;
  /** Whether the script's last step ran: "none" (nothing was acted on), "done" or "failed" (giving the focus back). */
  restore?: "none" | "done" | "failed";
  /** HTTPS-First: the work window the pass proved (with why NO_DIALOG, for the second ask)... */
  handle?: number;
  /** ...and the process it belongs to (GetWindowThreadProcessId). */
  pid?: number;
  /** With no_window, no_controls or no_link: the step of the script that failed (UIA_DETAIL), for the daemon's log. */
  detail?: UiaDetail;
  /** Not passed, but a button of the warning was pressed (its effect was not seen in time). */
  pressed?: true;
  /**
   * A certificate pass: the window proven the pass window was moved for its walk, to the front or above the other windows
   * (B1 Task 17b; the focus goes back as after a press). Not set when it already was the foreground.
   */
  raised?: true;
  /** The raised pass window could not be taken out of the topmost band (it stays above until it closes). */
  leftTopmost?: true;
}

/** Each pass gets at most this long (Task 1: about 0.5 s to press, PowerShell's start and the type compile on top). */
export const UIA_TIMEOUT_MS = 15_000;
/** A pass is not started with less time than this. */
export const UIA_MIN_MS = 4_000;
/** The process is killed this long after the script's own end. */
export const KILL_AFTER_MS = 500;
/** The focus restore after a killed pass gets at most this long (PowerShell's start and the type compile included). */
export const RESTORE_AFTER_KILL_MS = 5_000;
/** The last this-many ms of a pass are kept for giving the focus back: nothing is pressed after them. */
export const RESTORE_RESERVE_MS = 1_000;
/** A press of HTTPS-First's Continue is always checked for this long at least (taken from RESTORE_RESERVE_MS when late)... */
export const VERIFY_MIN_MS = 300;
/** ...and for this long at most (within the action time), before the dialog is looked for again. */
export const VERIFY_MAX_MS = 2_500;

/** Nothing is selected, expanded or pressed unless the user gave no input (keys, mouse) for this long... */
export const USER_IDLE_MS = 3_000;
/** ...waited for at most this long before each such action (within the pass's action time). */
export const IDLE_WAIT_MS = 5_000;
/**
 * Tests only: the daemon's environment may set the idle threshold (ms, "0" turns the wait off) so a real-UIA e2e test
 * does not depend on the test machine's mouse. No configuration reaches it.
 */
export const UIA_IDLE_OVERRIDE_ENV = `${BRAND.envPrefix}_UIA_IDLE_MS`;

/** The environment variables the script reads its input from. */
export const UIA_ENV = {
  kind: `${BRAND.envPrefix}_UIA_KIND`,
  title: `${BRAND.envPrefix}_UIA_TITLE`,
  host: `${BRAND.envPrefix}_UIA_HOST`,
  marker: `${BRAND.envPrefix}_UIA_MARKER`,
  handle: `${BRAND.envPrefix}_UIA_HANDLE`,
  /** The process of the proven window (UiaPassOptions.pid). */
  pid: `${BRAND.envPrefix}_UIA_PID`,
  /** How long the user must have given no input before an action (USER_IDLE_MS). */
  idle: `${BRAND.envPrefix}_UIA_IDLE_NEED`,
  /** "1": prove the work window only (UiaPassOptions.proveOnly). */
  prove: `${BRAND.envPrefix}_UIA_PROVE`,
  /** The pass's end, epoch ms. */
  deadline: `${BRAND.envPrefix}_UIA_DEADLINE`,
  /** UIA_RESTORE_SCRIPT's input: the window that was in front when the killed pass started. */
  foreground: `${BRAND.envPrefix}_UIA_FOREGROUND`,
} as const;

/** Why a warning was not passed. */
export const UIA_WHY = {
  platform: "only on Windows",
  danger: "the page is Chrome's Safe Browsing warning, which is never passed",
  language: `the warning is not one ${BRAND.product} knows (Chrome in Korean or English only)`,
  badHost: "the page's host is not a host name",
  badTitle: "the page's title cannot name a browser window",
  noTime: "not enough of the read's time was left to pass it",
  noWindow: "no work window of the extension shows the warning",
  noControls: "the warning's buttons were not found (Chrome in Korean or English only)",
  noLink: "the warning offers no way on to this site (Chrome offers none for a site that uses HSTS)",
  notThisSite: "the browser window with the warning does not show this site",
  time: "UI Automation ran out of time",
  error: "UI Automation failed",
  badMarker: "the work window's marker is missing",
  userBusy: "the user was using the computer, so nothing was pressed (a pass waits a few seconds for no input)",
  /** The window was proven and the read's tab selected, but Chrome showed no HTTPS-First dialog (the extension retries once). */
  noDialog: NO_DIALOG,
} as const;

/**
 * The step a no_window, no_controls or no_link came from (the script's `detail`): written to the daemon's log only, the
 * answer keeps UIA_WHY's sentence. Each value is set at exactly one place in the script.
 */
export const UIA_DETAIL = {
  /** HTTPS-First: no browser window is named after the marker (its first tab was not the active tab of any window). */
  noMarkerWindow: "no_marker_window",
  /** HTTPS-First: a window is named after the marker, but its first tab is not the marker... */
  markerNotFirst: "marker_not_first",
  /** ...or it has other tabs than the marker and the read's (a pass window holds only those two). */
  extraTabs: "extra_tabs",
  /** HTTPS-First: the proven window has no tab titled after the read's page... */
  tabNotFound: "tab_not_found",
  /** ...or more than one. */
  tabAmbiguous: "tab_ambiguous",
  /** HTTPS-First: the read's tab could not be selected. */
  selectFailed: "select_failed",
  /** HTTPS-First: the proven window is no longer a browser window... */
  handleGone: "handle_gone",
  /** ...or no longer belongs to the process it belonged to when it was proven (or that process is not known). */
  pidChanged: "pid_changed",
  /** HTTPS-First: the proven window is named after another tab than the read's (another tab became the active one). */
  otherTabActive: "other_tab_active",
  /** HTTPS-First: right before the press, another tab was the active one or the button was no longer on screen. */
  otherTabAtPress: "other_tab_at_press",
  /** HTTPS-First: the window shows more than one Continue (another tab's dialog too): none is pressed. */
  continueAmbiguous: "continue_ambiguous",
  /** HTTPS-First: Continue was pressed, but the dialog was still there after it. */
  continueStayed: "continue_stayed",
  /** Certificate: no browser window is named after the warning's title (the read's tab was not the active tab). */
  noTitleWindow: "no_title_window",
  /** Certificate: a window is named after the warning's title, but its first tab is not the marker... */
  titleWindowNotWork: "title_window_not_work",
  /** ...or it has other tabs than the marker and the read's. */
  titleWindowExtraTabs: "title_window_extra_tabs",
  /** Certificate: the warning has no "Advanced" button... */
  noAdvanced: "no_advanced",
  /** ...or it did not open. */
  expandFailed: "expand_failed",
  /** Certificate: no proceed link for this host... */
  noProceedLink: "no_proceed_link",
  /** ...or it could not be pressed. */
  proceedFailed: "proceed_failed",
} as const;
export type UiaDetail = (typeof UIA_DETAIL)[keyof typeof UIA_DETAIL];
const DETAILS: readonly string[] = Object.values(UIA_DETAIL);
/** The step in the daemon's log line of a pass that was not passed. */
export const uiaStepNote = (detail: UiaDetail): string => ` (UI Automation step: ${detail})`;

/** A pass whose process was killed at its time limit. */
export const UIA_TIMED_OUT = (ms: number): string => `UI Automation did not finish within ${Math.round(ms / 1000)} s`;

const CODE_WHY: Record<string, string> = {
  danger: UIA_WHY.danger, no_window: UIA_WHY.noWindow, no_controls: UIA_WHY.noControls, no_link: UIA_WHY.noLink,
  not_this_site: UIA_WHY.notThisSite, time: UIA_WHY.time, error: UIA_WHY.error, no_dialog: UIA_WHY.noDialog, user_busy: UIA_WHY.userBusy,
};

/** A PowerShell expression for `s`: a quoted literal when it is ASCII, else its characters by code (the script stays ASCII). */
export function psText(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return `'${s.replace(/'/g, "''")}'`;
  return `(-join [char[]](${[...s].map((c) => `0x${c.codePointAt(0)!.toString(16)}`).join(",")}))`;
}
export const psList = (list: readonly string[]): string => `@(${list.map(psText).join(", ")})`;

/** The names Task 1 found, in Korean and English UI. */
const CONTINUE_NAMES = ["사이트로 이동", "Continue to site"];
const ADVANCED_NAMES = ["고급", "Advanced"];
const DANGER_NAMES = ["세부정보", "Details", "위험", "Dangerous"];
const KO_UNSAFE = "(안전하지 않음)";

/**
 * Tells whether a window's or a tab's name is $t, or $t and ' - ' and more (the browser's name after a window's title; the
 * state Chrome adds after a tab's: ' - Memory usage - 27.0 MB', ' - Network error'). Exported for its own test.
 */
export const PS_TEST_TITLED = "function Test-Titled([string]$n, [string]$t) { return $t -cne '' -and ($n -ceq $t -or $n.StartsWith($t + ' - ', [StringComparison]::Ordinal)) }";

/** C#: giving the focus back to a window from a background process (the pass script and UIA_RESTORE_SCRIPT share it). */
export const FOREGROUND_TYPE = `using System;
using System.Runtime.InteropServices;
public static class UiaPassForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] public static extern uint GetWindowProcess(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct LastInput { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool GetLastInputInfo(ref LastInput li);
  // How long the user has given no input (keys, mouse), ms; 0 when Windows does not say (then nothing counts as idle).
  public static long IdleMs() {
    LastInput li = new LastInput();
    li.cbSize = (uint)Marshal.SizeOf(typeof(LastInput));
    if (!GetLastInputInfo(ref li)) return 0;
    return (long)unchecked((uint)Environment.TickCount - li.dwTime);
  }
  public static long ProcessOf(IntPtr h) { uint pid; if (h == IntPtr.Zero || GetWindowProcess(h, out pid) == 0) return 0; return pid; }
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool PeekMessage(out Msg m, IntPtr h, uint first, uint last, uint remove);
  [StructLayout(LayoutKind.Sequential)] public struct Msg { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  // Windows lets a background process give the focus away only through the input of the foreground window's thread:
  // this thread gets a message queue (AttachThreadInput needs one), joins that input, and brings the window back.
  public static bool Restore(IntPtr h) {
    if (h == IntPtr.Zero) return false;
    IntPtr now = GetForegroundWindow();
    if (now == h) return true;
    Msg m;
    PeekMessage(out m, IntPtr.Zero, 0, 0, 0);
    uint me = GetCurrentThreadId();
    uint other = now == IntPtr.Zero ? 0 : GetWindowThreadProcessId(now, IntPtr.Zero);
    bool attached = other != 0 && other != me && AttachThreadInput(me, other, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); } finally { if (attached) AttachThreadInput(me, other, false); }
    return GetForegroundWindow() == h;
  }
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  // SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE: only the z-order changes, the focus does not.
  const uint ZOnly = 0x13;
  // Takes a window out of the topmost band (HWND_NOTOPMOST), leaving it at the top of the normal windows.
  public static bool Untop(IntPtr h) { return SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, ZOnly); }
  // Raises a window for a walk: to the front with the focus (Restore); when Windows keeps the foreground where it is (a
  // window of the shell can hold it, B1 Task 17b), to the top of the z-order without the focus instead: made topmost and
  // at once not topmost again, which leaves it above every other normal window (BringWindowToTop and HWND_TOP do not move
  // it then). 1: the window was moved; 2: moved, but every HWND_NOTOPMOST failed (it is still topmost: the script tries
  // that window once more); 0: it already was the foreground, or nothing moved. Nothing is kept here: each window's
  // answer is its own (the script keeps the windows left topmost).
  public static int Raise(IntPtr h) {
    if (h == IntPtr.Zero || GetForegroundWindow() == h) return 0;
    if (Restore(h)) return 1;
    if (!SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, ZOnly)) return 0;
    for (int i = 0; i < 3; i++) { if (Untop(h)) return 1; }
    return 2;
  }
}`;

/**
 * The script. Input: the environment (UIA_ENV). Output: one JSON line, `{code, restore, handle?, detail?, pressed?, raised?, topmost?}`. `code`: pressed,
 * no_dialog, danger, no_window, no_controls, no_link, not_this_site, time, error. `restore`: none (nothing was acted on),
 * done or failed (the window in front before was given back, or not). `handle`: the work window proven for HTTPS-First.
 * `detail`: with no_window, no_controls and no_link, the step that failed (UIA_DETAIL). `raised`: a certificate pass
 * moved the window it proved the pass window (to the front, or above the other windows) for its walk; `topmost`: that
 * window could not be taken out of the topmost band.
 * ASCII only: the Korean names are written by character code.
 */
export const UIA_SCRIPT = `$ErrorActionPreference = 'Stop'
$kind = [Environment]::GetEnvironmentVariable('${UIA_ENV.kind}')
$title = [Environment]::GetEnvironmentVariable('${UIA_ENV.title}')
$siteHost = [Environment]::GetEnvironmentVariable('${UIA_ENV.host}')
$marker = [Environment]::GetEnvironmentVariable('${UIA_ENV.marker}')
$proveOnly = [Environment]::GetEnvironmentVariable('${UIA_ENV.prove}') -ceq '1'
$script:proved = $false
# Missing or garbled: the default (USER_IDLE_MS), never "no wait".
$idleNeed = [long]${USER_IDLE_MS}
$idleIn = [long]-1
if ([long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.idle}'), [ref]$idleIn) -and $idleIn -ge 0) { $idleNeed = $idleIn }
$pidIn = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.pid}'), [ref]$pidIn)
$handleIn = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.handle}'), [ref]$handleIn)
$deadline = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.deadline}'), [ref]$deadline)
# The daemon's absolute end (epoch ms; PowerShell's start counts against it). The script is done by $end (the process
# is killed a little after); the last ${RESTORE_RESERVE_MS} ms before it are kept for giving the focus back, so nothing is
# pressed, expanded or selected after $actEnd.
$end = [DateTimeOffset]::FromUnixTimeMilliseconds($deadline).UtcDateTime.AddMilliseconds(-300)
$actEnd = $end.AddMilliseconds(-${RESTORE_RESERVE_MS})
$ContinueNames = ${psList(CONTINUE_NAMES)}
$AdvancedNames = ${psList(ADVANCED_NAMES)}
$DangerNames = ${psList(DANGER_NAMES)}
$ProceedNames = @(($siteHost + ${psText(KO_UNSAFE)}), ($siteHost + ' ' + ${psText(KO_UNSAFE)}), ('Proceed to ' + $siteHost + ' (unsafe)'))
$script:restore = 'none'
$script:handle = [long]0
$script:detail = ''
$script:tabMiss = ''
$script:pressedOnce = $false
$script:raised = $false
# The windows a certificate pass raised that Raise left topmost (their handles), and whether one still is after the
# script's last try.
$script:leftTopmost = New-Object System.Collections.ArrayList
$script:topmost = $false

function Send-Result([string]$code) {
  $o = @{ code = $code; restore = $script:restore }
  if ($script:handle -ne 0) { $o.handle = $script:handle; $o.pid = [UiaPassForeground]::ProcessOf([IntPtr]$script:handle) }
  if ($script:detail -cne '' -and @('no_window', 'no_controls', 'no_link') -ccontains $code) { $o.detail = $script:detail }
  if ($script:pressedOnce -and $code -cne 'pressed') { $o.pressed = $true }
  if ($script:raised) { $o.raised = $true }
  if ($script:topmost) { $o.topmost = $true }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $o -Compress))
  exit 0
}

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type -TypeDefinition @'
${FOREGROUND_TYPE}
'@
} catch { Send-Result 'error' }

# Every wait is cut to the time left before $until (the action end unless said otherwise).
function Wait-Ms([int]$n, $until = $actEnd) {
  $left = [int](($until - [DateTime]::UtcNow).TotalMilliseconds)
  $n = [Math]::Min($n, $left)
  if ($n -gt 0) { Start-Sleep -Milliseconds $n }
}
function Test-ActTime { return [DateTime]::UtcNow -lt $actEnd }
# Whether the user has given no input for $idleNeed ms, waiting for it up to ${IDLE_WAIT_MS} ms within the action time.
# Every action that can move the focus (select, expand, invoke) waits here first; when idle never comes, nothing is done.
function Wait-Idle {
  if ($idleNeed -le 0) { return (Test-ActTime) }
  $until = [DateTime]::UtcNow.AddMilliseconds(${IDLE_WAIT_MS})
  if ($until -gt $actEnd) { $until = $actEnd }
  while ($true) {
    if ([UiaPassForeground]::IdleMs() -ge $idleNeed) { return (Test-ActTime) }
    if ([DateTime]::UtcNow -ge $until) { return $false }
    Wait-Ms 100 $until
  }
}
# A failure and the step it came from (UIA_DETAIL).
function Set-Fail([string]$c, [string]$d) { $script:code = $c; $script:detail = $d }
# Why no window was used, while nothing else failed yet.
function Set-NoWindow([string]$d) { if ($script:code -ceq 'no_window') { $script:detail = $d } }

$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$Walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

${PS_TEST_TITLED}

# The browser windows whose active tab has title $t (the window's name is the title, then ' - ' and the browser's).
# Only candidates: the marker tab must be found in them (Test-Work) before anything is pressed.
function Get-Windows([string]$t) {
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, 'Chrome_WidgetWin_1')
  $out = New-Object System.Collections.ArrayList
  foreach ($w in $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
    try { $n = [string]$w.Current.Name } catch { continue }
    if (Test-Titled $n $t) { [void]$out.Add($w) }
  }
  ,$out
}

# How long a walk may run: until $end before anything was acted on, until $actEnd once something was (the rest is kept
# for giving the focus back).
function Get-WalkEnd { if ($script:acted) { return $actEnd } else { return $end } }

# The buttons, links, texts and edit fields a window shows on screen, and its tabs (shown or scrolled away), walked in
# the raw view (FindAll(Descendants) misses parts of Chrome's tree) until $until (default Get-WalkEnd). A hidden
# document (another tab's) is never entered. $uiOnly: the browser's own UI only, no document at all (a page's elements
# never count there). $script:walkDone tells whether the walk went through the whole tree (not cut by its time).
function Get-Shown($w, [bool]$uiOnly = $false, $until = $null) {
  if ($null -eq $until) { $until = Get-WalkEnd }
  $script:walkDone = $false
  $found = New-Object System.Collections.ArrayList
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($w, 0))
  $seen = 0
  while ($stack.Count -gt 0 -and $seen -lt 30000 -and [DateTime]::UtcNow -lt $until) {
    $top = $stack.Pop()
    $e = $top[0]; $d = $top[1]
    $ch = $null
    try { $ch = $Walker.GetFirstChild($e) } catch { $ch = $null }
    while ($null -ne $ch -and [DateTime]::UtcNow -lt $until) {
      $seen++
      try {
        $c = $ch.Current
        $t = $c.ControlType
        $off = $c.IsOffscreen
        $doc = $t -eq $CT::Document
        if (-not ($uiOnly -and $doc)) {
          if ($t -eq $CT::TabItem -or (-not $off -and ($t -eq $CT::Button -or $t -eq $CT::Hyperlink -or $t -eq $CT::Text -or $t -eq $CT::Edit))) { [void]$found.Add($ch) }
          if ($d -lt 40 -and -not ($doc -and ($off -or $uiOnly))) { $stack.Push(@($ch, ($d + 1))) }
        }
      } catch { }
      try { $ch = $Walker.GetNextSibling($ch) } catch { $ch = $null }
    }
  }
  $script:walkDone = $stack.Count -eq 0
  ,$found
}

function Find-Named($controls, $type, [string[]]$names) {
  foreach ($e in $controls) {
    try {
      $c = $e.Current
      if ($c.ControlType -eq $type -and $names -ccontains ([string]$c.Name)) { return $e }
    } catch { }
  }
  return $null
}

# How many of $controls are of $type and named one of $names.
function Get-NamedCount($controls, $type, [string[]]$names) {
  $n = 0
  foreach ($e in $controls) {
    try {
      $c = $e.Current
      if ($c.ControlType -eq $type -and $names -ccontains ([string]$c.Name)) { $n++ }
    } catch { }
  }
  return $n
}

function Test-Danger($controls) {
  return $null -ne (Find-Named $controls $CT::Button $DangerNames)
}

# Whether this is the extension's own window, for this pass: the FIRST tab of its tab strip (browser UI, $ui has no
# document) is named exactly $marker (the work page's title with this pass's nonce, which no other page can know), or
# that and the state Chrome adds after ' - '. No other window is ever pressed in.
function Test-Work($ui) {
  $script:tabCount = 0
  foreach ($e in $ui) { try { if ($e.Current.ControlType -eq $CT::TabItem) { $script:tabCount++ } } catch { } }
  foreach ($e in $ui) {
    try {
      $c = $e.Current
      if ($c.ControlType -ne $CT::TabItem -or -not (Test-Titled ([string]$c.Name) $marker)) { continue }
      $strip = $Walker.GetParent($e)
      if ($null -eq $strip -or $strip.Current.ControlType -ne $CT::Tab) { continue }
      $first = $true
      $p = $Walker.GetPreviousSibling($e)
      while ($null -ne $p) {
        if ($p.Current.ControlType -eq $CT::TabItem) { $first = $false; break }
        $p = $Walker.GetPreviousSibling($p)
      }
      if ($first) { return $true }
    } catch { }
  }
  return $false
}

# The one tab of the window's tab strip whose name is the read's title ($script:tabMiss says why there is none).
function Find-Tab($ui) {
  $hit = $null
  $script:tabMiss = '${UIA_DETAIL.tabNotFound}'
  foreach ($e in $ui) {
    try {
      $c = $e.Current
      if ($c.ControlType -eq $CT::TabItem -and (Test-Titled ([string]$c.Name) $title)) { if ($null -ne $hit) { $script:tabMiss = '${UIA_DETAIL.tabAmbiguous}'; return $null }; $hit = $e }
    } catch { }
  }
  return $hit
}

# Whether the window shows exactly this site: its address bar holds the host (with or without a scheme, a path after
# it), or a text on the page is the host.
function Test-Site($controls) {
  foreach ($e in $controls) {
    try {
      $c = $e.Current
      if ($c.ControlType -eq $CT::Edit) {
        $p = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
          $v = ([string]$p.Current.Value).Trim()
          $i = $v.IndexOf('://', [StringComparison]::Ordinal)
          if ($i -ge 0) { $v = $v.Substring($i + 3) }
          $j = $v.IndexOf('/', [StringComparison]::Ordinal)
          if ($j -ge 0) { $v = $v.Substring(0, $j) }
          if ([string]::Equals($v, $siteHost, [StringComparison]::OrdinalIgnoreCase)) { return $true }
        }
      } elseif ($c.ControlType -eq $CT::Text -and [string]::Equals(([string]$c.Name).Trim(), $siteHost, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    } catch { }
  }
  return $false
}

function Invoke-Control($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return $true }
  return $false
}

# "Advanced" opens a section: it has ExpandCollapse, not Invoke.
function Expand-Control($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Expand(); return $true }
  return Invoke-Control $e
}

function Select-Tab($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); return $true }
  return Invoke-Control $e
}

$fg = [UiaPassForeground]::GetForegroundWindow()
# Said first, so a daemon that has to kill this process can still give the focus back (UIA_RESTORE_SCRIPT).
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ fg = [long]$fg } -Compress))
[Console]::Out.Flush()
$acted = $false
$expanded = @{}
$pressed = $false
$code = 'no_window'

# Whether the window $win still shows the read's tab and the control $b is still on screen.
function Test-Pressable($win, $b) {
  try { return (Test-Titled ([string]$win.Current.Name) $title) -and -not $b.Current.IsOffscreen } catch { return $false }
}

# HTTPS-First's dialog, in the proven window $handle whose active tab is the read's: its "Continue" button in the
# browser's own UI (never a page's element of that name), pressed until the dialog is gone. No dialog: no_dialog (the
# extension loads its tab again and asks once more, with this window).
function Press-Continue([IntPtr]$handle) {
  for ($look = 0; $look -lt 6; $look++) {
    if (-not (Test-ActTime)) { $script:code = 'time'; return }
    if ($look -gt 0) { Wait-Ms 400 }
    # The user is idle before the window is walked: the press acts only on what a walk after the wait found.
    if (-not (Wait-Idle)) { $script:code = 'user_busy'; return }
    $win = $null
    try { $win = $AE::FromHandle($handle) } catch { $win = $null }
    # Still a browser window, with the read's tab active (the second ask comes with a handle the first one proved).
    if ($null -eq $win -or [string]$win.Current.ClassName -cne 'Chrome_WidgetWin_1') { Set-Fail 'no_window' '${UIA_DETAIL.handleGone}'; return }
    # The same window: a handle Windows gave to another process's window meanwhile is not used.
    if ($pidIn -le 0 -or [UiaPassForeground]::ProcessOf($handle) -ne $pidIn) { Set-Fail 'no_window' '${UIA_DETAIL.pidChanged}'; return }
    if (-not (Test-Titled ([string]$win.Current.Name) $title)) { Set-Fail 'no_controls' '${UIA_DETAIL.otherTabActive}'; continue }
    $all = Get-Shown $win $false $actEnd
    # A walk cut by its time has not seen the whole window: nothing is pressed on it.
    if (-not $script:walkDone) { $script:code = 'time'; return }
    if (Test-Danger $all) { $script:code = 'danger'; return }
    $ui = Get-Shown $win $true $actEnd
    $b = Find-Named $ui $CT::Button $ContinueNames
    if ($null -eq $b) { $script:code = 'no_dialog'; continue }
    # Chrome can keep the dialog of another tab of the window in its UI (tabs blocked one right after the other), and a
    # dialog does not say its site: with more than one Continue, none is pressed (it may pass another site).
    if ((Get-NamedCount $ui $CT::Button $ContinueNames) -gt 1) { Set-Fail 'no_controls' '${UIA_DETAIL.continueAmbiguous}'; continue }
    if (-not (Test-ActTime)) { $script:code = 'time'; return }
    # Right before the press the read's tab is still the active one and the button still shows: one found while another
    # tab of the window was active for a moment (a popup that opened or closed) is that tab's warning, never pressed.
    if (-not (Test-Pressable $win $b)) { Set-Fail 'no_controls' '${UIA_DETAIL.otherTabAtPress}'; continue }
    $script:acted = $true
    # A press counts once a whole walk of the window's UI shows the dialog gone (one on a dialog Chrome was replacing
    # did nothing). The check always gets ${VERIFY_MIN_MS} ms, taken from the time kept for the focus when the press is
    # late; a walk cut by its time never counts as checked.
    $verifyEnd = [DateTime]::UtcNow.AddMilliseconds(${VERIFY_MAX_MS})
    if ($verifyEnd -gt $actEnd) { $verifyEnd = $actEnd }
    $verifyMin = [DateTime]::UtcNow.AddMilliseconds(${VERIFY_MIN_MS})
    if ($verifyEnd -lt $verifyMin) { $verifyEnd = $verifyMin }
    if (Invoke-Control $b) {
      $script:pressedOnce = $true
      while ($true) {
        Wait-Ms 150 $verifyEnd
        $after = Get-Shown ($AE::FromHandle($handle)) $true $verifyEnd
        if ($script:walkDone -and $null -eq (Find-Named $after $CT::Button $ContinueNames)) { $script:pressed = $true; return }
        if ([DateTime]::UtcNow -ge $verifyEnd) { break }
      }
      # One press per ask: a later look could find another dialog. The extension waits for the page (pressed).
      Set-Fail 'no_controls' '${UIA_DETAIL.continueStayed}'
      return
    }
  }
}

# HTTPS-First: its dialog hides the rest of its window from UI Automation, so the window is proven first, while the
# extension shows its own first tab there (the window's name is then the marker's). In that window the read's tab is
# selected, and the dialog's button is pressed in that same window. The second ask of a pass comes with the window the
# first one proved ($handleIn), after the extension loaded its tab again. A first ask that only proves ($proveOnly)
# ends with the window proven: no_dialog and its handle, nothing selected or pressed.
function Pass-HttpsFirst {
  if ($handleIn -ne 0) {
    $script:handle = $handleIn
    Press-Continue ([IntPtr]$handleIn)
    return
  }
  $wins = Get-Windows $marker
  if ($wins.Count -eq 0) { Set-NoWindow '${UIA_DETAIL.noMarkerWindow}' }
  foreach ($w in $wins) {
    # A select follows this walk (the proof walks only and never waits).
    if (-not $proveOnly -and -not (Wait-Idle)) { $script:code = 'user_busy'; return }
    $ui = Get-Shown $w $true
    if (-not (Test-Work $ui)) { Set-NoWindow '${UIA_DETAIL.markerNotFirst}'; continue }
    if ($script:tabCount -ne 2) { Set-NoWindow '${UIA_DETAIL.extraTabs}'; continue }
    if ($proveOnly) { $script:handle = [long]$w.Current.NativeWindowHandle; $script:proved = $true; $script:code = 'no_dialog'; return }
    $tab = Find-Tab $ui
    if ($null -eq $tab) { Set-Fail 'no_controls' $script:tabMiss; continue }
    if (-not (Test-ActTime)) { $script:code = 'time'; return }
    $script:acted = $true
    if (-not (Select-Tab $tab)) { Set-Fail 'no_controls' '${UIA_DETAIL.selectFailed}'; continue }
    $script:handle = [long]$w.Current.NativeWindowHandle
    Press-Continue ([IntPtr]$script:handle)
    return
  }
}

# A certificate warning is a page (a chrome-error document): the whole window shows, its marker tab too, with the
# read's tab active.
function Pass-Certificate {
  $wins = Get-Windows $title
  if ($wins.Count -eq 0) { Set-NoWindow '${UIA_DETAIL.noTitleWindow}' }
  foreach ($w in $wins) {
    # "Advanced" is expanded on the walks after this wait (the danger and site checks included).
    if (-not (Wait-Idle)) { $script:code = 'user_busy'; return }
    if (-not (Test-Work (Get-Shown $w $true))) { Set-NoWindow '${UIA_DETAIL.titleWindowNotWork}'; continue }
    if ($script:tabCount -ne 2) { Set-NoWindow '${UIA_DETAIL.titleWindowExtraTabs}'; continue }
    # A fully covered window shows UI Automation its browser UI only (the marker check above works), no page (B1 Task 1):
    # the window proven the pass window, and only it, is raised before its page is walked (Raise: to the front, or above
    # the other windows when the foreground cannot move), and the window in front before gets the focus back at the end.
    if (-not (Test-ActTime)) { $script:code = 'time'; return }
    $script:acted = $true
    $hw = [IntPtr][long]$w.Current.NativeWindowHandle
    $up = [UiaPassForeground]::Raise($hw)
    if ($up -gt 0) { $script:raised = $true }
    if ($up -eq 2) { [void]$script:leftTopmost.Add([long]$hw) }
    $shown = Get-Shown $w
    if (-not $script:walkDone) { $script:code = 'time'; return }
    if (Test-Danger $shown) { $script:code = 'danger'; return }
    if (-not (Test-Site $shown)) { $script:code = 'not_this_site'; continue }
    $key = [string]$w.Current.NativeWindowHandle
    if (-not $expanded.ContainsKey($key)) {
      $adv = Find-Named $shown $CT::Button $AdvancedNames
      if ($null -eq $adv) { Set-Fail 'no_controls' '${UIA_DETAIL.noAdvanced}'; continue }
      if (-not (Test-ActTime)) { $script:code = 'time'; return }
      $script:acted = $true
      if (-not (Expand-Control $adv)) { Set-Fail 'no_controls' '${UIA_DETAIL.expandFailed}'; continue }
      $expanded[$key] = $true
      Wait-Ms 300
    }
    $link = $null
    for ($look = 0; $look -lt 3 -and $null -eq $link; $look++) {
      if (-not (Test-ActTime)) { $script:code = 'time'; return }
      if ($look -gt 0) { Wait-Ms 700 }
      # The proceed link is pressed on the walk after this wait (its danger check included).
      if (-not (Wait-Idle)) { $script:code = 'user_busy'; return }
      $now = Get-Shown $w $false $actEnd
      if (-not $script:walkDone) { $script:code = 'time'; return }
      if (Test-Danger $now) { $script:code = 'danger'; return }
      $link = Find-Named $now $CT::Hyperlink $ProceedNames
    }
    if ($null -eq $link) { Set-Fail 'no_link' '${UIA_DETAIL.noProceedLink}'; continue }
    if (-not (Test-ActTime)) { $script:code = 'time'; return }
    if (Invoke-Control $link) { $script:pressed = $true; return }
    Set-Fail 'no_link' '${UIA_DETAIL.proceedFailed}'
  }
}

try {
  for ($try = 0; $try -lt 2; $try++) {
    if (-not (Test-ActTime)) { $code = 'time'; break }
    if ($try -gt 0) { Wait-Ms 1000 }
    if ($kind -ceq 'https_first') { Pass-HttpsFirst } else { Pass-Certificate }
    # Done, refused, out of time, or (HTTPS-First) a window was acted in: no second round (the window is no longer
    # named after the marker once its read tab is selected).
    if ($pressed -or $script:proved -or $code -ceq 'danger' -or $code -ceq 'time' -or $code -ceq 'user_busy' -or ($kind -ceq 'https_first' -and $acted)) { break }
  }
} catch { if (-not $pressed) { $code = 'error' } }

# Each raised window that every HWND_NOTOPMOST left topmost gets one last try; if one is still topmost the result says so.
foreach ($t in $script:leftTopmost) {
  if (-not [UiaPassForeground]::Untop([IntPtr]$t)) { $script:topmost = $true }
}
# The focus goes back in the time kept for it, also after a failure or when the time ran out.
if ($acted) {
  Wait-Ms 150 $end
  $ok = [UiaPassForeground]::Restore($fg)
  if (-not $ok) { Wait-Ms 300 $end; $ok = [UiaPassForeground]::Restore($fg) }
  if ($ok) { $script:restore = 'done' } else { $script:restore = 'failed' }
}
if ($pressed) { Send-Result 'pressed' }
Send-Result $code
`;

/**
 * Gives the focus back to the window UIA_ENV.foreground names, after a pass that was killed before its own last step.
 * Output: one JSON line, `{restore: "done" | "failed"}`.
 */
export const UIA_RESTORE_SCRIPT = `$ErrorActionPreference = 'Stop'
$h = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.foreground}'), [ref]$h)
$r = 'failed'
try {
  Add-Type -TypeDefinition @'
${FOREGROUND_TYPE}
'@
  if ($h -ne 0 -and [UiaPassForeground]::Restore([IntPtr]$h)) { $r = 'done' }
} catch { }
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ restore = $r } -Compress))
`;

/** The window in front when the pass started, from the script's first line (`{"fg": <handle>}`). */
export function foregroundOf(stdout: string): number | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const v = JSON.parse(line.trim()) as { fg?: unknown };
      if (typeof v?.fg === "number" && Number.isSafeInteger(v.fg) && v.fg > 0) return v.fg;
    } catch { /* not the fg line */ }
  }
  return undefined;
}

/**
 * What powershell.exe runs: it reads UIA_SCRIPT (base64 of its UTF-8) from stdin and runs it. The script is too long for
 * a command line as -EncodedCommand (Windows limits a command line to 32767 characters).
 */
export const UIA_BOOTSTRAP = "$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())); Invoke-Expression $s";

/** A host name as the URL parser gives it (lowercase letters, digits, dots and dashes), or an IP address. */
const HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+\])$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
const TITLE_MAX = 500;

/**
 * Whether a tab title names `host` (lowercase): the host itself, or the host without a leading "www." as Chrome shows
 * it, when that rest is still a dotted name (for "www." alone any title would match).
 */
function titleNamesHost(title: string, host: string): boolean {
  const t = title.toLowerCase();
  if (t.includes(host)) return true;
  const rest = host.startsWith("www.") ? host.slice(4).replace(/\.$/, "") : "";
  return rest !== "" && rest.includes(".") && t.includes(rest);
}

/**
 * Passes the warning `o.kind` that the browser window whose active tab is titled `o.windowTitle` shows for `o.host`.
 * Never rejects: `{ok: false, why}` when it was not passed (another platform, Safe Browsing, no such window or button,
 * out of time). `deps` is for tests.
 */
/** The daemon's start warning when the tests' idle override is set (undefined when it is not). */
export function idleOverrideWarning(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[UIA_IDLE_OVERRIDE_ENV];
  if (v === undefined || v === "") return undefined;
  return `${UIA_IDLE_OVERRIDE_ENV}=${v.slice(0, 20)}: warning passes wait for ${idleNeedMs(env)} ms without the user's input instead of ${USER_IDLE_MS} ms (tests only)`;
}

/** The idle threshold for a pass: USER_IDLE_MS, or the tests' UIA_IDLE_OVERRIDE_ENV (a whole number of ms). */
export function idleNeedMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = env[UIA_IDLE_OVERRIDE_ENV];
  return v !== undefined && /^\d{1,6}$/.test(v) ? Number(v) : USER_IDLE_MS;
}

export async function passByUia(o: UiaPassOptions, deps: { run?: PowerShellRunner; platform?: NodeJS.Platform; now?: () => number; env?: NodeJS.ProcessEnv } = {}): Promise<UiaPassResult> {
  if ((deps.platform ?? process.platform) !== "win32") return { ok: false, why: UIA_WHY.platform };
  const title = o.windowTitle.trim();
  if (SAFE_BROWSING_TITLES.includes(title)) return { ok: false, why: UIA_WHY.danger };
  if (title === "" || title.length > TITLE_MAX || CONTROL.test(o.windowTitle)) return { ok: false, why: UIA_WHY.badTitle };
  if (!HOST.test(o.host)) return { ok: false, why: UIA_WHY.badHost };
  const host = o.host.toLowerCase();
  // HTTPS-First's warning keeps the address's title (the host, which Chrome shows without a leading "www."); a
  // certificate warning has Chrome's own title.
  if (o.kind === "certificate" ? !PRIVACY_ERROR_TITLES.includes(title) : !titleNamesHost(title, host)) return { ok: false, why: UIA_WHY.language };
  if (!o.marker.startsWith(WORK_WINDOW_TITLE) || CONTROL.test(o.marker)) return { ok: false, why: UIA_WHY.badMarker };
  if (!(o.timeoutMs >= UIA_MIN_MS)) return { ok: false, why: UIA_WHY.noTime };
  const ms = Math.min(Math.floor(o.timeoutMs), UIA_TIMEOUT_MS * 2);
  // An absolute end: PowerShell's start and the bootstrap count against the pass's time.
  const deadline = (deps.now ?? Date.now)() + ms;
  const env = {
    [UIA_ENV.kind]: o.kind, [UIA_ENV.title]: title, [UIA_ENV.host]: host, [UIA_ENV.marker]: o.marker, [UIA_ENV.deadline]: String(deadline),
    [UIA_ENV.idle]: String(idleNeedMs(deps.env)),
    ...(o.handle !== undefined && Number.isSafeInteger(o.handle) && o.handle > 0 ? { [UIA_ENV.handle]: String(o.handle) } : {}),
    ...(o.handle !== undefined && o.pid !== undefined && Number.isSafeInteger(o.pid) && o.pid > 0 ? { [UIA_ENV.pid]: String(o.pid) } : {}),
    ...(o.proveOnly === true && o.kind === "https_first" ? { [UIA_ENV.prove]: "1" } : {}),
  };
  const r = await (deps.run ?? runPowerShell)(UIA_BOOTSTRAP, { env, stdin: Buffer.from(UIA_SCRIPT, "utf8").toString("base64"), timeoutMs: ms + KILL_AFTER_MS });
  if (r.code === null) {
    // Killed at its time limit, maybe after it had brought a window to the front: the focus goes back in a short run of its own.
    const fg = foregroundOf(r.stdout);
    if (fg === undefined) return { ok: false, why: UIA_TIMED_OUT(ms) };
    const back = await (deps.run ?? runPowerShell)(UIA_RESTORE_SCRIPT, { env: { [UIA_ENV.foreground]: String(fg) }, timeoutMs: RESTORE_AFTER_KILL_MS });
    const done = back.code === 0 && /"restore"\s*:\s*"done"/.test(back.stdout);
    return { ok: false, why: UIA_TIMED_OUT(ms), restored: done };
  }
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  let out: { code?: unknown; restore?: unknown; handle?: unknown; pid?: unknown; detail?: unknown; pressed?: unknown; raised?: unknown; topmost?: unknown } | undefined;
  try { out = line ? JSON.parse(line) as typeof out : undefined; } catch { out = undefined; }
  if (!out || typeof out !== "object") return { ok: false, why: r.code === 0 ? UIA_WHY.error : `${UIA_WHY.error} (exit code ${r.code})` };
  const restore: UiaPassResult["restore"] = out.restore === "none" || out.restore === "done" || out.restore === "failed" ? out.restore : undefined;
  const more = {
    ...(restore !== undefined ? { restore } : {}), ...(restore === "done" || restore === "failed" ? { restored: restore === "done" } : {}),
    ...(typeof out.handle === "number" && Number.isSafeInteger(out.handle) && out.handle > 0 ? { handle: out.handle } : {}),
    ...(typeof out.pid === "number" && Number.isSafeInteger(out.pid) && out.pid > 0 ? { pid: out.pid } : {}),
    ...(out.raised === true ? { raised: true as const } : {}),
    ...(out.topmost === true ? { leftTopmost: true as const } : {}),
  };
  if (out.code === "pressed") return { ok: true, ...more };
  const detail = typeof out.detail === "string" && DETAILS.includes(out.detail) ? { detail: out.detail as UiaDetail } : {};
  return {
    ok: false, why: typeof out.code === "string" && Object.hasOwn(CODE_WHY, out.code) ? CODE_WHY[out.code]! : UIA_WHY.error, ...more, ...detail,
    ...(out.pressed === true ? { pressed: true as const } : {}),
  };
}
