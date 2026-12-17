// The daemon's pass of a browser warning with Windows UI Automation (W6 Task 20, branches H-B and C-B): a constant
// PowerShell script, the page's title and host given only through the environment, Safe Browsing never passed.
import { describe, expect, it } from "vitest";
import type { PowerShellResult } from "../../../src/core/powershell.js";
import { readFileSync } from "node:fs";
import { BRAND } from "../../../src/brand.js";
import { idleNeedMs, idleOverrideWarning, IDLE_WAIT_MS, UIA_IDLE_OVERRIDE_ENV, USER_IDLE_MS } from "../../../src/web/extension/uia-pass.js";
import { passByUia, RESTORE_AFTER_KILL_MS, RESTORE_RESERVE_MS, UIA_BOOTSTRAP, UIA_DETAIL, VERIFY_MAX_MS, VERIFY_MIN_MS, UIA_ENV, UIA_MIN_MS, UIA_RESTORE_SCRIPT, UIA_SCRIPT, UIA_TIMED_OUT, UIA_WHY } from "../../../src/web/extension/uia-pass.js";
import { NO_DIALOG, WORK_WINDOW_TITLE, workWindowTitle } from "../../../src/web/extension/wire.js";
import { PS_TEST_TITLED } from "../../../src/web/extension/uia-pass.js";
import { runPowerShell } from "../../../src/core/powershell.js";

interface Call { script: string; stdin: string; env: Record<string, string>; timeoutMs: number | undefined }

/** A fake PowerShell runner that records its calls and answers `out` (a script result line, or a whole result). */
function fakeRun(out: string | PowerShellResult = '{"code":"pressed","restore":"done"}') {
  const calls: Call[] = [];
  const run = async (script: string, o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}): Promise<PowerShellResult> => {
    calls.push({ script, stdin: o.stdin ?? "", env: o.env ?? {}, timeoutMs: o.timeoutMs });
    return typeof out === "string" ? { code: 0, stdout: `${out}\r\n`, stderr: "" } : out;
  };
  return { run, calls };
}

const HOST = "plain.example.com";
const NONCE = "0123456789abcdef01234567";
const MARKER = workWindowTitle(NONCE);
const HTTPS_FIRST = { kind: "https_first" as const, windowTitle: HOST, host: HOST, timeoutMs: 10_000, marker: MARKER };
const CERT = { kind: "certificate" as const, windowTitle: "Privacy error", host: "shop.example.org", timeoutMs: 10_000, marker: MARKER };

