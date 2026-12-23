// `remote on` and `remote off` (design 2026-12-23-one-mode 4): turns remote access of this machine on or off. It writes the
// server settings and the logon start; everything else about this Sonbal stays as it was. The tunnel that carries the public
// address here (Tailscale Funnel, Cloudflare Tunnel) is the user's: only its next step is named.
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { attachedLink, AttachError, writeConfig } from "../attach/attach.js";
import type { AutostartRunner } from "../attach/autostart.js";
import { BRAND } from "../brand.js";
import { DEFAULT_CONFIG, editConfigText } from "../core/config.js";
import type { Core } from "../core/index.js";
import { listenAddress, publicBase } from "./mode.js";

export interface RemoteReport {
  on: boolean; address?: string; mcp?: string; listen?: string; port?: number;
  autostart?: "registered" | "removed" | string;
  /** What the user runs next so the address reaches this machine, when its kind is known. */
  tunnel?: string;
}

/** The address as an https origin (http for this machine only). */
export function remoteAddress(raw: string): string {
  const t = raw.trim();
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`); } catch { throw new AttachError(`"${raw}" is not an address.`, [`${BRAND.cli} remote on https://my-pc.example.ts.net`]); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new AttachError("The address must start with https:// (keys and answers cross the internet).");
  if (u.username || u.password || u.search || u.hash || !/^\/(mcp\/?)?$/.test(u.pathname)) throw new AttachError("Give the address alone, without a path, a password or a query.");
  return u.origin;
}

const inUse = (host: string, port: number): Promise<boolean> => new Promise((resolve) => {
  const s = createServer();
  s.once("error", () => resolve(true));
  s.listen(port, host, () => s.close(() => resolve(false)));
});

function edit(core: Core, set: Array<[string[], unknown]>): void {
  let text = "";
  try { text = readFileSync(core.paths.config, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new AttachError(`Cannot read config.yaml: ${(e as Error).message}`);
  }
  for (const [path, value] of set) {
    const r = editConfigText(text, path, value);
    if ("errors" in r) throw new AttachError(`config.yaml cannot take ${path.join(".")} (${r.errors.map((e) => e.message).join("; ")}).`, [`Fix config.yaml (\`${BRAND.cli} doctor\` shows the problem), then try again.`]);
    text = r.text;
  }
  writeConfig(core, text);
}

function tunnelStep(address: string, port: number): string | undefined {
  if (address.endsWith(".ts.net")) return `tailscale funnel --bg ${port}`;
  return undefined;
}

export function remoteStatus(core: Core): RemoteReport {
  const c = core.config.get();
  if (!c.server.enabled) return { on: false };
  const { port } = listenAddress(c), address = publicBase(c);
  return { on: true, listen: c.server.listen, port, ...(address !== undefined ? { address, mcp: `${address}/mcp` } : {}) };
}

/** `ownPort`: the port this daemon answers on now, which is free once it restarts. */
export async function remoteOn(core: Core, raw: string, o: { autostart: AutostartRunner; command: string[]; ownPort?: number }): Promise<RemoteReport> {
  if (attachedLink(core) !== undefined) throw new AttachError("This PC is attached to a hub: apps reach it through that hub's address already.", [`${BRAND.cli} detach`]);
  const address = remoteAddress(raw);
  const now = core.config.get().server;
  // Only this machine's tunnel has to reach it. A listen address the user set stays.
  const listen = now.listen === DEFAULT_CONFIG.server.listen ? "127.0.0.1:7662" : now.listen;
  const { host, port } = listenAddress({ ...core.config.get(), server: { ...now, listen } });
  if (port !== o.ownPort && await inUse(host, port)) {
    throw new AttachError(`Port ${port} is used by another program, and a tunnel needs one fixed port. Nothing was changed.`, [`Set server.listen: "127.0.0.1:<free port>" in config.yaml, then run this again.`]);
  }
  edit(core, [[["server", "enabled"], true], [["server", "listen"], listen], [["server", "public_url"], address]]);
  let autostart: string = "registered";
  try { await o.autostart.register(o.command); } catch (e) { autostart = `not registered: ${(e as Error).message}`; core.log.warn(`remote on: ${autostart}`); }
  const tunnel = tunnelStep(address, port);
  return { ...remoteStatus(core), autostart, ...(tunnel !== undefined ? { tunnel } : {}) };
}

/** The address stays in config.yaml, and the owner password and connected apps in the vault, for the next `remote on`. */
export async function remoteOff(core: Core, o: { autostart: AutostartRunner }): Promise<RemoteReport> {
  edit(core, [[["server", "enabled"], false]]);
  let autostart = "removed";
  try { await o.autostart.unregister(); } catch (e) { autostart = `not removed: ${(e as Error).message}`; }
  return { on: false, autostart };
}
