// Chrome's own UI by Windows UI Automation (B3 Task 10): the account list and the save-password bubble. A constant
// PowerShell script, the account and the title given only through the environment (a fake runner stands in for it).
import { describe, expect, it } from "vitest";
import type { PowerShellResult } from "../../../src/core/powershell.js";
import { answerSaveBubble, CHROME_UI_NAMES, currentForeground, pickAccount, restoreForeground, UIA_CHROME_WHY, type ChromeUiTarget } from "../../../src/web/control/uia-chrome.js";
import { UIA_BOOTSTRAP, UIA_ENV, UIA_RESTORE_SCRIPT, UIA_TIMED_OUT } from "../../../src/web/extension/uia-pass.js";

interface Call { script: string; stdin: string; env: Record<string, string>; timeoutMs: number | undefined }

function fakeRun(out: string | PowerShellResult | ((n: number) => string | PowerShellResult) = '{"code":"invoked","restore":"done"}') {
  const calls: Call[] = [];
  const run = async (script: string, o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}): Promise<PowerShellResult> => {
    calls.push({ script, stdin: o.stdin ?? "", env: o.env ?? {}, timeoutMs: o.timeoutMs });
    const v = typeof out === "function" ? out(calls.length) : out;
    return typeof v === "string" ? { code: 0, stdout: `${v}\r\n`, stderr: "" } : v;
  };
  return { run, calls };
}

const T: ChromeUiTarget = { pid: 4321, handle: 9876, windowTitle: "Sign in" };
const O = { timeoutMs: 5000 };

describe("CHROME_UI_NAMES", () => {
  it("has the Korean and English button names from F1", () => {
    expect(CHROME_UI_NAMES.save).toEqual(["Save", "저장"]);
    expect(CHROME_UI_NAMES.never).toEqual(["Never", "사용하지 않음"]);
    expect(CHROME_UI_NAMES.close).toEqual(["Close", "닫기"]);
  });
});

describe("pickAccount", () => {
  it("the account reaches the script by env only; the script is the same constant for any account", async () => {
    const f = fakeRun();
    await pickAccount(T, "test-user-1", O, { run: f.run, platform: "win32" });
    await pickAccount(T, "other'; Remove-Item x #", O, { run: f.run, platform: "win32" });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.script).toBe(UIA_BOOTSTRAP);
    expect(f.calls[0]!.stdin).toBe(f.calls[1]!.stdin);
    const script = Buffer.from(f.calls[0]!.stdin, "base64").toString("utf8");
    expect(script).not.toContain("test-user-1");
    expect(script).not.toContain("Sign in");
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(script)).toBe(true);
    expect(f.calls[0]!.env.SONBAL_UIA_ACCOUNT).toBe("test-user-1");
    expect(f.calls[1]!.env.SONBAL_UIA_ACCOUNT).toBe("other'; Remove-Item x #");
    expect(f.calls[0]!.env.SONBAL_UIA_TITLE).toBe("Sign in");
    expect(f.calls[0]!.env.SONBAL_UIA_PID).toBe("4321");
    expect(f.calls[0]!.env.SONBAL_UIA_HANDLE).toBe("9876");
    expect(f.calls[0]!.env.SONBAL_UIA_ACTION).toBe("account");
  });

  it("reports ok and whether the foreground was given back", async () => {
    const f = fakeRun('{"code":"invoked","restore":"done"}');
    expect(await pickAccount(T, "a", O, { run: f.run, platform: "win32" })).toEqual({ ok: true, restored: true });
    const g = fakeRun('{"code":"invoked","restore":"failed"}');
    expect(await pickAccount(T, "a", O, { run: g.run, platform: "win32" })).toEqual({ ok: true, restored: false });
  });

  it("refuses a window that is not Chrome or Edge, naming the rule", async () => {
    const f = fakeRun('{"code":"not_chrome","restore":"none","image":"notepad.exe"}');
    const r = await pickAccount(T, "a", O, { run: f.run, platform: "win32" });
    expect(r.ok).toBe(false);
    expect(r.why).toContain("chrome.exe");
    expect(r.why).toContain("msedge.exe");
    expect(r.why).toContain("notepad.exe");
  });

  it("refuses two entries that contain the text", async () => {
    const f = fakeRun('{"code":"ambiguous","restore":"none"}');
    expect(await pickAccount(T, "user1", O, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: "more than one saved account matches" });
    expect(UIA_CHROME_WHY.ambiguous).toBe("more than one saved account matches");
  });

  it("refuses an empty account and a bad target without running anything", async () => {
    const f = fakeRun();
    expect((await pickAccount(T, "", O, { run: f.run, platform: "win32" })).ok).toBe(false);
    expect((await pickAccount({ ...T, pid: 0 }, "a", O, { run: f.run, platform: "win32" })).ok).toBe(false);
    expect((await pickAccount({ ...T, windowTitle: "a\u0000b" }, "a", O, { run: f.run, platform: "win32" })).ok).toBe(false);
    expect((await pickAccount(T, "a", { timeoutMs: 10 }, { run: f.run, platform: "win32" })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
  });

  it("off Windows: the OS helper is Windows only, and nothing runs", async () => {
    const f = fakeRun();
    expect(await pickAccount(T, "a", O, { run: f.run, platform: "linux" })).toEqual({ ok: false, why: "the OS helper is Windows only for now" });
    expect(f.calls).toHaveLength(0);
  });

  it("timeout: the pass was killed, the restore script runs, and the why names the time", async () => {
    const f = fakeRun((n) => n === 1 ? { code: null, stdout: '{"fg":777}\r\n', stderr: "" } : '{"restore":"done"}');
    const r = await pickAccount(T, "a", O, { run: f.run, platform: "win32" });
    expect(r).toEqual({ ok: false, why: UIA_TIMED_OUT(5000), restored: true });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]!.script).toBe(UIA_RESTORE_SCRIPT);
    expect(f.calls[1]!.env[UIA_ENV.foreground]).toBe("777");
  });

  it("a timeout with no foreground line has no restore to run", async () => {
    const f = fakeRun({ code: null, stdout: "", stderr: "" });
    expect(await pickAccount(T, "a", O, { run: f.run, platform: "win32" })).toEqual({ ok: false, why: UIA_TIMED_OUT(5000) });
    expect(f.calls).toHaveLength(1);
  });

  it("a garbled answer is a failure, not a success", async () => {
    const f = fakeRun("not json");
    expect((await pickAccount(T, "a", O, { run: f.run, platform: "win32" })).ok).toBe(false);
  });
});

