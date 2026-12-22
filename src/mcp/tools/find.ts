// find: word search over connector and tool names, titles, categories, notes and tool descriptions.
import { searchCatalog } from "../../connectors/catalog.js";
import { categoryInfo } from "../../connectors/categories.js";
import { connectorIds, UPFRONT_DESCRIPTION_MAX } from "../instructions.js";
import { loadMap, registrableDomain, searchMap, suggestedId } from "../../connectors/map.js";
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";

const MAX_RESULTS = 20;

const split = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** The words of a text, kept: every search goes over the same names and descriptions. Callers do not change the array. */
const known = new Map<string, string[]>();
const KNOWN_MAX = 5000;
function words(s: string | undefined): string[] {
  if (s === undefined || s === "") return [];
  let w = known.get(s);
  if (w === undefined) {
    if (known.size >= KNOWN_MAX) known.clear();
    known.set(s, w = split(s));
  }
  return w;
}
/** A query word matches a word of the text when equal, or as a prefix of three or more characters. */
const hit = (q: string, text: string[]): boolean => text.some((w) => w === q || (q.length >= 3 && w.startsWith(q)));

interface Field { label: string; weight: number; text: string[] }

function score(query: string[], fields: Field[], extra: (q: string) => number): { score: number; why: string[] } {
  let total = 0;
  const why: string[] = [];
  for (const q of query) {
    total += extra(q);
    for (const f of fields) {
      if (!hit(q, f.text)) continue;
      total += f.weight;
      why.push(`${f.label}: ${q}`);
    }
  }
  return { score: total, why };
}

interface Entry {
  type: "connector" | "tool" | "api" | "map"; id: string; title: string; category?: string; usable: boolean; tools: string[]; why: string; score: number;
  kind?: "bundle"; members?: string[];
  /** An external MCP server's tool: whether it is in the client's tool list; when not, how to run it. */
  listed?: boolean; how?: string;
  /** A hub: the attached PC whose MCP server has this tool, and whether it is connected. */
  node?: string; online?: boolean;
  /** A function from a connector's catalog: where to call it. */
  connector?: string; method?: string; path?: string; api_id?: string;
  /** Its documentation page (the function's own, else the list's docs) and the date of the list. */
  doc?: string; as_of?: string;
}

/** How many catalog functions find adds after the connectors and tools (describe(connector, search) lists more). */
const API_RESULTS = 8;
/** APIs of the map (no connector yet) shown after everything else. */
const MAP_RESULTS = 5;

const FIND_DESCRIPTION = "Search the available connectors and their tools by keywords (name, title, category, notes, tool descriptions), "
  + "and the functions of the providers' own API lists (a broker's TR codes and paths; Korean or English words). "
  + "Returns the best matches first with whether each is usable (keys registered). Follow with describe(connector). "
  + "An empty query lists every connector by category, with its tools; category limits the answer to one category.";

