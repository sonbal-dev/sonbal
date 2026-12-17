// Opens an address in the user's default browser. Tests that run a real daemon set <ENVPREFIX>_OPENER=fake
// (test-only, see urlOpener), so no browser starts and the addresses can be read back.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import type { Paths } from "../core/paths.js";

/** The command that opens `url` on a platform (no shell, so the address is never interpreted). */
export function openCommand(url: string, platform: NodeJS.Platform): { file: string; args: string[] } {
  if (platform === "win32") return { file: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  if (platform === "darwin") return { file: "open", args: [url] };
  return { file: "xdg-open", args: [url] };
}

/** True when the opener started. It cannot tell whether a browser then really showed the page. */
export function openUrl(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const { file, args } = openCommand(url, platform);
      const child = spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => { child.unref(); resolve(true); });
    } catch {
      resolve(false);
    }
  });
}

/** The environment variable that selects the fake opener. Test-only: the attach e2e reads what it recorded. */
export const OPENER_ENV = `${BRAND.envPrefix}_OPENER`;
/** Where the fake opener records each address, one JSON line `{ts, url}` (under the home's state folder). */
export const fakeOpenedFile = (p: Paths): string => join(p.state, "opened-fake.jsonl");

/** The daemon's opener: openUrl, or with OPENER_ENV=fake (test-only) one that appends to state/opened-fake.jsonl. */
export function urlOpener(p: Paths, env: NodeJS.ProcessEnv = process.env): (url: string) => Promise<boolean> {
  if (env[OPENER_ENV] !== "fake") return (url) => openUrl(url);
  const file = fakeOpenedFile(p);
  return async (url) => {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), url })}\n`, "utf8");
    return true;
  };
}
