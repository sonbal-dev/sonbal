// One MCP client connection: who it is, which requests the shim says were sent again, and its server.
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { SessionInfo } from "../core/types.js";
import type { ParsedScope } from "../server/oauth/scope.js";

export interface ShimInfo { version: string; node: string; execPath: string }
/** pc: the attached PC's name (route attached); the session is called "<client> via <pc>" once the client names itself. */
export type SessionDetails = SessionInfo & { shim?: ShimInfo; pc?: string };

export class Session {
  info: SessionDetails;
  /** Request ids the shim re-delivered after a reconnect; a write among them is not executed again. */
  resent = new Set<string | number>();
  /** Set when the connecting client is too old; every tool call then fails with this message. */
  incompatible?: string;
  server?: Server;
  /**
   * A scoped personal token's limits (design 2026-12-20-token-scope), read at every call so an edit applies at once:
   * `key` counts its calls a minute. Undefined for every other session (no limit).
   */
  scope?: { key: string; get(): ParsedScope | undefined };

  constructor(info: SessionDetails) {
    this.info = { ...info, capabilities: { ...info.capabilities } };
  }
}
