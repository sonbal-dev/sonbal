// `detach`: this PC leaves its hub (plan Task 10). The hub is told best-effort (POST /node/detach, at most 3 s: a hub that
// cannot be reached never holds the PC back), then everything this PC kept of the pairing goes: the device token, node id
// and pinned key (`_internal.hub`), `hub.url`, the settings-copy and standalone state, and the logon autostart. The
// caller restarts the daemon standalone. Connector files the hub's settings copy wrote stay (the user may remove them).
import { rmSync } from "node:fs";
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { attachedMode, hubUrl } from "../server/mode.js";
import { AttachError, DETACH_TIMEOUT_MS, HUB_NS, tellHubDetached, withHubUrl, writeConfig, writeHub, type HubValues } from "./attach.js";
import type { AutostartRunner } from "./autostart.js";
import { standaloneFile } from "./fallback.js";
import { mirroredFiles, mirrorFile } from "./mirror.js";

/** The hub gets this long to take the news; local removal never waits longer. */
export { DETACH_TIMEOUT_MS };

export interface DetachReport {
  hub: string;
  node_id?: string;
  /** True when the hub confirmed it revoked this PC. */
  hub_told: boolean;
  /** Why the hub was not told (or what it said), when it was not. */
  hub_note?: string;
  /** "removed", or why it was not. */
  autostart: "removed" | string;
  /** Connector ids the hub's settings copy wrote; their files stay on this PC. */
  mirrored_connectors: string[];
  restarted: boolean;
}

export interface DetachDeps {
  core: Core;
  autostart: AutostartRunner;
  fetch?: typeof fetch;
  /** Ends the running daemon's link to the hub (its job client would meet the revoked token) before anything is removed. */
  beforeSwitch?: () => void;
  timeoutMs?: number;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Steps: check, stop the link, tell the hub, remove the pairing, remove the state files, remove autostart. Rejects with AttachError. */
export async function detach(deps: DetachDeps): Promise<DetachReport> {
  const { core } = deps;
  const config = core.config.get();
  const base = hubUrl(config);
  const token = core.vault.kvGet(HUB_NS, "device_token")?.value;
  const nodeId = core.vault.kvGet(HUB_NS, "node_id")?.value;
  if (base === undefined && token === undefined) {
    throw new AttachError("This PC is not attached to a hub.", [`${BRAND.cli} attach <hub address>`]);
  }
  if (core.vault.state !== "unlocked") {
    throw new AttachError(`The vault is ${core.vault.state}${core.vault.lockedReason ? ` (${core.vault.lockedReason})` : ""}, so the pairing cannot be removed from it.`, [`${BRAND.cli} doctor`]);
  }
  // A config that cannot take the change stops everything before the hub is told.
  const configText = base === undefined ? undefined : withHubUrl(core, null);

  deps.beforeSwitch?.();
  const hub = base ?? "(no hub.url set)";
  let told: { told: boolean; note?: string };
  if (base !== undefined && token !== undefined) told = await tellHubDetached(base, token, deps.fetch ?? fetch, deps.timeoutMs ?? DETACH_TIMEOUT_MS);
  else told = { told: false, note: base === undefined ? "hub.url was not set" : "no device token was kept" };

  // The token first: without it this PC is no longer attached, whatever fails after.
  const none: HubValues = { device_token: undefined, node_id: undefined, hub_key: undefined };
  try { await writeHub(core, none); } catch (e) { throw new AttachError(`Removing the pairing from the vault failed: ${errorText(e)}`, [`${BRAND.cli} doctor`]); }
  if (configText !== undefined) writeConfig(core, configText);
  for (const file of [mirrorFile(core.paths), standaloneFile(core.paths)]) {
    try { rmSync(file, { force: true }); } catch (e) { core.log.warn(`removing ${file} failed: ${errorText(e)}`); }
  }
  let autostart: DetachReport["autostart"] = "removed";
  try { await deps.autostart.unregister(); } catch (e) {
    autostart = `not removed: ${errorText(e)}`;
    core.log.warn(`removing autostart failed: ${errorText(e)}`);
  }
  const mirrored = [...mirroredFiles(core.paths.connectors).keys()].sort();
  core.log.info(`detached from the hub at ${hub}${nodeId ? ` (node ${nodeId})` : ""}; the hub ${told.told ? "was told" : `was not told (${told.note})`}`);
  return {
    hub, ...(nodeId ? { node_id: nodeId } : {}), hub_told: told.told, ...(told.note ? { hub_note: told.note } : {}),
    autostart, mirrored_connectors: mirrored, restarted: false,
  };
}
