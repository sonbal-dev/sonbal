import { EventEmitter } from "node:events";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { LineCounter, isMap, isNode, isScalar, parseDocument, type Document } from "yaml";
import { z } from "zod";
import type { Effect } from "./types.js";
import { systemTimeZone } from "./time.js";

/** A leading ~ (alone or before a slash) as the home folder. */
const withHome = (p: string): string => (/^~(?=$|[\\/])/.test(p) ? join(homedir(), p.slice(1)) : p);

/** How a dialog kind is answered when nobody answers in time (a prompt's accept uses the page's default text). */
export type DialogPolicy = "accept" | "dismiss" | "ask";
export type DialogKind = "alert" | "confirm" | "prompt" | "beforeunload";
export interface PolicyRule { connector?: string; method?: string; path?: string; effect?: Effect; action: "allow" | "deny" }
/** Where a filter rule applies: a host name (and what is under it), "*" for every site, "!name" to leave one out. */
interface FilterRuleBase { name: string; sites?: string[]; /** The apps it holds for (filter/apps.ts); none: every app. */ apps?: string[]; /** false: kept, but not applied. */ enabled?: boolean }
/** What the AI reads: sentences that fit `text` are removed, or kept with a note (do: mark). */
export interface TextFilterRule extends FilterRuleBase { text: string; do: "remove" | "mark"; remove_at?: number; unsure_at?: number }
/** What the AI presses in the browser: a button that fits `action` is refused, asked about, or let through. */
export interface ActionFilterRule extends FilterRuleBase { action: string; do: "deny" | "ask" | "allow" }
export type FilterRule = TextFilterRule | ActionFilterRule;

/**
 * What the context filter does beside taking out words. screenshots: paint over them in a picture; search: a search by
 * words (browser, phone, the call log) does not find what was taken out; scripts: "filter" what the AI's own code brings
 * back, or "block" such code on pages a rule holds for (code can ask yes/no questions no filter sees); links: hide
 * addresses that spell out a title.
 */
export interface FilterCover { /** The page itself is emptied before the AI looks (web/control/erase.ts). */ page: boolean; screenshots: boolean; search: boolean; scripts: "filter" | "block"; links: boolean }

