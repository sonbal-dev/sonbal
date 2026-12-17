// The control messages shim and daemon exchange on the pipe, next to plain JSON-RPC lines. One JSON object per
// line; a control message carries the discriminant key BRAND.formatKey. Shim import set: imports only brand.ts.
import { BRAND } from "../brand.js";

type Tag<T extends string> = Record<typeof BRAND.formatKey, T>;

/** First line from the shim. */
export type Hello = Tag<"hello"> & { token: string; shimVersion: string; protocol: number; route: "local" | "cli"; node: string; execPath: string };
/** The daemon's answer to a valid Hello. */
export type Welcome = Tag<"welcome"> & { daemonVersion: string; protocol: number; compatible: boolean; message?: string };
/** A JSON-RPC request the shim sends again after a reconnect; a write among them is not executed again. */
export type Resent = Tag<"resent"> & { message: unknown };
/** Asks the daemon to shut down. */
export type Stop = Tag<"stop">;
/** A CLI command (route "cli" only). */
export type CliCall = Tag<"cli"> & { id: string; command: string; args: Record<string, unknown> };
export type CliResult = Tag<"cli-result"> & { id: string; ok: boolean; result?: unknown; error?: string };
/** Sent before the daemon drops a connection it refuses (bad hello or token). */
export type WireError = Tag<"error"> & { message: string };

export type Control = Hello | Welcome | Resent | Stop | CliCall | CliResult | WireError;

/** The control kind of a parsed line, or undefined when it is a JSON-RPC message. */
export function controlKind(m: unknown): string | undefined {
  if (typeof m !== "object" || m === null || Array.isArray(m)) return undefined;
  const k = (m as Record<string, unknown>)[BRAND.formatKey];
  return typeof k === "string" ? k : undefined;
}

/** One message as a line. JSON.stringify escapes newlines inside strings, so a line is always one message. */
export function encodeLine(m: unknown): string {
  return `${JSON.stringify(m)}\n`;
}

/** Splits a stream of text chunks into lines (without the line end). */
export class LineSplitter {
  private buf = "";

  constructor(initial = "") { this.buf = initial; }

  push(chunk: string): string[] {
    this.buf += chunk;
    const parts = this.buf.split("\n");
    this.buf = parts.pop() ?? "";
    return parts.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  }

  /** Text received after the last complete line. */
  pending(): string { return this.buf; }
}
