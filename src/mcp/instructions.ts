// Server instructions sent on initialize (at most 4,096 characters; checked by a test).
import { BRAND } from "../brand.js";
import type { Core } from "../core/index.js";

export const INSTRUCTIONS: string = `${BRAND.product} calls web APIs for you with the user's own keys, logins and network. Keys stay in the user's local vault; you never see or handle their values, and answers have them masked.

Basic flow:
1. find("<keywords>") to search connectors (APIs) and their tools.
2. describe(connector) for its paths, examples, limits, tools and whether its keys are registered.
3. get(connector, path, params) for reads, or a connector's own tool (named <connector>_<tool>). A tool missing from your list can still be run with use("<name>", {args}).
   Several reads at once: batch({calls: [{tool, args}]}), up to 20 in parallel.

Results:
- Long answers come in parts: while page.next_offset is set, call again with offset=<next_offset>; do not conclude from the first part. fields, where, fmt, max_chars and save narrow, reshape or store an answer; all: true fetches every page (pages.complete false: follow pages.hint); account picks a key profile (connector tools list these by name only; help("overview")).
- Never repeat a write to see more of its answer; its full response is kept in the audit log (audit_query).
- Every answer says its source, endpoint, retrieved_at and audit_id. In replies cite the endpoint URL (not a connector name or audit_id), give retrieved_at as the time read, and put data tables in the reply (a saved file is extra).

Failures come back as ok:false with cause. Follow the answer's next_steps and alternatives (other connectors of the same category; say so when you switch source). Never replace a failed value silently with one from memory. rate_limited carries retry_in_s. A Sonbal problem you or the user hit (confusing answer, missing feature, workaround): note it once with feedback(text, kind).

Keys: when a connector is not_configured, call secret_request(connector); it opens a key entry page for the user (or returns its address). Only if the user has already pasted a key into the chat, store it with secret_set instead of repeating it.

Writes: get only sends requests classified as reads. Use send(connector, path, method, ...) for anything that changes state.
Trades (orders, cancels, transfers on a real-money host) wait for the user's approval. On needs_approval do not send again: read the outcome with approval_result(id). help("approvals") explains.
If an answer says still_running, do not send the call again: its result comes with your next call (late_results) or from call_result(call_id).

Adding APIs: connector_add(id, definition) from a small YAML definition.

Web pages: read_url(url) reads a page or document (HTML, PDF, HWPX, DOCX, XLSX) into Markdown from the user's own network, in character parts (follow page.next_offset). images: "attach" or read_image(url) returns image blocks. Use read_url, not curl or another HTTP client, for pages, files and a site's JSON endpoints: it waits its turn per site, and it stops requesting a site that blocked this network. One page of a site at a time.

Browser: browser, browser_run and browser_read drive the user's own Chrome (their sign-ins) for pages that need clicks or a login; help("browser").
Realtime: realtime_subscribe/realtime_read stream live quotes and fills; help("realtime").

Settings: config(get|set|remove, key, value) for config.yaml (its description names the other settings).

More: help() lists topics (procedure, overview, web, connector-format, failures, secrets, writes, approvals, accounts, hub, calls, browser, realtime, mcp; web-browsers and browser-commands for details).`;

const MAX_CHARS = 4096;
const DIRECTORY_AT = "\n\nResults:";
const HEAD = "\n\nConnectors here (by category; * = keys not registered yet, secret_request; describe(id) for paths):";
const ALL = '\nAll connectors: find("")';
const HUB_HEAD = "\n\nConnectors here (by category; keys live on the hub, which was out of reach: keyed ones work once it is back):";

type Group = { cat: string; usable: string[]; needKeys: string[] };

/**
 * The directory lines at one level of shortening. 0: every id, * on those needing keys. 1: usable ids named, those
 * needing keys counted. 2+k (k from large to 0): at most k usable ids per category, the rest counted. Every category
 * keeps its line at every level.
 */
function lines(groups: Group[], level: number, k: number): string {
  return groups.map(({ cat, usable, needKeys }) => {
    if (level === 0) return `\n${cat}: ${[...usable, ...needKeys.map((id) => `${id}*`)].sort().join(", ")}`;
    const named = level === 1 ? usable : usable.slice(0, k);
    const parts = [...named];
    const more = usable.length - named.length;
    if (more > 0) parts.push(`+${more} more`);
    if (needKeys.length > 0) parts.push(`+${needKeys.length} needing keys`);
    return `\n${cat}: ${parts.join(", ")}`;
  }).join("");
}

/**
 * The instructions with this daemon's connector directory: every connector's id by category, so an agent knows what
 * it can reach before its first call. Claude Code cuts server instructions at 4,096 characters, so when the full list
 * does not fit it is shortened step by step: ids needing keys are counted instead of named, then each category names
 * fewer usable ids, never dropping a category; find("") lists them all. Built when a session starts.
 */
export function instructionsFor(core: Pick<Core, "registry">, opts: { keysOnHub?: boolean } = {}): string {
  const byCat = new Map<string, Group>();
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") continue;   // a bundle's own tools are in the tool list
    const cat = def.category ?? "other";
    const g = byCat.get(cat) ?? { cat, usable: [], needKeys: [] };
    // A PC attached to a hub keeps no keys of its own: its empty vault says nothing about what the user has.
    (opts.keysOnHub || core.registry.usable(def.id) ? g.usable : g.needKeys).push(def.id);
    byCat.set(cat, g);
  }
  if (byCat.size === 0) return INSTRUCTIONS;
  const groups = [...byCat.values()].sort((a, b) => (a.cat === "other" ? 1 : b.cat === "other" ? -1 : a.cat < b.cat ? -1 : 1));
  for (const g of groups) { g.usable.sort(); g.needKeys.sort(); }
  const head = opts.keysOnHub ? HUB_HEAD : HEAD;
  // Connectors the user switched off stay named, so the agent can say what exists instead of missing it.
  const off = core.registry.disabledIds?.() ?? [];
  const offLine = off.length ? `\nOff (connectors.disabled; the user can turn one on with config): ${off.join(", ")}` : "";
  const room = MAX_CHARS - INSTRUCTIONS.length - head.length - offLine.length;
  let body = lines(groups, 0, 0);
  if (body.length > room) {
    body = lines(groups, 1, 0) + ALL;
    for (let k = Math.max(...groups.map((g) => g.usable.length)); body.length > room && k >= 0; k--) body = lines(groups, 2, k) + ALL;
  }
  body += offLine;
  const at = INSTRUCTIONS.indexOf(DIRECTORY_AT);
  const out = `${INSTRUCTIONS.slice(0, at)}${head}${body}${INSTRUCTIONS.slice(at)}`;
  // Too many categories even for counts alone: keep the instructions whole and point to find.
  return out.length <= MAX_CHARS ? out : `${INSTRUCTIONS.slice(0, at)}${head}${ALL}${INSTRUCTIONS.slice(at)}`;
}