export interface Config {
  timezone: string;
  policy: { writes: "allow" | "deny"; rules: PolicyRule[]; extensions: "allow" | "confirm"; secret_scope: "open" | "confirm";
            plugin_sandbox: "off" | "on"; secret_set_tool: "on" | "off"; key_expiry_warn_days?: number };
  files: { save: "anywhere" | "listed"; dirs: string[]; /** Workspace files untouched this many days are removed (0: kept). */ workspace_keep_days: number };
  network: { private_addresses: "allow" | "deny" };
  /**
   * Web reading: the largest answer read, in bytes; the dedicated browser (its executable, "" to find Chrome or Edge,
   * how many tabs render at once, and where the user's own downloads in its visible window go: "" for the system's
   * Downloads folder).
   */
  web: { max_bytes: number; browser: {
    path: string; tabs: number; downloads_dir: string;
    /** Which browser reads pages: the user's own through the extension, the dedicated window, or the extension first. */
    use: "auto" | "extension" | "dedicated";
    /** Host names (lowercase) never read in the user's own browser; each matches the host and its subdomains. */
    exclude: string[];
    /** Whether the user's browser may be started when it is not running. */
    launch: boolean;
  };
  /**
   * Minutes a host that blocked this network rests (no request goes there) when it gave no Retry-After; 0 turns rests
   * off. Set by the user only (the config tool refuses it).
   */
  block_rest_minutes: number;
  /** Plugin renderers (ids) to try first, in this order; the other installed ones follow by install time (design 3, 6.3 item 5). */
  renderers: string[]; };
  /** Browser control (B1): what the CDP gate does with dialogs, pop-ups, the page hook and Chrome's warning pages. */
  browser: {
    dialogs: {
      timeout_ms: number; ask_timeout_ms: number; pre_attach: "report" | "reload"; loop: "blank" | "report";
      alert: DialogPolicy; confirm: DialogPolicy; prompt: DialogPolicy; beforeunload: DialogPolicy;
      /** A host's own policy per dialog kind (a kind left out uses the default above). */
      sites: Record<string, Partial<Record<DialogKind, DialogPolicy>>>;
    };
    popups: "work_sites" | "all" | "chrome_default";
    page_hook: "work_sites" | "off";
    interstitial: "blank" | "report";
    /** Whether file: pages may be opened. Set by the user only (the config tool refuses it). */
    file_urls: "allow" | "deny";
    /** Files in network folders (\\\\server\\share, Windows): of servers on the home network, of any server, or none. Set by the user only. */
    network_files: "private" | "any" | "off";
    /** Whether browser control may not open this daemon's admin page (B2, 9.4). Off: it may (decision 4, J9). Set by the user only. */
    block_admin: boolean;
    /** Whether a call that ends with a press says what changed on the page (web/control/after-press.ts). */
    tell_changes: boolean;
    /** Whether a connector's tab request that finds the site signed out signs in by the connector's session.login and sends again (design 2026-12-19-session-auto-login). */
    site_auto_login: boolean;
    /** Whether a sign-in that waits for the user gets a page on the hub where they finish it by hand from any browser. User only. */
    user_page: boolean;
    /** Which agent-browser build runs: the pinned one, or the newest (falls back to the pinned one if it will not start). User only. */
    engines: { agent_browser: "pinned" | "latest" };
    /** The folders uploads may come from (B2, 7.5); empty: any file outside the home (its workspace exempt). User only. */
    upload_dirs: string[];
    /** Quiet mode (B4, design 5 9.3): host patterns ("example.com", "*.example.com") where no engine runs and no Runtime.enable is let through. */
    quiet_sites: string[];
    /**
     * A control tab's certificate pass when the HSTS probe could not tell (RB12): normal passes it and says so (`hsts:
     * "unchecked"`), strict counts it as HSTS and does not pass it. User only.
     */
    cert_pass: "normal" | "strict";
    /**
     * browser_run's child process (J2, 7.2): full (default) runs it as a plain Node process, with everything Node may do;
     * sandbox runs it under Node's permission model: it reads only the Playwright module folder, files.dirs (less the
     * entries that reach the Sonbal home or the master key file), the workspace and its own run folder, writes only the workspace and its run folder, and starts no processes, workers or native
     * addons. sandbox limits files and processes, not the network (--allow-net cannot name hosts). User only.
     */
    run: { permissions: "full" | "sandbox" };
    /** Site sign-ins (B3). check_origin: fill a vault value only on a page whose origin is listed for that sign-in. Default off (the user's choice; the config tool refuses it). */
    secrets: { check_origin: boolean };
    /**
     * Whether a saved login (Chrome's saved password, the vault's site entry) may be used to sign in: allow (without asking),
     * ask (the user's yes for each) or never, by default and for the listed hosts (subdomains included; the strictest list wins). User only.
     */
    sign_in: { default: "allow" | "ask" | "never"; allow: string[]; ask: string[]; never: string[] };
    /** Whether the CDP gate keeps a trace of every client command per session in logs/browser-trace/ (B2 Task 24); off by default. */
    trace: boolean;
  };
  /** Tool calls: per-client time budgets in seconds (key: a client name prefix, or "default"). */
  calls: { budget: Record<string, { wait_s: number; answer_s: number }> };
  /** What the user wants and slips that came back, told to every AI (memory/browser.md, phone.md). */
  memory: { enabled: boolean };
  /** The rooms where the user's AIs work together: how often they may wake each other without a word from the owner, and how large files may be. */
  rooms: { enabled: boolean; wake_limit: number; file_mb: number; room_mb: number };
  /**
   * The context filter (design 2026-12-22): rules in the user's words, judged by OpenRouter decision models in the order
   * given (free_only: used only while it costs nothing). `edit: owner`: the config tool may not change any of it.
   */
  filters: {
    /** false: no rule is applied; the rules stay. */
    enabled: boolean;
    /** The apps the filter works for: names, "!name" to leave one out; empty: every app. */
    apps: string[];
    models: { id: string; free_only?: boolean }[]; monthly_usd: number; on_error: "show" | "hide"; edit: "chat" | "owner"; rules: FilterRule[];
    /** The rules hold on the user's phone too (connectors with `filter: phone`). */
    phone: boolean;
    /** How far the filter goes, beside the words of a page (design 2026-12-22, "어디까지 막을지"). */
    cover: FilterCover;
    /** true: the rules are shown nowhere and changed by nobody until the user opens the lock on the Filter page. */
    locked: boolean;
  };
  audit: { reads: "summary" | "full"; writes: "summary" | "full"; retention_days: number; /** writes (default): fsync records of changes at once, reads at most once a second; always: every record; batch: all at most once a second. */ fsync: "always" | "writes" | "batch" };
  tools: { exposure: "auto" | "all" | "core" };
  /** check: ask the public repository for its latest release when used, at most once a day (a hub or a standalone PC). */
  updates: { check: boolean };
  daemon: { idle_exit_minutes: number; always_on: boolean };
  /** block_requests: connectors and the web reader refuse this daemon's admin page (off: they may reach it). */
  admin: { port: number; block_requests: boolean };
  /** Home-server (hub) mode: an always-on daemon reachable through a tunnel. */
  server: {
    enabled: boolean; listen: string; public_url: string; lan_hosts: string[]; secret_entry: "any" | "lan_only";
    oauth: { access_ttl_s: number; refresh_ttl_days: number; extra_redirects: string[] };
  };
  /**
   * Attaching this PC to a hub: the hub's origin, what to do while it is unreachable, and whether the hub's sessions may
   * drive this PC's browser (`browser_control`, default true; false: the PC does not offer browser.control and refuses it).
   */
  hub: { url: string; fallback: "local" | "fail"; browser_control: boolean; /** Reach the hub straight on the home network, encrypted, when it can be (hub.url otherwise). */ home_link: boolean };
  limits: Record<string, string>;          // connector id -> "110/min" override
  connectors: { disabled: string[] };
  sources: Record<string, string[]>;       // category -> connector ids in the order bundle tools try them
}
/** A problem in config.yaml. `severity: "warning"` (an unknown key, ignored) does not stop the file from loading. */
export interface ConfigError { line?: number; message: string; severity?: "warning" }

