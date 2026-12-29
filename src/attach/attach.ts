// `attach`: this PC pairs with the user's hub (design 6.5, plan Task 9). The steps run in this order:
//   1. POST /node/hello: the version check (and the hub's transport public key);
//   2. POST /node/pair with the pairing code: a node id, a device token and the hub's transport key;
//   3. the token, node id and key are kept in the vault's internal kv `_internal.hub` (plan ruling 1): the key is pinned;
//   4. keys: each one sealed to the pinned key and sent with the hub command `secret-set-sealed`; a key the hub already
//      has is a clash and stays the hub's unless named in `overwrite`; with `move` the PC copies the hub confirmed are
//      deleted once step 7 is done (the default `keep` leaves them, as the design says);
//   5. this PC's own user connectors go to the hub (`connector-add-def`), with the same clash rule; keys of a connector
//      the hub did not have yet go right after it arrives;
//   6. the settings whose values differ between this PC's config.yaml and the hub's are listed (the hub's win, ruling 5);
//   7. `hub.url` is written into config.yaml;
//   8. the daemon is registered to start at logon (AutostartRunner);
//   9. the daemon restarts in attached mode (the caller's restart step).
// A step from 4 to 7 that stops the attach puts the previous `_internal.hub` values back, so the PC keeps the hub
// settings it had. Key values cross the link only sealed; before every sealing step the hub's current key (from
// /node/hello) is compared with the pinned one, and a different key stops the step with "the hub's key changed".
import type { Press, Verdict } from "../filter/actions.js";
import type { Cut, Gate, PiecesAnswer } from "../filter/filter.js";
import { hasRemoteMcp, MCP_CALL, type HubCatalog } from "./mcp-jobs.js";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { BRAND } from "../brand.js";
import { editConfigText, parseConfig, type Config } from "../core/config.js";
import { writeDurable } from "../core/durable.js";
import type { Core } from "../core/index.js";
import {
  BROWSER_CAPABILITIES, BROWSER_CONTROL, NODE_CLI_PATH, NODE_FILTER_PATH, NODE_MCP_CATALOG_PATH, NODE_PREFIX, NODE_PUSH_PATH, OWN_BROWSER_CAPABILITY, PUSH_BODY_MAX_BYTES, WEB_CONVERT, PUSH_DOMAINS_MAX, USER_STEP, WEB_FETCH_CAPABILITY, type NodePush,
} from "../node-link.js";
import { NUDGE_JOB, NUDGE_WINDOW } from "../rooms/nudge/spec.js";
import { attachedMode, hubUrl } from "../server/mode.js";
import { seal, sealContext } from "../server/transport-key.js";
import { linkVersion, NODE_PROTOCOL } from "../version.js";
import type { AutostartRunner } from "./autostart.js";
import { standaloneFile } from "./fallback.js";
import { browserAvailable } from "../mcp/tools/browser/common.js";
import { findBrowser, type FoundBrowser } from "../web/browser/find.js";
import { FAKE_RENDERER_ID } from "../web/fake-renderer.js";
import type { LoginHosts } from "../web/login-hosts.js";
import type { Renderer } from "../web/render-types.js";
import { SITE_KEPT_NOTE, SITE_NS } from "../core/site.js";
import { LOCAL_PATHS, MIRROR_MARKER, mirrorFile } from "./mirror.js";
import { ownSettings } from "./own-settings.js";
import { errorText, isRecord } from "../core/util.js";

/** A screen's texts: up to four models, ten seconds each. */
const PIECES_TIMEOUT_MS = 45_000;

/** The vault's internal kv namespace that holds this PC's pairing (plan ruling 1). */
export const HUB_NS = "_internal.hub";
const HUB_KEYS = ["device_token", "node_id", "hub_key"] as const;
/** The jobs this PC does for its hub (src/attach/handlers.ts). */
export const PC_CAPABILITIES = ["notify", "save_file", "open_url", "read_file"];

/**
 * What this PC can do now, advertised to the hub: the jobs above, `web.fetch` and `web.convert` always, `browser.read` and `browser.open`
 * when a browser extension is paired or a browser is found, and `browser.own` when an extension is paired (that
 * browser holds the user's sign-ins). A PC does not advertise what it cannot do. The test-only fake renderer
 * (RENDERER_ENV=fake) counts as a browser.
 */