export function findTool(core: Core): ToolSpec {
  return {
    name: "find",
    description: FIND_DESCRIPTION,
    input: {
      query: { type: "string", required: true, description: "Keywords, e.g. \"fred series\" or \"binance funding\". An empty query lists every connector." },
      category: { type: "string", description: "Only this category, e.g. \"travel\" or \"korea-realestate\" (the server instructions list them). With an empty query: every connector of it." },
      limit: { type: "integer", description: "Most connectors and tools to answer (default 20); API-list and map matches keep their own count." },
      kind: { type: "string", enum: ["connector", "tool", "api", "map"], description: "Only connectors, only tools, only functions from the connectors' API lists, or only public APIs with no connector yet (the API map). All by default." },
    },
    readOnly: true,
    alwaysLoad: true,
    describeMore: (c) => {
      const head = "\nConnectors by category (* = keys not registered; describe(id) for paths and tools):";
      const ids = connectorIds(c, UPFRONT_DESCRIPTION_MAX - FIND_DESCRIPTION.length - head.length - 1);
      return ids ? `${head}${ids}` : "";
    },
    auditArgs: ["query", "kind", "category"],
    async handler(a, t) {
      const query = split(String(a.query));
      const kind = a.kind as "connector" | "tool" | "api" | "map" | undefined;
      const only = typeof a.category === "string" && a.category !== "" ? a.category : undefined;
      if (query.length === 0 && kind !== "tool" && kind !== "api" && kind !== "map") return listAll(core, only);
      const found: Entry[] = [];
      const exposed = core.registry.exposedTools();
      for (const c of core.registry.list()) {
        if (only !== undefined && c.def.category !== only) continue;
        const id = c.def.id;
        const mine = exposed.filter((e) => e.id === id);
        const describe = (tool: string): string => c.module.tools?.[tool]?.description ?? "";
        const usable = core.registry.usable(id);
        const common = { ...(c.def.category !== undefined ? { category: c.def.category } : {}), usable };
        if (kind !== "tool" && kind !== "api" && kind !== "map") {
          const r = query.length === 0
            ? { score: 1, why: ["no query: listed by name"] }
            : score(query, [
              { label: "id", weight: 10, text: words(id) }, { label: "title", weight: 6, text: words(c.def.title) },
              { label: "category", weight: 5, text: words(c.def.category) },
              { label: "tool", weight: 3, text: mine.flatMap((e) => words(e.tool)) },
              { label: "notes", weight: 2, text: words(c.def.notes) },
              { label: "member", weight: 2, text: (c.def.members ?? []).flatMap(words) },
              { label: "tool description", weight: 1, text: mine.flatMap((e) => words(describe(e.tool))) },
            ], (q) => (q === id ? 5 : 0));
          const bundle = c.def.kind === "bundle" ? { kind: "bundle" as const, members: c.def.members ?? [] } : {};
          if (r.score > 0) found.push({ type: "connector", id, title: c.def.title, ...common, ...bundle, tools: mine.map((e) => e.name), why: r.why.join("; "), score: r.score });
        }
        if (kind !== "connector" && kind !== "api" && kind !== "map") {
          for (const e of mine) {
            const r = query.length === 0
              ? { score: 0, why: [] }
              : score(query, [
                { label: "name", weight: 8, text: words(e.name) }, { label: "description", weight: 3, text: words(describe(e.tool)) },
                { label: "connector", weight: 2, text: [...words(id), ...words(c.def.title)] }, { label: "category", weight: 1, text: words(c.def.category) },
              ], () => 0);
            const mcp = c.module.tools?.[e.tool]?.mcp;
            const listing = mcp === undefined ? {} : mcp.listed ? { listed: true } : { listed: false, how: `use("${e.name}", {...}); describe("${id}", "${e.name}") shows its input` };
            if (r.score > 0) found.push({ type: "tool", id: e.name, title: describe(e.tool), ...common, tools: [], ...listing, why: `tool of ${id}; ${r.why.join("; ")}`, score: r.score });
          }
        }
      }
      // A hub: tools of attached PCs' MCP servers, one entry per PC.
      if (kind !== "connector" && kind !== "api" && kind !== "map" && query.length > 0 && only === undefined) {
        for (const rt of core.hubMcp?.tools(t.session.info) ?? []) {
          const r = score(query, [
            { label: "name", weight: 8, text: words(rt.name) }, { label: "description", weight: 3, text: words(rt.description) },
            { label: "connector", weight: 2, text: [...words(rt.connector), ...words(rt.node.name)] },
          ], () => 0);
          if (r.score <= 0) continue;
          found.push({
            type: "tool", id: rt.name, title: rt.description, usable: rt.node.online, tools: [], listed: rt.listed, node: rt.node.name, online: rt.node.online,
            ...(rt.listed ? {} : { how: `use("${rt.name}", {..., node: "${rt.node.name}"})` }),
            why: `tool of ${rt.connector} on ${rt.node.name}; ${r.why.join("; ")}`, score: r.score,
          });
        }
      }
      found.sort((x, y) => y.score - x.score || Number(y.usable) - Number(x.usable) || x.id.localeCompare(y.id));
      const limit = typeof a.limit === "number" && Number.isInteger(a.limit) && a.limit > 0 ? a.limit : MAX_RESULTS;
      const shown = found.slice(0, kind === "api" || kind === "map" ? 0 : limit);
      // Functions of the providers' own API lists (a broker's 300 functions): after the connectors and tools.
      const apis: Entry[] = [];
      if (kind !== "connector" && kind !== "tool" && kind !== "map" && query.length > 0) {
        const raw = String(a.query);
        for (const c of core.registry.list()) {
          if (!c.module.catalog?.length || (only !== undefined && c.def.category !== only)) continue;
          const usable = core.registry.usable(c.def.id);
          for (const h of searchCatalog(c.module.catalog, raw).slice(0, API_RESULTS)) {
            apis.push({
              type: "api", id: `${c.def.id}:${h.entry.id}`, title: h.entry.name, usable, tools: [], connector: c.def.id,
              method: h.entry.method, path: h.entry.path, api_id: h.entry.id, why: `function of ${c.def.id} (${h.entry.group})`, score: h.score,
              ...((h.entry.doc ?? c.module.catalogInfo?.docs) ? { doc: h.entry.doc ?? c.module.catalogInfo?.docs } : {}),
              ...(c.module.catalogInfo?.as_of ? { as_of: c.module.catalogInfo.as_of } : {}),
            });
          }
        }
        apis.sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
      }
      // Public APIs with no connector yet (the API map): last, and only those whose provider has no connector.
      const mapped: Array<Record<string, unknown>> = [];
      if ((kind === undefined || kind === "map") && query.length > 0 && only === undefined) {
        const have = new Set<string>();
        for (const c of core.registry.list()) for (const h of Object.values(c.def.hosts ?? {})) { try { have.add(registrableDomain(new URL(h).hostname)); } catch { /* not an address */ } }
        const hits = searchMap(String(a.query), have, loadMap());
        for (const h of hits.slice(0, kind === "map" ? MAX_RESULTS : MAP_RESULTS)) {
          const sid = suggestedId(h.entry);
          mapped.push({
            type: "map", id: h.entry.id, title: h.entry.name, usable: false, tools: [], about: h.entry.about, provider: h.entry.provider,
            spec: h.entry.spec, ...(h.entry.docs ? { doc: h.entry.docs } : {}), ...(h.source.as_of ? { as_of: h.source.as_of } : {}),
            why: `no connector yet (API map: ${h.source.source ?? h.source.file})`,
            how: `connector_add({id: "${sid}", from_openapi: "${h.entry.spec}"})`,
          });
        }
      }
      const more = apis.length > API_RESULTS ? [{ hint: "describe(connector, search: \"<words>\") lists more functions of one connector, with their request fields." }] : [];
      return { ok: true, data: [...shown.map(({ score: _s, ...rest }) => rest), ...apis.slice(0, API_RESULTS).map(({ score: _s, ...rest }) => rest), ...mapped], ...(more.length ? { hints: more.map((m) => m.hint) } : {}) };
    },
  };
}

