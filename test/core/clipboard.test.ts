// B4 Task 4: the OS clipboard reader and writer, with a stubbed PowerShell runner and a stubbed program runner: the text
// goes on stdin and never in an argument, the script or the environment.
import { describe, expect, it } from "vitest";
import { readSystemClipboard, runProgram, writeSystemClipboard, type ProgramRunner } from "../../src/core/clipboard.js";
import { terminate, type PowerShellRunner } from "../../src/core/powershell.js";
import { EventEmitter } from "node:events";

const TEXT = "한글 text with a secret-ish value 12345";
type PsCall = { script: string; o: Parameters<PowerShellRunner>[1] };

function ps(answer: { code?: number | null; stdout?: string } = {}): { run: PowerShellRunner; calls: PsCall[] } {
  const calls: PsCall[] = [];
  const run: PowerShellRunner = async (script, o) => { calls.push({ script, o }); return { code: answer.code ?? 0, stdout: answer.stdout ?? "", stderr: "" }; };
  return { run, calls };
}
type Spawned = { cmd: string; args: string[]; stdin?: string };
type Spawned2 = Spawned & { quiet?: true };
/** `has`: the programs that exist; `answer`: what each prints (a string for all, or by "cmd args"); `fails`: programs that exit 1. */
function programs(has: string[], answer: string | Record<string, string> = "", fails: string[] = []): { run: ProgramRunner; calls: Spawned2[] } {
  const calls: Spawned2[] = [];
  const run: ProgramRunner = async (cmd, args, o) => {
    calls.push({ cmd, args, ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), ...(o.quiet ? { quiet: true as const } : {}) });
    if (!has.includes(cmd)) return { code: null, stdout: "", missing: true };
    if (fails.includes(cmd)) return { code: 1, stdout: "" };
    return { code: 0, stdout: typeof answer === "string" ? answer : (answer[`${cmd} ${args.join(" ")}`.trim()] ?? answer[cmd] ?? "") };
  };
  return { run, calls };
}

describe("writeSystemClipboard", () => {
  it("the text goes on stdin (Windows)", async () => {
    const p = ps();
    await writeSystemClipboard(TEXT, { platform: "win32", powershell: p.run });
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.o?.stdin).toBe(TEXT);
    expect(p.calls[0]!.script).not.toContain(TEXT);
    expect(JSON.stringify(p.calls[0]!.o?.env ?? {})).not.toContain(TEXT);
    expect(p.calls[0]!.script).toContain("Set-Clipboard");
  });

  it("the text goes on stdin (macOS pbcopy)", async () => {
    const g = programs(["pbcopy"]);
    await writeSystemClipboard(TEXT, { platform: "darwin", spawn: g.run });
    expect(g.calls).toEqual([{ cmd: "pbcopy", args: [], stdin: TEXT, quiet: true }]);
  });

  it("Linux tries wl-copy, then xclip", async () => {
    const g = programs(["xclip"]);
    await writeSystemClipboard(TEXT, { platform: "linux", spawn: g.run });
    expect(g.calls.map((c) => c.cmd)).toEqual(["wl-copy", "xclip"]);
    expect(g.calls[1]!.stdin).toBe(TEXT);
    expect(JSON.stringify(g.calls.map((c) => c.args))).not.toContain(TEXT);
  });

  it("Linux: a wl-copy that exits non-zero (no Wayland session) falls back to xclip, and writes wait for exit only", async () => {
    const g = programs(["wl-copy", "xclip"], "", ["wl-copy"]);
    await writeSystemClipboard(TEXT, { platform: "linux", spawn: g.run });
    expect(g.calls.map((c) => c.cmd)).toEqual(["wl-copy", "xclip"]);
    expect(g.calls.every((c) => c.quiet === true)).toBe(true);
  });

  it("Linux: when every program fails the write fails, naming the one that failed (not 'no program')", async () => {
    const g = programs(["wl-copy", "xclip"], "", ["wl-copy", "xclip"]);
    await expect(writeSystemClipboard("x", { platform: "linux", spawn: g.run })).rejects.toMatchObject({ cause: "unreachable", message: expect.stringContaining("xclip failed") });
  });

  it("a program that forks and keeps its output open does not hold a quiet run (real spawn)", async () => {
    const script = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{stdio:['ignore','inherit','inherit'],detached:true}).unref();";
    const t0 = Date.now();
    const r = await runProgram(process.execPath, ["-e", script], { timeoutMs: 8_000, quiet: true });
    expect(r.code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1_200);
  });

  it("no program: unreachable, naming the programs tried", async () => {
    const g = programs([]);
    await expect(writeSystemClipboard("x", { platform: "linux", spawn: g.run })).rejects.toMatchObject({ cause: "unreachable", message: expect.stringMatching(/no clipboard program.*wl-copy.*xclip/) });
  });

  it("an empty text clears with a null value, with nothing on stdin", async () => {
    const p = ps();
    await writeSystemClipboard("", { platform: "win32", powershell: p.run });
    expect(p.calls[0]!.script).toContain("Set-Clipboard -Value $null");
    expect(p.calls[0]!.o?.stdin ?? "").toBe("");
  });

  it("a secret write sets the three history and cloud formats", async () => {
    const p = ps();
    await writeSystemClipboard(TEXT, { platform: "win32", powershell: p.run, secret: true });
    const s = p.calls[0]!.script;
    expect(s).toContain("ExcludeClipboardContentFromMonitorProcessing");
    expect(s).toMatch(/CanIncludeInClipboardHistory/);
    expect(s).toMatch(/CanUploadToCloudClipboard/);
    expect(s).not.toContain(TEXT);
    expect(p.calls[0]!.o?.stdin).toBe(TEXT);
  });

  it("a failing program is unreachable and never says the text", async () => {
    const p = ps({ code: 1 });
    const e = await writeSystemClipboard(TEXT, { platform: "win32", powershell: p.run }).catch((x: unknown) => x as Error);
    expect(e).toMatchObject({ cause: "unreachable" });
    expect((e as Error).message).not.toContain(TEXT);
  });
});

