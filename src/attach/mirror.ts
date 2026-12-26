// The PC side of the settings mirror (design 6.9): the hub's config, user connectors, trade settings and locks are
// written into this PC's own files, so standalone mode answers with the hub's rules. Keys, audit records and pending
// approvals never travel. The copy is checked as a whole first (a copy that is not usable changes nothing). After that
// the parts apply independently (trade settings and locks, connector files, site rule files, config.yaml), so one failing part does not
// block the others; each file is replaced by temp + rename, and a failure is reported with its cause (a notice and the
// thrown error) while the parts that applied stay applied. Applies run one at a time.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Document, isMap, isScalar, parseDocument } from "yaml";
import { ID_PATTERN } from "../connectors/schema.js";
import { parseConfig } from "../core/config.js";
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import { LOCKABLE } from "../core/locks.js";
import type { Paths } from "../core/paths.js";
import { parseTradeSettings, type TradeSettings } from "../core/trade-settings.js";
import { SonbalError } from "../core/types.js";
import { ownSettings } from "./own-settings.js";

export interface Mirror {
  /** The hub's config.yaml; absent when the hub's file does not parse (this PC then keeps its own). */
  config_text?: string;
  trade_settings: TradeSettings;
  locks: Record<string, string>;
  /** User connector id -> its YAML text (built-in connectors are not sent). */
  connectors: Record<string, string>;
  /** User site rule id -> its YAML text (built-in rules are not sent). Absent from a hub that predates web rules. */
  web_rules: Record<string, string>;
  at: string;
}

export const MIRROR_MARKER = "# mirrored from hub";
/**
 * Sections of config.yaml that describe this PC, not the hub: they stay as the PC has them. The browser's path and the
 * downloads folder are paths on this machine (a hub's Linux path would leave a Windows PC without a browser); so are the
 * folders uploads may come from (a hub's would drop the PC user's own limit), and what only the user chooses, on that PC's
 * own What an AI may do page, about its browser and files (the hub's copy would undo the choice at the next connection).
 */
export const LOCAL_PATHS: string[][] = [
  ["server"], ["hub"], ["admin"], ["daemon"], ["timezone"], ["files", "dirs"], ["web", "browser", "path"], ["web", "browser", "downloads_dir"],
  ["browser", "upload_dirs"], ["browser", "sign_in"], ["browser", "secrets"], ["browser", "block_admin"], ["browser", "file_urls"], ["browser", "network_files"],
  ["browser", "cert_pass"], ["browser", "run"], ["browser", "engines"], ["web", "browser", "use"], ["web", "browser", "exclude"],
];
export const MIRROR_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ID = 64;
/** Names Windows will not use for a file, whatever the extension. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A connector id that can be written as a file on any PC: a schema id, at most 64 characters, not a Windows device name. */
export const mirrorableId = (id: string): boolean => ID_PATTERN.test(id) && id.length <= MAX_ID && !RESERVED.test(id);

export const mirrorFile = (p: Paths): string => join(p.state, "hub-mirror.json");
/** True once any hub copy was applied on this PC. */
export const mirrorApplied = (p: Paths): boolean => existsSync(mirrorFile(p));

const bad = (msg: string): SonbalError => new SonbalError("bad_request", `The hub's settings copy is not usable: ${msg}`);

/**
 * The hub's config text with this PC's machine-local sections kept from its own file, and with `own` (settings the user
 * chose on this PC's What an AI may do page) as the PC has them; one the PC's file no longer has follows the hub.
 */
