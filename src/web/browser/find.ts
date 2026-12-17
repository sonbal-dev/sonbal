// Finds an installed Chrome, Edge or Chromium for the dedicated browser window (`web.browser.path`, configPath, wins), or
// the user's own browser of a given kind to start for its extension.
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

export type BrowserKind = "chrome" | "edge" | "chromium";
export interface FoundBrowser { path: string; kind: BrowserKind }

export interface FindOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  /** `web.browser.path`: used as is when set (and present); no other browser is tried then. */
  configPath?: string;
  /** Only a browser of this kind (the user's own browser of a paired extension); ignored with configPath. */
  kind?: BrowserKind;
}

/** The kind of a browser named by its executable path. */
export function kindOf(path: string): BrowserKind {
  const name = path.replace(/\\/g, "/").toLowerCase();
  if (/edge/.test(name)) return "edge";
  if (/chromium/.test(name)) return "chromium";
  return "chrome";
}

function windowsCandidates(env: NodeJS.ProcessEnv): FoundBrowser[] {
  const pf = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = env.LOCALAPPDATA || env.LocalAppData;
  const chrome = ["Google", "Chrome", "Application", "chrome.exe"];
  const edge = ["Microsoft", "Edge", "Application", "msedge.exe"];
  return [
    { path: win32.join(pf, ...chrome), kind: "chrome" },
    { path: win32.join(pf86, ...chrome), kind: "chrome" },
    ...(local ? [{ path: win32.join(local, ...chrome), kind: "chrome" as const }] : []),
    { path: win32.join(pf86, ...edge), kind: "edge" },
    { path: win32.join(pf, ...edge), kind: "edge" },
  ];
}

const MAC: FoundBrowser[] = [
  { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", kind: "chrome" },
  { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", kind: "edge" },
];

// Distributions name the same browsers differently (google-chrome-stable, chromium-browser on Ubuntu).
const LINUX_NAMES: Array<[string, BrowserKind]> = [
  ["google-chrome", "chrome"], ["google-chrome-stable", "chrome"],
  ["chromium", "chromium"], ["chromium-browser", "chromium"],
  ["microsoft-edge", "edge"], ["microsoft-edge-stable", "edge"],
];

function linuxCandidates(env: NodeJS.ProcessEnv): FoundBrowser[] {
  const dirs = (env.PATH ?? "").split(":").filter(Boolean);
  const out: FoundBrowser[] = [];
  for (const [name, kind] of LINUX_NAMES) for (const d of dirs) out.push({ path: posix.join(d, name), kind });
  return out;
}

/** The browser to launch, or undefined when none is installed (or `configPath` points nowhere). */
export function findBrowser(o: FindOptions = {}): FoundBrowser | undefined {
  const exists = o.exists ?? existsSync;
  if (o.configPath) return exists(o.configPath) ? { path: o.configPath, kind: kindOf(o.configPath) } : undefined;
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const list = platform === "win32" ? windowsCandidates(env) : platform === "darwin" ? MAC : linuxCandidates(env);
  return list.find((c) => (o.kind === undefined || c.kind === o.kind) && exists(c.path));
}
