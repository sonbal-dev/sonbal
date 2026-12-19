// Server instructions sent on initialize (at most 4,096 characters; checked by a test).
import { BRAND } from "../brand.js";
import { CATEGORY_INFO, categoryInfo } from "../connectors/categories.js";
import type { Core } from "../core/index.js";

export const INSTRUCTIONS: string = `${BRAND.product} calls web APIs with the user's own keys, logins and network; keys stay in their vault and answers mask them.

Flow: find("<words>") searches connectors, their tools and the providers' API lists; describe(connector): paths, examples, limits, tools, key status; get(connector, path, params) reads, or a connector tool (<connector>_<tool>; if not in your list, use("<name>", {args})). batch({calls: [{tool, args}]}): up to 20 reads in parallel.

Results:
- Long answers come in parts: while page.next_offset is set, call again with offset=<next_offset>; never conclude from the first part. fields, where, fmt, max_chars and save narrow, reshape or store an answer; all: true fetches every page (pages.complete false: follow pages.hint); account picks a key profile (help("overview")). Rows sharing keys may come as a table {columns, rows}.
- Never resend a write to see more of its answer: audit_query has it.
- Answers carry source, endpoint, retrieved_at (local time), audit_id; in replies cite the endpoint URL and retrieved_at, and put data tables in the reply.

Failures: ok:false with cause; follow next_steps and alternatives (same-category connectors; say when you switch source). Never silently replace a failed value with one from memory. rate_limited carries retry_in_s. A Sonbal problem you hit: feedback(text, kind), once.

Keys: for a not_configured connector, secret_request(connector) opens a key entry page. A key the user pasted into the chat goes to secret_set.

Writes: get sends only reads; send(connector, path, method, ...) changes state. Trades (orders, cancels, transfers on a real-money host) wait for the user's approval: on needs_approval do not resend; approval_result(id) reads the outcome (help("approvals")). On still_running, do not send the call again: the result comes with your next call (late_results) or call_result(call_id).
New APIs: connector_add(id, definition) from a small YAML.

Web: read_url(url) reads a page or document (HTML, PDF, HWPX, DOCX, XLSX) as Markdown from the user's network, in parts (page.next_offset); images: "attach" or read_image(url) for images. Use it, not curl or another HTTP client, for pages, files and JSON endpoints: it paces each site and stops hitting one that blocked this network. One page of a site at a time.
Browser: browser, browser_run, browser_read drive the user's signed-in Chrome; help("browser"). Realtime: realtime_subscribe/realtime_read stream quotes and fills; help("realtime").
Settings: config(get|set|remove, key, value); its description names the other settings.

More: help() lists the topics (procedure, connector-format, approvals, hub, mcp, ...).`;

const MAX_CHARS = 4096;
const DIRECTORY_AT = "\n\nResults:";
const RULE = 'find\'s description names every connector. Before a task needing data, an account or a site, call find("") once (tools, key status; find({query: "", category}): one category); again when that list is out of context.';
const HEAD = `\n\nConnectors by category (count, N need keys). ${RULE}`;
const HUB_HEAD = `\n\nConnectors by category (count; keys live on the hub, out of reach now: keyed ones work once it is back). ${RULE}`;
const ALL = '\nAll connectors: find("")';

type Group = { cat: string; ids: number; needKeys: number; titles: string[]; described: boolean };

/** The directory lines: each category with its count and, when its `described` is set, what it covers. */
function lines(groups: Group[]): string {
  return groups.map(({ cat, ids, needKeys, titles, described }) => {
    const count = needKeys > 0 ? `${ids}, ${needKeys} need keys` : `${ids}`;
    return `\n${cat} (${count})${described ? `: ${categoryInfo(cat, titles)}` : ""}`;
  }).join("");
}

/**
 * The instructions with this daemon's connector directory: each category with what its connectors cover, and the
 * rule to list them all with find("") before the first data task. Claude Code cuts server instructions at 4,096
 * characters, so the instructions name categories, not connectors: a tool answer has no such limit. When even the
 * descriptions do not fit they are dropped one by one (categories and counts stay); past that only the find("") line
 * is left.
 * Built when a session starts.
 */