describe("readSystemClipboard", () => {
  const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

  it("reads text", async () => {
    const p = ps({ stdout: `text ${b64(TEXT)}\r\n` });
    expect(await readSystemClipboard({ platform: "win32", powershell: p.run })).toEqual({ kind: "text", text: TEXT });
  });

  it("read tells an image", async () => {
    const p = ps({ stdout: "other image/png\r\n" });
    expect(await readSystemClipboard({ platform: "win32", powershell: p.run })).toEqual({ kind: "other", types: ["image/png"] });
    expect(p.calls[0]!.script).toContain("-Format Image");
  });

  it("tells files and an empty clipboard", async () => {
    expect(await readSystemClipboard({ platform: "win32", powershell: ps({ stdout: "other Files\n" }).run })).toEqual({ kind: "other", types: ["Files"] });
    expect(await readSystemClipboard({ platform: "win32", powershell: ps({ stdout: "empty\n" }).run })).toEqual({ kind: "empty" });
  });

  it("read failure is unreadable", async () => {
    const r = await readSystemClipboard({ platform: "win32", powershell: ps({ code: 1 }).run });
    expect(r.kind).toBe("unreadable");
    const none = await readSystemClipboard({ platform: "linux", spawn: programs([]).run });
    expect(none.kind).toBe("unreadable");
    const garbage = await readSystemClipboard({ platform: "win32", powershell: ps({ stdout: "???" }).run });
    expect(garbage.kind).toBe("unreadable");
  });

  it("macOS reads text when the types are text", async () => {
    const g = programs(["osascript", "pbpaste"], { osascript: "{{string, 40}, {«class utf8», 40}, {Unicode text, 80}}", pbpaste: TEXT });
    expect(await readSystemClipboard({ platform: "darwin", spawn: g.run })).toEqual({ kind: "text", text: TEXT });
  });

  it("macOS: the types come first, so a file copy (which also holds the file's name as text) is other, never text", async () => {
    const g = programs(["osascript", "pbpaste"], { osascript: "{{«class furl», 60}, {string, 9}, {«class utf8», 9}}", pbpaste: "file.txt" });
    expect(await readSystemClipboard({ platform: "darwin", spawn: g.run })).toEqual({ kind: "other", types: ["Files"] });
    expect(g.calls.map((c) => c.cmd)).toEqual(["osascript"]);   // pbpaste was never asked
  });

  it("macOS: an image, an application's own format, and an empty clipboard", async () => {
    const run = (info: string): ReturnType<typeof readSystemClipboard> => readSystemClipboard({ platform: "darwin", spawn: programs(["osascript", "pbpaste"], { osascript: info, pbpaste: "" }).run });
    expect(await run("{{«class PNGf», 900}, {TIFF picture, 1200}}")).toMatchObject({ kind: "other" });
    expect(await run("{{«class XYZW», 5}}")).toEqual({ kind: "other", types: ["XYZW"] });
    expect(await run("missing value")).toEqual({ kind: "empty" });
  });

  it("Linux reads text by wl-paste, and tells an image or a custom type first", async () => {
    const text = programs(["wl-paste"], { "wl-paste --list-types": "text/plain\nUTF8_STRING\n", "wl-paste --no-newline": TEXT });
    expect(await readSystemClipboard({ platform: "linux", spawn: text.run })).toEqual({ kind: "text", text: TEXT });
    const img = programs(["wl-paste"], { "wl-paste --list-types": "image/png\ntext/plain\n" });
    expect(await readSystemClipboard({ platform: "linux", spawn: img.run })).toEqual({ kind: "other", types: ["image/png"] });
    const custom = programs(["wl-paste"], { "wl-paste --list-types": "application/x-vendor\n" });
    expect(await readSystemClipboard({ platform: "linux", spawn: custom.run })).toEqual({ kind: "other", types: ["application/x-vendor"] });
  });

  it("Windows: a format that is not text, an image or files is other (custom)", async () => {
    expect(await readSystemClipboard({ platform: "win32", powershell: ps({ stdout: "other custom\r\n" }).run })).toEqual({ kind: "other", types: ["custom"] });
  });
});

