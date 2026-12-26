import pkg from "../package.json" with { type: "json" };
import { BRAND } from "./brand.js";

export const VERSION: string = pkg.version;

declare const __SONBAL_BUILD__: string | undefined;
/**
 * Which build this is: the commit it was built from (`<short hash>`, `-dirty` with uncommitted changes), or what the
 * builder gave in <PREFIX>_BUILD (the Docker image, built without the repository's history). "source" when running
 * from the TypeScript sources (tests). VERSION alone does not tell two builds apart.
 */
export const BUILD: string = typeof __SONBAL_BUILD__ === "string" && __SONBAL_BUILD__ !== "" ? __SONBAL_BUILD__ : "source";
export const PROTOCOL = 1;
export const ACCEPTED_PROTOCOLS: readonly number[] = [1];
/** Version of the PC-to-hub link protocol (`/node/*`). */
export const NODE_PROTOCOL = 1;

/** Test-only: replaces the version a PC reports to its hub, so the attach e2e can drive a version mismatch. */
export const FAKE_VERSION_ENV = `${BRAND.envPrefix}_FAKE_VERSION`;

/**
 * The version this PC reports over the PC-to-hub link (`/node/hello`, `/node/pair`): VERSION, unless FAKE_VERSION_ENV
 * is set. That variable is read only by tests; nothing else (the daemon handshake, `status`) uses the fake value.
 */
export function linkVersion(env: NodeJS.ProcessEnv = process.env): string {
  return env[FAKE_VERSION_ENV] || VERSION;
}

/** The oldest 0.x minor whose PCs still work with this hub. Raise it (and NODE_PROTOCOL) when a release changes the link so that they do not. */
const LINK_SINCE_MINOR = 1;

/**
 * Whether two program versions may be attached: on 0.x the same minor, or minors from LINK_SINCE_MINOR up to this
 * program's own; otherwise the same major.
 */
export function compatibleVersions(a: string, b: string): boolean {
  const parse = (v: string) => v.split(/[-+]/)[0]!.split(".").map((n) => Number(n));
  const [aMaj, aMin] = parse(a), [bMaj, bMin] = parse(b);
  if ([aMaj, aMin, bMaj, bMin].some((n) => n === undefined || !Number.isInteger(n))) return false;
  if (aMaj !== bMaj) return false;
  if (aMaj !== 0 || aMin === bMin) return true;
  return Math.min(aMin!, bMin!) >= LINK_SINCE_MINOR && Math.max(aMin!, bMin!) <= Number(VERSION.split(".")[1]);
}