describe("passByUia", () => {
  it("runs one constant script: ASCII only, and no address, host or title of the page in it", async () => {
    const f = fakeRun();
    await passByUia(HTTPS_FIRST, { run: f.run, platform: "win32" });
    await passByUia({ ...CERT, windowTitle: "개인 정보 보호 오류" }, { run: f.run, platform: "win32" });
    expect(f.calls).toHaveLength(2);
    for (const c of f.calls) {
      // The command line is the constant bootstrap; the script comes on stdin (base64), the same every time.
      expect(c.script).toBe(UIA_BOOTSTRAP);
      expect(Buffer.from(c.stdin, "base64").toString("utf8")).toBe(UIA_SCRIPT);
      for (const s of [HOST, "shop.example.org", "개인", WORK_WINDOW_TITLE, NONCE]) expect(c.script).not.toContain(s);
      expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(c.script)).toBe(true);
      for (const s of [HOST, "shop.example.org", "example", "http:", "https:", "개인", WORK_WINDOW_TITLE, "work window", NONCE]) expect(UIA_SCRIPT).not.toContain(s);
      expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(UIA_SCRIPT)).toBe(true);
    }
  });

  it("gives the kind, the window title, the host and its time to the script through the environment", async () => {
    const f = fakeRun();
    await passByUia({ ...CERT, windowTitle: "개인 정보 보호 오류", timeoutMs: 7_000 }, { run: f.run, platform: "win32", now: () => 1_700_000_000_000, env: {} });
    // The marker with the pass's nonce, the absolute end (epoch ms) and the idle threshold go through the environment only.
    expect(f.calls[0]!.env).toEqual({
      [UIA_ENV.kind]: "certificate", [UIA_ENV.title]: "개인 정보 보호 오류", [UIA_ENV.host]: "shop.example.org", [UIA_ENV.marker]: MARKER, [UIA_ENV.deadline]: String(1_700_000_007_000),
      [UIA_ENV.idle]: String(USER_IDLE_MS),
    });
    // The second ask of a pass gives the window the first one proved.
    await passByUia({ ...HTTPS_FIRST, handle: 4242 }, { run: f.run, platform: "win32" });
    expect(f.calls[1]!.env[UIA_ENV.handle]).toBe("4242");
    expect(f.calls[1]!.env[UIA_ENV.prove]).toBeUndefined();
    // HTTPS-First's first ask only proves the window (never for a certificate warning).
    await passByUia({ ...HTTPS_FIRST, proveOnly: true }, { run: f.run, platform: "win32" });
    expect(f.calls[2]!.env[UIA_ENV.prove]).toBe("1");
    await passByUia({ ...CERT, proveOnly: true }, { run: f.run, platform: "win32" });
    expect(f.calls[3]!.env[UIA_ENV.prove]).toBeUndefined();
    // The process is killed a little after the script's own end.
    expect(f.calls[0]!.timeoutMs).toBeGreaterThanOrEqual(7_000);
    expect(f.calls[0]!.timeoutMs).toBeLessThanOrEqual(8_000);
  });

  it("a press that the script reports is ok, with whether the foreground window was given back", async () => {
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"pressed","restore":"done","handle":77}').run, platform: "win32" })).toEqual({ ok: true, restored: true, restore: "done", handle: 77 });
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"pressed","restore":"failed"}').run, platform: "win32" })).toEqual({ ok: true, restored: false, restore: "failed" });
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"no_dialog","restore":"done","handle":77}').run, platform: "win32" })).toEqual({ ok: false, why: NO_DIALOG, restored: true, restore: "done", handle: 77 });
  });

  for (const title of ["보안 오류", "Security error", " Security error "]) {
    it(`refuses the Safe Browsing title ${JSON.stringify(title)} without running anything`, async () => {
      for (const kind of ["https_first", "certificate"] as const) {
        const f = fakeRun();
        expect(await passByUia({ kind, windowTitle: title, host: HOST, timeoutMs: 10_000, marker: MARKER }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.danger });
        expect(f.calls).toHaveLength(0);
      }
    });
  }

  it("refuses when the script saw Safe Browsing's buttons (Details, Dangerous) in the window", async () => {
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"danger"}').run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.danger });
  });

  it("refuses a certificate warning whose title is not Chrome's Korean or English one, and an HTTPS-First title without the host", async () => {
    const f = fakeRun();
    expect(await passByUia({ ...CERT, windowTitle: "プライバシー エラー" }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(await passByUia({ ...HTTPS_FIRST, windowTitle: "Some page" }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(f.calls).toHaveLength(0);
  });

  it("accepts an HTTPS-First title that leaves out the host's leading www. (Chrome's default tab title does)", async () => {
    const f = fakeRun();
    const r = await passByUia({ ...HTTPS_FIRST, host: `www.${HOST}`, windowTitle: HOST }, { run: f.run, platform: "win32" });
    expect(r).toMatchObject({ ok: true });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.env[UIA_ENV.host]).toBe(`www.${HOST}`);
    // Only a leading www. is left out: another host's title still does not count.
    expect(await passByUia({ ...HTTPS_FIRST, host: `www.${HOST}`, windowTitle: "other.example.com" }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(await passByUia({ ...HTTPS_FIRST, host: `web.${HOST}`, windowTitle: HOST }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(f.calls).toHaveLength(1);
    // "www." alone, or "www." before a name without a dot, is not relaxed: any title, or a bare word, would match.
    expect(await passByUia({ ...HTTPS_FIRST, host: "www.", windowTitle: "Some page" }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(await passByUia({ ...HTTPS_FIRST, host: "www.intranet", windowTitle: "intranet" }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.language });
    expect(f.calls).toHaveLength(1);
  });

  it("refuses a host that is not a host name, and a title with control characters", async () => {
    const f = fakeRun();
    for (const host of ["", "a b.example.com", "x.example.com/path", "x.example.com\n"]) {
      expect(await passByUia({ ...CERT, host }, { run: f.run, platform: "win32" })).toMatchObject({ ok: false });
    }
    expect(await passByUia({ ...HTTPS_FIRST, windowTitle: `${HOST}\u0000` }, { run: f.run, platform: "win32" })).toMatchObject({ ok: false });
    expect(f.calls).toHaveLength(0);
  });

  it("answers ok:false with \"only on Windows\" on other platforms", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const f = fakeRun();
      expect(await passByUia(HTTPS_FIRST, { run: f.run, platform })).toEqual({ ok: false, why: "only on Windows" });
      expect(f.calls).toHaveLength(0);
    }
  });

  it("refuses without a work-window marker", async () => {
    const f = fakeRun();
    for (const marker of ["", "Some window", `${MARKER}\n`]) expect(await passByUia({ ...HTTPS_FIRST, marker }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.badMarker });
    expect(f.calls).toHaveLength(0);
  });

  it("does not start with less time than it needs", async () => {
    const f = fakeRun();
    expect(await passByUia({ ...HTTPS_FIRST, timeoutMs: UIA_MIN_MS - 1 }, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.noTime });
    expect(f.calls).toHaveLength(0);
  });

  it("a run that timed out (killed: no exit code) is ok:false with the time as its cause", async () => {
    const r = await passByUia({ ...HTTPS_FIRST, timeoutMs: 6_000 }, { run: fakeRun({ code: null, stdout: "", stderr: "" }).run, platform: "win32" });
    expect(r).toEqual({ ok: false, why: UIA_TIMED_OUT(6_000) });
    expect(UIA_TIMED_OUT(6_000)).toBe("UI Automation did not finish within 6 s");
  });

  it("a killed run that had said its foreground window gives the focus back in a short run of its own", async () => {
    const calls: Call[] = [];
    const answers: PowerShellResult[] = [
      { code: null, stdout: '{"fg":31337}\r\n', stderr: "" },
      { code: 0, stdout: '{"restore":"done"}\r\n', stderr: "" },
    ];
    const run = async (script: string, o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}): Promise<PowerShellResult> => {
      calls.push({ script, stdin: o.stdin ?? "", env: o.env ?? {}, timeoutMs: o.timeoutMs });
      return answers.shift()!;
    };
    expect(await passByUia({ ...HTTPS_FIRST, timeoutMs: 6_000 }, { run, platform: "win32" })).toEqual({ ok: false, why: UIA_TIMED_OUT(6_000), restored: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ script: UIA_RESTORE_SCRIPT, stdin: "", env: { [UIA_ENV.foreground]: "31337" }, timeoutMs: RESTORE_AFTER_KILL_MS });
    // A restore that failed or was killed too says so; a killed run that never said its window runs nothing more.
    const failed: PowerShellResult[] = [{ code: null, stdout: '{"fg":5}\n', stderr: "" }, { code: null, stdout: "", stderr: "" }];
    expect(await passByUia(HTTPS_FIRST, { run: async () => failed.shift()!, platform: "win32" })).toEqual({ ok: false, why: UIA_TIMED_OUT(10_000), restored: false });
    const none = fakeRun({ code: null, stdout: "", stderr: "" });
    await passByUia(HTTPS_FIRST, { run: none.run, platform: "win32" });
    expect(none.calls).toHaveLength(1);
  });

  it("the script says its foreground window before acting, and every walk loop stops at its end", () => {
    const fgLine = UIA_SCRIPT.indexOf("ConvertTo-Json -InputObject @{ fg = [long]$fg }");
    expect(fgLine).toBeGreaterThan(UIA_SCRIPT.indexOf("$fg = [UiaPassForeground]::GetForegroundWindow()"));
    expect(fgLine).toBeLessThan(UIA_SCRIPT.indexOf("function Press-Continue"));
    expect(UIA_SCRIPT).toContain("while ($null -ne $ch -and [DateTime]::UtcNow -lt $until) {");
    expect(UIA_RESTORE_SCRIPT).toContain(UIA_ENV.foreground);
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(UIA_RESTORE_SCRIPT)).toBe(true);
  });

  it.runIf(process.platform === "win32")("the restore script runs in PowerShell and fails cleanly without a window", async () => {
    const r = await runPowerShell(UIA_RESTORE_SCRIPT, { env: { [UIA_ENV.foreground]: "0" }, timeoutMs: 30_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('{"restore":"failed"}');
  }, 40_000);

  it("the command line stays far below Windows' 32767-character limit (the script itself goes on stdin)", () => {
    expect(Buffer.from(UIA_BOOTSTRAP, "utf16le").toString("base64").length).toBeLessThan(1_000);
    // The script would not fit as -EncodedCommand: that is why it is not passed that way.
    expect(Buffer.from(UIA_SCRIPT, "utf16le").toString("base64").length).toBeGreaterThan(10_000);
  });

  it("the work window's marker is its first tab's title, the one the extension's work page has", () => {
    expect(WORK_WINDOW_TITLE).toBe(`${BRAND.product} work window`);
    const page = readFileSync(new URL("../../../extension/src/work.html", import.meta.url), "utf8").replaceAll("__PRODUCT__", BRAND.product);
    expect(/<title>([^<]*)<\/title>/.exec(page)?.[1]).toBe(WORK_WINDOW_TITLE);
  });

  it("the script presses only in the work window, keeps time to give the focus back, and never sleeps past its end", () => {
    const body = UIA_SCRIPT;
    // A window is used only once its marker tab is found in its browser UI (no document), for both warnings.
    expect(body).toContain(`if (-not (Test-Work $ui)) { Set-NoWindow '${UIA_DETAIL.markerNotFirst}'; continue }`);
    expect(body).toContain(`if (-not (Test-Work (Get-Shown $w $true))) { Set-NoWindow '${UIA_DETAIL.titleWindowNotWork}'; continue }`);
    // The marker is the FIRST tab of the tab strip: its parent is the Tab control and no tab comes before it.
    expect(body).toMatch(/function Test-Work[\s\S]*?GetParent\(\$e\)[\s\S]*?ControlType -ne \$CT::Tab[\s\S]*?GetPreviousSibling/);
    // UI-only walks never enter a document; Continue is looked for in them only.
    expect(body).toContain("if (-not ($uiOnly -and $doc))");
    expect(body).toContain("$ui = Get-Shown $win $true $actEnd\n    $b = Find-Named $ui $CT::Button $ContinueNames");
    // More than one Continue in the window (another tab's dialog kept in its UI): none is pressed.
    expect(body).toMatch(/if \(\(Get-NamedCount \$ui \$CT::Button \$ContinueNames\) -gt 1\) \{ Set-Fail 'no_controls' 'continue_ambiguous'; continue \}[\s\S]*?Invoke-Control \$b/);
    // No toolbar Reload press any more (the extension loads its own tab again).
    expect(body).not.toMatch(/Reload|ReloadNames/);
    // Every wait goes through the clamped Wait-Ms: one Start-Sleep in the whole script, inside it.
    expect(body.match(/Start-Sleep/g)).toHaveLength(1);
    expect(body).toMatch(/function Wait-Ms[\s\S]*?Math\]::Min\(\$n, \$left\)[\s\S]*?Start-Sleep -Milliseconds \$n/);
    // Each press or expand is preceded (in its branch) by the action-time check, which ends RESTORE_RESERVE_MS before the end.
    expect(body).toContain(`$actEnd = $end.AddMilliseconds(-${RESTORE_RESERVE_MS})`);
    const lines = body.split("\n");
    const presses = lines.map((l, i) => [l, i] as const).filter(([l]) => /(Invoke|Expand|Select)-(Control|Tab) \$(b|adv|link|tab|r)\b/.test(l));
    expect(presses.length).toBe(4);
    // Each look loop checks the action time first; walks after an action end at $actEnd.
    expect(body.match(/for \(\$look = 0;[^\n]*\n\s*if \(-not \(Test-ActTime\)\)/g)).toHaveLength(2);
    // Once anything was acted on, every walk ends at $actEnd: Get-Shown's default end is Get-WalkEnd, and no walk is
    // given $end explicitly (the certificate's second round, the next window after a failed tab select included).
    expect(body).toContain("function Get-Shown($w, [bool]$uiOnly = $false, $until = $null) {\n  if ($null -eq $until) { $until = Get-WalkEnd }");
    expect(body).toContain("function Get-WalkEnd { if ($script:acted) { return $actEnd } else { return $end } }");
    for (const call of body.match(/Get-Shown [^\n]*/g) ?? []) expect(call).not.toMatch(/\$end\b/);
    // A walk cut by its time never counts: no press on it, and a press is checked only by a whole walk, for at least VERIFY_MIN_MS.
    expect(body.match(/if \(-not \$script:walkDone\) \{ \$script:code = 'time'; return \}/g)).toHaveLength(3);
    expect(body).toContain("if ($script:walkDone -and $null -eq (Find-Named $after $CT::Button $ContinueNames)) { $script:pressed = $true; return }");
    // The check runs until VERIFY_MAX_MS (cut to the action time), but always VERIFY_MIN_MS at least.
    expect(body).toContain(`$verifyEnd = [DateTime]::UtcNow.AddMilliseconds(${VERIFY_MAX_MS})\n    if ($verifyEnd -gt $actEnd) { $verifyEnd = $actEnd }`);
    expect(body).toContain(`$verifyMin = [DateTime]::UtcNow.AddMilliseconds(${VERIFY_MIN_MS})\n    if ($verifyEnd -lt $verifyMin) { $verifyEnd = $verifyMin }`);
    expect(body).toMatch(/\$script:pressedOnce = \$true\n\s*while \(\$true\) \{\n\s*Wait-Ms 150 \$verifyEnd[\s\S]*?if \(\[DateTime\]::UtcNow -ge \$verifyEnd\) \{ break \}/);
    expect(VERIFY_MIN_MS).toBeLessThan(RESTORE_RESERVE_MS);
    // The second ask's handle is checked to still be a browser window.
    expect(body).toContain("[string]$win.Current.ClassName -cne 'Chrome_WidgetWin_1'");
    // The end is absolute (the daemon's epoch ms), so PowerShell's start counts against it.
    expect(body).toContain("[DateTimeOffset]::FromUnixTimeMilliseconds($deadline)");
    for (const [l, i] of presses) expect(lines.slice(Math.max(0, i - 16), i + 1).some((x) => x.includes("Test-ActTime")), l).toBe(true);
    // ...and each acts only on what a walk AFTER the wait for the user to be idle found (Wait-Idle before the walks).
    expect(body).toMatch(/if \(\$look -gt 0\) \{ Wait-Ms 400 \}\n[^\n]*\n\s*if \(-not \(Wait-Idle\)\) \{ \$script:code = 'user_busy'; return \}\n\s*\$win = \$null[\s\S]*?\$all = Get-Shown \$win[\s\S]*?Test-Danger \$all[\s\S]*?Get-NamedCount \$ui[\s\S]*?Invoke-Control \$b/);
    expect(body).toMatch(/foreach \(\$w in \$wins\) \{\n[^\n]*\n\s*if \(-not \$proveOnly -and -not \(Wait-Idle\)\) \{ \$script:code = 'user_busy'; return \}\n\s*\$ui = Get-Shown \$w \$true[\s\S]*?Select-Tab \$tab/);
    expect(body).toMatch(/foreach \(\$w in \$wins\) \{\n[^\n]*\n\s*if \(-not \(Wait-Idle\)\) \{ \$script:code = 'user_busy'; return \}\n\s*if \(-not \(Test-Work \(Get-Shown \$w \$true\)\)\)[\s\S]*?Test-Danger \$shown[\s\S]*?Test-Site \$shown[\s\S]*?Expand-Control \$adv/);
    expect(body).toMatch(/if \(\$look -gt 0\) \{ Wait-Ms 700 \}\n[^\n]*\n\s*if \(-not \(Wait-Idle\)\) \{ \$script:code = 'user_busy'; return \}\n\s*\$now = Get-Shown \$w[\s\S]*?Test-Danger \$now[\s\S]*?Invoke-Control \$link/);
    expect(body.match(/Wait-Idle\)\) \{ \$script:code = 'user_busy'; return \}/g)).toHaveLength(4);
    // A missing or garbled threshold is the default, never "no wait".
    expect(body).toContain(`$idleNeed = [long]${USER_IDLE_MS}\n$idleIn = [long]-1\nif ([long]::TryParse(`);
    // The focus goes back after the loop, also after a failure, with waits cut to the script's end.
    expect(body).toMatch(/if \(\$acted\) \{\s*Wait-Ms 150 \$end/);
    // HTTPS-First proves the window by its marker (named after it) before selecting the read's tab in it.
    expect(body).toMatch(/Get-Windows \$marker[\s\S]*?Test-Work \$ui[\s\S]*?Select-Tab \$tab/);
    // The site check is exact (no substring search).
    expect(body).not.toContain("IndexOf($siteHost");
    // The marker tab is its exact name, or that name and the state Chrome appends after " - ".
    expect(body).toMatch(/function Test-Work[\s\S]*?Test-Titled \(\[string\]\$c\.Name\) \$marker/);
    // Right before Continue is pressed, the read's tab is still the active one and the button still on screen.
    expect(body).toMatch(/if \(-not \(Test-Pressable \$win \$b\)\) \{ Set-Fail 'no_controls' 'other_tab_at_press'; continue \}\n\s*\$script:acted = \$true[\s\S]*?Invoke-Control \$b/);
    expect(body).toMatch(/function Test-Pressable\(\$win, \$b\) \{\n\s*try \{ return \(Test-Titled \(\[string\]\$win\.Current\.Name\) \$title\) -and -not \$b\.Current\.IsOffscreen \}/);
    // Expanded state is kept per window.
    expect(body).toContain("$expanded[$key] = $true");
  });

  it("each code the script reports has its cause", async () => {
    const cases: [string, string][] = [
      ['{"code":"no_window"}', UIA_WHY.noWindow],
      ['{"code":"no_controls"}', UIA_WHY.noControls],
      ['{"code":"no_link"}', UIA_WHY.noLink],
      ['{"code":"not_this_site"}', UIA_WHY.notThisSite],
      ['{"code":"time"}', UIA_WHY.time],
      ['{"code":"error"}', UIA_WHY.error],
      ['{"code":"no_dialog"}', NO_DIALOG],
      ['{"code":"something new"}', UIA_WHY.error],
      ["not json", UIA_WHY.error],
    ];
    for (const [out, why] of cases) expect(await passByUia(HTTPS_FIRST, { run: fakeRun(out).run, platform: "win32" })).toEqual({ ok: false, why });
  });

  it("the UI Automation step a no_window, no_controls or no_link came from is carried as detail (known steps only)", async () => {
    for (const d of Object.values(UIA_DETAIL)) {
      const r = await passByUia(HTTPS_FIRST, { run: fakeRun(JSON.stringify({ code: "no_controls", restore: "done", detail: d })).run, platform: "win32" });
      expect(r).toEqual({ ok: false, why: UIA_WHY.noControls, restore: "done", restored: true, detail: d });
    }
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"no_window","detail":"something new"}').run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.noWindow });
    // A press whose effect the script did not see.
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"no_controls","detail":"continue_stayed","pressed":true}').run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.noControls, detail: "continue_stayed", pressed: true });
    expect(UIA_SCRIPT).toContain("if ($script:pressedOnce -and $code -cne 'pressed') { $o.pressed = $true }");
    expect(UIA_SCRIPT).toMatch(/if \(Invoke-Control \$b\) \{\n\s*\$script:pressedOnce = \$true/);
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"pressed","restore":"done","detail":"tab_not_found"}').run, platform: "win32" })).toEqual({ ok: true, restore: "done", restored: true });
  });

  it("an ask that only proves the window returns no_dialog with the window right after Test-Work: nothing is selected or pressed", () => {
    expect(UIA_SCRIPT).toContain(`$proveOnly = [Environment]::GetEnvironmentVariable('${UIA_ENV.prove}') -ceq '1'`);
    expect(UIA_SCRIPT).toMatch(/if \(-not \(Test-Work \$ui\)\) \{[^\n]*\}\n\s*if \(\$script:tabCount -ne 2\) \{ Set-NoWindow 'extra_tabs'; continue \}\n\s*if \(\$proveOnly\) \{ \$script:handle = \[long\]\$w\.Current\.NativeWindowHandle; \$script:proved = \$true; \$script:code = 'no_dialog'; return \}\n\s*\$tab = Find-Tab \$ui/);
    // No second round after a proof.
    expect(UIA_SCRIPT).toContain("if ($pressed -or $script:proved -or");
  });

  it("a pass window has exactly two tabs (its marker and the read's): another window is never proven, for both warnings", () => {
    expect(UIA_SCRIPT).toContain("$script:tabCount = 0\n  foreach ($e in $ui) { try { if ($e.Current.ControlType -eq $CT::TabItem) { $script:tabCount++ } } catch { } }");
    expect(UIA_SCRIPT).toContain(`if ($script:tabCount -ne 2) { Set-NoWindow '${UIA_DETAIL.titleWindowExtraTabs}'; continue }`);
  });

  it("one press per ask: after an Invoke of Continue the ask ends, seen to work or not", () => {
    expect(UIA_SCRIPT).toMatch(/Set-Fail 'no_controls' 'continue_stayed'\n\s*return\n/);
  });

  it("the press uses the proven window only while it belongs to the process it belonged to (GetWindowThreadProcessId)", async () => {
    // Fails closed: a press with a handle but no process (pid 0) is refused too.
    expect(UIA_SCRIPT).toContain(`if ($pidIn -le 0 -or [UiaPassForeground]::ProcessOf($handle) -ne $pidIn) { Set-Fail 'no_window' '${UIA_DETAIL.pidChanged}'; return }`);
    expect(UIA_SCRIPT).toContain('EntryPoint = "GetWindowThreadProcessId"');
    // The proof says its window's process; the press passes it back.
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"no_dialog","restore":"none","handle":77,"pid":4321}').run, platform: "win32" })).toEqual({ ok: false, why: NO_DIALOG, restore: "none", handle: 77, pid: 4321 });
    const f = fakeRun();
    await passByUia({ ...HTTPS_FIRST, handle: 77, pid: 4321 }, { run: f.run, platform: "win32" });
    expect(f.calls[0]!.env[UIA_ENV.pid]).toBe("4321");
  });

  it("every no_window, no_controls and no_link the script reports names its step, each step once", () => {
    // Codes are set only through Set-Fail (with its step) or Set-NoWindow; no bare assignment of these three is left.
    expect(UIA_SCRIPT).not.toMatch(/\$script:code = '(no_window|no_controls|no_link)'/);
    const steps = [...UIA_SCRIPT.matchAll(/Set-(?:Fail '(?:no_window|no_controls|no_link)'|NoWindow) '([a-z_]+)'/g)].map((m) => m[1]);
    const tabMiss = [...UIA_SCRIPT.matchAll(/\$script:tabMiss = '([a-z_]+)'/g)].map((m) => m[1]);
    expect([...steps, ...tabMiss].sort()).toEqual(Object.values(UIA_DETAIL).sort());
    // The detail goes out only with these three codes.
    expect(UIA_SCRIPT).toMatch(/if \(\$script:detail -cne '' -and @\('no_window', 'no_controls', 'no_link'\) -ccontains \$code\) \{ \$o\.detail = \$script:detail \}/);
  });

  it("the user is idle before an action: GetLastInputInfo in the foreground type, USER_IDLE_MS, waited for IDLE_WAIT_MS at most; user_busy otherwise", async () => {
    expect(USER_IDLE_MS).toBe(3_000);
    expect(IDLE_WAIT_MS).toBe(5_000);
    expect(UIA_SCRIPT).toContain("public static extern bool GetLastInputInfo(ref LastInput li);");
    expect(UIA_SCRIPT).toMatch(/function Wait-Idle \{[\s\S]*?AddMilliseconds\(5000\)[\s\S]*?if \(\$until -gt \$actEnd\) \{ \$until = \$actEnd \}[\s\S]*?IdleMs\(\) -ge \$idleNeed/);
    // The proof walks only: it never waits for idle (no Wait-Idle before the $proveOnly return).
    const proof = UIA_SCRIPT.indexOf("if ($proveOnly)");
    const beforeProof = UIA_SCRIPT.slice(UIA_SCRIPT.indexOf("function Pass-HttpsFirst"), proof);
    expect(beforeProof.match(/Wait-Idle/g)).toHaveLength(1);
    expect(beforeProof).toContain("if (-not $proveOnly -and -not (Wait-Idle))");
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"user_busy","restore":"none"}').run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.userBusy, restore: "none" });
    expect(UIA_WHY.userBusy).toMatch(/^the user was using the computer/);
    // The threshold: USER_IDLE_MS, or the tests' override (whole ms only); nothing else changes it.
    expect(idleNeedMs({})).toBe(USER_IDLE_MS);
    expect(idleNeedMs({ [UIA_IDLE_OVERRIDE_ENV]: "0" })).toBe(0);
    expect(idleNeedMs({ [UIA_IDLE_OVERRIDE_ENV]: "-1" })).toBe(USER_IDLE_MS);
    expect(idleNeedMs({ [UIA_IDLE_OVERRIDE_ENV]: "soon" })).toBe(USER_IDLE_MS);
    // The daemon warns once at start when the override is set.
    expect(idleOverrideWarning({})).toBeUndefined();
    expect(idleOverrideWarning({ [UIA_IDLE_OVERRIDE_ENV]: "0" })).toBe(`${UIA_IDLE_OVERRIDE_ENV}=0: warning passes wait for 0 ms without the user's input instead of 3000 ms (tests only)`);
  });

  it("a certificate pass raises only the window proven the pass window (marker first, two tabs), before its page walk; HTTPS-First never raises (17b)", () => {
    const cert = UIA_SCRIPT.slice(UIA_SCRIPT.indexOf("function Pass-Certificate"), UIA_SCRIPT.indexOf("\ntry {\n  for ($try = 0;"));
    const https = UIA_SCRIPT.slice(UIA_SCRIPT.indexOf("function Pass-HttpsFirst"), UIA_SCRIPT.indexOf("function Pass-Certificate"));
    const press = UIA_SCRIPT.slice(UIA_SCRIPT.indexOf("function Press-Continue"), UIA_SCRIPT.indexOf("function Pass-HttpsFirst"));
    // In the loop over the candidates: the idle rule, the marker proof and the tab count, then the raise of that window
    // (its own handle), then the page walks.
    const loop = cert.slice(cert.indexOf("foreach ($w in $wins) {"));
    const idle = loop.indexOf("if (-not (Wait-Idle)) { $script:code = 'user_busy'; return }");
    const work = loop.indexOf(`if (-not (Test-Work (Get-Shown $w $true))) { Set-NoWindow '${UIA_DETAIL.titleWindowNotWork}'; continue }`);
    const tabs = loop.indexOf(`if ($script:tabCount -ne 2) { Set-NoWindow '${UIA_DETAIL.titleWindowExtraTabs}'; continue }`);
    const raise = loop.indexOf("$up = [UiaPassForeground]::Raise($hw)");
    const pageWalk = loop.indexOf("$shown = Get-Shown $w\n");
    expect(idle).toBeGreaterThan(0);
    expect(work).toBeGreaterThan(idle);
    expect(tabs).toBeGreaterThan(work);
    expect(raise).toBeGreaterThan(tabs);
    expect(pageWalk).toBeGreaterThan(raise);
    // Between the proof and the raise: nothing that could skip back to another window, and the window raised is $w's.
    const between = loop.slice(loop.indexOf("\n", tabs), raise);
    expect(between).not.toContain("continue");
    expect(between).toContain("$hw = [IntPtr][long]$w.Current.NativeWindowHandle");
    expect(between).toContain("if (-not (Test-ActTime)) { $script:code = 'time'; return }");
    // The only walk before the raise is the browser-UI walk of the proof (no page is read before it).
    expect(loop.slice(0, raise).match(/Get-Shown/g)).toEqual(["Get-Shown"]);
    // The raise is the loop's only one, made once per window (not inside the look loop).
    expect(loop.match(/\[UiaPassForeground\]::(Raise|Restore)/g)).toHaveLength(1);
    expect(raise).toBeLessThan(loop.indexOf("for ($look = 0;"));
    // acted is set with it, so the focus goes back at the end as after a press.
    expect(between).toContain("$script:acted = $true");
    expect(UIA_SCRIPT).toMatch(/if \(\$acted\) \{\s*Wait-Ms 150 \$end\s*\$ok = \[UiaPassForeground\]::Restore\(\$fg\)/);
    // HTTPS-First passes covered (its dialog is browser UI): no raise on its paths.
    expect(https).not.toMatch(/Raise|Restore|raised|Untop/);
    expect(press).not.toMatch(/Raise|Restore|raised|Untop/);
    // The result says it.
    expect(UIA_SCRIPT).toContain("$script:raised = $false\n");
    expect(UIA_SCRIPT).toContain("if ($script:raised) { $o.raised = $true }");
  });

  it("Raise moves a window only when it is not the foreground: Restore first, else topmost and out again (no activation); never left topmost unreported", () => {
    const r = UIA_SCRIPT.slice(UIA_SCRIPT.indexOf("public static int Raise(IntPtr h)"));
    // 0 (nothing moved) for no window and for the window already in front: raised is not reported for those.
    // 2: raised but still topmost (every HWND_NOTOPMOST failed). No state is kept in the class: each window answers its own.
    expect(r).toMatch(/^public static int Raise\(IntPtr h\) \{\n\s*if \(h == IntPtr.Zero \|\| GetForegroundWindow\(\) == h\) return 0;\n\s*if \(Restore\(h\)\) return 1;\n\s*if \(!SetWindowPos\(h, new IntPtr\(-1\), 0, 0, 0, 0, ZOnly\)\) return 0;\n\s*for \(int i = 0; i < 3; i\+\+\) \{ if \(Untop\(h\)\) return 1; \}\n\s*return 2;/);
    expect(UIA_SCRIPT).not.toContain("LeftTopmost");
    expect(UIA_SCRIPT).toContain("const uint ZOnly = 0x13;");
    expect(UIA_SCRIPT).toContain("public static bool Untop(IntPtr h) { return SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, ZOnly); }");
    // HWND_TOPMOST appears once, in Raise, followed by its HWND_NOTOPMOST tries.
    expect(UIA_SCRIPT.match(/new IntPtr\(-1\)/g)).toHaveLength(1);
    // Still topmost after them: one last try at the script's end, and the result says topmost if that fails too.
    // Per window (17b re-review): a second raised window does not hide the first one's state.
    expect(UIA_SCRIPT).toContain("if ($up -gt 0) { $script:raised = $true }\n    if ($up -eq 2) { [void]$script:leftTopmost.Add([long]$hw) }");
    expect(UIA_SCRIPT).toMatch(/foreach \(\$t in \$script:leftTopmost\) \{\n\s*if \(-not \[UiaPassForeground\]::Untop\(\[IntPtr\]\$t\)\) \{ \$script:topmost = \$true \}\n\}\n# The focus goes back/);
    expect(UIA_SCRIPT).toContain("$script:leftTopmost = New-Object System.Collections.ArrayList\n");
    expect(UIA_SCRIPT).toContain("if ($script:topmost) { $o.topmost = $true }");
  });

  it("raised and topmost reach the parsed result, pressed or not; only a literal true counts", async () => {
    expect(await passByUia(CERT, { run: fakeRun('{"code":"pressed","restore":"done","raised":true}').run, platform: "win32" })).toEqual({ ok: true, restore: "done", restored: true, raised: true });
    expect(await passByUia(CERT, { run: fakeRun('{"code":"no_controls","restore":"done","detail":"no_advanced","raised":true}').run, platform: "win32" })).toEqual({ ok: false, why: UIA_WHY.noControls, restore: "done", restored: true, detail: "no_advanced", raised: true });
    expect(await passByUia(CERT, { run: fakeRun('{"code":"pressed","restore":"done","raised":"yes"}').run, platform: "win32" })).toEqual({ ok: true, restore: "done", restored: true });
    expect(await passByUia(CERT, { run: fakeRun('{"code":"pressed","restore":"done","raised":true,"topmost":true}').run, platform: "win32" })).toEqual({ ok: true, restore: "done", restored: true, raised: true, leftTopmost: true });
    expect(await passByUia(HTTPS_FIRST, { run: fakeRun('{"code":"pressed","restore":"done"}').run, platform: "win32" })).toEqual({ ok: true, restore: "done", restored: true });
  });

  it("an exit code without a result line is a failure with that code", async () => {
    const r = await passByUia(HTTPS_FIRST, { run: fakeRun({ code: 1, stdout: "", stderr: "boom" }).run, platform: "win32" });
    expect(r).toEqual({ ok: false, why: `${UIA_WHY.error} (exit code 1)` });
  });

  // The real script on this computer, against a title no window has: it parses, loads UI Automation and finds nothing.
  // Nothing is pressed and no window is touched (top-level window names are only read).
  it.skipIf(process.platform !== "win32")("the real script runs in Windows PowerShell and finds no window for a title no window has (Windows only)", async () => {
    const title = `no-such-window-${Date.now().toString(36)}.example.com`;
    const r = await passByUia({ kind: "https_first", windowTitle: title, host: title, timeoutMs: 15_000, marker: MARKER });
    expect(r).toEqual({ ok: false, why: UIA_WHY.noWindow, restore: "none", detail: UIA_DETAIL.noMarkerWindow });
  }, 30_000);

  it.skipIf(process.platform !== "win32")("the real script ends within its time even with little of it (Windows only)", { timeout: 30_000, retry: 2 }, async () => {
    const title = `no-such-window-${Date.now().toString(36)}.example.com`;
    const started = Date.now();
    const r = await passByUia({ kind: "https_first", windowTitle: title, host: title, timeoutMs: UIA_MIN_MS, marker: MARKER });
    // The script reached its last step (the focus check; nothing was acted on, so nothing to give back) and reported it,
    // within its time: it was not killed.
    expect(r).toMatchObject({ ok: false, restore: "none" });
    expect(r.why).not.toBe(UIA_TIMED_OUT(UIA_MIN_MS));
    expect(Date.now() - started).toBeLessThan(UIA_MIN_MS + 500);
    // Wall-clock on a real PowerShell: while the rest of the suite loads the machine, starting it and loading UI Automation
    // can take most of the 4 s by itself. A second try runs on a quieter machine.
  });

  // The marker rule itself, in Windows PowerShell: the tab's name is the nonce title, or it and Chrome's ' - <state>'.
  it.skipIf(process.platform !== "win32")("a tab titled the bare constant, without the pass's nonce, is not the marker (Windows only)", async () => {
    const cases: [string, boolean][] = [
      [MARKER, true],
      [`${MARKER} - Memory usage - 27.0 MB`, true],
      [WORK_WINDOW_TITLE, false],
      [`${WORK_WINDOW_TITLE} - Memory usage - 27.0 MB`, false],
      [workWindowTitle("ffffffffffffffffffffffff"), false],
      [`${MARKER}x`, false],
      [`x${MARKER}`, false],
    ];
    const env: Record<string, string> = { MARK: MARKER };
    cases.forEach(([n], i) => { env[`N${i}`] = n; });
    const script = `${PS_TEST_TITLED}\n${cases.map((_, i) => `[Console]::Out.WriteLine([string](Test-Titled $env:N${i} $env:MARK))`).join("\n")}`;
    const r = await runPowerShell(script, { env, timeoutMs: 20_000 });
    expect(r.stdout.trim().split(/\r?\n/).map((l) => l.trim())).toEqual(cases.map(([, ok]) => (ok ? "True" : "False")));
  }, 30_000);
});
