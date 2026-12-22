// The API map (design 10 section 1): public APIs that have no connector yet, each with its OpenAPI description, so an
// assistant can find one with find() and add it with connector_add(id, {from_openapi}). The files are map/<source>.json
// (scripts/build-map.py), shipped next to the bundles in dist/map and read once on first use.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface MapEntry { id: string; name: string; about: string; categories: string[]; provider: string; spec: string; docs?: string }
export interface MapSource { file: string; as_of?: string; source?: string; apis: MapEntry[] }
export interface MapHit { entry: MapEntry; source: MapSource; score: number }

/** map/ beside the bundle (dist/map, or server/map in the MCPB), else <repo>/map when running from source. */
export function mapDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const beside = join(here, "map");
  return existsSync(beside) || basename(dirname(here)) !== "src" ? beside : join(here, "..", "..", "map");
}

let loaded: { dir: string; sources: MapSource[] } | undefined;

/** The map files of `dir` (cached per folder); a file that does not parse is left out. */
export function loadMap(dir = mapDir()): MapSource[] {
  if (loaded?.dir === dir) return loaded.sources;
  const sources: MapSource[] = [];
  let names: string[] = [];
  try { names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")).sort() : []; } catch { names = []; }
  for (const n of names) {
    try {
      const d = JSON.parse(readFileSync(join(dir, n), "utf8")) as { as_of?: unknown; source?: unknown; apis?: unknown };
      if (!Array.isArray(d.apis)) continue;
      const apis = (d.apis as MapEntry[]).filter((e) => typeof e?.id === "string" && typeof e?.spec === "string");
      sources.push({ file: n, ...(typeof d.as_of === "string" ? { as_of: d.as_of } : {}), ...(typeof d.source === "string" ? { source: d.source } : {}), apis });
    } catch { /* a damaged map file: left out */ }
  }
  loaded = { dir, sources };
  return sources;
}

const norm = (s: string): string => s.toLowerCase();

/** An entry's texts in lower case, kept with it (the map is loaded once). */
interface Lowered { name: string; id: string; provider: string; cats: string; about: string }
const lower = new WeakMap<MapEntry, Lowered>();
function lowered(e: MapEntry): Lowered {
  let l = lower.get(e);
  if (l === undefined) lower.set(e, l = { name: norm(e.name), id: norm(e.id), provider: norm(e.provider), cats: norm(e.categories.join(" ")), about: norm(e.about) });
  return l;
}

/**
 * Map entries where every query word appears (name, id, provider, categories, about); `skip` drops providers that
 * already have a connector (their registrable domains).
 */
export function searchMap(query: string, skip: ReadonlySet<string> = new Set(), sources = loadMap()): MapHit[] {
  const qs = norm(query).split(/[\s,]+/).filter(Boolean);
  if (qs.length === 0) return [];
  const hits: MapHit[] = [];
  for (const source of sources) {
    for (const e of source.apis) {
      if (skip.has(norm(e.provider))) continue;
      const { name, id, provider, cats, about } = lowered(e);
      let score = 0;
      let all = true;
      for (const q of qs) {
        let s = 0;
        if (name.includes(q)) s += 8;
        if (id.includes(q) || provider.includes(q)) s += 6;
        if (cats.includes(q)) s += 3;
        if (about.includes(q)) s += 1;
        if (s === 0) { all = false; break; }
        score += s;
      }
      if (all) hits.push({ entry: e, source, score });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
}

/** The last two labels of a host name (api.binance.com -> binance.com), for matching map providers to connectors. */
export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/\.$/, "").split(".");
  return parts.length <= 2 ? parts.join(".") : parts.slice(-2).join(".");
}

/** A connector id for a map entry: its provider's first label plus the API's name part, lowercase with underscores. */
export function suggestedId(e: MapEntry): string {
  const [prov, api] = e.id.split(":");
  const base = [prov!.split(".")[0], api].filter(Boolean).join("_");
  return base.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "_$1").slice(0, 40) || "api";
}