export function pcCapabilities(
  core: Pick<Core, "config"> & { control?: Core["control"]; clock?: Core["clock"]; extension: { paired(): boolean }; renderers?: Pick<Renderer, "id">[]; registry?: Pick<Core["registry"], "list"> },
  find: (o: { configPath?: string }) => FoundBrowser | undefined = findBrowser,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const out = [...PC_CAPABILITIES, WEB_FETCH_CAPABILITY, WEB_CONVERT];
  const extension = core.extension.paired();
  const configPath = core.config.get().web.browser.path;
  const fake = core.renderers?.some((r) => r.id === FAKE_RENDERER_ID) === true;
  if (extension || fake || find(configPath ? { configPath } : {}) !== undefined) out.push(...BROWSER_CAPABILITIES);
  if (extension) out.push(OWN_BROWSER_CAPABILITY);
  if (core.registry !== undefined && hasRemoteMcp({ registry: core.registry as Core["registry"] })) out.push(MCP_CALL);
  // browser.control needs a gate (never a hub, never the fake renderer) and a real browser behind it, and the PC's
  // `hub.browser_control` not turned off (M9: the user refuses the hub's sessions this PC's browser).
  if (core.config.get().hub.browser_control && core.clock !== undefined && browserAvailable({ control: core.control, config: core.config, clock: core.clock, extension: core.extension }, find)) out.push(BROWSER_CONTROL, USER_STEP);
  // Waking an AI by a line in its chat: in the browser (which needs control of it), in a program's window on Windows.
  if (core.config.get().hub.browser_control) {
    const windows = platform === "win32";
    if (windows || out.includes(BROWSER_CONTROL)) out.push(NUDGE_JOB);
    if (windows) out.push(NUDGE_WINDOW);
  }
  return out;
}

/** POST /node/mcp-catalog: this PC's external MCP servers and tools (no commands, addresses or keys); AttachError when refused. */
export async function pushMcpCatalog(link: HubLink, catalog: HubCatalog): Promise<void> {
  const { status, data } = await post(link, NODE_MCP_CATALOG_PATH, catalog);
  if (status !== 200) throw new AttachError(`The hub refused the MCP server list (HTTP ${status}): ${typeof data.error === "string" ? data.error : "no reason given"}`);
}

/** POST /node/filter: whether the hub's action rules let this PC's browser press `press`; AttachError when it did not say. */
export async function askFilter(link: HubLink, press: Press, client: string): Promise<Verdict> {
  const { status, data } = await post(link, NODE_FILTER_PATH, { press, client });
  if (status === 200) {
    if (data.verdict === "pass") return { verdict: "pass" };
    if ((data.verdict === "deny" || data.verdict === "ask") && typeof data.rule === "string" && typeof data.message === "string") {
      return { verdict: data.verdict, rule: data.rule, message: data.message, ...(data.verdict === "ask" && typeof data.approval === "string" ? { approval: data.approval } : {}) } as Verdict;
    }
  }
  throw new AttachError(status === 404 ? "the hub is older than this PC and has no context filter" : `HTTP ${status}`);
}

/** POST /node/filter: the hub's filter settings (where its rules hold, not what they say); undefined from a hub that is older. */
export async function askGate(link: HubLink): Promise<Gate | undefined> {
  const { status, data } = await post(link, NODE_FILTER_PATH, { settings: true });
  const g = data.settings as Gate | undefined;
  return status === 200 && isRecord(g) && Array.isArray(g.rules) && Array.isArray(g.apps) && isRecord(g.cover) ? g : undefined;
}

