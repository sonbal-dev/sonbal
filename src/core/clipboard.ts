// The PC's own clipboard, read and written by a program on this PC (B4 Task 4): PowerShell on Windows, pbcopy and pbpaste
// on macOS, wl-copy or xclip on Linux. The text goes on the program's standard input, never in an argument, a script or the
// environment, so no process list shows it. Errors never carry the text.
import { spawn } from "node:child_process";
import { runPowerShell, terminate, type PowerShellRunner } from "./powershell.js";
import { SonbalError } from "./types.js";

/** What the clipboard holds, as a read tells it: text, nothing, something that is not text (an image, files), or no answer. */
export type ClipboardContent = { kind: "text"; text: string } | { kind: "empty" } | { kind: "other"; types: string[] } | { kind: "unreadable"; why: string };

/** One program run: the exit code (null: not run or timed out), its output, and whether the program is not on this PC. */
export type ProgramRunner = (cmd: string, args: string[], o: { stdin?: string; timeoutMs: number; /** Ignore the program's output and wait only for its exit (a program that forks and keeps the selection holds its stdout open). */ quiet?: true }) => Promise<{ code: number | null; stdout: string; missing?: true }>;

export interface ClipboardDeps {
  /** Tests only: the platform and the runners. */
  platform?: NodeJS.Platform;
  powershell?: PowerShellRunner;
  spawn?: ProgramRunner;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export const runProgram: ProgramRunner = (cmd, args, o) => new Promise((resolve) => {
  let stdout = "";
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  const finish = (r: { code: number | null; stdout: string; missing?: true }): void => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    resolve(r);
  };
  try {
    const child = spawn(cmd, args, { stdio: ["pipe", o.quiet ? "ignore" : "pipe", "ignore"], windowsHide: true });
    child.stdout?.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.on("error", (e: NodeJS.ErrnoException) => finish(e.code === "ENOENT" ? { code: null, stdout: "", missing: true } : { code: null, stdout: "" }));
    // `close` waits for every holder of the output pipe; wl-copy and xclip leave a process behind that keeps it open.
    child.on(o.quiet ? "exit" : "close", (code) => finish({ code, stdout }));
    child.stdin!.on("error", () => { /* the program exited before reading */ });
    child.stdin!.end(o.stdin ?? "");
    // The program is dead when the call returns: a later write must not overlap a writer that is still running.
    timer = setTimeout(() => { void terminate(child).then(() => finish({ code: null, stdout })); }, o.timeoutMs);
    timer.unref();
  } catch {
    finish({ code: null, stdout: "" });
  }
});

// The text arrives on stdin as UTF-8 (without a BOM); F4 measured this round trip for 100 KB in about 0.4 s.
const PS_STDIN = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$t = [Console]::In.ReadToEnd()`;
const PS_CLEAR = `$ErrorActionPreference = 'Stop'
Set-Clipboard -Value $null`;
const PS_WRITE = `${PS_STDIN}
Set-Clipboard -Value $t`;
/**
 * A secret: the clipboard entry says it is not for the history, the cloud clipboard or clipboard monitors (the formats the
 * Windows clipboard documents for password managers; the three DWORDs are 0, the monitor format's value is ignored).
 */
export const PS_WRITE_SECRET = `${PS_STDIN}
Add-Type -AssemblyName System.Windows.Forms
$d = New-Object System.Windows.Forms.DataObject
$d.SetText($t, [System.Windows.Forms.TextDataFormat]::UnicodeText)
$zero = [byte[]](0, 0, 0, 0)
foreach ($f in 'ExcludeClipboardContentFromMonitorProcessing', 'CanIncludeInClipboardHistory', 'CanUploadToCloudClipboard') {
  $d.SetData($f, (New-Object System.IO.MemoryStream (, $zero)))
}
[System.Windows.Forms.Clipboard]::SetDataObject($d, $true, 10, 100)`;
// The answer is one ASCII line (PowerShell writes in the console code page): the kind, and the text as base64.
const PS_READ = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$files = Get-Clipboard -Format FileDropList
if ($null -ne $files -and @($files).Count -gt 0) { 'other Files'; exit 0 }
$img = Get-Clipboard -Format Image
if ($img) { 'other image/png'; exit 0 }
$t = Get-Clipboard -Raw -Format Text
if ([string]::IsNullOrEmpty($t)) {
  # Something that is not text, an image or files (an application's own format): it cannot be kept and put back.
  Add-Type -AssemblyName System.Windows.Forms
  $d = [System.Windows.Forms.Clipboard]::GetDataObject()
  if ($null -ne $d -and @($d.GetFormats()).Count -gt 0) { 'other custom'; exit 0 }
  'empty'; exit 0
}
'text ' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($t))`;

const failed = (what: string): SonbalError => new SonbalError("unreachable", `the clipboard could not be ${what}`);
const missingProgram = (tried: string[]): SonbalError =>
  new SonbalError("unreachable", `no clipboard program on this PC (tried ${tried.join(", ")})`, { next_steps: ["install wl-clipboard or xclip (Linux), or copy and paste by hand"] });

