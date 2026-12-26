// Chrome's own UI by Windows UI Automation (B3 Task 10): the saved-account list Chrome shows under a login field, and
// its save-password bubble. Neither is a page element, so the debugger cannot reach them; as in the certificate-warning
// pass (src/web/extension/uia-pass.ts, whose bootstrap, foreground code, idle wait and runner type this reuses), Windows
// PowerShell presses the control as a person would.
//
// Field facts: both are a Pane (ClassName Chrome_WidgetWin_1) inside
// the main window's tree under BrowserRootView, not top-level windows. Account entries are ListItems named
// "Password for <user>" / "<user>의 비밀번호" (Invoke fills that account); the bubble's buttons are Close, Never, Save,
// No thanks, all Invoke, and Save is not the last, so it is found by name. A minimized window shows no list.
//
// Gap 14: the permission-prompt helper is not built, and the save bubble is left alone unless a caller answers it.
// The script is constant and ASCII only: the account and the window's title reach it through the environment.
import { BRAND } from "../../brand.js";
import { runPowerShell } from "../../core/powershell.js";
import {
  FOREGROUND_TYPE, IDLE_WAIT_MS, KILL_AFTER_MS, PS_TEST_TITLED, RESTORE_AFTER_KILL_MS, RESTORE_RESERVE_MS, UIA_BOOTSTRAP, UIA_ENV,
  UIA_RESTORE_SCRIPT, UIA_TIMED_OUT, USER_IDLE_MS, foregroundOf, idleNeedMs, psList, type PowerShellRunner,
} from "../extension/uia-pass.js";

/** The names of Chrome's save-password bubble buttons, Korean and English (F1). The account list is matched by the account text. */
export const CHROME_UI_NAMES: { save: string[]; never: string[]; close: string[] } = {
  save: ["Save", "저장"],
  never: ["Never", "사용하지 않음"],
  close: ["Close", "닫기"],
};

/** The Chrome or Edge window that holds the session tab. */
export interface ChromeUiTarget {
  /** The browser process of the window. */
  pid: number;
  /** The window's handle, when it is known (else the window is found by its title among the process's windows). */
  handle?: number;
  /** The title of the window's active tab (the window's name starts with it). */
  windowTitle: string;
}

export interface ChromeUiResult { ok: boolean; why?: string; restored?: boolean }

export const UIA_CHROME_ENV = {
  action: `${BRAND.envPrefix}_UIA_ACTION`,
  account: `${BRAND.envPrefix}_UIA_ACCOUNT`,
} as const;

export const UIA_CHROME_WHY = {
  platform: "the OS helper is Windows only for now",
  badTarget: "the browser window to act on is not named properly (a process and a title are needed)",
  badAccount: "no account text was given",
  noTime: "not enough time was given to find Chrome's control",
  notChrome: "the window's process is not chrome.exe or msedge.exe, or it is not the process asked for",
  noWindow: "no browser window of that process shows this title",
  manyWindows: "more than one browser window of that process shows this title",
  ambiguous: "more than one saved account matches",
  noMatch: "Chrome's list has no saved account with exactly that name",
  ambiguousButton: "more than one matching button in the save-password bubble",
  noBubble: "Chrome showed no save-password bubble (a bubble without a Never button is not pressed)",
  noWidget: "Chrome showed no account list",
  noButton: "the save-password bubble has no such button",
  time: "Chrome's control did not show up in time",
  userBusy: "the user was using the computer, so nothing was pressed (it waits a few seconds for no input)",
  invokeFailed: "Chrome's control did not accept the press",
  error: "UI Automation failed",
} as const;

const TITLE_MAX = 500;
const CONTROL = /[\u0000-\u001f\u007f]/;
// PowerShell's start and the type compile come out of the time (the script keeps 1.3 s of it back), so a call gets at least this.
const MIN_MS = 5_000;
export const MIN_MS_FOR_TESTS = MIN_MS;
const MAX_MS = 30_000;
export const MAX_MS_FOR_TESTS = MAX_MS;
const IMAGE = /^[A-Za-z0-9._-]{1,64}$/;

