import type { Config } from "../core/config.js";
import type { Notices } from "../core/notices.js";
import type { Vault } from "../core/vault.js";

/** Hub mode: the `--server` flag or `server.enabled` in config.yaml. */
export function serverMode(config: Config, argv: string[]): boolean {
  return argv.includes("--server") || config.server.enabled;
}

/**
 * `server.public_url` in origin form (scheme and lower-case host, a default port dropped, no trailing slash), so every
 * URL built from it, above all the protected resource `<base>/mcp`, is spelled one way; undefined when not set.
 */
export function publicBase(config: Config): string | undefined {
  const u = config.server.public_url.trim().replace(/\/+$/, "");
  if (u === "") return undefined;
  try { return new URL(u).origin; } catch { return u; }   // config validation admits only origins; kept as written otherwise
}

/** `server.listen` split into host and port (brackets around an IPv6 host are removed). */
export function listenAddress(config: Config): { host: string; port: number } {
  const v = config.server.listen;
  const i = v.lastIndexOf(":");
  return { host: v.slice(0, i).replace(/^\[|\]$/g, ""), port: Number(v.slice(i + 1)) };
}

const KEY_NOTICE_KIND = "server_master_key";

/**
 * In server mode with the master key in the data volume, records one notice (once, not on every restart)
 * that a backup of the volume holds both the key and the vault. Returns whether a notice was added.
 */
export async function noteVolumeKey(
  notices: Pick<Notices, "add" | "list">, hubMode: boolean, keyKind: string,
): Promise<boolean> {
  if (!hubMode || keyKind !== "file") return false;
  if (notices.list(1000).some((n) => n.kind === KEY_NOTICE_KIND)) return false;
  await notices.add({
    kind: KEY_NOTICE_KIND,
    message: "The master key is in the data volume; a backup of the volume holds both the key and the vault.",
  });
  return true;
}

/** `hub.url` in origin form (see `publicBase`); undefined when not set. */
export function hubUrl(config: Config): string | undefined {
  const u = config.hub.url.trim().replace(/\/+$/, "");
  if (u === "") return undefined;
  try { return new URL(u).origin; } catch { return u; }
}

/** This PC is attached to a hub: `hub.url` is set, it is not itself a hub, and pairing left a device token. */
export function attachedMode(config: Config, vault: Pick<Vault, "kvGet">): boolean {
  return hubUrl(config) !== undefined && !config.server.enabled
    && vault.kvGet("_internal.hub", "device_token") !== undefined;
}
