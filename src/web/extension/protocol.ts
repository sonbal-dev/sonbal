// The messages between the daemon and the browser extension (design 4, 5.2): JSON text frames on the admin server's
// loopback WebSocket path. The extension is the client; the daemon answers its hello and then sends it requests.
import { createHmac, timingSafeEqual } from "node:crypto";
import { EXTENSION_PUBLIC_KEY, extensionIdOf } from "./key.js";
import {
  ASSIST_KINDS, BROWSER_NAMES, DOWNLOAD_STATES, isNonce, USER_AGENT_MAX, type ExtEvent, isWorkNonce, isProof, proofInput, PUT_BACK_MAX, type Assist, type AssistNote, type BrowserName, type FileHeader, type Hello, type ProofRole, type Prove,
} from "./wire.js";

export * from "./wire.js";

/** The extension ids allowed as `chrome-extension://<id>` Origin: the repo key's (a store build's id joins later). */
export const EXTENSION_IDS: readonly string[] = [extensionIdOf(EXTENSION_PUBLIC_KEY)];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

/** The frame as an object, or undefined when it is not a JSON object. */
export function parseFrame(text: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) ? v : undefined;
  } catch { return undefined; }
}

/** A browser version as it may reach logs and the terminal: "157.0.7000.12", "unknown" (no control characters). */
const BROWSER_VERSION = /^[0-9A-Za-z. _-]{1,100}$/;
/** A build as it may reach logs: a build id or a manifest version. */
const BUILD = /^[0-9A-Za-z.+_-]{1,200}$/;

/**
 * The hello in `m`, or undefined when `m` is not a well-formed hello. A hello never carries the token (it goes in the
 * prove, once the daemon proved itself): one that does is an older extension's and is refused.
 */
export function asHello(m: Record<string, unknown>): Hello | undefined {
  if (m.op !== "hello" || !isNonce(m.nonce) || !isStr(m.build) || !BUILD.test(m.build) || !isObj(m.browser) || m.token !== undefined) return undefined;
  const { name, version } = m.browser;
  if (!isStr(name) || !(BROWSER_NAMES as readonly string[]).includes(name) || !isStr(version) || !BROWSER_VERSION.test(version)) return undefined;
  const ua = m.userAgent;
  // An optional field that is malformed is left out; it never refuses the hello.
  const okUa = isStr(ua) && ua.length <= USER_AGENT_MAX && ![...ua].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  return {
    op: "hello", nonce: m.nonce, build: m.build, browser: { name: name as BrowserName, version }, ...(okUa ? { userAgent: ua } : {}),
    ...(m.fileAccess === true ? { fileAccess: true as const } : {}),
  };
}

/** The prove in `m`, or undefined when `m` is not a well-formed prove. */
export function asProve(m: Record<string, unknown>): Prove | undefined {
  if (m.op !== "prove" || !isProof(m.proof)) return undefined;
  if (m.token !== undefined && (!isStr(m.token) || m.token.length > 200)) return undefined;
  return { op: "prove", proof: m.proof, ...(m.token !== undefined ? { token: m.token } : {}) };
}

/** The proof of `role` for one handshake: HMAC-SHA256 keyed with the secret's text, base64url. */
export function proofOf(secret: string, role: ProofRole, extensionNonce: string, daemonNonce: string): string {
  return createHmac("sha256", secret).update(proofInput(role, extensionNonce, daemonNonce)).digest("base64url");
}

/** Whether `proof` is the proof of `role` for this handshake (compared in constant time). */
export function proofMatches(proof: string, secret: string, role: ProofRole, extensionNonce: string, daemonNonce: string): boolean {
  const want = Buffer.from(proofOf(secret, role, extensionNonce, daemonNonce));
  const got = Buffer.from(proof);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The file header in a read result, or undefined when there is none or it is malformed. */
export function asFileHeader(v: unknown): FileHeader | undefined {
  if (!isObj(v) || !isStr(v.name) || !isStr(v.mime)) return undefined;
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
  if (!whole(v.size) || !whole(v.chunks)) return undefined;
  return { name: v.name, mime: v.mime, size: v.size, chunks: v.chunks };
}

/** The assist in `m`, or undefined when it is not a well-formed one (a known kind, a title and a host of sane size). */
/** An assist_note, or undefined when it is malformed. */
export function asAssistNote(m: Record<string, unknown>): AssistNote | undefined {
  if (m.op !== "assist_note" || !isStr(m.id)) return undefined;
  const n = m.put_back;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > PUT_BACK_MAX) return undefined;
  if (m.loaded !== undefined && m.loaded !== true) return undefined;
  return { id: m.id, op: "assist_note", put_back: n, ...(m.loaded === true ? { loaded: true as const } : {}) };
}

