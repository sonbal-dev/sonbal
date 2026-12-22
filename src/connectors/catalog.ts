// Searching a connector's catalog (its provider's own list of functions, CatalogEntry). Every query word must appear
// somewhere in an entry (case-insensitive substring, so a Korean word finds the compound names the providers use:
// "체결" finds "체결기준현재가"); hits in the name and id count most.
import type { CatalogEntry } from "./api.js";

export interface CatalogHit { entry: CatalogEntry; score: number }

const norm = (s: string): string => s.toLowerCase();

/** An entry's texts in lower case, kept with it: a search goes over thousands of entries that do not change. */
interface Lowered { name: string; id: string; path: string; group: string; fields: string }
const lower = new WeakMap<CatalogEntry, Lowered>();
function lowered(e: CatalogEntry): Lowered {
  let l = lower.get(e);
  if (l === undefined) {
    l = { name: norm(e.name), id: norm(e.id), path: norm(e.path), group: norm(e.group), fields: norm(Object.entries(e.fields).map(([k, v]) => `${k} ${v}`).join(" ")) };
    lower.set(e, l);
  }
  return l;
}

export function searchCatalog(entries: readonly CatalogEntry[], query: string): CatalogHit[] {
  const qs = norm(query).split(/[\s,]+/).filter(Boolean);
  if (qs.length === 0) return [];
  const hits: CatalogHit[] = [];
  for (const e of entries) {
    const { name, id, path, group, fields } = lowered(e);
    let score = 0;
    let all = true;
    for (const q of qs) {
      let s = 0;
      if (id === q || id.split("/").includes(q)) s += 20;
      if (name.includes(q)) s += 8;
      if (id.includes(q)) s += 6;
      if (group.includes(q)) s += 3;
      if (path.includes(q)) s += 3;
      if (fields.includes(q)) s += 1;
      if (s === 0) { all = false; break; }
      score += s;
    }
    if (all) hits.push({ entry: e, score });
  }
  return hits.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
}

/** The groups of a catalog with how many functions each has, in the order they first appear. */
export function catalogGroups(entries: readonly CatalogEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) out[e.group] = (out[e.group] ?? 0) + 1;
  return out;
}

const escape = (s: string): string => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");

/**
 * The catalog entry a request was sent for: its path equals the entry's path, a {placeholder} standing for one
 * segment (a connector's base path may come before it). An entry of the same method wins; else any of that path.
 */
export function catalogEntryFor(entries: readonly CatalogEntry[], method: string, path: string): CatalogEntry | undefined {
  const m = method.toUpperCase();
  let any: CatalogEntry | undefined;
  for (const e of entries) {
    const pattern = new RegExp(`${escape(e.path).replace(/\\\{[^}]*\\\}|\{[^}]*\}/g, "[^/]+")}$`);
    if (!pattern.test(path)) continue;
    if (e.method.toUpperCase() === m) return e;
    any ??= e;
  }
  return any;
}