describe("answerSaveBubble", () => {
  it("save and dismiss differ by the env action only; the title is not in the script", async () => {
    const f = fakeRun();
    expect(await answerSaveBubble(T, "save", O, { run: f.run, platform: "win32" })).toEqual({ ok: true, restored: true });
    await answerSaveBubble(T, "dismiss", O, { run: f.run, platform: "win32" });
    expect(f.calls[0]!.env.SONBAL_UIA_ACTION).toBe("save");
    expect(f.calls[1]!.env.SONBAL_UIA_ACTION).toBe("dismiss");
    expect(f.calls[0]!.stdin).toBe(f.calls[1]!.stdin);
    expect(f.calls[0]!.env.SONBAL_UIA_ACCOUNT).toBeUndefined();
  });

  it("says why when no bubble button was found", async () => {
    const f = fakeRun('{"code":"time","restore":"none"}');
    const r = await answerSaveBubble(T, "save", O, { run: f.run, platform: "win32" });
    expect(r.ok).toBe(false);
    expect(r.why).toBe(UIA_CHROME_WHY.time);
  });

  it("off Windows: the same why, no runner call", async () => {
    const f = fakeRun();
    expect(await answerSaveBubble(T, "save", O, { run: f.run, platform: "darwin" })).toEqual({ ok: false, why: "the OS helper is Windows only for now" });
    expect(f.calls).toHaveLength(0);
  });
});

// The script's own rules, run through Windows PowerShell on fixture name lists (skipped where it is not available).
import { spawnSync } from "node:child_process";
import { MAX_MS_FOR_TESTS, MIN_MS_FOR_TESTS, UIA_CHROME_MATCH_PS, UIA_CHROME_SCRIPT } from "../../../src/web/control/uia-chrome.js";

const hasPs = process.platform === "win32" && spawnSync("powershell", ["-NoProfile", "-Command", "1"]).status === 0;

function ps(body: string): string {
  const code = `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$NeverNames = @('Never', (-join [char[]](0xc0ac, 0xc6a9, 0xd558, 0xc9c0, 0x20, 0xc54a, 0xc74c)))\n${UIA_CHROME_MATCH_PS}\n${body}`;
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "-"], { input: code, encoding: "utf8" });
  return r.stdout.trim();
}

describe.skipIf(!hasPs)("the script's matching rules (PowerShell)", () => {
  it("an account is matched exactly, never by substring, even when it is the only entry", () => {
    const out = ps(`
function Show($names, $acct) { ((Get-ExactAccountNames ([string[]]$names) $acct) -join '|') }
Show @('Password for user10') 'user1'
Show @('Password for user10', 'Password for user1') 'user1'
Show @('Password for pass') 'pass'
Show @('Password for x') 'a'
Show @('Password for TEST-User') 'test-user'
Show @(('user1' + (-join [char[]](0xc758, 0x20, 0xbe44, 0xbc00, 0xbc88, 0xd638)))) 'user1'
Show @('Manage passwords') 'passwords'
Show @('Password for user1', 'Password for user1') 'user1'
Show @('Password for a b') 'a'
`);
    expect(out.split(/\r?\n/)).toEqual(["Password for user1", "Password for pass", "", "Password for TEST-User", "user1의 비밀번호", "", "Password for user1"]);
  });

  it("the saved logins of a list are told from its other entries", () => {
    const out = ps(`
((Get-LoginNames ([string[]]@('Password for a', 'Manage passwords', 'Use a passkey', 'Password for ', ('b' + (-join [char[]](0xc758, 0x20, 0xbe44, 0xbc00, 0xbc88, 0xd638)))))) -join '|')
`);
    expect(out).toBe("Password for a|b\uc758 \ube44\ubc00\ubc88\ud638");
  });

  it("only a widget with a Never button is the save-password bubble", () => {
    const out = ps(`
Test-BubbleNames ([string[]]@('Close', 'Never', 'Save', 'No thanks'))
Test-BubbleNames ([string[]]@('Close', (-join [char[]](0xc0ac, 0xc6a9, 0xd558, 0xc9c0, 0x20, 0xc54a, 0xc74c)), 'Save'))
Test-BubbleNames ([string[]]@('Close', 'Save', 'Cancel'))
Test-BubbleNames ([string[]]@())
`);
    expect(out.split(/\r?\n/)).toEqual(["True", "True", "False", "False"]);
  });
});