export const DEFAULT_CONFIG: Config = {
  timezone: systemTimeZone(),
  policy: { writes: "allow", rules: [], extensions: "allow", secret_scope: "open", plugin_sandbox: "off", secret_set_tool: "on" },
  files: { save: "anywhere", dirs: [], workspace_keep_days: 30 },
  network: { private_addresses: "allow" },
  web: { max_bytes: 52_428_800, browser: { path: "", tabs: 4, downloads_dir: "", use: "auto", exclude: [], launch: true }, block_rest_minutes: 30, renderers: [] },
  browser: {
    dialogs: { timeout_ms: 3000, ask_timeout_ms: 60_000, pre_attach: "report", loop: "blank", alert: "accept", confirm: "accept", prompt: "accept", beforeunload: "accept", sites: {} },
    popups: "work_sites", page_hook: "work_sites", interstitial: "blank", file_urls: "allow", network_files: "private", block_admin: false, tell_changes: true, site_auto_login: true, user_page: true, engines: { agent_browser: "pinned" }, upload_dirs: [], quiet_sites: [], cert_pass: "normal", run: { permissions: "full" }, trace: false, secrets: { check_origin: false }, sign_in: { default: "allow", allow: [], ask: [], never: [] },
  },
  calls: { budget: { "claude-code": { wait_s: 90, answer_s: 170 }, codex: { wait_s: 90, answer_s: 170 }, default: { wait_s: 20, answer_s: 50 } } },
  memory: { enabled: true },
  rooms: { enabled: true, wake_limit: 20, file_mb: 50, room_mb: 1024 },
  filters: {
    enabled: true, apps: [],
    models: [
      // Ordered by a score of price, speed, accuracy and release date, in that weight (measured 2026-12-22, design doc).
      { id: "perplexity/pplx-decider-v1.3:free", free_only: true }, { id: "perplexity/pplx-decider-flash-v1.3:free", free_only: true },
      { id: "respan/span-01-lite", free_only: true }, { id: "celeris/celeris-1.1-decision" },
    ],
    monthly_usd: 1, on_error: "show", edit: "chat", rules: [], phone: true, cover: { page: true, screenshots: true, search: true, scripts: "filter", links: false }, locked: false,
  },
  audit: { reads: "summary", writes: "full", retention_days: 365, fsync: "writes" },
  tools: { exposure: "auto" },
  updates: { check: true },
  daemon: { idle_exit_minutes: 30, always_on: false },
  admin: { port: 7662, block_requests: false },
  server: {
    enabled: false, listen: "0.0.0.0:7662", public_url: "", lan_hosts: [], secret_entry: "any",
    oauth: { access_ttl_s: 3600, refresh_ttl_days: 30, extra_redirects: [] },
  },
  hub: { url: "", fallback: "local", browser_control: true, home_link: true },
  limits: {},
  connectors: { disabled: [] },
  sources: {},
};

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** `https://host[:port][/]` only (no path, query or fragment); `http://` only for loopback testing. Empty means unset. */
function validPublicUrl(v: string): boolean {
  if (v === "") return true;
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  if (!/^https?:\/\/[^/?#@\s]+\/?$/i.test(v)) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

/** `hub.url`: an origin like `server.public_url`; `http://` is also allowed (a hub on the home network). Empty means unset. */
function validHubUrl(v: string): boolean {
  if (v === "") return true;
  try { new URL(v); } catch { return false; }
  return /^https?:\/\/[^/?#@\s]+\/?$/i.test(v);
}

/** `host:port` (IPv6 hosts in brackets). */
function validListen(v: string): boolean {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:\s\[\]]+):(\d{1,5})$/.exec(v);
  return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 65535;
}

// Every field is optional here; the file is merged over DEFAULT_CONFIG after validation. The strict variant only
// finds unknown keys (reported as warnings, then dropped); the lenient one decides what loads.
const makeSchema = (strict: boolean) => {
  const obj = <T extends z.ZodRawShape>(shape: T) => (strict ? z.strictObject(shape) : z.object(shape));
  const section = <T extends z.ZodRawShape>(shape: T) => obj(shape).optional();
  // A folder: "" for the system's own, else an absolute path (a leading ~ is the home folder).
  const downloadsDir = z.string()
    .refine((v) => v === "" || isAbsolute(withHome(v)), "must be an absolute path (a leading ~ means the home folder), or \"\" for the system's Downloads folder")
    .transform(withHome);
  // A folder uploads may come from: an absolute path (a leading ~ is the home folder).
  const uploadDir = z.string()
    .refine((v) => v.trim() !== "" && isAbsolute(withHome(v)), "must be an absolute folder path (a leading ~ means the home folder)")
    .transform(withHome);
  // A bare host name: no scheme, path, port or spaces; kept lowercase.
  const excludeHost = z.string().trim().toLowerCase()
    .refine((v) => /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/.test(v), "must be a host name such as example.com (no scheme, path or port)");
  // A host pattern for quiet mode: a host name, or "*." and a host name (the host itself and everything under it); kept lowercase.
  const quietSite = z.string().trim().toLowerCase()
    .refine((v) => /^(\*\.)?[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/.test(v), "must be a host name such as example.com or *.example.com (no scheme, path or port)");
  const dialogPolicy = z.enum(["accept", "dismiss", "ask"]);
  // A filter rule's name goes into the note of do: mark: short, on one line (filter/remove.ts writes its brackets as round ones).
  const ruleName = z.string().transform((v) => v.replace(/\s+/g, " ").trim()).pipe(z.string().min(1).max(60));
  const ruleSites = z.array(z.string().trim().toLowerCase().regex(/^(\*|!?(\*\.)?[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?)$/, 'must be "*", a host name such as example.com, or "!example.com" to leave one out')).optional();
  const ruleApps = z.array(z.string().trim().min(1).max(100)).max(50).optional();
  const chance = z.number().min(0).max(1);
  const filterRule = z.union([
    obj({ name: ruleName, sites: ruleSites, apps: ruleApps, enabled: z.boolean().optional(), text: z.string().trim().min(1).max(1000), do: z.enum(["remove", "mark"]).default("remove"), remove_at: chance.optional(), unsure_at: chance.optional() }),
    obj({ name: ruleName, sites: ruleSites, apps: ruleApps, enabled: z.boolean().optional(), action: z.string().trim().min(1).max(1000), do: z.enum(["deny", "ask", "allow"]).default("ask") }),
  ], { error: "a rule has a name and either text (what to take out of what is read; do: remove or mark) or action (what must not be pressed; do: deny, ask or allow)" });
  return obj({
    timezone: z.string().refine(validZone, "unknown IANA time zone").optional(),
    policy: section({
      writes: z.enum(["allow", "deny"]).optional(),
      rules: z.array(obj({
        connector: z.string().optional(), method: z.string().optional(), path: z.string().optional(),
        effect: z.enum(["read", "write", "trade"]).optional(), action: z.enum(["allow", "deny"]),
      })).optional(),
      extensions: z.enum(["allow", "confirm"]).optional(),
      secret_scope: z.enum(["open", "confirm"]).optional(),
      plugin_sandbox: z.enum(["off", "on"]).optional(),
      secret_set_tool: z.enum(["on", "off"]).optional(),
      key_expiry_warn_days: z.number().int().min(0).max(365).optional(),
    }),
    files: section({ save: z.enum(["anywhere", "listed"]).optional(), dirs: z.array(z.string()).optional(), workspace_keep_days: z.number().int().min(0).optional() }),
    network: section({ private_addresses: z.enum(["allow", "deny"]).optional() }),
    web: section({
      max_bytes: z.number().int().min(1_048_576).optional(),
      browser: section({ path: z.string().optional(), tabs: z.number().int().min(1).max(16).optional(), downloads_dir: downloadsDir.optional(),
        use: z.enum(["auto", "extension", "dedicated"]).optional(), exclude: z.array(excludeHost).optional(), launch: z.boolean().optional(),
      }),
      block_rest_minutes: z.number().int().min(0).max(1440).optional(),
      renderers: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/)).max(32).optional(),
    }),
    browser: section({
      dialogs: section({
        timeout_ms: z.number().int().min(500).max(60_000).optional(),
        ask_timeout_ms: z.number().int().min(1000).max(600_000).optional(),
        pre_attach: z.enum(["report", "reload"]).optional(), loop: z.enum(["blank", "report"]).optional(),
        alert: dialogPolicy.optional(), confirm: dialogPolicy.optional(), prompt: dialogPolicy.optional(), beforeunload: dialogPolicy.optional(),
        sites: z.record(excludeHost, obj({ alert: dialogPolicy.optional(), confirm: dialogPolicy.optional(), prompt: dialogPolicy.optional(), beforeunload: dialogPolicy.optional() })).optional(),
      }),
      popups: z.enum(["work_sites", "all", "chrome_default"]).optional(),
      page_hook: z.enum(["work_sites", "off"]).optional(),
      interstitial: z.enum(["blank", "report"]).optional(),
      file_urls: z.enum(["allow", "deny"]).optional(),
      network_files: z.enum(["private", "any", "off"]).optional(),
      block_admin: z.boolean().optional(),
      tell_changes: z.boolean().optional(),
      site_auto_login: z.boolean().optional(),
      user_page: z.boolean().optional(),
      engines: section({ agent_browser: z.enum(["pinned", "latest"]).optional() }),
      upload_dirs: z.array(uploadDir).optional(),
      quiet_sites: z.array(quietSite).optional(),
      cert_pass: z.enum(["normal", "strict"]).optional(),
      run: section({ permissions: z.enum(["full", "sandbox"]).optional() }),
      trace: z.boolean().optional(),
      secrets: section({ check_origin: z.boolean().optional() }),
      sign_in: section({
        default: z.enum(["allow", "ask", "never"]).optional(),
        allow: z.array(excludeHost).optional(), ask: z.array(excludeHost).optional(), never: z.array(excludeHost).optional(),
      }),
    }),
    memory: section({ enabled: z.boolean().optional() }),
    rooms: section({ enabled: z.boolean().optional(), wake_limit: z.number().int().min(1).max(1000).optional(), file_mb: z.number().int().min(1).max(500).optional(), room_mb: z.number().int().min(1).max(100_000).optional() }),
    calls: section({
      budget: z.record(z.string(), z.strictObject({ wait_s: z.number().int().min(1).max(3600), answer_s: z.number().int().min(1).max(3600) })).optional(),
    }),
    filters: section({
      enabled: z.boolean().optional(),
      apps: ruleApps,
      models: z.array(obj({ id: z.string().min(1).max(100), free_only: z.boolean().optional() })).max(5).optional(),
      monthly_usd: z.number().min(0).max(1000).optional(),
      on_error: z.enum(["show", "hide"]).optional(),
      edit: z.enum(["chat", "owner"]).optional(),
      locked: z.boolean().optional(),
      phone: z.boolean().optional(),
      cover: section({ page: z.boolean().optional(), screenshots: z.boolean().optional(), search: z.boolean().optional(), scripts: z.enum(["filter", "block"]).optional(), links: z.boolean().optional() }),
      rules: z.array(filterRule).max(20).refine((r) => new Set(r.map((x) => x.name)).size === r.length, "two rules have the same name").optional(),
    }),
    audit: section({
      reads: z.enum(["summary", "full"]).optional(), writes: z.enum(["summary", "full"]).optional(),
      retention_days: z.number().int().min(0).optional(), fsync: z.enum(["always", "writes", "batch"]).optional(),
    }),
    tools: section({ exposure: z.enum(["auto", "all", "core"]).optional() }),
    updates: section({ check: z.boolean().optional() }),
    daemon: section({ idle_exit_minutes: z.number().positive().optional(), always_on: z.boolean().optional() }),
    admin: section({ port: z.number().int().min(1).max(65535).optional(), block_requests: z.boolean().optional() }),
    server: section({
      enabled: z.boolean().optional(),
      listen: z.string().refine(validListen, "must be host:port, for example 0.0.0.0:7662").optional(),
      public_url: z.string().refine(validPublicUrl, "must be an origin such as https://sonbal.example.com (https, no path)").optional(),
      lan_hosts: z.array(z.string()).optional(),
      secret_entry: z.enum(["any", "lan_only"]).optional(),
      oauth: section({
        access_ttl_s: z.number().int().positive().optional(), refresh_ttl_days: z.number().positive().optional(),
        extra_redirects: z.array(z.string()).optional(),
      }),
    }),
    hub: section({
      url: z.string().refine(validHubUrl, "must be an origin such as https://sonbal.example.com or http://192.168.0.10:7662 (no path)").optional(),
      fallback: z.enum(["local", "fail"]).optional(),
      browser_control: z.boolean().optional(),
      home_link: z.boolean().optional(),
    }),
    limits: z.record(z.string(), z.string()).optional(),
    connectors: section({ disabled: z.array(z.string()).optional() }),
    sources: z.record(z.string(), z.array(z.string())).optional(),
  });
};
const SCHEMA = makeSchema(false);
const STRICT = makeSchema(true);

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(base: Plain, over: Plain): Plain {
  const out: Plain = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = isPlain(v) && isPlain(base[k]) ? merge(base[k] as Plain, v) : v;
  }
  return out;
}

function lineOf(doc: Document, lc: LineCounter, path: PropertyKey[]): number | undefined {
  // Walk up until a node with a source range exists (e.g. a missing key points at its parent).
  for (let n = path.length; n >= 0; n--) {
    const node = doc.getIn(path.slice(0, n).map((p) => (typeof p === "symbol" ? String(p) : p)), true);
    if (isNode(node) && node.range) return lc.linePos(node.range[0]).line;
  }
  return undefined;
}

/**
 * Turns YAML syntax errors (first) and schema issues into messages with 1-based lines.
 * Shared by config and connector parsing.
 */
export function yamlErrorLines(
  doc: Document, lineCounter: LineCounter, issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): Array<{ line?: number; message: string }> {
  const out: Array<{ line?: number; message: string }> = doc.errors.map((e) => ({
    line: e.linePos?.[0]?.line, message: e.message.split("\n")[0]!,
  }));
  for (const i of issues) {
    const where = i.path.length ? `${i.path.map(String).join(".")}: ` : "";
    out.push({ line: lineOf(doc, lineCounter, i.path), message: `${where}${i.message}` });
  }
  return out;
}

/** The line of a key itself (not of its value, which may start on the next line). */
function keyLine(doc: Document, lc: LineCounter, path: PropertyKey[]): number | undefined {
  const parent = path.length > 1 ? doc.getIn(path.slice(0, -1).map((p) => (typeof p === "symbol" ? String(p) : p)), true) : doc.contents;
  if (isMap(parent)) {
    const name = String(path[path.length - 1]);
    const pair = parent.items.find((it) => isScalar(it.key) && String(it.key.value) === name);
    if (pair && isNode(pair.key) && pair.key.range) return lc.linePos(pair.key.range[0]).line;
  }
  return lineOf(doc, lc, path);
}

/** Keys the format does not know: a typo (e.g. in a restriction) would otherwise be dropped without a word. */
function unknownKeys(doc: Document, lc: LineCounter, data: unknown): ConfigError[] {
  const r = STRICT.safeParse(data);
  if (r.success) return [];
  const out: ConfigError[] = [];
  for (const i of r.error.issues) {
    if (i.code !== "unrecognized_keys") continue;
    for (const k of i.keys) {
      const path = [...i.path, k];
      out.push({ line: keyLine(doc, lc, path), message: `${path.map(String).join(".")}: unknown key (ignored; check the spelling)`, severity: "warning" });
    }
  }
  return out.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

/**
 * Parses config text. Returns the merged config with warnings (unknown keys, ignored), or the list of errors
 * (with the warnings after them). Lines are 1-based.
 */
export function parseConfig(text: string): { config: Config; warnings: ConfigError[] } | { errors: ConfigError[] } {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc });
  if (doc.errors.length) return { errors: yamlErrorLines(doc, lc, []) };
  const data = doc.toJS() ?? {};
  const warnings = unknownKeys(doc, lc, data);
  const parsed = SCHEMA.safeParse(data);
  if (!parsed.success) return { errors: [...yamlErrorLines(doc, lc, parsed.error.issues), ...warnings] };
  return { config: merge(DEFAULT_CONFIG as unknown as Plain, parsed.data as Plain) as unknown as Config, warnings };
}

