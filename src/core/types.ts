import type { StageTiming } from "../web/render-types.js";

export type Effect = "read" | "write" | "trade";

export const CAUSES = [
  "not_configured", "vault_locked", "secret_scope", "rate_limited", "upstream_error", "unreachable",
  "blocked_by_policy", "needs_approval", "bad_request", "plugin_error", "outcome_unknown",
  "not_executed", "still_running",
  // Browser control (B1, design 5 section 11); the rest of that table arrives with the bundles that use it.
  "no_browser", "extension_outdated", "blocked_by_dialog", "needs_decision", "tab_not_owned", "unattachable", "paused_by_user",
  "local_file_blocked", "dialog_loop", "interstitial",
  // A scoped personal token (design 2026-12-20-token-scope).
  "token_scope",
  // Browser engines (B2).
  "engine_failed", "needs_user",
  // Secrets in pages (B3).
  "secret_not_found", "origin_mismatch",
  // Input and quiet mode (B4).
  "quiet_mode",
  // The hub and attached PCs (B5).
  "node_unavailable",
] as const;
export type Cause = (typeof CAUSES)[number];

/** Profile (account) names become part of vault ids ("<connector>.<profile>.<field>") and state file names: no dots or slashes. */
export const PROFILE_PATTERN = /^[A-Za-z0-9_-]+$/;

/** One attempt of a multi-step read (the web reader): the step, the route it took, and how it went. */
export interface ReadStep {
  step: string; via: string; ok: boolean; cause?: string; detail?: string; /** The original error code, for diagnosis. */ code?: string;
  /** A render step: how long each stage of the browser read took (`ms` is the stage's own duration). */
  stages?: StageTiming[];
}

export interface FailureExtra {
  /** The attempts made before the failure (web reading), for the failure answer's `steps`. */
  steps?: ReadStep[];
  retry_in_s?: number;
  /** The work was never handed over (the PC it was for is not connected): nothing ran. */
  not_sent?: boolean;
  /** An engine failure (engine_failed): whether sending the call again may help (true when not said). */
  retry?: boolean;
  /** An engine failure (engine_failed): the last lines the engine wrote to stderr, redacted. */
  stderr_tail?: string[];
  /** browser_run code that threw: the error's own name and its stack, redacted. */
  error_name?: string;
  /** browser_run: the line of the call's code that failed (`line 3: await ...`). */
  code_at?: string;
  stack?: string;
  /** What the answer says beside the failure (browser_run: the state of the session's child was lost). */
  note?: string;
  /** A list of commands that stopped at a failure (browser cmds): how many ran, where it stopped, each one's result. */
  ran?: number;
  stopped_at?: number;
  /** Typed input (browser keys): how many characters or key presses went in before the call failed. */
  typed?: number;
  results?: unknown[];
  /** The hints of the commands that ran before the failure (browser cmds); the answer puts them after its own. */
  hints?: string[];
  /** The images the commands before the failure made (browser cmds): image blocks after the text, never in it. */
  _images?: { mime: string; base64: string }[];
  /** A line's onLeave failed while building its error: what it threw (the answer is not_executed instead). */
  leave_error?: string;
  /**
   * A secret_not_found of a `{{secret:...}}` placeholder: which kind of entry it named (a site sign-in and its site, or a
   * connector's field), so a hub reads it without parsing the message (B5 M5).
   */
  secret_ref?: { kind: "site"; site: string } | { kind: "connector" };
  alternatives?: string[];
  next_steps?: string[];
  data?: unknown;
  http_status?: number;
  setting?: string;
  /** A browser read: what the egress filter refused or could not reach for the page, as "host:port (reason)". */
  blocked?: string[];
  /** An answer refused for its size: its media type, and its size when known (declared by the server). */
  body?: { content_type?: string; bytes?: number };
  /** A failed browser read: how long each stage took before it failed (same shape as ReadStep.stages). */
  stages?: ReadStep["stages"];
  /** A renderer that could not run for this read (not a failed read): the reader goes on to the next one. */
  skip?: boolean;
  /**
   * The failure is final for the whole read: no other renderer is tried and no server-HTML fallback is returned (the
   * browser's Safe Browsing "dangerous site" warning: giving the page another way would pass the warning).
   */
  final?: boolean;
  /**
   * The redirects did not end within the limit. A site that sets a cookie on each hop loops for a client that keeps
   * none, while a browser reads it.
   */
  redirect_loop?: boolean;
  /** A transport failure's class and original code (see describe() in http.ts). */
  net?: { kind: "dns" | "reset" | "connect_timeout" | "refused" | "timeout" | "cert" | "other"; code: string; cert?: "expired" | "not_yet_valid" | "name_mismatch" | "missing_intermediate" | "self_signed" | "untrusted" };
  /** The certificate failure before the AIA re-check, when the re-check failed for another certificate reason (`net.cert`). */
  aia_first?: { code: string; cert: "missing_intermediate" };
  /**
   * An attached PC refused a web job because its own network rests on the host (it blocked that network): why. The hub
   * keeps the same rest for that PC's network, for retry_in_s.
   */
  block_rest?: { why: string; /** The host the PC rests on (a redirect's, when the hop led there). */ host?: string };
  /** Why the user's own browser (the extension renderer) did not read. */
  extension?: "not_installed" | "excluded" | "deny" | "dedicated" | "pending" | "not_connected" | "busy";
}