export function mergeConfigText(hubText: string, pcText: string, own: readonly string[] = []): string {
  const hub = parseDocument(hubText.replace(/^\uFEFF/, ""));
  if (hub.errors.length) throw bad(`config.yaml: ${hub.errors[0]!.message.split("\n")[0]}`);
  const pc = parseDocument(pcText.replace(/^\uFEFF/, ""));
  const out = hub.contents === null || !isMap(hub.contents) ? new Document({}) : hub;
  // A PC file that does not parse has no sections worth keeping, but the hub's server/hub keys must not land here either.
  // A comment above the first key would go with that key if it is dropped below: keep it at the top of the file.
  const first = isMap(out.contents) ? out.contents.items[0]?.key : undefined;
  if (isScalar(first) && first.commentBefore) {
    out.commentBefore = [out.commentBefore, first.commentBefore].filter(Boolean).join("\n");
    first.commentBefore = undefined;
  }
  // A PC file that does not load is never overwritten: the edits in it would be lost, and its hub/admin sections with them.
  const pcCheck = pcText.trim() === "" ? undefined : parseConfig(pcText.replace(/^\uFEFF/, ""));
  if (pc.errors.length || (pcCheck && "errors" in pcCheck)) {
    const first = pc.errors[0]?.message.split("\n")[0] ?? (pcCheck && "errors" in pcCheck ? pcCheck.errors[0]?.message : undefined) ?? "unreadable";
    throw bad(`this PC's config.yaml has errors (${first}); fix it, the hub's config was not applied`);
  }
  for (const path of LOCAL_PATHS) {
    const mine = pc.getIn(path, true);
    // deleteIn throws when a parent is missing (a hub config without `files`): there is nothing to delete then.
    if (mine === undefined || mine === null) { if (out.hasIn(path)) out.deleteIn(path); }
    else out.setIn(path, mine);
  }
  for (const key of own) {
    const mine = pc.getIn(key.split("."), true);
    if (mine !== undefined && mine !== null) out.setIn(key.split("."), mine);
  }
  // An emptied parent ("files: {}") is harmless; the schema accepts it.
  const text = String(out);
  const r = parseConfig(text);
  if ("errors" in r) throw bad(`config.yaml: ${r.errors[0]!.message}`);
  return text;
}

/** Durable (temp file, fsync, rename), no .bak: the hub holds the source and sends it again. */
export function writeAtomic(file: string, text: string): void {
  writeDurable(file, text);
}

const read = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };

function check(m: unknown): { mirror: Mirror; skipped: string[] } {
  if (!m || typeof m !== "object" || Array.isArray(m)) throw bad("expected an object");
  const size = Buffer.byteLength(JSON.stringify(m));
  if (size > MIRROR_MAX_BYTES) throw bad(`it is ${size} bytes, over the ${MIRROR_MAX_BYTES} byte limit`);
  const o = m as Record<string, unknown>;
  if (o.config_text !== undefined && typeof o.config_text !== "string") throw bad("config_text is not text");
  if (typeof o.at !== "string") throw bad("at is missing");
  const locks = o.locks, connectors = o.connectors, webRules = o.web_rules ?? {};
  if (!locks || typeof locks !== "object" || Array.isArray(locks)) throw bad("locks must be an object");
  if (!connectors || typeof connectors !== "object" || Array.isArray(connectors)) throw bad("connectors must be an object");
  if (!webRules || typeof webRules !== "object" || Array.isArray(webRules)) throw bad("web_rules must be an object");
  // One bad connector or rule entry is skipped and reported; it does not stop the rest of the copy.
  const good: Record<string, string> = {}, goodRules: Record<string, string> = {}, skipped: string[] = [];
  for (const [id, text] of Object.entries(connectors)) {
    if (mirrorableId(id) && typeof text === "string") good[id] = text; else skipped.push(id.slice(0, 80));
  }
  for (const [id, text] of Object.entries(webRules)) {
    if (mirrorableId(id) && typeof text === "string") goodRules[id] = text; else skipped.push(`web rule ${id.slice(0, 80)}`);
  }
  return {
    mirror: {
      ...(o.config_text !== undefined ? { config_text: o.config_text } : {}), at: o.at,
      connectors: good, web_rules: goodRules, locks: locks as Record<string, string>, trade_settings: parseTradeSettings(o.trade_settings),
    },
    skipped,
  };
}

/** Connector or site rule files in `dir` that an earlier mirror wrote (first line is the marker). */
export function mirroredFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith(".yaml")) continue;
    const text = read(join(dir, n));
    if (text !== undefined && text.split(/\r?\n/, 1)[0] === MIRROR_MARKER) out.set(n.slice(0, -5), join(dir, n));
  }
  return out;
}

const chains = new WeakMap<Core, Promise<unknown>>();

/** Writes the hub's settings into this PC. Idempotent: applying the same copy again changes nothing. One apply at a time. */
export function applyMirror(core: Core, raw: unknown): Promise<{ changed: string[] }> {
  const run = (chains.get(core) ?? Promise.resolve()).then(() => applyNow(core, raw));
  chains.set(core, run.catch(() => undefined));
  return run;
}

