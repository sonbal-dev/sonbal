// One MCP client connection: who it is, which requests the shim says were sent again, and its server.
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { SessionInfo } from "../core/types.js";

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

  constructor(info: SessionDetails) {
    this.info = { ...info, capabilities: { ...info.capabilities } };
  }
}
