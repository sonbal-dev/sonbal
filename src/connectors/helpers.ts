// What code connectors share: a tool whose input is checked, reading a provider's answer, and the path a server would read.
import { SonbalError, type Effect, type Envelope } from "../core/types.js";
import type { ConnectorContext } from "./api.js";
import { validateInput } from "./input.js";
import type { InputField } from "./schema.js";

/** The value itself when it is an object, else an empty one. */
export const asObject = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** One field of an answer of any shape. */
export const field = (data: unknown, name: string): unknown =>
  data !== null && typeof data === "object" ? (data as Record<string, unknown>)[name] : undefined;

/**
 * The path as a server could read it: percent-decoded, lower-case, ";" parameters and empty segments dropped, and dot
 * segments resolved after decoding (so "x%2F..%2Fhashkey" reads as "hashkey").
 */
export function canonicalPath(path: string): string {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* keep raw */ }
  const out: string[] = [];
  for (const raw of p.toLowerCase().split(/[/\\]/)) {
    const s = raw.split(";", 1)[0]!;
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop(); else out.push(s);
  }
  return "/" + out.join("/");
}

export const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });

type Run = (a: Record<string, unknown>, ctx: ConnectorContext) => Promise<Envelope>;

/**
 * Tool input is checked first, so a bad argument costs no request; a refusal raised on the way is a bad_request answer.
 * `effect` declares a tool that is not a read.
 */
export function tool(
  input: Record<string, InputField>, description: string, run: Run, effect?: Effect,
): { description: string; input: Record<string, InputField>; effect?: Effect; handler: Run } {
  return {
    description, input, ...(effect !== undefined ? { effect } : {}),
    async handler(args, ctx) {
      const v = validateInput(input, args);
      if (!v.ok) return bad(v.errors.join("; "));
      try {
        return await run(v.value, ctx);
      } catch (e) {
        if (e instanceof SonbalError && e.cause === "bad_request") return bad(e.message);
        throw e;
      }
    },
  };
}

/** Reads a Korean stock code as people write it ("A005930" too), for the connector named in its refusal. */
export const stockCode = (connector: string) => (v: unknown): string => {
  const s = String(v).trim().toUpperCase().replace(/^A(?=\d{6}$)/, "");
  if (!/^[0-9A-Z]{6}$/.test(s)) throw new SonbalError("bad_request", `${connector}: symbol must be a 6-character stock code such as 005930 (got "${String(v)}")`);
  return s;
};