/** POST /node/filter with a screen's texts: what the hub's rules take out of each; AttachError when it did not say. */
export async function askPieces(link: HubLink, texts: string[], url: string, client: string, signal?: AbortSignal): Promise<PiecesAnswer> {
  const { status, data } = await post(link, NODE_FILTER_PATH, { texts, url, client }, { timeoutMs: PIECES_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  if (status === 200 && Array.isArray(data.cuts) && data.cuts.length === texts.length) {
    const cuts = data.cuts.map((l: unknown, i) => (Array.isArray(l) ? l : []).filter((c): c is Cut => isRecord(c) && typeof c.start === "number" && typeof c.end === "number"
      && c.start >= 0 && c.end <= texts[i]!.length && c.start < c.end && typeof c.rule === "string"));
    return { cuts, ...(typeof data.failed === "string" ? { failed: data.failed } : {}) };
  }
  throw new AttachError(status === 404 || status === 400 ? "the hub is older than this PC and does not filter screens" : `HTTP ${status}`);
}

/** POST /node/push with `token`: tells the hub this PC's capabilities or newly signed-in sites; AttachError when it fails. */
export async function pushToHub(link: HubLink, body: NodePush): Promise<void> {
  const { status, data } = await post(link, NODE_PUSH_PATH, body);
  if (status !== 200) throw new AttachError(`The hub refused the ${body.kind} update (HTTP ${status}): ${typeof data.error === "string" ? data.error : "no reason given"}`);
}

/** `domains` in `login_hosts` pushes the hub takes: each at most PUSH_DOMAINS_MAX names and PUSH_BODY_MAX_BYTES of JSON. */
export function loginHostBatches(domains: string[]): string[][] {
  const empty = Buffer.byteLength(JSON.stringify({ kind: "login_hosts", domains: [] } satisfies NodePush));
  const out: string[][] = [];
  let batch: string[] = [];
  let bytes = empty;
  for (const d of domains) {
    const name = Buffer.byteLength(JSON.stringify(d));
    if (batch.length > 0 && (batch.length >= PUSH_DOMAINS_MAX || bytes + 1 + name > PUSH_BODY_MAX_BYTES)) {   // 1: the comma
      out.push(batch);
      batch = [];
      bytes = empty;
    }
    bytes += name + (batch.length > 0 ? 1 : 0);
    batch.push(d);
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

/** Tells the hub the sites this PC signed in to, batch by batch; the first refused batch ends it (AttachError). */
export async function pushLoginHosts(link: HubLink, domains: string[]): Promise<void> {
  for (const batch of loginHostBatches(domains)) await pushToHub(link, { kind: "login_hosts", domains: batch });
}

/**
 * Tells the hub every site this PC's own browser signed in to (each job-stream connection): sign-ins from before the
 * PC attached, or whose push failed before a restart, reach the hub too. The hub keeps the domains it already has.
 */
export async function syncLoginHosts(link: HubLink, hosts: Pick<LoginHosts, "list">): Promise<void> {
  await pushLoginHosts(link, hosts.list().filter((h) => h.where === "local").map((h) => h.domain));
}

const REQUEST_TIMEOUT_MS = 30_000;
const NAME_MAX = 64;

export type KeysMode = "keep" | "move" | "skip";
export type ConnectorsMode = "move" | "skip";

export interface AttachOptions {
  url: string;
  code: string;
  /** How this PC is shown on the hub. */
  name: string;
  keys: KeysMode;
  connectors: ConnectorsMode;
  /** Key ids (`connector.profile.field`) and connector ids whose hub copy is replaced on a clash. */
  overwrite: string[];
}

export interface AttachReport {
  hub: string;
  hub_version: string;
  node_id: string;
  name: string;
  /**
   * moved: now on the hub; kept: still on this PC; clashes: the hub had them and kept its copy; failed: "<id>: <cause>";
   * not_deleted: with `move`, on the hub but deleting this PC's copy failed ("<id>: <cause>").
   */
  keys: { moved: string[]; kept: string[]; clashes: string[]; failed: string[]; not_deleted: string[] };
  connectors: { moved: string[]; clashes: string[]; failed: string[] };
  config_diff: string[];
  /** "registered", or why it was not. */
  autostart: "registered" | string;
  restarted: boolean;
  /**
   * The attachment this one replaced: its hub was told to end the earlier node (POST /node/detach with the earlier token,
   * 3 s at most), or `note` says why not and the owner disconnects it there.
   */
  previous?: { hub: string; node_id?: string; told: boolean; note?: string };
}

export interface AttachDeps {
  core: Core;
  autostart: AutostartRunner;
  /** The command autostart runs: `<node> <daemon> --attached ...`. */
  autostartCommand: string[];
  fetch?: typeof fetch;
  /** Ends the running daemon's link to an earlier hub before the new token is stored (its job client would use it). */
  beforeSwitch?: () => void;
  /** Step 9; absent when the caller restarts the daemon itself (the CLI does, after the daemon answered). */
  restart?: () => Promise<void>;
}

/** A failure with what to do next; `unreachable` when the hub could not be reached at all. */
export class AttachError extends Error {
  constructor(message: string, readonly next: string[] = [], readonly unreachable = false) { super(message); }
}

export interface HubLink { base: string; token: string; fetch: typeof fetch }

/** Review Focus 2: what a PC says when the hub's transport key is no longer the one pinned at pairing. */
export const keyChangedMessage = (base: string): string => `the hub's key changed; run \`${BRAND.cli} attach ${base}\` again`;

function causeOf(e: unknown): string {
  const code = (e as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === "string" ? code : errorText(e);
}

/** The hub's address in origin form; AttachError for anything but `http(s)://host[:port]`. */
export function hubOrigin(url: string): string {
  let u: URL | undefined;
  try { u = new URL(url.trim()); } catch { /* below */ }
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.pathname !== "/" || u.search || u.hash || /[?#]$/.test(url.trim())) {
    throw new AttachError(`"${url}" is not a hub address: give its origin, like https://hub.example.com (no path).`);
  }
  return u.origin;
}

// mlkem: the hub's ML-KEM-768 public key (hybrid sealing, transport-key.ts); absent on an older hub or pin.
type JwkPublic = { kty: "EC"; crv: "P-256"; x: string; y: string; mlkem?: string };
const asPublicKey = (v: unknown): JwkPublic | undefined =>
  isRecord(v) && v.kty === "EC" && v.crv === "P-256" && typeof v.x === "string" && typeof v.y === "string"
    ? { kty: "EC", crv: "P-256", x: v.x, y: v.y, ...(typeof v.mlkem === "string" && /^[A-Za-z0-9_-]+$/.test(v.mlkem) ? { mlkem: v.mlkem } : {}) }
    : undefined;
// The P-256 point always; the ML-KEM key too once both sides have one (a pin from before hybrid sealing has none).
const sameKey = (a: JwkPublic, b: JwkPublic): boolean => a.x === b.x && a.y === b.y && (a.mlkem === undefined || b.mlkem === undefined || a.mlkem === b.mlkem);

async function post(link: { base: string; fetch: typeof fetch; token?: string }, path: string, body: unknown, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ status: number; data: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await link.fetch(`${link.base}${path}`, {
      method: "POST", redirect: "error", signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(o.timeoutMs ?? REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(o.timeoutMs ?? REQUEST_TIMEOUT_MS),
      headers: { "content-type": "application/json", ...(link.token ? { authorization: `Bearer ${link.token}` } : {}) },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new AttachError(`The hub at ${link.base} cannot be reached (${causeOf(e)}).`, ["Check the address and that the hub is running, then try again."], true);
  }
  const text = await res.text().catch(() => "");
  let data: unknown;
  try { data = JSON.parse(text); } catch { /* below */ }
  // A proxy or tunnel in front of the hub answers for it while it is off or starting: the address is right.
  if (!isRecord(data) && res.status >= 502 && res.status <= 504) {
    throw new AttachError(`The hub behind ${link.base} does not answer (HTTP ${res.status} from what stands in front of it): it is starting or not running.`, ["Wait a minute and try again; if it stays so, start the hub."], true);
  }
  if (!isRecord(data)) throw new AttachError(`${link.base} answered ${path} with HTTP ${res.status} and not as a ${BRAND.product} hub; check the address.`);
  return { status: res.status, data };
}

export interface HelloAnswer { hub_version: string; hub_build?: string; compatible: boolean; message?: string; transport_key?: JwkPublic; public_url?: string }

/** An http(s) origin, or undefined. */
function publicOrigin(v: string): string | undefined {
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.origin : undefined; } catch { return undefined; }
}

/** POST /node/hello (no token). */
export async function hello(base: string, f: typeof fetch): Promise<HelloAnswer> {
  const { status, data } = await post({ base, fetch: f }, `${NODE_PREFIX}hello`, { version: linkVersion(), protocol: NODE_PROTOCOL });
  if (status !== 200 || typeof data.hub_version !== "string") {
    throw new AttachError(`The hub at ${base} did not answer the greeting (HTTP ${status}${typeof data.error === "string" ? `: ${data.error}` : ""}).`);
  }
  const key = asPublicKey(data.transport_key);
  return {
    hub_version: data.hub_version, ...(typeof data.hub_build === "string" ? { hub_build: data.hub_build } : {}), compatible: data.compatible === true,
    ...(typeof data.message === "string" ? { message: data.message } : {}), ...(key ? { transport_key: key } : {}),
    ...(typeof data.public_url === "string" && publicOrigin(data.public_url) !== undefined ? { public_url: publicOrigin(data.public_url)! } : {}),
  };
}

/** The hub's transport key pinned at pairing, if any. */
export function pinnedKey(core: Pick<Core, "vault">): JwkPublic | undefined {
  const raw = core.vault.kvGet(HUB_NS, "hub_key")?.value;
  if (raw === undefined) return undefined;
  try { return asPublicKey(JSON.parse(raw)); } catch { return undefined; }
}

/** The pinned key, once the hub's current key (from /node/hello) is seen to be the same; otherwise AttachError, and nothing is sealed. */
export async function checkedKey(core: Pick<Core, "vault">, link: Pick<HubLink, "base" | "fetch">): Promise<JwkPublic> {
  const pinned = pinnedKey(core);
  if (!pinned) throw new AttachError(`No hub key is pinned on this PC, so no key is sent; run \`${BRAND.cli} attach ${link.base}\` again.`);
  const h = await hello(link.base, link.fetch);
  if (!h.transport_key) throw new AttachError("The hub did not show its key (its vault may be locked), so no key was sent to it. Try again once the hub's vault is open.");
  if (!sameKey(pinned, h.transport_key)) throw new AttachError(`Stopped: ${keyChangedMessage(link.base)}. No key was sent to it.`, [`${BRAND.cli} attach ${link.base}`]);
  // A pin made before hybrid sealing: take the hub's ML-KEM key beside the pinned P-256 point and keep it pinned from now on.
  if (pinned.mlkem === undefined && h.transport_key.mlkem !== undefined) {
    const upgraded = { ...pinned, mlkem: h.transport_key.mlkem };
    await core.vault.kvSet(HUB_NS, "hub_key", JSON.stringify(upgraded));
    return upgraded;
  }
  return pinned;
}

/** How long the job stream's check of the hub (`linkCheck`) may take. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Design 6.10 at run time: before each job-stream connection the PC greets the hub again. A version this PC cannot work
 * with ("update the hub" / "update this PC") or a transport key other than the pinned one ("the hub's key changed; run
 * `attach` again") refuses the hub: the cause is returned as `refusal`, and this PC answers on its own until it is fixed.
 * A hub that does not answer the greeting is not refused here: the stream itself then fails with the real cause.
 * `publicUrl` is the hub's public address when it has one (an `open_url` job may use it as well as hub.url).
 */
export async function linkCheck(core: Pick<Core, "vault">, base: string, f: typeof fetch = fetch, timeoutMs = CHECK_TIMEOUT_MS): Promise<{ refusal?: string; publicUrl?: string }> {
  let h: HelloAnswer;
  try { h = await hello(base, (u, i) => f(u, { ...i, signal: AbortSignal.timeout(timeoutMs) })); } catch { return {}; }
  const pub = h.public_url !== undefined ? { publicUrl: h.public_url } : {};
  if (!h.compatible) return { refusal: h.message ?? `the hub runs ${BRAND.product} ${h.hub_version} and this PC ${linkVersion()}; update the older one`, ...pub };
  const pinned = pinnedKey(core);
  if (pinned && h.transport_key && !sameKey(pinned, h.transport_key)) return { refusal: keyChangedMessage(base), ...pub };
  return pub;
}

/** A hub gets this long to take a detach; this PC never waits longer. */
export const DETACH_TIMEOUT_MS = 3_000;

/** POST /node/detach with `token` (the hub revokes that node and closes its stream); never throws, never takes longer than `timeoutMs`. */
export async function tellHubDetached(base: string, token: string, f: typeof fetch, timeoutMs = DETACH_TIMEOUT_MS): Promise<{ told: boolean; note?: string }> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await f(`${base}${NODE_PREFIX}detach`, {
      method: "POST", redirect: "error", signal: abort.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}",
    });
    await res.arrayBuffer().catch(() => undefined);
    if (res.ok) return { told: true };
    if (res.status === 401) return { told: false, note: "the hub no longer knew this PC (it was disconnected there already)" };
    return { told: false, note: `the hub answered HTTP ${res.status}` };
  } catch (e) {
    return { told: false, note: abort.signal.aborted ? `no answer within ${timeoutMs / 1000} s` : causeOf(e) };
  } finally {
    clearTimeout(timer);
  }
}

/** Runs one command of the hub's CLI table for this PC (POST /node/cli) and returns its result; AttachError on refusal. */
export async function hubCli(link: HubLink, command: string, args: Record<string, unknown>): Promise<unknown> {
  const { status, data } = await post(link, NODE_CLI_PATH, { command, args });
  if (status === 401) {
    throw new AttachError(`The hub at ${link.base} no longer accepts this PC (it was disconnected there).`, [`${BRAND.cli} attach ${link.base}   (with a new pairing code from the hub)`]);
  }
  if (status !== 200) throw new AttachError(`The hub refused ${command} (HTTP ${status}): ${typeof data.error === "string" ? data.error : "no reason given"}`);
  if (data.ok !== true) {
    const next = isRecord(data.result) && Array.isArray(data.result.next) ? data.result.next.map(String) : [];
    throw new AttachError(`On the hub: ${typeof data.error === "string" ? data.error : `${command} failed`}`, next);
  }
  return data.result;
}

/** The link to the hub while this PC is attached (hub.url and a device token), else undefined. */
export function attachedLink(core: Pick<Core, "config" | "vault">, f: typeof fetch = fetch): HubLink | undefined {
  const config = core.config.get();
  if (!attachedMode(config, core.vault)) return undefined;
  return { base: hubUrl(config)!, token: core.vault.kvGet(HUB_NS, "device_token")!.value, fetch: f };
}

/**
 * Whether connector keys belong on the hub: this PC is attached. An attached PC keeps no connector keys of its own
 * (they live in the hub's vault, where its calls run); only a PC without a hub keeps them in its own vault. Site
 * sign-ins stay on the PC whose browser types them (J16), whatever this says.
 */
export function keysOnHub(core: Pick<Core, "config" | "vault">): boolean {
  return attachedLink(core) !== undefined;
}

/**
 * Stores `set` and deletes `clear` (fields of one connector profile) in the hub's vault, from an attached PC: each value
 * sealed to the pinned hub key. Nothing goes into this PC's vault. A hub that cannot be reached throws AttachError with
 * `unreachable`, and nothing is stored anywhere. Returns the slots changed.
 */
export async function storeKeysOnHub(
  core: Pick<Core, "config" | "vault" | "redactor">, connector: string, profile: string,
  set: Array<[field: string, value: string]>, clear: string[], f: typeof fetch = fetch,
): Promise<string[]> {
  const link = attachedLink(core, f);
  if (!link) throw new AttachError("This PC is not attached to a hub.");
  const done: string[] = [];
  if (set.length > 0) {
    const key = await checkedKey(core, link);
    for (const [field, value] of set) {
      core.redactor.register(value);
      const sealed = await seal(key, value, sealContext(connector, field));
      await hubCli(link, "secret-set-sealed", { connector, field, account: profile, sealed });
      done.push(`${connector}.${profile}.${field}`);
    }
  }
  for (const field of clear) {
    await hubCli(link, "secret-delete", { connector, field, account: profile });
    done.push(`${connector}.${profile}.${field} cleared`);
  }
  return done;
}

// ---- config ------------------------------------------------------------------------------------------------------

const isLocalKey = (key: string): boolean => LOCAL_PATHS.some((p) => key === p.join(".") || key.startsWith(`${p.join(".")}.`));

function leaves(v: unknown, prefix: string[], out: Map<string, unknown>): void {
  if (isRecord(v)) { for (const [k, x] of Object.entries(v)) leaves(x, [...prefix, k], out); return; }
  out.set(prefix.join("."), v);
}

/** The settings (dotted keys) whose values differ between this PC's config and the hub's config text; machine-local sections and `own` (chosen on this PC's What an AI may do page) are left out. */
export function configDiff(pc: Config, hubText: string, own: readonly string[] = []): string[] {
  const r = parseConfig(hubText.replace(/^\uFEFF/, ""));
  if ("errors" in r) return [`the hub's config.yaml does not load (${r.errors[0]?.message ?? "unknown error"}); this PC keeps its own until it does`];
  const a = new Map<string, unknown>(), b = new Map<string, unknown>();
  leaves(pc, [], a);
  leaves(r.config, [], b);
  const show = (v: unknown): string => {
    if (v === undefined) return "(not set)";
    const s = JSON.stringify(v);
    return s.length > 80 ? `${s.slice(0, 77)}...` : s;
  };
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => !isLocalKey(k) && !own.includes(k)).sort()
    .filter((k) => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k)))
    .map((k) => `${k}: this PC ${show(a.get(k))}, hub ${show(b.get(k))}`);
}