/**
 * Sets (or, for `null`, removes) one dotted key in config text, keeping comments and layout, and checks the whole
 * result with parseConfig. Returns the new text, or the errors; nothing is written here. A key the schema does not
 * know is refused (a typo would otherwise be dropped silently as an "unknown key" warning).
 */
export function editConfigText(text: string, path: string[], value: unknown): { text: string; config: Config } | { errors: ConfigError[] } {
  const src = text.replace(/^\uFEFF/, "");
  const doc = parseDocument(src);
  if (doc.errors.length) return { errors: yamlErrorLines(doc, new LineCounter(), []) };
  const before = new Set(parseWarnings(src));
  let out: string;
  try {
    if (value === null) doc.deleteIn(path);
    else doc.setIn(path, value);
    out = String(doc);
  } catch (e) {
    return { errors: [{ message: `cannot set ${path.join(".")}: ${(e as Error).message}` }] };
  }
  const r = parseConfig(out);
  if ("errors" in r) return { errors: r.errors.filter((e) => e.severity !== "warning") };
  const fresh = r.warnings.filter((w) => !before.has(w.message));
  if (fresh.length) return { errors: fresh.map((w) => ({ ...w, message: `${w.message} (not a setting)` })) };
  return { text: out, config: r.config };
}

function parseWarnings(text: string): string[] {
  const r = parseConfig(text);
  return "errors" in r ? [] : r.warnings.map((w) => w.message);
}

