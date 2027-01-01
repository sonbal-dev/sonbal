// find: word search over connector and tool names, titles, categories, notes and tool descriptions.
import { keysOnHub } from "../../attach/attach.js";
import { searchCatalog } from "../../connectors/catalog.js";
import { categoryInfo } from "../../connectors/categories.js";
import { connectorIds, leftOut, UPFRONT_DESCRIPTION_MAX } from "../instructions.js";
import { webSearch } from "../web-search.js";
import { ownTools, topicTools } from "../../connectors/topics.js";
import { loadMap, registrableDomain, searchMap, suggestedId } from "../../connectors/map.js";
import type { Core } from "../../core/index.js";
import type { ToolSpec, Toolset } from "../toolset.js";

const MAX_RESULTS = 20;

/** A company can have an MCP server and a connector to its web site here, both by one name: which is which. */
export const titleOf = (def: { kind: string; title: string }): string => (def.kind === "mcp" && !/\bmcp\b/i.test(def.title) ? `${def.title} [MCP server]` : def.title);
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
/** An external server's tool may bring pages of instructions; a list of results needs what the tool is for. */
const TITLE_MAX = 420;
export function brief(description: string): string {
  if (description.length <= TITLE_MAX) return description;
  const cut = description.slice(0, TITLE_MAX), end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"), cut.lastIndexOf("\n\n"));
  return `${(end > TITLE_MAX / 3 ? cut.slice(0, end + 1) : cut).trimEnd()} [...] (describe shows the rest)`;
}
/** The best matches show the part of a long description that was asked for, of at most this many characters... */
const MATCH_MAX = 1_100;
/** ...the first few of them: further down it is mostly a common word. */
const MATCHES_SHOWN = 3;
/** brief(), and when words of the query stand only in the part it leaves out, the sentences from the first of them on. */
export function briefFor(description: string, query: string[]): string {
  const head = brief(description);
  if (head === description) return head;
  const kept = head.replace(/ \[\.\.\.\] \(describe shows the rest\)$/, "");
  const missing = query.filter((q) => !hit(q, words(kept)));
  const sentences = description.slice(kept.length).trim().split(/(?<=\.)\s+(?=[\p{Lu}\p{Lo}])/u);
  const at = sentences.findIndex((s) => missing.some((q) => hit(q, split(s))));
  if (at < 0) return head;
  let part = sentences[at]!.slice(0, MATCH_MAX), next = at + 1;
  while (part === sentences.slice(at, next).join(" ") && next < sentences.length && part.length + sentences[next]!.length < MATCH_MAX) part += ` ${sentences[next++]!}`;
  return `${kept} [...] ${part}${next < sentences.length ? " [...] (describe shows the rest)" : ""}`;
}
/** A Korean syllable or a letter by itself ("와", the s and p of "S&P") says nothing of what is asked, and stands in half of the descriptions. */
const SYLLABLE = /^(?:[가-힣]|[a-z])$/;
/** Words of many questions that do not say what one is about: a tool matching only these ("가격" of "책 가격") does not answer it. */
const ANY_QUESTION = /^(?:내|나|나의|우리|이|그|저|몇|왜|더|좀|및|뭐|언제|어디|어떻게|얼마|얼마야|알려줘|보여줘|찾아줘|있어|해줘|지금|오늘|내일|모레|어제|이번|이번주|다음|다음주|이번달|다음달|현재|최근|최신|가격|비교|조회|계산|방법|추천|확인|찾기|검색|목록|조건|추가|등록|a|an|the|i|my|me|is|of|for|in|to|what|when|how|now|today|tomorrow|latest|current|price|prices|compare|list|search|find|check)$/;
/** What a tool for the query's topic scores: above any match of words but its own name, in the topic's order. */
const TOPIC_SCORE = 12;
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
  type: "connector" | "tool" | "api" | "map"; id: string; title: string; full?: string; category?: string; usable: boolean; tools: string[]; why: string; score: number;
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
  + "An empty query lists every connector in use by category, with its tools; category limits the answer to one category.";

