// The hub side of the settings mirror (design 6.9): a snapshot of the settings an attached PC should follow, sent when
// a PC connects and again (at most once a second) after a change. It never carries keys, audit records or pending approvals.
import { readFileSync } from "node:fs";
import { mirrorableId, MIRROR_MAX_BYTES, type Mirror } from "../attach/mirror.js";
import { parseConfig } from "../core/config.js";
import type { Core } from "../core/index.js";
import { realTimers, type JobHub, type JobTimers } from "./jobs.js";

export const MIRROR_DEBOUNCE_MS = 1000;

const read = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };

/** The user connectors the registry loaded (a file that fails to load is not sent), by their schema ids. */
function userConnectors(core: Core): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of core.registry.userDefinitions()) {
    if (!mirrorableId(c.def.id)) { core.log.warn(`connector ${c.def.id.slice(0, 80)} is not sent to attached PCs (its id is too long or a reserved file name)`); continue; }
    const t = read(c.source);
    if (t !== undefined) out[c.def.id] = t;
  }
  return out;
}

/** The user site rules that loaded, by id. */
function userWebRules(core: Core): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of core.webRules.userDefinitions()) {
    if (!mirrorableId(r.id)) { core.log.warn(`site rule ${r.id.slice(0, 80)} is not sent to attached PCs (its id is too long or a reserved file name)`); continue; }
    out[r.id] = r.text;
  }
  return out;
}

/** The last config text that parsed, per core: a file that is briefly broken is not sent. */
const lastGood = new WeakMap<Core, string>();

function configText(core: Core): string | undefined {
  const text = read(core.paths.config);
  if (text === undefined) return "";
  if (!("errors" in parseConfig(text.replace(/^\uFEFF/, "")))) { lastGood.set(core, text); return text; }
  return lastGood.get(core);   // undefined: the PC keeps its own config.yaml
}

/** Throws when the vault is locked (trade settings cannot be read then) or the copy is over the size cap. */
export function buildMirror(core: Core): Mirror {
  const text = configText(core);
  const m: Mirror = {
    ...(text !== undefined ? { config_text: text } : {}),
    trade_settings: core.tradeSettings.get(),
    locks: core.locks.get(),
    connectors: userConnectors(core),
    web_rules: userWebRules(core),
    at: new Date(core.clock.now()).toISOString(),
  };
  const size = Buffer.byteLength(JSON.stringify(m));
  if (size > MIRROR_MAX_BYTES) throw new Error(`the settings copy is ${size} bytes, over the ${MIRROR_MAX_BYTES} byte limit; it was not sent`);
  return m;
}

/** What the last broadcast said, without its time: a change that leaves the copy as it was is not sent again. */
const lastBroadcast = new WeakMap<Core, string>();
const contentOf = (m: Mirror): string => JSON.stringify({ ...m, at: "" });

/** Sends the copy to one PC that just connected. A failure is logged; the PC keeps what it has. */
export function sendMirrorTo(core: Core, send: (event: "mirror", data: unknown) => void): void {
  try {
    const m = buildMirror(core);
    if (contentOf(m) !== lastBroadcast.get(core)) lastBroadcast.delete(core);   // this PC has another copy than the others: the next one goes to all
    send("mirror", m);
  } catch (e) { core.log.warn(`hub settings could not be sent to a PC: ${e instanceof Error ? e.message : String(e)}`); }
}

/** Sends the copy to every connected PC after config, connector, trade-settings or lock changes (debounced). Returns the stop function. */
export function startMirrorBroadcast(core: Core, jobs: JobHub, timers: JobTimers = realTimers, debounceMs = MIRROR_DEBOUNCE_MS): () => void {
  let cancel: (() => void) | undefined;
  const schedule = (): void => {
    cancel?.();
    cancel = timers.after(() => {
      cancel = undefined;
      try {
        const m = buildMirror(core), content = contentOf(m);
        if (content === lastBroadcast.get(core)) return;
        jobs.broadcast("mirror", m);
        lastBroadcast.set(core, content);
      } catch (e) { core.log.warn(`hub settings could not be sent to PCs: ${e instanceof Error ? e.message : String(e)}`); }
    }, debounceMs);
  };
  core.config.on("change", schedule);
  core.registry.on("changed", schedule);
  core.webRules.on("changed", schedule);
  core.settingsEvents.on("trade", schedule);
  core.settingsEvents.on("locks", schedule);
  return () => {
    cancel?.();
    core.config.off("change", schedule);
    core.registry.off("changed", schedule);
    core.webRules.off("changed", schedule);
    core.settingsEvents.off("trade", schedule);
    core.settingsEvents.off("locks", schedule);
  };
}
