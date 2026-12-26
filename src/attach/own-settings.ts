// The settings the user chose on this PC's own What an AI may do page (dotted keys, state/own-settings.json). On an attached PC they
// win over the hub's settings copy, which would otherwise undo the choice at the next connection. Only that page writes
// the list: what the hub or an AI sets is never a PC's own choice.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "../core/durable.js";
import type { Paths } from "../core/paths.js";

const file = (p: Pick<Paths, "state">): string => join(p.state, "own-settings.json");

/** The keys chosen on this PC; an unreadable list is an empty one. */
export function ownSettings(p: Pick<Paths, "state">): string[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file(p), "utf8"));
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string" && /^[a-z_]+(\.[a-z_]+)+$/.test(k)) : [];
  } catch { return []; }
}

export function addOwnSettings(p: Pick<Paths, "state">, keys: readonly string[]): void {
  const had = ownSettings(p), next = [...new Set([...had, ...keys])].sort();
  if (next.length === had.length) return;
  mkdirSync(p.state, { recursive: true });
  writeDurable(file(p), JSON.stringify(next));
}