export function findTool(core: Core, toolset?: Pick<Toolset, "own">): ToolSpec {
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
      // An attached PC lists its tools only while the hub is away; the keys are on the hub, so nothing is said of them.
      const head = "\nConnectors by category (those with keys or needing none; describe(id) for paths and tools):";
      const ids = connectorIds(c, UPFRONT_DESCRIPTION_MAX - FIND_DESCRIPTION.length - head.length - 1, { keysOnHub: keysOnHub(c) });
      return ids ? `${head}${ids}` : "";
    },
    auditArgs: ["query", "kind", "category"],
    async handler(a, t) {
      const asked = split(String(a.query)), query = asked.filter((q) => !SYLLABLE.test(q));
      const topics = topicTools(String(a.query));
      const onTopic = (name: string): { score: number; why: string[] } => { const t = topics.get(name); return t === undefined ? { score: 0, why: [] } : { score: TOPIC_SCORE - t.rank / 2, why: [`for: ${t.word}`] }; };
      const kind = a.kind as "connector" | "tool" | "api" | "map" | undefined;
      const only = typeof a.category === "string" && a.category !== "" ? a.category : undefined;
      if (asked.length === 0 && kind !== "tool" && kind !== "api" && kind !== "map") return listAll(core, only);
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
            ? asked.length === 0 ? { score: 1, why: ["no query: listed by name"] } : { score: 0, why: [] as string[] }
            : score(query, [
              { label: "id", weight: 10, text: words(id) }, { label: "title", weight: 6, text: words(c.def.title) },
              { label: "category", weight: 5, text: words(c.def.category) },
              { label: "tool", weight: 3, text: mine.flatMap((e) => words(e.tool)) },
              { label: "notes", weight: 2, text: words(c.def.notes) },
              { label: "member", weight: 2, text: (c.def.members ?? []).flatMap(words) },
              { label: "tool description", weight: 1, text: mine.flatMap((e) => words(describe(e.tool))) },
            ], (q) => (q === id ? 5 : 0));
          const topic = onTopic(id); r.score += topic.score / 2;   // a tool says more than its whole connector
          r.why.push(...topic.why);
          const bundle = c.def.kind === "bundle" ? { kind: "bundle" as const, members: c.def.members ?? [] } : {};
          if (r.score > 0) found.push({ type: "connector", id, title: titleOf(c.def), ...common, ...bundle, tools: mine.map((e) => e.name), why: r.why.join("; "), score: r.score });
        }
        if (kind !== "connector" && kind !== "api" && kind !== "map") {
          for (const e of mine) {
            const r = query.length === 0
              ? { score: 0, why: [] as string[] }
              : score(query, [
                { label: "name", weight: 8, text: words(e.name) }, { label: "description", weight: 3, text: words(describe(e.tool)) },
                { label: "connector", weight: 2, text: [...words(id), ...words(c.def.title)] }, { label: "category", weight: 1, text: words(c.def.category) },
              ], () => 0);
            const topic = onTopic(e.name); r.score += topic.score; r.why = [...topic.why, ...r.why];
            const mcp = c.module.tools?.[e.tool]?.mcp;
            const listing = mcp === undefined ? {} : mcp.listed ? { listed: true } : { listed: false, how: `use("${e.name}", {...}); describe("${id}", "${e.name}") shows its input` };
            if (r.score > 0) found.push({ type: "tool", id: e.name, title: brief(describe(e.tool)), full: describe(e.tool), ...common, tools: [], ...listing, why: `tool of ${id}; ${r.why.join("; ")}`, score: r.score });
          }
        }
      }
      // Sonbal's own tools, by their name: find("align") named only tools that mention it.
      if (kind !== "connector" && kind !== "api" && kind !== "map" && only === undefined) {
        const own = toolset?.own(String(a.query).trim().toLowerCase());
        if (own !== undefined) found.push({ type: "tool", id: own.name, title: brief(own.description), full: own.description, usable: true, tools: [], why: "the tool of this name", score: 100 });
      }
      // A hub: tools of attached PCs' MCP servers, one entry per PC.
      if (kind !== "connector" && kind !== "api" && kind !== "map" && query.length > 0 && only === undefined) {
        for (const rt of core.hubMcp?.tools(t.session.info) ?? []) {
          const r = score(query, [
            { label: "name", weight: 8, text: words(rt.name) }, { label: "description", weight: 3, text: words(rt.description) },
            { label: "connector", weight: 2, text: [...words(rt.connector), ...words(rt.node.name)] },
          ], () => 0);
          if (r.score <= 0 || found.some((f) => f.type === "tool" && f.id === rt.name && f.usable)) continue;   // the hub's own is the same
          found.push({
            type: "tool", id: rt.name, title: brief(rt.description), usable: rt.node.online, tools: [], listed: rt.listed, node: rt.node.name, online: rt.node.online,
            ...(rt.listed ? {} : { how: `use("${rt.name}", {..., node: "${rt.node.name}"})` }),
            why: `tool of ${rt.connector} on ${rt.node.name}; ${r.why.join("; ")}`, score: r.score,
          });
        }
      }
      found.sort((x, y) => y.score - x.score || Number(y.usable) - Number(x.usable) || x.id.localeCompare(y.id));
      // Without keys and matching no better than something in use: not worth its words. One asked for by name stays.
      const best = Math.max(0, ...found.filter((f) => f.usable).map((f) => f.score));
      const away = keysOnHub(core);
      const worth = found.filter((f) => f.usable || away || (f as { node?: string }).node !== undefined || f.score > best);
      const limit = typeof a.limit === "number" && Number.isInteger(a.limit) && a.limit > 0 ? a.limit : MAX_RESULTS;
      const top = away ? undefined : worth[0];
      const needsKey = top && !top.usable && (top as { node?: string }).node === undefined ? core.registry.list().find((c) => top.id === c.def.id || top.id.startsWith(`${c.def.id}_`))?.def.id : undefined;
      const shown = worth.slice(0, kind === "api" || kind === "map" ? 0 : limit);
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
      const data = [...shown.map(({ score: _s, full, ...rest }, i) => (full !== undefined && i < MATCHES_SHOWN ? { ...rest, title: briefFor(full, query) } : rest)), ...apis.slice(0, API_RESULTS).map(({ score: _s, ...rest }) => rest), ...mapped];
      // One word of four matched ("실시간" of "인천공항 출국장 혼잡 실시간"): a small model took that for all there is and gave up.
      const own = ownTools(String(a.query), (id) => core.registry.usable(id));
      const meant = asked.filter((q) => !ANY_QUESTION.test(q));
      const covered = Math.max(0, ...shown.map((f) => meant.filter((q) => f.why.includes(`: ${q}`)).length));
      const topical = [...topics.values()].some((x) => !x.wide);   // a wide word ("일정") says little of "수능 일정"
      const weak = kind === undefined && only === undefined && own.length === 0 && apis.length === 0 && !topical && asked.length > 0
        && (shown.length === 0 || (asked.length >= 2 && meant.length > 0 && covered * 2 <= meant.length)) && !query.some((q) => core.registry.get(q) !== undefined);
      const search = `read_url({url: "${webSearch(String(a.query))}", max_chars: 8000}) searches the web; then read_url(<address of the result>) reads the page.`;
      const others = core.rooms.others(t.session.info), called = others.some((n) => String(a.query).toLowerCase().includes(n.toLowerCase()));
      const hints = [
        ...(others.length > 0 && (called || weak || data.length === 0) ? [core.rooms.othersLine(t.session.info)!] : []),
        ...(apis.length > API_RESULTS ? ["describe(connector, search: \"<words>\") lists more functions of one connector, with their request fields."] : []),
        ...own,
        ...(weak && shown.length > 0 ? [`These match only a part of the question and may not answer it. It may stand on a website: ${search}`] : []),
        ...(needsKey && !weak ? [`${needsKey} fits best but needs ${core.registry.needsSignIn(needsKey) ? "the user's sign-in" : "a key the user has not added"}: if what is usable does not answer the task, tell the user once and offer ${core.registry.needsSignIn(needsKey) ? `oauth_connect("${needsKey}")` : `secret_request("${needsKey}")`}.${core.registry.get(needsKey)?.def.without_key ? ` Without the key: ${core.registry.get(needsKey)!.def.without_key}` : ""}`] : []),
      ];
      if (data.length === 0 && asked.length > 0 && hints.length === (others.length > 0 ? 1 : 0)) hints.push(`Nothing matches. find("") lists every connector with its tools; most descriptions are in English, so try English words.${weak ? ` What stands on a website: ${search}` : " read_url and the browser tools read any website."}`);
      return { ok: true, data, ...(hints.length ? { hints } : {}) };
    },
  };
}

