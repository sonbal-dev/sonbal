// Small parts the call pipeline and the trade flow both use.
import type { LoadedConnector } from "../connectors/registry.js";
import type { Envelope } from "./types.js";

/** An answer that is already complete and audited (an approved trade's result): returned as it is. */
export class Done extends Error {
  constructor(readonly env: Envelope) { super("done"); }
}

/** Every string (and key) of a value redacted, so a stored answer holds no key even when the upstream echoed one. */
export function redactDeep(value: unknown, redact: (s: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[redact(k)] = redactDeep(v, redact);
    return out;
  }
  return value;
}

/** The connector's account-identifying field names (ConnectorModule.maskedFields), strings only. */
export function maskedFieldsOf(c: LoadedConnector): string[] {
  const m: unknown = c.module.maskedFields;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === "string" && x !== "") : [];
}

/** Freezes a plain value all the way down and returns it. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

