// MCP over newline-delimited JSON: the daemon side of one shim connection. The connection hands over one
// line at a time (deliver); outgoing messages are written as one JSON line each.
import { deserializeMessage, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export class LineTransport implements Transport {
  onmessage?: (m: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (e: Error) => void;
  private closed = false;

  constructor(private readonly write: (line: string) => void) {}

  /** One incoming JSON-RPC line. Blank lines are skipped; anything that is not a JSON-RPC message line is reported via onerror. */
  deliver(line: string): void {
    if (this.closed) return;
    if (typeof line !== "string") {
      this.onerror?.(new Error(`Invalid JSON-RPC line: expected text, got ${line === null ? "null" : typeof line}`));
      return;
    }
    const text = line.replace(/\r?\n$/, "");
    if (!text.trim()) return;
    let message: JSONRPCMessage;
    try {
      message = deserializeMessage(text);
    } catch (e) {
      this.onerror?.(new Error(`Invalid JSON-RPC line: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    this.onmessage?.(message);
  }

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) throw new Error("The connection is closed.");
    this.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}