/**
 * find(""): every connector in use (its keys registered, or none needed), by category, with its tools, and what each category
 * covers. No cap: the server instructions only name categories and point here, so this is the agent's full list
 * (a long answer comes in parts like any other).
 */
function listAll(core: Core, only: string | undefined): { ok: true; data: unknown } {
  const exposed = core.registry.exposedTools();
  const rows: Array<Record<string, unknown>> = [];
  const away = keysOnHub(core);
  let without = 0;
  const titles = new Map<string, string[]>();
  for (const c of core.registry.list()) {
    const cat = c.def.category ?? "other";
    if (only !== undefined && cat !== only) continue;
    if (!away && !core.registry.usable(c.def.id)) { without++; continue; }
    titles.set(cat, [...(titles.get(cat) ?? []), c.def.title]);
    rows.push({
      category: cat, id: c.def.id, title: c.def.title, usable: core.registry.usable(c.def.id),
      ...(c.def.kind === "bundle" ? { kind: "bundle", members: c.def.members ?? [] } : {}),
      tools: exposed.filter((e) => e.id === c.def.id).map((e) => e.name),
    });
  }
  rows.sort((x, y) => String(x.category).localeCompare(String(y.category)) || String(x.id).localeCompare(String(y.id)));
  const categories = Object.fromEntries([...titles].sort(([a], [b]) => a.localeCompare(b)).map(([cat, t]) => [cat, categoryInfo(cat, t)]));
  return {
    ok: true,
    data: {
      connectors: rows.length, categories, list: rows,
      notes: [
        ...(rows.length === 0 && without === 0 && only !== undefined ? [`No connector has category "${only}"; find("") lists the categories.`] : []),
        ...(without > 0 ? [leftOut(without)] : []),
        "describe(connector) shows paths, examples and each tool's input; find(\"<words>\") searches tools and the providers' API lists.",
      ],
    },
  };
}