export function instructionsFor(core: Pick<Core, "registry">, opts: { keysOnHub?: boolean } = {}): string {
  const byCat = new Map<string, Group>();
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") continue;   // a bundle's own tools are in the tool list
    const cat = def.category ?? "other";
    const g = byCat.get(cat) ?? { cat, ids: 0, needKeys: 0, titles: [], described: true };
    g.ids++;
    g.titles.push(def.title);
    // A PC attached to a hub keeps no keys of its own: its empty vault says nothing about what the user has.
    if (!opts.keysOnHub && !core.registry.usable(def.id)) g.needKeys++;
    byCat.set(cat, g);
  }
  if (byCat.size === 0) return INSTRUCTIONS;
  const groups = [...byCat.values()].sort((a, b) => (a.cat === "other" ? 1 : b.cat === "other" ? -1 : a.cat < b.cat ? -1 : 1));
  const head = opts.keysOnHub ? HUB_HEAD : HEAD;
  // Connectors the user switched off stay named, so the agent can say what exists instead of missing it.
  const off = core.registry.disabledIds?.() ?? [];
  const offLine = off.length ? `\nOff (connectors.disabled; the user can turn one on with config): ${off.join(", ")}` : "";
  const room = MAX_CHARS - INSTRUCTIONS.length - head.length - offLine.length;
  // Over the limit, descriptions go one at a time: a user's own categories (described by titles) first, then the
  // longest. Every category keeps its line and count.
  const dropOrder = [...groups].sort((a, b) =>
    Number(Object.hasOwn(CATEGORY_INFO, a.cat)) - Number(Object.hasOwn(CATEGORY_INFO, b.cat))
    || categoryInfo(b.cat, b.titles).length - categoryInfo(a.cat, a.titles).length);
  let body = lines(groups);
  for (const g of dropOrder) {
    if (body.length <= room) break;
    g.described = false;
    body = lines(groups);
  }
  body += offLine;
  const at = INSTRUCTIONS.indexOf(DIRECTORY_AT);
  const out = `${INSTRUCTIONS.slice(0, at)}${head}${body}${INSTRUCTIONS.slice(at)}`;
  // Too many categories even for counts alone: keep the instructions whole and point to find.
  return out.length <= MAX_CHARS ? out : `${INSTRUCTIONS.slice(0, at)}${head}${ALL}${INSTRUCTIONS.slice(at)}`;
}

/** Claude Code's limit on the description of a tool that loads upfront (find, with its ids). */
export const UPFRONT_DESCRIPTION_MAX = 4096;

/**
 * Every connector id by category, for find's description: find loads upfront in Claude Code (alwaysLoad), so the
 * agent sees the ids with no call, apart from the 4,096 characters of the instructions. * marks ids whose keys are
 * not registered. Over `room` characters, ids needing keys are counted, then each category names fewer ids; every
 * category keeps its line.
 */
export function connectorIds(core: Pick<Core, "registry">, room: number, opts: { keysOnHub?: boolean } = {}): string {
  const byCat = new Map<string, { cat: string; usable: string[]; needKeys: string[] }>();
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") continue;
    const cat = def.category ?? "other";
    const g = byCat.get(cat) ?? { cat, usable: [], needKeys: [] };
    (opts.keysOnHub || core.registry.usable(def.id) ? g.usable : g.needKeys).push(def.id);
    byCat.set(cat, g);
  }
  const groups = [...byCat.values()].sort((a, b) => (a.cat === "other" ? 1 : b.cat === "other" ? -1 : a.cat < b.cat ? -1 : 1));
  for (const g of groups) { g.usable.sort(); g.needKeys.sort(); }
  const render = (level: number, k: number): string => groups.map(({ cat, usable, needKeys }) => {
    if (level === 0) return `\n${cat}: ${[...usable, ...needKeys.map((id) => `${id}*`)].sort().join(", ")}`;
    const named = level === 1 ? usable : usable.slice(0, k);
    const parts = [...named];
    if (usable.length > named.length) parts.push(`+${usable.length - named.length} more`);
    if (needKeys.length > 0) parts.push(`+${needKeys.length} needing keys`);
    return `\n${cat}: ${parts.join(", ")}`;
  }).join("");
  let out = render(0, 0);
  if (out.length > room) out = render(1, 0);
  for (let k = Math.max(0, ...groups.map((g) => g.usable.length)); out.length > room && k >= 0; k--) out = render(2, k);
  return out.length > room ? "" : out;
}

