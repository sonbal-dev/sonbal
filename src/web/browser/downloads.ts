// Where the user's own downloads in the dedicated window go: web.browser.downloads_dir when set, else the system's
// Downloads folder as the system names it (Windows can move it, Linux names it in the user's language), else
// <home>/Downloads. A folder that does not exist is not used (no stray folder is made).
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { runPowerShell } from "../../core/powershell.js";

/** The Downloads known folder's id in the Windows registry. */
const WINDOWS_DOWNLOADS_ID = "{374DE290-123F-4565-9164-39C4925E467B}";
const SHELL_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer";
/** The Windows candidates, in order: User Shell Folders (variables expanded), then Shell Folders. */
export const WINDOWS_DOWNLOADS_EXPRESSIONS = [
  `[Environment]::ExpandEnvironmentVariables((Get-ItemPropertyValue -Path '${SHELL_KEY}\\User Shell Folders' -Name '${WINDOWS_DOWNLOADS_ID}'))`,
  `Get-ItemPropertyValue -Path '${SHELL_KEY}\\Shell Folders' -Name '${WINDOWS_DOWNLOADS_ID}'`,
];

export interface DownloadsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Windows: the candidate folders (default: WINDOWS_DOWNLOADS_EXPRESSIONS through powershellPaths). */
  windowsPaths?: () => Promise<string[]>;
  /** Reads a text file, undefined when it cannot (default: fs). */
  readText?: (path: string) => Promise<string | undefined>;
  isDir?: (path: string) => Promise<boolean>;
}

/**
 * Evaluates PowerShell expressions that give paths. The console code page would garble non-ASCII paths (a Korean
 * folder name under CP949), so each value comes back as base64 of its UTF-8 bytes, one per line ("-" when the
 * expression failed or gave nothing). Never rejects: a PowerShell that does not run gives no paths.
 */
export async function powershellPaths(expressions: string[], timeoutMs = 10_000): Promise<Array<string | undefined>> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    ...expressions.map((e) => `try { $v = [string](${e}); if ($v) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)) } else { '-' } } catch { '-' }`),
  ].join("\n");
  const r = await runPowerShell(script, { timeoutMs });
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  return expressions.map((_e, i) => decodePathLine(lines[i]));
}

/** One line of powershellPaths' output: base64 of UTF-8, or "-" (none). */
export function decodePathLine(line: string | undefined): string | undefined {
  if (!line || line === "-" || !/^[A-Za-z0-9+/]+=*$/.test(line)) return undefined;
  return Buffer.from(line, "base64").toString("utf8") || undefined;
}

const readText = async (p: string): Promise<string | undefined> => { try { return await readFile(p, "utf8"); } catch { return undefined; } };
const isDir = async (p: string): Promise<boolean> => { try { return (await stat(p)).isDirectory(); } catch { return false; } };

/** XDG_DOWNLOAD_DIR from the environment, else from ~/.config/user-dirs.dirs, with $HOME expanded. */
async function xdgDownloads(env: NodeJS.ProcessEnv, home: string, read: (p: string) => Promise<string | undefined>): Promise<string | undefined> {
  const expand = (v: string): string => v.replace(/^"(.*)"$/, "$1").replace(/\$\{HOME\}|\$HOME/g, home);
  if (env.XDG_DOWNLOAD_DIR) return expand(env.XDG_DOWNLOAD_DIR);
  const file = await read(join(env.XDG_CONFIG_HOME || join(home, ".config"), "user-dirs.dirs"));
  const line = file?.split(/\r?\n/).find((l) => /^\s*XDG_DOWNLOAD_DIR=/.test(l));
  return line ? expand(line.replace(/^\s*XDG_DOWNLOAD_DIR=/, "").trim()) : undefined;
}

/** The system's Downloads folder (see the file comment); web.browser.downloads_dir is the caller's to apply first. */
export async function downloadsFolder(o: DownloadsOptions = {}): Promise<string> {
  return (await findDownloadsFolder(o)).dir;
}

/**
 * The same, saying whether the folder is the <home>/Downloads fallback (the system named none that exists, or on
 * Windows PowerShell gave nothing): a caller that keeps the answer keeps only a found one, and asks again next time.
 */
export async function findDownloadsFolder(o: DownloadsOptions = {}): Promise<{ dir: string; fallback: boolean }> {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const dir = o.isDir ?? isDir;
  let candidates: Array<string | undefined> = [];
  if (platform === "win32") {
    candidates = o.windowsPaths ? await o.windowsPaths() : await powershellPaths(WINDOWS_DOWNLOADS_EXPRESSIONS);
  } else if (platform !== "darwin") {
    candidates = [await xdgDownloads(env, home, o.readText ?? readText)];
  }
  for (const c of candidates) if (c && await dir(c)) return { dir: c, fallback: false };
  // macOS names no other folder: ~/Downloads is the system's own there.
  return { dir: join(home, "Downloads"), fallback: platform !== "darwin" };
}