/**
 * find(""): every connector, by category, with its tools and whether its keys are registered, and what each category
 * covers. No cap: the server instructions only name categories and point here, so this is the agent's full list
 * (a long answer comes in parts like any other).
 */
function listAll(core: Core, only: string | undefined): { ok: true; data: unknown } {
  const exposed = core.registry.exposedTools();
  const rows: Array<Record<string, unknown>> = [];
  const titles = new Map<string, string[]>();
  for (const c of core.registry.list()) {
    const cat = c.def.category ?? "other";
    if (only !== undefined && cat !== only) continue;
    titles.set(cat, [...(titles.get(cat) ?? []), c.def.title]);
    rows.push({
      category: cat, id: c.def.id, title: c.def.title, usable: core.registry.usable(c.def.id),
      ...(c.def.kind === "bundle" ? { kind: "bundle", members: c.def.members ?? [] } : {}),
      tools: exposed.filter((e) => e.id === c.def.id).map((e) => e.name),
    });
  }
  rows.sort((x, y) => String(x.category).localeCompare(String(y.category)) || String(x.id).localeCompare(String(y.id)));
  const categories = Object.fromEntries([...titles].sort(([a], [b]) => a.localeCompare(b)).map(([cat, t]) => [cat, categoryInfo(cat, t)]));
  const need = rows.filter((r) => r.usable === false).length;
  return {
    ok: true,
    data: {
      connectors: rows.length, categories, list: rows,
      notes: [
        ...(rows.length === 0 && only !== undefined ? [`No connector has category "${only}"; find("") lists the categories.`] : []),
        ...(need ? [`${need} need keys (usable: false): secret_request(connector) opens the key entry page.`] : []),
        "describe(connector) shows paths, examples and each tool's input; find(\"<words>\") searches tools and the providers' API lists.",
      ],
    },
  };
}