const CODE_WHY: Record<string, string> = {
  no_window: UIA_CHROME_WHY.noWindow, many_windows: UIA_CHROME_WHY.manyWindows, ambiguous: UIA_CHROME_WHY.ambiguous, ambiguous_button: UIA_CHROME_WHY.ambiguousButton, no_bubble: UIA_CHROME_WHY.noBubble,
  no_match: UIA_CHROME_WHY.noMatch, no_widget: UIA_CHROME_WHY.noWidget, no_button: UIA_CHROME_WHY.noButton, time: UIA_CHROME_WHY.time,
  user_busy: UIA_CHROME_WHY.userBusy, invoke_failed: UIA_CHROME_WHY.invokeFailed, error: UIA_CHROME_WHY.error,
};

/**
 * The matching rules as PowerShell functions (names only, no UI), so a test can run them on fixture name lists.
 * - Get-ExactAccountNames: an entry is the account only when its whole name is "Password for <account>" or
 *   "<account>" + the Korean "'s password" (ordinal, ignoring case); no substring fallback, even for a single entry.
 * - Get-LoginNames: the entries that are saved logins at all (not "Manage passwords", a passkey or an address).
 * - Test-BubbleNames: a widget is the save-password bubble only when it also has a Never button (the save-card and
 *   save-address bubbles have a Save button too, and no Never).
 * ASCII only: the Korean text is written by character code.
 */
export const UIA_CHROME_MATCH_PS = `function Test-NameIn([string]$n, [string[]]$names) { foreach ($x in $names) { if ($n -ceq $x) { return $true } }; return $false }
function Get-ExactAccountNames([string[]]$names, [string]$account) {
  if ([string]::IsNullOrEmpty($account)) { return @() }
  $en = 'Password for ' + $account
  $ko = $account + (-join [char[]](0xc758, 0x20, 0xbe44, 0xbc00, 0xbc88, 0xd638))
  $out = New-Object System.Collections.ArrayList
  foreach ($n in $names) {
    if ([string]::Equals($n, $en, [StringComparison]::OrdinalIgnoreCase) -or [string]::Equals($n, $ko, [StringComparison]::OrdinalIgnoreCase)) {
      if (-not $out.Contains($n)) { [void]$out.Add($n) }
    }
  }
  ,@($out)
}
function Get-LoginNames([string[]]$names) {
  $en = 'Password for '
  $ko = -join [char[]](0xc758, 0x20, 0xbe44, 0xbc00, 0xbc88, 0xd638)
  $out = New-Object System.Collections.ArrayList
  foreach ($n in $names) {
    if (($n.Length -gt $en.Length -and $n.StartsWith($en, [StringComparison]::OrdinalIgnoreCase)) -or ($n.Length -gt $ko.Length -and $n.EndsWith($ko, [StringComparison]::Ordinal))) { [void]$out.Add($n) }
  }
  ,@($out)
}
function Test-BubbleNames([string[]]$buttonNames) {
  foreach ($n in $buttonNames) { if (Test-NameIn $n $script:NeverNames) { return $true } }
  return $false
}
`;

/**
 * The script. Input: the environment (UIA_ENV for the window, pid, idle and deadline; UIA_CHROME_ENV for the action).
 * Output: the window in front first (`{"fg": <handle>}`), then one JSON line `{code, restore, image?}`. `code`: invoked,
 * not_chrome, no_window, many_windows, ambiguous, ambiguous_button, no_match (with `shown`, the entries seen), no_widget, no_bubble, no_button, time, user_busy, invoke_failed, error.
 * `restore`: none (nothing was acted on), done or failed (the window in front before was given back, or not).
 * Actions: "account" (Invoke the one ListItem whose whole name is the account's entry name, "Password for <account>" or its Korean form, ordinal and case-insensitive; no substring match), "first" (the topmost saved login), "save"
 * and "dismiss" (Invoke the bubble's Save or Close button, found by name). Exactly one match is pressed, never the first of two.
 * ASCII only: the Korean names are written by character code.
 */