/** config.yaml with hub.url set (`null`: removed; nothing written); AttachError when the file cannot take it. */
export function withHubUrl(core: Core, base: string | null): string {
  let text = "";
  try { text = readFileSync(core.paths.config, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new AttachError(`Cannot read config.yaml: ${errorText(e)}`);
  }
  const r = editConfigText(text, ["hub", "url"], base);
  if ("errors" in r) {
    const msg = r.errors.map((e) => (e.line !== undefined ? `line ${e.line}: ${e.message}` : e.message)).join("; ");
    throw new AttachError(`config.yaml cannot take hub.url (${msg}).`, [`Fix config.yaml (\`${BRAND.cli} doctor\` shows the problem), then try again.`]);
  }
  return r.text;
}

export function writeConfig(core: Core, text: string): void {
  const file = core.paths.config;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeDurable(file, text);
  } catch (e) {
    throw new AttachError(`Cannot write config.yaml: ${errorText(e)}`);
  }
  core.config.reload();
}

// ---- the steps ---------------------------------------------------------------------------------------------------

/** What can be checked before anything changes: the address, not a hub itself, an open vault, a config that takes hub.url. */
function preflight(core: Core, url: string): string {
  const base = hubOrigin(url);
  if (core.config.get().server.enabled) {
    throw new AttachError(`This ${BRAND.product} is a hub itself (server.enabled in config.yaml), so it cannot attach to another hub.`);
  }
  if (core.vault.state !== "unlocked") {
    throw new AttachError(`The vault is ${core.vault.state}${core.vault.lockedReason ? ` (${core.vault.lockedReason})` : ""}, so this PC cannot keep its pairing.`, [`${BRAND.cli} doctor`]);
  }
  withHubUrl(core, base);
  return base;
}

