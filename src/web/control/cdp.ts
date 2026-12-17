// Shared CDP shapes of the control gate (B1, design 5 6.1): the error a method answers with and the state of one client
// connection that the browser-level emulation (emulate.ts) reads and writes. The WebSocket relay (Task 9) implements it.
import type { Cause } from "../../core/types.js";

/** JSON-RPC "method not found", which Chrome answers for a command it does not know. */
export const METHOD_NOT_FOUND = -32601;
/** "Invalid parameters", also Chrome's code for an unknown target id. */
export const INVALID_PARAMS = -32602;
/** Chrome's generic server error. */
export const SERVER_ERROR = -32000;
/** Chrome's code for a sessionId it does not know. */
export const SESSION_NOT_FOUND = -32001;
/** JSON-RPC "internal error": a failure the gate does not describe to the client. */
export const INTERNAL_ERROR = -32603;
/** JSON-RPC "parse error": a frame that is not JSON. */
export const PARSE_ERROR = -32700;
/** JSON-RPC "invalid request": a frame without a numeric id or a method. */
export const INVALID_REQUEST = -32600;

/**
 * A client's own certificate commands (P1, design 5 6.2 "by no path"): refused for every backend in the session's
 * pipeline. Only Sonbal passes a certificate warning (the warning passer), never a client.
 */
export const CERT_COMMANDS: ReadonlySet<string> = new Set(["Security.setIgnoreCertificateErrors", "Security.setOverrideCertificateErrors", "Security.handleCertificateError", "Security.disable"]);
export const CERT_COMMAND_REFUSED = "browser control does not let a client decide certificate errors (only Sonbal passes a certificate warning)";

/** An error answered to a CDP client as `{ id, error: { code, message, data? } }`. */
export class CdpError extends Error {
  constructor(readonly code: number, message: string, readonly data?: { cause?: Cause }) {
    super(message);
    this.name = "CdpError";
  }
}

/** One CDP client connection, as far as browser-level emulation needs it. */
export interface ClientState {
  id: string;
  /** Sends a protocol message (an event, or a reply) to the client. */
  send(m: unknown): void;
  /** `Target.setDiscoverTargets` is on. */
  discover: boolean;
  /** Browser-level `Target.setAutoAttach` is on. */
  autoAttach: boolean;
  /** A tab id to the root sessionId this client holds for it. */
  roots: Map<number, string>;
  /**
   * The client's separate sessions on tabs it already holds a root for, by sessionId (gate fix G1): a second
   * `Target.attachToTarget` of a held tab, as Playwright's `newCDPSession(page)` sends it. Absent: the client has none.
   */
  separate?: Map<string, SeparateSession>;
  /** A separate session went away (detached, or its tab closed): what the client kept for it goes. */
  separateGone?(sessionId: string): void;
}

/**
 * A separate CDP session on a tab (gate fix G1). The backend holds one session per tab, so its commands go to the tab's
 * root session, but its answers, its events and its detach are its own: it hears the tab's root events of the domains it
 * enabled only, a `<Domain>.disable` on it is answered and never sent (the page's own session keeps that domain), and its
 * detach does not touch the page's session.
 */
export interface SeparateSession {
  tabId: number;
  /** The session it was attached from (Chrome sends its attach and detach events there); undefined: the browser level. */
  via: string | undefined;
  /** The domains enabled on it (`Network`, `Runtime`, ...). */
  domains: Set<string>;
}

/** A command from a CDP client: `sessionId` names a flattened session (absent: the browser level). */
export interface CdpCommand { id: number; method: string; params?: Record<string, unknown>; sessionId?: string }
/** The answer to a command: a result, or an error. */
export interface CdpResponse { id: number; result?: unknown; error?: { code: number; message: string; data?: unknown }; sessionId?: string }
/** An event the browser sends on its own. */
export interface CdpEvent { method: string; params?: Record<string, unknown>; sessionId?: string }
/** Anything a client receives. */
export type CdpMessage = CdpResponse | CdpEvent;