export const UIA_CHROME_SCRIPT = `$ErrorActionPreference = 'Stop'
$action = [Environment]::GetEnvironmentVariable('${UIA_CHROME_ENV.action}')
$account = [Environment]::GetEnvironmentVariable('${UIA_CHROME_ENV.account}')
$title = [Environment]::GetEnvironmentVariable('${UIA_ENV.title}')
$idleNeed = [long]${USER_IDLE_MS}
$idleIn = [long]-1
if ([long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.idle}'), [ref]$idleIn) -and $idleIn -ge 0) { $idleNeed = $idleIn }
$pidIn = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.pid}'), [ref]$pidIn)
$handleIn = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.handle}'), [ref]$handleIn)
$deadline = [long]0
[void][long]::TryParse([string][Environment]::GetEnvironmentVariable('${UIA_ENV.deadline}'), [ref]$deadline)
$end = [DateTimeOffset]::FromUnixTimeMilliseconds($deadline).UtcDateTime.AddMilliseconds(-300)
$actEnd = $end.AddMilliseconds(-${RESTORE_RESERVE_MS})
$SaveNames = ${psList(CHROME_UI_NAMES.save)}
$CloseNames = ${psList(CHROME_UI_NAMES.close)}
$NeverNames = ${psList(CHROME_UI_NAMES.never)}
$script:restore = 'none'
$script:image = ''
$script:shown = -1

${UIA_CHROME_MATCH_PS}
function Send-Result([string]$code) {
  $o = @{ code = $code; restore = $script:restore }
  if ($script:image -cne '') { $o.image = $script:image }
  if ($script:shown -ge 0) { $o.shown = $script:shown }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $o -Compress))
  exit 0
}

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  Add-Type -TypeDefinition @'
${FOREGROUND_TYPE}
'@
} catch { Send-Result 'error' }

function Wait-Ms([int]$n, $until = $actEnd) {
  $left = [int](($until - [DateTime]::UtcNow).TotalMilliseconds)
  $n = [Math]::Min($n, $left)
  if ($n -gt 0) { Start-Sleep -Milliseconds $n }
}
function Test-ActTime { return [DateTime]::UtcNow -lt $actEnd }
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

$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$Walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

${PS_TEST_TITLED}

$fg = [UiaPassForeground]::GetForegroundWindow()
# Said first, so a daemon that has to kill this process can still give the focus back (UIA_RESTORE_SCRIPT).
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ fg = [long]$fg } -Compress))
[Console]::Out.Flush()
$acted = $false
$code = 'error'

# Only Chrome and Edge, and only the process the daemon named.
function Test-Browser([long]$p) {
  if ($p -le 0) { return $false }
  $img = ''
  try { $img = [IO.Path]::GetFileName([string](Get-Process -Id $p -ErrorAction Stop).Path) } catch { $img = '' }
  if ($img -ieq 'chrome.exe' -or $img -ieq 'msedge.exe') { return $true }
  $script:image = $img
  return $false
}

# The browser window: by its handle, else the process's top-level window whose name starts with the title.
function Get-Target {
  if ($handleIn -ne 0) {
    $w = $AE::FromHandle([IntPtr]$handleIn)
    if ([long]$w.Current.ProcessId -ne $pidIn) { return 'not_chrome' }
    return $w
  }
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::ClassNameProperty, 'Chrome_WidgetWin_1')
  $hits = New-Object System.Collections.ArrayList
  foreach ($w in $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
    try {
      if ([long]$w.Current.ProcessId -ne $pidIn) { continue }
      if (Test-Titled ([string]$w.Current.Name) $title) { [void]$hits.Add($w) }
    } catch { continue }
  }
  if ($hits.Count -eq 0) { return 'no_window' }
  if ($hits.Count -gt 1) { return 'many_windows' }
  return $hits[0]
}

# The popup panes: children of BrowserRootView that are Chrome_WidgetWin_1 (F1, F3), walked in the raw view.
function Get-Widgets($w) {
  $out = New-Object System.Collections.ArrayList
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($w, 0))
  $seen = 0
  while ($stack.Count -gt 0 -and $seen -lt 4000) {
    $top = $stack.Pop()
    $e = $top[0]; $d = $top[1]
    $ch = $null
    try { $ch = $Walker.GetFirstChild($e) } catch { $ch = $null }
    while ($null -ne $ch) {
      $seen++
      try {
        $cls = [string]$ch.Current.ClassName
        if ($cls -ceq 'BrowserRootView') {
          $k = $null
          try { $k = $Walker.GetFirstChild($ch) } catch { $k = $null }
          while ($null -ne $k) {
            if ([string]$k.Current.ClassName -ceq 'Chrome_WidgetWin_1') { [void]$out.Add($k) }
            try { $k = $Walker.GetNextSibling($k) } catch { $k = $null }
          }
        } elseif ($d -lt 4) { $stack.Push(@($ch, ($d + 1))) }
      } catch { }
      try { $ch = $Walker.GetNextSibling($ch) } catch { $ch = $null }
    }
  }
  ,$out
}

# The controls of a type inside one widget, by distinct name (a nested twin of an entry has the same name).
function Get-Named($wd, $type) {
  $hits = @{}
  $stack = New-Object System.Collections.Stack
  $stack.Push($wd)
  $seen = 0
  while ($stack.Count -gt 0 -and $seen -lt 2000) {
    $e = $stack.Pop()
    $ch = $null
    try { $ch = $Walker.GetFirstChild($e) } catch { $ch = $null }
    while ($null -ne $ch) {
      $seen++
      try {
        $n = [string]$ch.Current.Name
        if ($ch.Current.ControlType -eq $type -and -not $hits.ContainsKey($n)) { $hits[$n] = $ch }
        $stack.Push($ch)
      } catch { }
      try { $ch = $Walker.GetNextSibling($ch) } catch { $ch = $null }
    }
  }
  $hits
}

function Invoke-Control($e) {
  $p = $null
  if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return $true }
  return $false
}

function Run-Action {
  if ($action -cne 'account' -and $action -cne 'first' -and $action -cne 'save' -and $action -cne 'dismiss') { $script:code = 'error'; return }
  $ppid = [long]$pidIn
  if (-not (Test-Browser $ppid)) { $script:code = 'not_chrome'; return }
  $w = Get-Target
  if ($w -is [string]) { $script:code = $w; return }
  if (-not (Test-Browser ([long]$w.Current.ProcessId))) { $script:code = 'not_chrome'; return }
  # A minimized window shows no list (F3): it is restored first.
  $wp = $null
  if ($w.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wp)) {
    if ($wp.Current.WindowVisualState -eq [System.Windows.Automation.WindowVisualState]::Minimized) {
      $script:acted = $true
      $wp.SetWindowVisualState([System.Windows.Automation.WindowVisualState]::Normal)
      Wait-Ms 300
    }
  }
  $seenWidget = $false
  $hit = $null
  while ($true) {
    $widgets = Get-Widgets $w
    $found = @{}
    $shown = 0
    $bubbles = 0
    foreach ($wd in $widgets) {
      $seenWidget = $true
      if ($action -ceq 'account' -or $action -ceq 'first') {
        $items = Get-Named $wd $CT::ListItem
        $shown += $items.Count
        if ($action -ceq 'first') {
          # Chrome lists the login used last first, the one it fills by itself: the topmost entry.
          $top = [double]::MaxValue
          foreach ($n in (Get-LoginNames ([string[]]@($items.Keys)))) {
            $y = [double]$items[$n].Current.BoundingRectangle.Top
            if ($y -lt $top) { $top = $y; $found.Clear(); $found[$n] = $items[$n] }
          }
          continue
        }
        foreach ($n in (Get-ExactAccountNames ([string[]]@($items.Keys)) $account)) { $found[$n] = $items[$n] }
      } else {
        $btns = Get-Named $wd $CT::Button
        # Only the save-password bubble: it also has a Never button (not the save-card or save-address bubbles).
        if (-not (Test-BubbleNames ([string[]]@($btns.Keys)))) { continue }
        $bubbles++
        $want = $SaveNames
        if ($action -ceq 'dismiss') { $want = $CloseNames }
        foreach ($n in $btns.Keys) { if (Test-NameIn $n $want) { $found[$n] = $btns[$n] } }
      }
    }
    if ($found.Count -gt 1) { if ($action -ceq 'account') { $script:code = 'ambiguous' } else { $script:code = 'ambiguous_button' }; return }
    if ($found.Count -eq 1) { foreach ($k in $found.Keys) { $hit = $found[$k] }; break }
    if (-not (Test-ActTime)) {
      if ($action -ceq 'account' -or $action -ceq 'first') {
        if ($seenWidget) { $script:shown = $shown; $script:code = 'no_match' } else { $script:code = 'no_widget' }
      } elseif ($bubbles -gt 0) { $script:code = 'no_button' } else { $script:code = 'no_bubble' }
      return
    }
    Wait-Ms 100
  }
  if (-not (Wait-Idle)) { $script:code = 'user_busy'; return }
  $script:acted = $true
  if (Invoke-Control $hit) { $script:code = 'invoked' } else { $script:code = 'invoke_failed' }
}

try { Run-Action } catch { if ($code -cne 'invoked') { $code = 'error' } }

# The focus goes back in the time kept for it, also after a failure.
if ($acted) {
  Wait-Ms 150 $end
  $ok = [UiaPassForeground]::Restore($fg)
  if (-not $ok) { Wait-Ms 300 $end; $ok = [UiaPassForeground]::Restore($fg) }
  if ($ok) { $script:restore = 'done' } else { $script:restore = 'failed' }
}
Send-Result $code
`;