export class SonbalError extends Error {
  constructor(readonly cause: Cause, message: string, readonly extra: FailureExtra = {}) {
    super(message);
    this.name = "SonbalError";
  }
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  /** The body as a stream, when the transport has one (Node's fetch); lets a reader stop early at a size cap. */
  body?: ReadableStream<Uint8Array> | null;
}
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect: "manual"; signal?: AbortSignal },
) => Promise<FetchResponse>;

export type QueryPairs = Array<[string, string]>;

export interface CallerRequest {
  connector: string;
  method: string;
  path: string;
  params?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, string>;
  account?: string;
  hostKey?: string;                 // connector code only: a key of the connector's own hosts, chosen over the path route
  cacheTtl?: number;                // seconds; connector code may shorten or lengthen the cache of one public read
}

export interface PreparedRequest {
  method: string;
  origin: string;
  path: string;
  query: QueryPairs;
  rawQuery?: string;
  headers: Record<string, string>;
  body?: string;
  cacheTtl?: number;
  shown: Record<string, string>;
  meta: Record<string, unknown>;
  /** Dot paths in the JSON response to add to redaction. */
  register?: string[];
  /**
   * Names that change on every build, such as a timestamp and the signature over it: query parameter names (in
   * `query` and `rawQuery`) and header names (matched case-insensitively). They are left out of a trade's approval
   * hash so the connector's `refresh` can renew them right before sending; everything else must stay as approved.
   * Built-in connector code only.
   */
  volatileParams?: string[];
}

export interface ViewOptions {
  offset?: number;
  fields?: string[];
  where?: Record<string, unknown>;
  fmt?: "auto" | "json" | "table";
  max_chars?: number;
  save?: string;
}

/** A person's answer to an in-chat question; `unavailable` covers cancel, errors, timeouts and anything unclear. */
export type ElicitAnswer = "approve" | "reject" | "unavailable";

export interface SessionInfo {
  id: string;
  client: string;
  route: "local" | "remote" | "admin" | "cli" | "attached";
  capabilities: { elicitation?: boolean };
  /** The connection the owner approved (route remote): what a member of the rooms is known by. */
  app?: { grant: string; client_id: string; name?: string; personal?: true; /** The site it signed in from, for its icon. */ site?: string };
  /** When it began (route remote): an app may open a new session in the middle of its work, see mcp-ext/turns.ts. */
  since?: number;
  /** The attached PC whose relayed client this session is (route attached): its node id. */
  node?: string;
  /** Set on a session an attached PC makes for a call its hub sent (B5 `browser.control`): the call came from the hub. */
  via?: "hub";
  /**
   * The hub's address as that PC knows it (route attached; the PC gave it at pairing): links handed to this session or
   * opened on its PC are built on it, so a PC attached over the LAN never gets the hub's loopback or public address.
   */
  hubBase?: string;
  /**
   * Set on an attached PC's session that is answered by the PC on its own because the hub could not be reached
   * (design 6.5): why. For the session's whole life its answers carry the standalone notice and connectors with secret
   * keys run on half their limits, even after the hub is back (the hub may be using the same keys meanwhile).
   */
  standalone?: string;
  /**
   * The notice such a session's answers carry right now, when it differs from the plain standalone notice: once the hub
   * is back, "the hub is back; …" on an answer already running (the session rejoins the hub at its next request).
   */
  hubNotice?: () => string | undefined;
  /**
   * A personal token's deny list (design 2026-12-23-token-deny), asked for every request a call sends, whichever tool
   * made it: why this one is blocked, or undefined.
   */
  denies?: (r: { connector: string; path: string; effect: string }) => string | undefined;
  /**
   * Asks the person in the client's own chat to approve or reject (MCP elicitation, design 6.7 step 3). Set by the
   * MCP server only for a local or remote session whose client declared form elicitation (design 2 decision 20); any
   * other session approves in the admin page. `signal` withdraws the question. Never rejects.
   */
  elicit?(message: string, signal: AbortSignal): Promise<ElicitAnswer>;
}

export type Envelope = { ok: boolean; [key: string]: unknown };

/** On an answer holding only some of the provider's rows (null: it is whole, though a count beside it says otherwise): how many, of how many, and how to get the others. A symbol key: never shown. */
export const PART_OF: unique symbol = Symbol("sonbal.partOf");
export interface PartOf { here: number; total?: number; rest: string }

/**
 * The raw bytes of a binary answer, on its data placeholder ({binary: true, ...}) for connector code in the same
 * process (ctx.get). A symbol key: never serialized, rendered, cached or audited.
 */
export const RAW_BYTES: unique symbol = Symbol("sonbal.rawBytes");