export function asAssist(m: Record<string, unknown>): Assist | undefined {
  if (m.op !== "assist" || !isStr(m.id) || !(ASSIST_KINDS as readonly unknown[]).includes(m.kind)) return undefined;
  if (!isStr(m.title) || m.title.length > 500 || !isStr(m.host) || m.host === "" || m.host.length > 300) return undefined;
  const redirects = m.redirects ?? [];
  if (!Array.isArray(redirects) || redirects.length > 20 || !redirects.every((r) => isStr(r) && r.length <= 300)) return undefined;
  if (typeof m.wait_ms !== "number" || !Number.isFinite(m.wait_ms) || m.wait_ms <= 0) return undefined;
  if (!isWorkNonce(m.nonce) || (m.retry !== undefined && m.retry !== true)) return undefined;
  if ((m.prove !== undefined && m.prove !== true) || (m.prove === true && (m.retry === true || m.kind !== "https_first"))) return undefined;
  return {
    id: m.id, op: "assist", kind: m.kind as Assist["kind"], title: m.title, host: m.host.toLowerCase(), redirects: redirects.map((r) => (r as string).toLowerCase()),
    wait_ms: m.wait_ms, nonce: m.nonce, ...(m.retry === true ? { retry: true as const } : {}), ...(m.prove === true ? { prove: true as const } : {}),
  };
}

const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const SESSION_ID = /^[0-9a-f]{12}$/;
const DIALOG_TYPES: readonly unknown[] = ["alert", "confirm", "prompt", "beforeunload"];

function isDialog(v: unknown): boolean {
  return isObj(v) && DIALOG_TYPES.includes(v.type) && isStr(v.message) && isStr(v.frameUrl);
}
function isTab(v: unknown): boolean {
  return isObj(v) && int(v.tabId) && int(v.windowId) && isStr(v.url) && isStr(v.title) && typeof v.muted === "boolean" && typeof v.active === "boolean" && typeof v.attachable === "boolean";
}

/** The event in `m` (an `op: "ev"` frame), or undefined when its kind is unknown or a field has the wrong type. */
export function asExtEvent(m: Record<string, unknown>): ExtEvent | undefined {
  if (m.op !== "ev") return undefined;
  const { eid: _eid, ...e } = m;
  switch (m.kind) {
    case "cdp":
      return int(m.tabId) && isStr(m.method) && (m.sessionId === undefined || isStr(m.sessionId)) ? e as unknown as ExtEvent : undefined;
    case "detached":
      return int(m.tabId) && isStr(m.reason) ? e as unknown as ExtEvent : undefined;
    case "tab":
      return (m.what === "created" || m.what === "updated" || m.what === "removed") && isTab(m.tab) ? e as unknown as ExtEvent : undefined;
    case "nav_error":
      return int(m.tabId) && int(m.frameId) && isStr(m.url) && isStr(m.error) ? e as unknown as ExtEvent : undefined;
    case "hook":
      if (!int(m.tabId) || !isStr(m.frameUrl)) return undefined;
      if (m.what === "popup.blocked") return isStr(m.url) && isStr(m.target) && typeof m.userGesture === "boolean" ? e as unknown as ExtEvent : undefined;
      return m.what === "dialog.called" && isDialog(m.dialog) ? e as unknown as ExtEvent : undefined;
    case "warning":
      return int(m.tabId) && (ASSIST_KINDS as readonly unknown[]).includes(m.type) && (m.cert === undefined || isStr(m.cert)) && isStr(m.host) && isStr(m.title) && isStr(m.url)
        && Array.isArray(m.redirects) && m.redirects.length <= 20 && m.redirects.every(isStr) ? e as unknown as ExtEvent : undefined;
    case "download": {
      const optStr = (v: unknown): boolean => v === undefined || isStr(v);
      // A finished download names its file: a `done` without a path says nothing the daemon can move.
      const ok = int(m.tabId) && isStr(m.id) && (m.sessionId === undefined || (isStr(m.sessionId) && SESSION_ID.test(m.sessionId))) && (DOWNLOAD_STATES as readonly unknown[]).includes(m.state) && isStr(m.url) && isStr(m.name)
        && optStr(m.mime) && optStr(m.path) && optStr(m.error) && (m.size === undefined || (int(m.size) && m.size >= 0))
        && (m.state !== "done" || (isStr(m.path) && m.path !== ""));
      return ok ? e as unknown as ExtEvent : undefined;
    }
    case "paused":
    case "resumed":
      return isStr(m.sessionId) && SESSION_ID.test(m.sessionId) && isStr(m.label) ? e as unknown as ExtEvent : undefined;
    default:
      return undefined;
  }
}