/**
 * Checks before the pairing code is asked for: the address, this PC, and the hub's version (POST /node/hello). Returns the
 * hub and its version, and the hub this PC is attached to now, if any.
 */
function requireCompatible(h: HelloAnswer): void {
  if (!h.compatible) throw new AttachError(h.message ?? `The hub runs ${BRAND.product} ${h.hub_version} and this PC ${linkVersion()}; they cannot be attached.`);
}

/** What to tell the user when a node was paired on the hub but this PC did not keep the pairing. */
const disconnectHint = (nodeId: string): string =>
  `The hub paired this PC as node ${nodeId}; disconnect it there (\`${BRAND.cli} server nodes --revoke ${nodeId}\` on the hub, or its admin page).`;

export async function attachBegin(core: Core, url: string, f: typeof fetch = fetch): Promise<{ hub: string; hub_version: string; previous?: string }> {
  const base = preflight(core, url);
  const h = await hello(base, f);
  requireCompatible(h);
  const previous = attachedMode(core.config.get(), core.vault) ? hubUrl(core.config.get()) : undefined;
  return { hub: base, hub_version: h.hub_version, ...(previous ? { previous } : {}) };
}

async function pair(base: string, f: typeof fetch, o: AttachOptions): Promise<{ node_id: string; device_token: string; key: JwkPublic }> {
  // hub_url: the address this PC uses for the hub, so the hub builds the links it hands this PC on it (not on its own
  // loopback or public address, which a PC on the LAN may not reach).
  const { status, data } = await post({ base, fetch: f }, `${NODE_PREFIX}pair`, { code: o.code, name: o.name, version: linkVersion(), capabilities: PC_CAPABILITIES, hub_url: base });
  const key = asPublicKey(data.transport_key);
  if (status === 200 && typeof data.node_id === "string" && typeof data.device_token === "string" && key) {
    return { node_id: data.node_id, device_token: data.device_token, key };
  }
  const why = typeof data.error === "string" ? data.error : `HTTP ${status}`;
  if (status === 403) {
    throw new AttachError(`The hub refused the pairing code: ${why}.`, [`Make a new code on the hub (\`${BRAND.cli} server pair-code\` there) and run the command again.`]);
  }
  throw new AttachError(status === 409 || status === 429 || status === 503 ? why : `Pairing failed: ${why}`);
}