/** Puts `text` on this PC's clipboard (`""` clears it). `secret`: on Windows the entry is kept out of the clipboard history and the cloud clipboard. */
export async function writeSystemClipboard(text: string, o: ClipboardDeps & { timeoutMs?: number; secret?: boolean } = {}): Promise<void> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const platform = o.platform ?? process.platform;
  const run = o.spawn ?? runProgram;
  if (platform === "win32") {
    const script = text === "" ? PS_CLEAR : o.secret ? PS_WRITE_SECRET : PS_WRITE;
    const r = await (o.powershell ?? runPowerShell)(script, { ...(text !== "" ? { stdin: text } : {}), timeoutMs });
    if (r.code !== 0) throw failed("written (PowerShell did not finish)");
    return;
  }
  const programs: [string, string[]][] = platform === "darwin" ? [["pbcopy", []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];
  let failedProgram: string | undefined;
  for (const [cmd, args] of programs) {
    const r = await run(cmd, args, { stdin: text, timeoutMs, quiet: true });
    if (r.missing) continue;
    if (r.code === 0) return;
    // wl-copy fails outside a Wayland session: the next program is tried, as when it is not installed.
    failedProgram = cmd;
  }
  if (failedProgram) throw failed(`written (${failedProgram} failed)`);
  throw missingProgram(programs.map(([c]) => c));
}

/** The classes `clipboard info` lists that are not text (files, images, anything else); the text classes are utxt, utf8, ut16, string, RTF, HTML, Unicode text and styled text. */
function macNonText(info: string): string[] {
  const TEXT = new Set(["utxt", "utf8", "ut16", "STXT", "RTF ", "HTML", "styl", "ustl", "string", "TEXT", "Unicode text", "styled Unicode text", "text", "styled text", "rich text format", "HTML text"]);
  const out: string[] = [];
  for (const m of info.matchAll(/\{\s*(?:«class (....)»|(\w[\w ]*?))\s*,/g)) {
    const name = m[1] ?? m[2]!;
    if (!TEXT.has(name)) out.push(name === "furl" ? "Files" : /PNGf|TIFF|JPEG|GIFf/.test(name) ? `image (${name})` : name);
  }
  return out;
}

const asText = (s: string): ClipboardContent => (s === "" ? { kind: "empty" } : { kind: "text", text: s });

/** What this PC's clipboard holds. Never throws: a read that fails is `unreadable`, with the reason (never the content). */
export async function readSystemClipboard(o: ClipboardDeps & { timeoutMs?: number } = {}): Promise<ClipboardContent> {
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const platform = o.platform ?? process.platform;
  const run = o.spawn ?? runProgram;
  try {
    if (platform === "win32") {
      const r = await (o.powershell ?? runPowerShell)(PS_READ, { timeoutMs });
      if (r.code !== 0) return { kind: "unreadable", why: "PowerShell did not answer" };
      const line = r.stdout.trim();
      if (line === "empty") return { kind: "empty" };
      if (line.startsWith("other ")) return { kind: "other", types: [line.slice(6)] };
      if (line.startsWith("text ")) return asText(Buffer.from(line.slice(5), "base64").toString("utf8"));
      return { kind: "unreadable", why: "PowerShell gave an answer this reader does not know" };
    }
    if (platform === "darwin") {
      // The types first: a Finder file copy also puts the file's name on the pasteboard as text, and pbpaste would give that.
      const info = await run("osascript", ["-e", "clipboard info"], { timeoutMs });
      if (!info.missing && info.code === 0) {
        const other = macNonText(info.stdout);
        if (other.length > 0) return { kind: "other", types: other };
        if (/^\s*(missing value)?\s*$/.test(info.stdout)) return { kind: "empty" };
      }
      const t = await run("pbpaste", [], { timeoutMs });
      if (t.missing) return { kind: "unreadable", why: "no clipboard program on this PC (pbpaste)" };
      if (t.code !== 0) return { kind: "unreadable", why: "pbpaste failed" };
      return asText(t.stdout);
    }
    const kinds: [string, string[]][] = [["wl-paste", ["--list-types"]], ["xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]]];
    for (const [cmd, listArgs] of kinds) {
      const l = await run(cmd, listArgs, { timeoutMs });
      if (l.missing || l.code !== 0) continue;   // wl-paste fails outside a Wayland session: xclip is tried next
      const types = l.stdout.split(/\r?\n/).filter((x) => x !== "");
      const isText = (x: string): boolean => x.startsWith("text/") && x !== "text/uri-list" || ["STRING", "UTF8_STRING", "TEXT", "COMPOUND_TEXT"].includes(x);
      // xclip also lists its own targets (TARGETS, TIMESTAMP, MULTIPLE): not data.
      const notText = types.filter((x) => !isText(x) && !["TARGETS", "TIMESTAMP", "MULTIPLE", "SAVE_TARGETS"].includes(x));
      if (notText.length > 0) return { kind: "other", types: notText };
      if (types.length === 0) return { kind: "empty" };
      const t = await run(cmd, cmd === "wl-paste" ? ["--no-newline"] : ["-selection", "clipboard", "-o"], { timeoutMs });
      return t.code === 0 ? asText(t.stdout) : { kind: "unreadable", why: `${cmd} failed` };
    }
    return { kind: "unreadable", why: "no working clipboard program on this PC (wl-paste, xclip)" };
  } catch {
    return { kind: "unreadable", why: "the clipboard could not be read" };
  }
}
