// What a renderer is asked and what it answers (design 6.3 and 6.8). The user's own browser (the extension renderer)
// and the local renderer (the dedicated browser on this computer) come first; on a hub, an attached PC's browser (W4,
// pc-renderer.ts) and plugin renderers (W5) answer the same shape.
import { BRAND } from "../brand.js";

/** An image is content, not an icon, when it is wider and taller than this many pixels (or has an alt). */
export const IMAGE_MIN_PX = 100;

/**
 * The parts of a browser read that are timed, in the order they run. pass_hold: the user's browser held the read's new
 * tab while another read's warning pass ran (only then).
 */
export type Stage = "pass_hold" | "navigate" | "load" | "bot_wait" | "wait_text" | "scroll" | "collect";
/** One timed stage: `ms` is the stage's own duration; `chars` is the page's visible text length where it is known (wait_text). */
export interface StageTiming { stage: Stage; ms: number; chars?: number }

const STAGE_LABEL: Record<Stage, string> = { pass_hold: "hold", navigate: "nav", load: "load", bot_wait: "bot", wait_text: "text", scroll: "scroll", collect: "html" };
const STAGES = new Set<string>(Object.keys(STAGE_LABEL));
/** The short name of a stage, as the stage list and the progress message ("<host>: <label>") give it. */
export const stageLabel = (stage: Stage): string => STAGE_LABEL[stage];
/** Seconds with one decimal; "0 s" under 50 ms. */
const stageSecs = (ms: number): string => (ms < 50 ? "0 s" : `${(ms / 1000).toFixed(1)} s`);

/** What introduces the stage list in a step's detail or a failure message. */
export const STAGES_SEP = "; stages: ";

/** "load 1.2 s, bot 0 s, text 3.4 s (812 chars), scroll 0.6 s, html 0.1 s": the stages that ran, in order. */
export function stagesText(stages: readonly StageTiming[]): string {
  return stages.map((s) => `${stageLabel(s.stage)} ${stageSecs(s.ms)}${s.chars !== undefined ? ` (${s.chars} chars)` : ""}`).join(", ");
}