export type HubValues = Record<(typeof HUB_KEYS)[number], string | undefined>;
const snapshotHub = (core: Core): HubValues =>
  Object.fromEntries(HUB_KEYS.map((k) => [k, core.vault.kvGet(HUB_NS, k)?.value])) as HubValues;
export async function writeHub(core: Core, v: HubValues): Promise<void> {
  for (const k of HUB_KEYS) {
    const value = v[k];
    if (value === undefined) await core.vault.kvDelete(HUB_NS, k);
    else await core.vault.kvSet(HUB_NS, k, value);
  }
}

type KeyEntry = { id: string; connector: string; profile: string; field: string };
interface Run {
  core: Core; o: AttachOptions; link: HubLink; report: AttachReport;
  overwrite: Set<string>; hubConnectors: Set<string>;
  /** Keys the hub confirmed; with `move` their PC copies are deleted once step 7 is done (never before). */
  confirmed: KeyEntry[];
}

/** Seals and sends the keys of `entries` (step 4, and the keys of connectors that arrived in step 5). */
async function sendKeys(r: Run, entries: KeyEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const key = await checkedKey(r.core, r.link);
  for (const e of entries) {
    const value = r.core.vault.resolveField(e.connector, e.profile, e.field)?.value;
    if (value === undefined) { r.report.keys.failed.push(`${e.id}: no longer in this PC's vault`); continue; }
    try {
      const sealed = await seal(key, value, sealContext(e.connector, e.field));
      const res = await hubCli(r.link, "secret-set-sealed", {
        connector: e.connector, field: e.field, account: e.profile, sealed, if_absent: !r.overwrite.has(e.id),
      }) as { stored?: unknown; exists?: unknown };
      if (res.exists === true) { r.report.keys.clashes.push(e.id); continue; }
      r.report.keys.moved.push(e.id);
      r.confirmed.push(e);
    } catch (err) {
      if (err instanceof AttachError && err.unreachable) throw err;
      r.report.keys.failed.push(`${e.id}: ${errorText(err)}`);
    }
  }
}