async function applyNow(core: Core, raw: unknown): Promise<{ changed: string[] }> {
  const changed: string[] = [];
  const failures: string[] = [];
  const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const fail = async (part: string, e: unknown): Promise<void> => { failures.push(`${part}: ${why(e)}`); };
  const p = core.paths;
  let m: Mirror;
  try {
    const c = check(raw);
    m = c.mirror;
    if (c.skipped.length > 0) await report(core, [`entries skipped (not usable on every PC): ${c.skipped.join(", ")}`]);
  } catch (e) { await report(core, [why(e)]); throw e; }

  // Trade settings and locks go through their stores (serialized, and a lock change re-applies the config overlay).
  try {
    if (core.vault.state === "locked") throw new SonbalError("vault_locked", `The vault is locked: ${core.vault.lockedReason ?? "unknown reason"}`);
    let current: string | undefined;
    try { current = JSON.stringify(core.tradeSettings.get()); } catch { /* unreadable: replaced */ }
    if (current !== JSON.stringify(m.trade_settings)) { await core.tradeSettings.set(m.trade_settings); changed.push("trade_settings"); }
    const want = new Set(Object.keys(LOCKABLE).filter((k) => Object.hasOwn(m.locks, k)));
    const have = new Set(Object.keys(core.locks.get()));
    for (const k of want) if (!have.has(k)) { await core.locks.set(k, true); if (!changed.includes("locks")) changed.push("locks"); }
    for (const k of have) if (!want.has(k)) { await core.locks.set(k, false); if (!changed.includes("locks")) changed.push("locks"); }
  } catch (e) { await fail("trade settings and locks", e); }

  // Connector files.
  try {
    mkdirSync(p.connectors, { recursive: true });
    const had = mirroredFiles(p.connectors);
    let any = false;
    for (const [id, text] of Object.entries(m.connectors)) {
      const file = join(p.connectors, `${id}.yaml`);
      const next = `${MIRROR_MARKER}\n${text}`;
      if (read(file) === next) continue;
      writeAtomic(file, next);
      any = true;
    }
    for (const [id, file] of had) {
      if (Object.hasOwn(m.connectors, id)) continue;
      rmSync(file, { force: true });
      any = true;
    }
    if (any) { changed.push("connectors"); core.registry.load(); }
  } catch (e) { await fail("connectors", e); }

  // Site rule files: written like connectors, then the rules are read again.
  try {
    const had = mirroredFiles(p.web);
    let any = false;
    if (Object.keys(m.web_rules).length > 0) mkdirSync(p.web, { recursive: true });
    for (const [id, text] of Object.entries(m.web_rules)) {
      const file = join(p.web, `${id}.yaml`);
      const next = `${MIRROR_MARKER}
${text}`;
      if (read(file) === next) continue;
      writeAtomic(file, next);
      any = true;
    }
    for (const [id, file] of had) {
      if (Object.hasOwn(m.web_rules, id)) continue;
      rmSync(file, { force: true });
      any = true;
    }
    if (any) { changed.push("web_rules"); core.webRules.reload(); }
  } catch (e) { await fail("web rules", e); }

  // config.yaml (a copy without it keeps this PC's own).
  try {
    if (m.config_text !== undefined) {
      const merged = mergeConfigText(m.config_text, read(p.config) ?? "", ownSettings(p));
      if (read(p.config) !== merged) { writeAtomic(p.config, merged); changed.push("config"); core.config.reload(); }
    }
  } catch (e) { await fail("config.yaml", e); }
  finally { core.config.reapplyOverlay(); }

  if (failures.length === 0) {
    try { mkdirSync(p.state, { recursive: true }); writeAtomic(mirrorFile(p), JSON.stringify({ at: m.at })); } catch (e) { failures.push(`state: ${why(e)}`); }
  }
  if (failures.length > 0) {
    await report(core, failures);
    throw new Error(`the hub's settings were applied only in part (${changed.join(", ") || "nothing"}); ${failures.join("; ")}`);
  }
  return { changed };
}

async function report(core: Core, causes: string[]): Promise<void> {
  const message = `The hub's settings could not be fully applied on this PC: ${causes.join("; ")}`;
  try { await core.notices.add({ kind: "hub_mirror_failed", message }); } catch (e) { core.log.error(`notice failed: ${e instanceof Error ? e.message : String(e)}`); }
}