/** `v` as stage timings: well-formed entries only (an answer from an older or odd sender); undefined when none. */
export function asStages(v: unknown): StageTiming[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: StageTiming[] = [];
  for (const x of v) {
    if (typeof x !== "object" || x === null) continue;
    const o = x as Record<string, unknown>;
    if (typeof o.stage !== "string" || !STAGES.has(o.stage) || typeof o.ms !== "number" || !Number.isFinite(o.ms) || o.ms < 0) continue;
    const chars = typeof o.chars === "number" && Number.isInteger(o.chars) && o.chars >= 0 ? o.chars : undefined;
    out.push({ stage: o.stage as Stage, ms: Math.round(o.ms), ...(chars !== undefined ? { chars } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Times the stages of one browser read. `begin(stage)` ends the stage that runs and starts the next; `end()` ends the last.
 * The clock is `Date.now()` (real time, which fake timers drive in tests). `onBegin` is told each stage as it begins
 * (the dedicated window reports it as the read's current step).
 */
export class StageLog {
  private readonly done: StageTiming[] = [];
  private open: { stage: Stage; at: number; chars?: number } | undefined;

  constructor(private readonly onBegin?: (stage: Stage) => void) {}

  begin(stage: Stage): void {
    if (this.open?.stage === stage) return;   // a stage that is already running goes on
    this.close();
    this.open = { stage, at: Date.now() };
    this.onBegin?.(stage);
  }

  /** The visible text length seen in the running stage. */
  chars(n: number): void {
    if (this.open) this.open.chars = n;
  }

  /** Ends the running stage and returns all stages. */
  end(): StageTiming[] {
    this.close();
    return this.list();
  }

  /** The stages so far, the running one included with its time up to now. */
  list(): StageTiming[] {
    const running = this.open ? [{ stage: this.open.stage, ms: Math.max(0, Date.now() - this.open.at), ...(this.open.chars !== undefined ? { chars: this.open.chars } : {}) }] : [];
    return [...this.done, ...running];
  }

  private close(): void {
    if (!this.open) return;
    this.done.push({ stage: this.open.stage, ms: Math.max(0, Date.now() - this.open.at), ...(this.open.chars !== undefined ? { chars: this.open.chars } : {}) });
    this.open = undefined;
  }
}

export interface RenderRequest {
  url: string;
  /** When the page counts as loaded, then how long to wait on top (scripts that fill the page late). */
  wait?: { until: "load" | "domcontentloaded" | "networkidle"; extra_ms?: number };
  /** For the navigation (and for a download it starts). A bot check adds its own wait of at most 30 s. */
  timeout_ms: number;
  /**
   * Epoch ms (real time: the read budget's clock) by which the browser step must end. The extension ends its read two
   * seconds before it; the navigation limit above is the other bound.
   */
  deadline?: number;
  /** The largest page or file accepted; larger is bad_request. */
  max_bytes: number;
  /** network.private_addresses is deny: every request of the page goes through the egress filter. */
  denyPrivate: boolean;
  /** Read in a visible window (otherwise a headless browser, or a tab in a window that is already open). */
  visible?: boolean;
  /** Told what takes long before the page loads (the first render downloads the browser module). */
  onProgress?: (msg: string) => void;
  /** The user's own browser only: whether it may pass a warning with UI Automation, or leave it to the next renderer. */
  warningPass?: "allow" | "skip";
  /** The site is a signed-in one for this read (a login: true rule or a recorded login host): an attached PC is told so. */
  signedIn?: boolean;
}

export interface RenderResult {
  final_url: string;
  /** The HTTP status of the last document loaded (0 when none was seen). */
  status: number;
  title?: string;
  /** none: no bot check; waited: one cleared by itself while waiting; unresolved: still there after the wait. */
  challenge: "none" | "waited" | "unresolved";
  kind: "html" | "file";
  html?: string;
  /** A download the page started (kind "file"). */
  file?: { name: string; mime: string; bytes: Uint8Array };
  /** What the egress filter refused or could not reach for this page, as "host:port (reason)"; never a path. */
  blocked?: string[];
  /** The child frames' HTML (the user's own browser reads every frame), by the frame's address. */
  frames?: { url: string; html: string }[];
  /**
   * How many <img>s of the page and its frames are content in the rendered page (loaded size over 100 px both ways, or an
   * alt). Absent from an older extension or PC: then unknown, not zero.
   */
  meaningfulImages?: number;
  /** How many windows or tabs the page opened during the read (all closed with it). Absent: none, or an older extension or PC. */
  popups?: number;
  /**
   * The dialogs the page showed (alert, confirm, prompt), answered as a person reading it would: confirm OK, prompt
   * its default. Without an answer a browser cancels them, and a page that asks "continue?" first sends the read away.
   */
  dialogs?: PageDialog[];
  /** The read passed a certificate warning of this kind (the dedicated window, by the user's decision): the connection was not verified. */
  certificate?: CertKind;
  /** The user's own browser passed Chrome's warning of this kind for the page (HTTPS-First, or a certificate's, with its kind). */
  warningPassed?: WarningPassed;
  /** How long each stage of the read took (the render step's detail). Absent from an older extension or PC. */
  stages?: StageTiming[];
  /** What the renderer noticed about the read that the reader should be told (frames that did not answer); absent when nothing. */
  notes?: string[];
  /** The page is a static refusal (an edge server's "Access Denied"): `challenge` is "unresolved", and no waiting clears it. */
  refused?: boolean;
  /** Where the page was read, for the render step (a PC's renderer: "on <PC> with extension"). */
  on?: string;
  /**
   * The dedicated browser read the page with the settings this read asked for deferred: a browser control session holds
   * it (J17), and it restarts with them when that session ends. Put in the render step.
   */
  deferred?: string;
}

export interface PageDialog { type: "alert" | "confirm" | "prompt"; message: string }
/** Dialogs a renderer reports for one read; a page that shows more (a loop) is reported as having shown at least this many. */
export const DIALOGS_MAX = 20;

/** One frame's content is waited for this long at most, by both browser renderers; a slower frame is left out of the read. */
export const FRAME_CONTENT_MS = 3_000;
/** A page's load wait ends this long after its DOMContentLoaded (a request that never ends keeps `load` from firing); the document it has is read. */
export const LOAD_GRACE_MS = 10_000;
/** The note when a browser could not list a page's frames in time, so its child frames are not in the read. */
export const FRAME_LIST_NOTE = `the page's frames could not be listed in ${FRAME_CONTENT_MS / 1000} s; its child frames are not in this read`;
/** A renderer's notes in a result are at most this many, each at most this long (as dialogs are capped). */
export const NOTES_MAX = 10;
export const NOTE_MAX_CHARS = 300;
/** The note for frames left out because they did not answer within FRAME_CONTENT_MS. */
export const frameNote = (n: number): string => `${n} frame${n === 1 ? "" : "s"} did not answer in ${FRAME_CONTENT_MS / 1000} s`;

export interface Renderer {
  id: string;
  label: string;
  /**
   * When this renderer loaded the page, a sign-in page, members-only notice or unresolved bot check ends the loop (the
   * user's own browser has the user's sign-ins: another renderer would not do better).
   */
  authoritative?: boolean;
  /**
   * It says "reading <host> in <label>" through req.onProgress itself, once it can take the read (the user's own
   * browser: not when it is skipped, so a user without the extension is not told it reads in their browser).
   */
  announcesRead?: boolean;
  render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult>;
  /** Whether it can read at all now (the dedicated window: a browser is installed); absent means it can. */
  available?(): boolean;
  /** Releases what the renderer holds (core shutdown). */
  close?(): Promise<void>;
}

// Network failure classes shared by the daemon (src/core/http.ts) and the browser extension bundle. No Node or DOM
// dependency here: the extension must be able to import this file.

export type CertKind = "expired" | "not_yet_valid" | "name_mismatch" | "missing_intermediate" | "self_signed" | "untrusted";

export const CERT_TEXT: Record<CertKind, string> = {
  expired: "the site's certificate has expired",
  not_yet_valid: "the site's certificate is not valid yet",
  name_mismatch: "the site's certificate is for another name",
  missing_intermediate: "the site did not send its intermediate certificate",
  self_signed: "the site's certificate is self-signed",
  untrusted: "the site's certificate is not from a trusted authority",
};

/** The kind of a certificate error from its Node (OpenSSL) code; undefined when the code is not a certificate error. */
export function certKindOf(code: string): CertKind | undefined {
  switch (code) {
    case "CERT_HAS_EXPIRED": return "expired";
    case "CERT_NOT_YET_VALID": return "not_yet_valid";
    case "ERR_TLS_CERT_ALTNAME_INVALID": return "name_mismatch";
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY": return "missing_intermediate";
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN": return "self_signed";
    default: return /CERT/.test(code) ? "untrusted" : undefined;
  }
}

/**
 * The certificate warnings that are passed, by the user's decision (ruling W6): an expired certificate, one for another
 * name, one from an authority the browser does not trust (self-signed included). Every other error is never passed: a
 * revoked certificate, HSTS and pinning errors, a blocked page (ERR_BLOCKED_BY_CLIENT, which Safe Browsing's warning
 * also is), a reset.
 */
export const PASSABLE_CERT_ERRORS: Readonly<Record<string, CertKind>> = {
  "net::ERR_CERT_DATE_INVALID": "expired",
  "net::ERR_CERT_COMMON_NAME_INVALID": "name_mismatch",
  "net::ERR_CERT_AUTHORITY_INVALID": "untrusted",
};

/** The kind of a passable certificate warning from a Chrome net error code ("net::ERR_CERT_DATE_INVALID"); undefined otherwise. */
export const passableCert = (code: string): CertKind | undefined => (Object.hasOwn(PASSABLE_CERT_ERRORS, code) ? PASSABLE_CERT_ERRORS[code] : undefined);

/** The warnings of Chrome the user's own browser passes (W6 Task 20): HTTPS-First's, and a passable certificate's. Never Safe Browsing's. */
export type WarningKind = "https_first" | "certificate";
export type WarningPassed = { kind: "https_first" } | { kind: "certificate"; cert: CertKind };

/** `v` as a WarningPassed (an answer from an extension or a PC), or undefined when it is not one. */
export function asWarningPassed(v: unknown): WarningPassed | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (o.kind === "https_first") return { kind: "https_first" };
  if (o.kind === "certificate" && typeof o.cert === "string" && Object.hasOwn(CERT_TEXT, o.cert)) return { kind: "certificate", cert: o.cert as CertKind };
  return undefined;
}

/** The titles of Chrome's Safe Browsing warning page (Korean and English UI): it is never passed. */
export const SAFE_BROWSING_TITLES: readonly string[] = ["보안 오류", "Security error"];
/** The titles of Chrome's certificate warning page (Korean and English UI). */
export const PRIVACY_ERROR_TITLES: readonly string[] = ["개인 정보 보호 오류", "Privacy error"];

/** A main-frame navigation the browser itself blocked (Safe Browsing, another extension, a policy): final for the whole read, never given another way. */
export const BLOCKED_BY_CHROME = `Chrome blocked this page (Safe Browsing, another extension or a policy); ${BRAND.product} does not pass it`;

/** A renderer with less than this much of the read's budget left is not started (a same-site wait leaves at the same point). */
export const MIN_RENDER_MS = 10_000;
