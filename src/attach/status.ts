// `hub status` on an attached PC: the daemon's view of the link, as one object. The state is "standalone" while the hub
// cannot be reached or is refused (src/attach/fallback.ts; with hub.fallback local this PC then answers on its own, with
// fail its calls fail), else "attached". The hub's version comes from a fresh /node/hello (3 s at most); when that fails
// the status says why instead of leaving it out silently. A daemon that is not attached while the settings say it should
// be (a locked vault at its start, or an attach after it started) says so in `note` instead of a bare "not attached".
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";
import { attachedMode, hubUrl } from "../server/mode.js";
import { hello, HUB_NS } from "./attach.js";
import type { Fallback } from "./fallback.js";
import type { HomeState } from "./home-link.js";
import type { JobClientState } from "./jobs.js";

export interface HubStatus {
  state: "attached" | "standalone" | "not attached";
  hub?: string;
  /** hub.fallback: whether this PC answers on its own (local) or fails (fail) while standalone. */
  fallback?: "local" | "fail";
  /** Not attached although hub.url is set: why, and what to do. */
  note?: string;
  node_id?: string;
  /** The job stream: up or down. */
  link?: JobClientState;
  /** The encrypted home link: up (requests go to home_address), down, no address (the hub names none), off. */
  way?: HomeState;
  home_address?: string;
  /** When the hub last sent anything on the job stream (ISO time). */
  last_signal?: string;
  hub_version?: string;
  /** The hub's build (src/version.ts BUILD), when it says it. */
  hub_build?: string;
  /** Why hub_version is missing. */
  hub_version_note?: string;
  /** Tool calls this daemon relayed to the hub since it started. */
  relayed: number;
  /** Client sessions answered on this PC on its own that are still open (they stay so until their client restarts). */
  local_sessions?: number;
  /** While standalone: since when (ISO time) and why. */
  standalone_since?: string;
  cause?: string;
}

export interface StatusSources {
  core: Core;
  /** The daemon runs attached (decided at its start); false gives the not-attached status with its reason. */
  attached?: boolean;
  jobs: () => { readonly state: JobClientState; readonly lastSignal: number | undefined } | undefined;
  fallback?: Pick<Fallback, "active" | "since" | "cause" | "localSessions">;
  relayed: () => number;
  /** The encrypted home link of this daemon. */
  home?: () => { readonly state: HomeState; readonly where: string | undefined } | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Why a daemon with hub.url set is not attached, and what to do; undefined when hub.url is not set. */
function notAttachedNote(core: Core, base: string): string {
  const v = core.vault;
  if (v.state !== "unlocked") {
    return `hub.url is set, but the vault was ${v.state}${v.lockedReason ? ` (${v.lockedReason})` : ""} when the daemon started, so it could not use this PC's pairing. `
      + `Open the vault (\`${BRAND.cli} doctor\`), then restart the daemon (\`${BRAND.cli} stop\`; it starts again on the next call).`;
  }
  if (attachedMode(core.config.get(), v)) return `attached in settings; restart the daemon to use the hub (\`${BRAND.cli} stop\`; it starts again on the next call).`;
  return `hub.url is set, but this PC holds no pairing for it; run \`${BRAND.cli} attach ${base}\` with a pairing code from the hub.`;
}

export async function hubStatus(s: StatusSources): Promise<HubStatus> {
  const base = hubUrl(s.core.config.get());
  if (base === undefined) return { state: "not attached", relayed: 0 };
  if (s.attached === false) return { state: "not attached", hub: base, note: notAttachedNote(s.core, base), relayed: 0 };
  const iso = (ms: number): string => new Date(ms).toISOString();
  const jobs = s.jobs();
  const standalone = s.fallback?.active === true;
  const nodeId = s.core.vault.kvGet(HUB_NS, "node_id")?.value;
  const out: HubStatus = {
    state: standalone ? "standalone" : "attached", hub: base, fallback: s.core.config.get().hub.fallback, ...(nodeId ? { node_id: nodeId } : {}),
    ...(jobs ? { link: jobs.state } : {}), ...(s.home?.() ? { way: s.home()!.state, ...(s.home()!.where !== undefined ? { home_address: s.home()!.where! } : {}) } : {}), ...(jobs?.lastSignal !== undefined ? { last_signal: iso(jobs.lastSignal) } : {}),
    relayed: s.relayed(), local_sessions: s.fallback?.localSessions ?? 0,
    ...(standalone && s.fallback?.since !== undefined ? { standalone_since: iso(s.fallback.since) } : {}),
    ...(standalone && s.fallback?.cause ? { cause: s.fallback.cause } : {}),
  };
  const f = s.fetch ?? fetch;
  const ms = s.timeoutMs ?? 3_000;
  try {
    // The hello helper has its own (longer) limit; this wrapper's signal replaces it.
    const h = await hello(base, (u, i) => f(u, { ...i, signal: AbortSignal.timeout(ms) }));
    out.hub_version = h.hub_version;
    if (h.hub_build !== undefined) out.hub_build = h.hub_build;
  } catch (e) {
    out.hub_version_note = `the hub did not answer (${errorText(e).replace(/^The hub at \S+ cannot be reached \((.*)\)\.$/, "$1")})`;
  }
  return out;
}