/** This PC's own user connectors (not the ones mirrored from a hub), with their definition text. */
function ownConnectors(core: Core, failed: string[]): Array<{ id: string; text: string }> {
  const out: Array<{ id: string; text: string }> = [];
  for (const c of core.registry.userDefinitions()) {
    let text: string;
    try { text = readFileSync(c.source, "utf8"); } catch (e) { failed.push(`${c.def.id}: cannot read ${c.source} (${errorText(e)})`); continue; }
    if (text.replace(/^\uFEFF/, "").startsWith(MIRROR_MARKER)) continue;
    out.push({ id: c.def.id, text });
  }
  return out;
}

/** Steps 1 to 9 (see the top of this file). Rejects with AttachError; a stop after step 3 restores the previous pairing values. */
export async function attach(o: AttachOptions, deps: AttachDeps): Promise<AttachReport> {
  const { core } = deps;
  const f = deps.fetch ?? fetch;
  const base = preflight(core, o.url);
  if (o.code.trim() === "") throw new AttachError("The pairing code is empty.");
  if (o.name === "" || o.name.length > NAME_MAX || /[\x00-\x1f\x7f]/.test(o.name)) throw new AttachError(`The PC name must be 1 to ${NAME_MAX} characters without control characters.`);
  core.redactor.register(o.code);

  // 1. Version check.
  const h = await hello(base, f);
  requireCompatible(h);
  // 2. Pairing.
  const paired = await pair(base, f, o);
  core.redactor.register(paired.device_token);
  if (h.transport_key && !sameKey(h.transport_key, paired.key)) {
    throw new AttachError(`Stopped: ${keyChangedMessage(base)} (it changed during pairing). ${disconnectHint(paired.node_id)}`, [`${BRAND.cli} attach ${base}`]);
  }
  // 3. Keep the pairing; the key is pinned from here on.
  const previous = snapshotHub(core);
  const previousHub = attachedMode(core.config.get(), core.vault) ? hubUrl(core.config.get()) : undefined;
  deps.beforeSwitch?.();

  const report: AttachReport = {
    hub: base, hub_version: h.hub_version, node_id: paired.node_id, name: o.name,
    keys: { moved: [], kept: [], clashes: [], failed: [], not_deleted: [] }, connectors: { moved: [], clashes: [], failed: [] },
    config_diff: [], autostart: "not registered", restarted: false,
  };
  const link: HubLink = { base, token: paired.device_token, fetch: f };
  const r: Run = { core, o, link, report, overwrite: new Set(o.overwrite), hubConnectors: new Set(), confirmed: [] };
  const entries = core.vault.list();
  try {
    await writeHub(core, { device_token: paired.device_token, node_id: paired.node_id, hub_key: JSON.stringify(paired.key) });
    const list = await hubCli(link, "connector-list", {}) as { connectors?: Array<{ id?: unknown }> };
    for (const c of list.connectors ?? []) if (typeof c.id === "string") r.hubConnectors.add(c.id);
    const own = o.connectors === "move" ? ownConnectors(core, report.connectors.failed) : [];
    const movable = new Set(own.map((c) => c.id));

    // 4. Keys. Those of a connector the hub does not have wait for step 5 when it is one this PC moves.
    const later: typeof entries = [];
    if (o.keys !== "skip") {
      const now: typeof entries = [];
      for (const e of entries) {
        if (e.connector === SITE_NS) continue;   // J16: kept on this PC, not a failure (listed under keys.kept below)
        if (r.hubConnectors.has(e.connector)) now.push(e);
        else if (movable.has(e.connector)) later.push(e);
        else report.keys.failed.push(`${e.id}: the hub has no connector ${e.connector}`);
      }
      await sendKeys(r, now);
    }

    // 5. Connectors.
    for (const c of own) {
      if (r.hubConnectors.has(c.id) && !r.overwrite.has(c.id)) { report.connectors.clashes.push(c.id); continue; }
      try {
        await hubCli(link, "connector-add-def", { id: c.id, definition: c.text });
        report.connectors.moved.push(c.id);
        r.hubConnectors.add(c.id);
      } catch (e) {
        if (e instanceof AttachError && e.unreachable) throw e;
        report.connectors.failed.push(`${c.id}: ${errorText(e)}`);
      }
    }
    const arrived = later.filter((e) => report.connectors.moved.includes(e.connector));
    for (const e of later) if (!arrived.includes(e)) report.keys.failed.push(`${e.id}: its connector ${e.connector} did not reach the hub`);
    await sendKeys(r, arrived);

    // 6. Settings that differ (the hub's win).
    try {
      const cfg = await hubCli(link, "server-config-text", {}) as { text?: unknown };
      report.config_diff = typeof cfg.text === "string" ? configDiff(core.config.fileConfig(), cfg.text, ownSettings(core.paths)) : [];
    } catch (e) {
      if (e instanceof AttachError && e.unreachable) throw e;
      report.config_diff = [`the settings could not be compared (${errorText(e)})`];
    }

    // 7. hub.url.
    writeConfig(core, withHubUrl(core, base));
  } catch (e) {
    let restored = "this PC's previous hub settings and all its keys are as before";
    try { await writeHub(core, previous); } catch (x) { restored = `putting this PC's previous hub settings back failed too (${errorText(x)})`; }
    const moved = report.keys.moved.length || report.connectors.moved.length
      ? ` Copied to the new hub already: ${[...report.keys.moved, ...report.connectors.moved].join(", ")}.` : "";
    core.log.warn(`attaching to the hub at ${base} stopped: ${errorText(e)}`);
    throw new AttachError(`Attaching stopped: ${errorText(e)} (${restored}).${moved} ${disconnectHint(paired.node_id)}`, e instanceof AttachError ? e.next : []);
  }
  // hub.url is written: the pairing is final, so with `move` the copies the hub confirmed can go now.
  const deleted = new Set<string>();
  if (o.keys === "move") {
    for (const e of r.confirmed) {
      try {
        if (await core.vault.delete(e.connector, e.profile, e.field) > 0) deleted.add(e.id);
      } catch (x) {
        report.keys.not_deleted.push(`${e.id}: ${errorText(x)}`);
      }
    }
  }
  report.keys.kept = entries.filter((e) => !deleted.has(e.id)).map((e) => (e.connector === SITE_NS ? `${e.id}: ${SITE_KEPT_NOTE}` : e.id));
  // A copy and a standalone period of the earlier hub must not apply to this one: trades confirm until this hub's copy arrives.
  for (const file of [mirrorFile(core.paths), standaloneFile(core.paths)]) {
    try { rmSync(file, { force: true }); } catch (e) { core.log.warn(`removing ${file} failed: ${errorText(e)}`); }
  }
  core.log.info(`attached to the hub at ${base} as "${o.name}" (node ${paired.node_id}); keys moved: ${report.keys.moved.length}, connectors moved: ${report.connectors.moved.length}`);

  // The attachment this one replaces: its node is ended on its hub (best effort), so its token stops working there.
  if (previousHub !== undefined && previous.device_token !== undefined && previous.device_token !== paired.device_token) {
    const told = await tellHubDetached(previousHub, previous.device_token, f);
    report.previous = { hub: previousHub, ...(previous.node_id ? { node_id: previous.node_id } : {}), ...told };
    core.log.info(`the earlier attachment to ${previousHub}${previous.node_id ? ` (node ${previous.node_id})` : ""} ${told.told ? "was ended there" : `could not be ended there (${told.note})`}`);
  }

  // 8. Autostart.
  try {
    await deps.autostart.register(deps.autostartCommand);
    report.autostart = "registered";
  } catch (e) {
    report.autostart = `not registered: ${errorText(e)}`;
    core.log.warn(`registering autostart failed: ${errorText(e)}`);
  }
  // 9. Restart in attached mode.
  if (deps.restart) { await deps.restart(); report.restarted = true; }
  return report;
}