interface Deps { run?: PowerShellRunner; platform?: NodeJS.Platform; now?: () => number; env?: NodeJS.ProcessEnv }

async function runChromeUi(action: "account" | "first" | "save" | "dismiss", t: ChromeUiTarget, account: string | undefined, o: { timeoutMs: number }, deps: Deps): Promise<ChromeUiResult> {
  if ((deps.platform ?? process.platform) !== "win32") return { ok: false, why: UIA_CHROME_WHY.platform };
  const title = typeof t?.windowTitle === "string" ? t.windowTitle : "";
  if (!Number.isSafeInteger(t?.pid) || t.pid <= 0 || title.trim() === "" || title.length > TITLE_MAX || CONTROL.test(title)
    || (t.handle !== undefined && (!Number.isSafeInteger(t.handle) || t.handle <= 0))) return { ok: false, why: UIA_CHROME_WHY.badTarget };
  if (action === "account" && (typeof account !== "string" || account === "" || CONTROL.test(account))) return { ok: false, why: UIA_CHROME_WHY.badAccount };
  if (!(o.timeoutMs >= MIN_MS)) return { ok: false, why: UIA_CHROME_WHY.noTime };
  const ms = Math.min(Math.floor(o.timeoutMs), MAX_MS);
  const deadline = (deps.now ?? Date.now)() + ms;
  const env: Record<string, string> = {
    [UIA_CHROME_ENV.action]: action, [UIA_ENV.title]: title.trim(), [UIA_ENV.pid]: String(t.pid), [UIA_ENV.deadline]: String(deadline),
    [UIA_ENV.idle]: String(idleNeedMs(deps.env)),
    ...(t.handle !== undefined ? { [UIA_ENV.handle]: String(t.handle) } : {}),
    ...(action === "account" ? { [UIA_CHROME_ENV.account]: account! } : {}),
  };
  const run = deps.run ?? runPowerShell;
  const r = await run(UIA_BOOTSTRAP, { env, stdin: Buffer.from(UIA_CHROME_SCRIPT, "utf8").toString("base64"), timeoutMs: ms + KILL_AFTER_MS });
  if (r.code === null) {
    // Killed at its time limit, maybe after it had moved a window: the focus goes back in a short run of its own.
    const fg = foregroundOf(r.stdout);
    if (fg === undefined) return { ok: false, why: UIA_TIMED_OUT(ms) };
    const back = await run(UIA_RESTORE_SCRIPT, { env: { [UIA_ENV.foreground]: String(fg) }, timeoutMs: RESTORE_AFTER_KILL_MS });
    return { ok: false, why: UIA_TIMED_OUT(ms), restored: back.code === 0 && /"restore"\s*:\s*"done"/.test(back.stdout) };
  }
  const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1);
  let out: { code?: unknown; restore?: unknown; image?: unknown; shown?: unknown } | undefined;
  try { out = line ? JSON.parse(line) as typeof out : undefined; } catch { out = undefined; }
  if (!out || typeof out !== "object") return { ok: false, why: r.code === 0 ? UIA_CHROME_WHY.error : `${UIA_CHROME_WHY.error} (exit code ${r.code})` };
  const restored = out.restore === "done" ? { restored: true } : out.restore === "failed" ? { restored: false } : {};
  if (out.code === "invoked") return { ok: true, ...restored };
  if (out.code === "not_chrome") {
    const image = typeof out.image === "string" && IMAGE.test(out.image) ? ` (it is ${out.image})` : "";
    return { ok: false, why: `${UIA_CHROME_WHY.notChrome}${image}`, ...restored };
  }
  if (out.code === "no_match") {
    const n = typeof out.shown === "number" && Number.isSafeInteger(out.shown) && out.shown >= 0 ? ` (${out.shown} entries were shown)` : "";
    return { ok: false, why: `${UIA_CHROME_WHY.noMatch}${n}`, ...restored };
  }
  return { ok: false, why: typeof out.code === "string" && Object.hasOwn(CODE_WHY, out.code) ? CODE_WHY[out.code]! : UIA_CHROME_WHY.error, ...restored };
}