describe("the script text and the call's limits", () => {
  it("checks the process image and pid, and presses only through the bubble marker", () => {
    expect(UIA_CHROME_SCRIPT).toContain("'chrome.exe'");
    expect(UIA_CHROME_SCRIPT).toContain("'msedge.exe'");
    expect(UIA_CHROME_SCRIPT).toContain("-ne $pidIn");
    expect(UIA_CHROME_SCRIPT).toContain("Test-BubbleNames");
    expect(UIA_CHROME_SCRIPT).toContain("Get-ExactAccountNames");
    expect(UIA_CHROME_SCRIPT).not.toContain("IndexOf($account");
  });

  it("ambiguous Save/Close and a missing bubble have their own causes", async () => {
    const a = await answerSaveBubble(T, "save", O, { run: fakeRun('{"code":"ambiguous_button","restore":"none"}').run, platform: "win32" });
    expect(a.why).toBe(UIA_CHROME_WHY.ambiguousButton);
    const b = await answerSaveBubble(T, "save", O, { run: fakeRun('{"code":"no_bubble","restore":"none"}').run, platform: "win32" });
    expect(b.why).toBe(UIA_CHROME_WHY.noBubble);
    expect(a.why).not.toBe(UIA_CHROME_WHY.noButton);
  });

  it("no exact account: the why gives how many entries were shown, not their names", async () => {
    const r = await pickAccount(T, "user1", O, { run: fakeRun('{"code":"no_match","restore":"none","shown":3}').run, platform: "win32" });
    expect(r.why).toContain("exactly");
    expect(r.why).toContain("3 entries were shown");
  });

  it("a call needs at least 5 s, and more than the maximum is clamped", async () => {
    expect(MIN_MS_FOR_TESTS).toBeGreaterThanOrEqual(5000);
    const f = fakeRun();
    expect((await pickAccount(T, "a", { timeoutMs: 4999 }, { run: f.run, platform: "win32" })).ok).toBe(false);
    expect(f.calls).toHaveLength(0);
    await pickAccount(T, "a", { timeoutMs: 999_999 }, { run: f.run, platform: "win32", now: () => 1_000 });
    expect(f.calls[0]!.timeoutMs).toBe(MAX_MS_FOR_TESTS + 500);
    expect(f.calls[0]!.env.SONBAL_UIA_DEADLINE).toBe(String(1_000 + MAX_MS_FOR_TESTS));
  });
});

describe("the foreground helpers", () => {
  const run = (code: number | null, stdout: string) => ({ run: async () => ({ code, stdout, stderr: "" }) as PowerShellResult, platform: "win32" as const });

  it("currentForeground reads the handle; a failure or another platform is undefined", async () => {
    expect(await currentForeground(run(0, '{"fg":4242}'))).toBe(4242);
    expect(await currentForeground(run(0, '{"fg":0}'))).toBeUndefined();
    expect(await currentForeground(run(1, '{"fg":4242}'))).toBeUndefined();
    expect(await currentForeground({ platform: "linux" })).toBeUndefined();
    expect(await currentForeground({ run: async () => { throw new Error("no powershell"); }, platform: "win32" })).toBeUndefined();
  });

  it("restoreForeground runs the restore script with the handle and says whether it was done", async () => {
    const calls: { env: Record<string, string> }[] = [];
    const deps = { run: async (_s: string, o?: { env?: Record<string, string> }) => { calls.push({ env: o?.env ?? {} }); return { code: 0, stdout: '{"restore":"done"}', stderr: "" } as PowerShellResult; }, platform: "win32" as const };
    expect(await restoreForeground(4242, deps)).toBe(true);
    expect(calls[0]!.env[UIA_ENV.foreground]).toBe("4242");
    expect(await restoreForeground(4242, run(0, '{"restore":"failed"}'))).toBe(false);
    expect(await restoreForeground(0, run(0, '{"restore":"done"}'))).toBe(false);
  });
});