const DEBOUNCE_MS = 200;

export class ConfigStore extends EventEmitter {
  private current: Config = DEFAULT_CONFIG;
  private base: Config = DEFAULT_CONFIG;   // the file's config, before the overlay
  private overlay: () => Record<string, string> = () => ({});
  private errs: ConfigError[] = [];
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;

  constructor(private readonly file: string) {
    super();
    this.load();
  }

  get(): Config { return this.current; }

  /** The file's own config (last good one), before owner locks are laid over it. Read-only. */
  fileConfig(): Config { return this.base; }

  /** Owner locks: dotted key -> value laid over the file's config, again on every reload. */
  setOverlay(fn: () => Record<string, string>): void {
    this.overlay = fn;
    this.reapplyOverlay();
  }

  /** Re-runs the overlay on the last good file config (works while config.yaml is invalid) and emits "change" if the effective config changed. */
  reapplyOverlay(): void {
    const before = JSON.stringify(this.current);
    this.apply();
    if (JSON.stringify(this.current) !== before) this.emit("change", this.current);
  }

  private apply(): void {
    const keys = this.overlayEntries();
    if (keys.length === 0) { this.current = this.base; return; }
    const copy = structuredClone(this.base) as unknown as Record<string, unknown>;   // never mutate DEFAULT_CONFIG
    for (const [dotted, value] of keys) {
      const path = dotted.split(".");
      let node = copy;
      for (const p of path.slice(0, -1)) {
        if (typeof node[p] !== "object" || node[p] === null) node[p] = {};
        node = node[p] as Record<string, unknown>;
      }
      node[path[path.length - 1]!] = value;
    }
    this.current = copy as unknown as Config;
  }