/** Reads the window in front now: one JSON line `{fg}`. */
export const UIA_FOREGROUND_SCRIPT = `$ErrorActionPreference = 'Stop'
$fg = 0
try {
  Add-Type -TypeDefinition @'
${FOREGROUND_TYPE}
'@
  $fg = [long][UiaPassForeground]::GetForegroundWindow()
} catch { }
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ fg = $fg } -Compress))
`;

const FOREGROUND_MS = 8_000;

/** The window that is in front now (a handle), or undefined when it cannot be read (not Windows, no window). Never rejects. */
export async function currentForeground(deps: Deps = {}): Promise<number | undefined> {
  if ((deps.platform ?? process.platform) !== "win32") return undefined;
  try {
    const r = await (deps.run ?? runPowerShell)(UIA_FOREGROUND_SCRIPT, { env: {}, timeoutMs: FOREGROUND_MS });
    return r.code === 0 ? foregroundOf(r.stdout) : undefined;
  } catch { return undefined; }
}

/** Gives the focus back to the window `handle` (read by currentForeground before the browser was brought forward). Never rejects. */
export async function restoreForeground(handle: number, deps: Deps = {}): Promise<boolean> {
  if ((deps.platform ?? process.platform) !== "win32" || !Number.isSafeInteger(handle) || handle <= 0) return false;
  try {
    const r = await (deps.run ?? runPowerShell)(UIA_RESTORE_SCRIPT, { env: { [UIA_ENV.foreground]: String(handle) }, timeoutMs: RESTORE_AFTER_KILL_MS });
    return r.code === 0 && /"restore"\s*:\s*"done"/.test(r.stdout);
  } catch { return false; }
}

/** Invokes the one entry of Chrome's saved-account list whose whole name is `account`'s entry name (exact, not a substring): that account's login is filled. Never rejects. */
export function pickAccount(t: ChromeUiTarget, account: string, o: { timeoutMs: number }, deps: Deps = {}): Promise<ChromeUiResult> {
  return runChromeUi("account", t, account, o, deps);
}

/** Invokes the topmost saved login of Chrome's list (the one used last): for a page Chrome did not fill by itself. Never rejects. */
export function pickFirstLogin(t: ChromeUiTarget, o: { timeoutMs: number }, deps: Deps = {}): Promise<ChromeUiResult> {
  return runChromeUi("first", t, undefined, o, deps);
}

/** Answers Chrome's save-password bubble: "save" presses Save, "dismiss" presses Close (never Never, which stores a rule). Never rejects. */
export function answerSaveBubble(t: ChromeUiTarget, choice: "save" | "dismiss", o: { timeoutMs: number }, deps: Deps = {}): Promise<ChromeUiResult> {
  return runChromeUi(choice, t, undefined, o, deps);
}