describe("terminate: a timed-out writer is dead before the call returns", () => {
  /** A fake child: `kill(sig)` is recorded; it exits after `dieOn` signal (undefined: never). */
  function fake(dieOn: string | undefined, delayMs = 20): EventEmitter & { kill(sig?: string): boolean; exitCode: number | null; signalCode: string | null; signals: string[]; exited: number } {
    const e = new EventEmitter() as EventEmitter & { kill(sig?: string): boolean; exitCode: number | null; signalCode: string | null; signals: string[]; exited: number };
    e.exitCode = null; e.signalCode = null; e.signals = []; e.exited = 0;
    e.kill = (sig = "SIGTERM") => { e.signals.push(sig); if (sig === dieOn) setTimeout(() => { e.exited = Date.now(); e.signalCode = sig; e.emit("exit", null, sig); }, delayMs); return true; };
    return e;
  }

  it("waits for the exit event after SIGTERM", async () => {
    const c = fake("SIGTERM", 60);
    await terminate(c as never, { graceMs: 1_000, platform: "linux" });
    expect(c.exited).toBeGreaterThan(0);
    expect(c.signals).toEqual(["SIGTERM"]);
  });

  it("sends SIGKILL on POSIX when SIGTERM does not end it, then waits for the exit", async () => {
    const c = fake("SIGKILL", 30);
    await terminate(c as never, { graceMs: 40, platform: "linux" });
    expect(c.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(c.exited).toBeGreaterThan(0);
  });

  it("is bounded when nothing ends the process (and sends no SIGKILL on Windows)", async () => {
    const c = fake(undefined);
    const t0 = Date.now();
    await terminate(c as never, { graceMs: 40, platform: "win32" });
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(c.signals).toEqual(["SIGTERM"]);
  });

  it("a real run that times out returns only once the program is gone", async () => {
    const r = await runProgram(process.execPath, ["-e", "console.log(process.pid);setInterval(()=>{},1000)"], { timeoutMs: 700 });
    expect(r.code).toBeNull();
    const pid = Number(r.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