  private overlayEntries(): Array<[string, string]> {
    try { return Object.entries(this.overlay()); } catch { return []; }
  }
  errors(): ConfigError[] { return this.errs; }

  /**
   * Re-reads the file. A broken file keeps the last good config and emits "invalid". A file that loads emits
   * "change" when values differ, and "warn" when it has unknown keys that were not reported before.
   */
  reload(): void {
    const before = JSON.stringify(this.current);
    const warnedBefore = JSON.stringify(this.errs.filter((e) => e.severity === "warning"));
    const failed = this.load();
    if (failed) { this.emit("invalid", this.errs); return; }
    if (JSON.stringify(this.current) !== before) this.emit("change", this.current);
    if (this.errs.length > 0 && JSON.stringify(this.errs) !== warnedBefore) this.emit("warn", this.errs);
  }

  startWatching(): void {
    if (this.watcher) return;
    const name = basename(this.file);
    try {
      this.watcher = watch(dirname(this.file), (_event, changed) => {
        if (changed && String(changed) !== name) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.reload(), DEBOUNCE_MS);
      });
      this.watcher.on("error", () => this.stopWatcher());
    } catch {
      this.watcher = undefined; // folder missing: callers can retry later
    }
  }

  close(): void {
    clearTimeout(this.timer);
    this.stopWatcher();
  }

  private stopWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** Returns true when the file could not be used (last good config kept). */
  private load(): boolean {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.base = DEFAULT_CONFIG;
        this.apply();
        this.errs = [];
        return false;
      }
      this.errs = [{ message: `cannot read config file: ${(e as Error).message}` }];
      return true;
    }
    const result = parseConfig(text.replace(/^\uFEFF/, ""));
    if ("errors" in result) {
      this.errs = result.errors;
      return true;
    }
    this.base = result.config;
    this.apply();
    this.errs = result.warnings;
    return false;
  }
}
