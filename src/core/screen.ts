// Whether a person can see windows on this machine. It decides what a hub does itself (design 2026-12-23-one-mode): a hub
// on someone's PC shows pages and uses their browser like any PC; one in a container on a NAS leaves that to attached PCs.
// Nothing else sets the two apart: there is no separate hub mode for the browser.
import { BRAND } from "../brand.js";

/** `none` says there is no screen (tests of a hub without one; a server that has a display nobody watches). */
export const SCREEN_ENV = `${BRAND.envPrefix}_SCREEN`;

export function hasScreen(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env[SCREEN_ENV] === "none") return false;
  return platform === "win32" || platform === "darwin" || Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY);
}

/** The routes of a client on this machine; the others come from elsewhere (an app over the internet, an attached PC). */
export const onThisComputer = (route: string): boolean => route === "local" || route === "cli" || route === "admin";
