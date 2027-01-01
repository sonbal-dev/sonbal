// Server instructions sent on initialize (at most 4,096 characters; checked by a test).
import { BRAND } from "../brand.js";
import { CATEGORY_INFO, categoryInfo, categoryShort } from "../connectors/categories.js";
import type { Core } from "../core/index.js";

export const INSTRUCTIONS: string = `${BRAND.product} calls web APIs with the user's own keys, logins and network; keys stay in their vault and answers mask them.

Answer from these tools, not from memory: what you remember is old or wrong, even when you feel sure. Prices, figures, dates, holidays, weather, routes, what to buy (models change), laws (work, take-home pay, rent, tax, pensions, refunds), official steps and fees, a page whose address is given, anything of the user's: call a tool first.

Flow: find("<words>") searches connectors, tools, API lists; describe(connector): paths, examples, limits, tools, key status; get(connector, path, params) reads, or a connector tool (<connector>_<tool>; if not in your list, use("<name>", {args})). batch({calls: [{tool, args}]}): up to 20 reads at once. align: series on the same dates, correlation.

Results:
- Long answers come in parts: while page.next_offset is set, call again with offset=<next_offset>; never conclude from the first (page.numbers: sums, means). fields, where, fmt, max_chars and save narrow, reshape or store an answer; all: true fetches every page (pages.complete false: follow pages.hint); account picks a key profile (help("overview")).
- Never resend a write to see more of its answer: audit_query has it.
- In replies cite the answer's endpoint URL and retrieved_at (local time).

Failures: ok:false with cause; follow next_steps and alternatives (same-category connectors; say when you switch source). Never fill a failed value from memory. rate_limited carries retry_in_s. A Sonbal problem: feedback(text, kind), once.

Keys: secret_request(connector) opens a page where the user types it. Never ask for a key in the chat or say it may be pasted there; one pasted anyway goes to secret_set.

Writes: get sends only reads; send(connector, path, method, ...) changes state. Trades (orders, cancels, transfers on a real-money host) wait for the user's approval: on needs_approval do not resend; approval_result(id) reads the outcome (help("approvals")). On still_running do not resend: the result comes with your next call (late_results) or call_result(call_id).
New APIs: connector_add(id, definition) from a small YAML.

Web: read_url(url) reads a page or file (HTML, PDF, HWPX, DOCX, ODT, PPTX, XLS(X), JSON), read_image(url) an image. Not curl or another HTTP client: it paces each site. One page of a site at a time.
Browser: browser, browser_run, browser_read drive the user's signed-in Chrome; help("browser"). "From now on ...": call remember. remembered.user_wants: this user's requests of earlier chats; do them. Realtime quotes and fills: help("realtime").
The user keeps notes for every AI (remembered.lessons): on remembered.learn add one before your final answer: remember({about, lesson}), what you judge helps whoever is next.
Settings: config.

Leave ads or a topic out of all you read: help("filter"). Sonbal on a phone or claude.ai: help("hub"). All topics: help().`;

const MAX_CHARS = 4096;
const DIRECTORY_AT = "\n\nResults:";
const RULE = 'find\'s description names every connector in use. Call find("") once (tools, key status); again when that list is out of context.';
const HEAD = `\n\nConnectors by category (count). ${RULE}`;
const HUB_HEAD = `\n\nConnectors by category (count; keys live on the hub, out of reach now: keyed ones work once it is back). ${RULE}`;
const ALL = '\nAll connectors: find("")';

/** Connectors without keys are not in use: the lists leave them out, say how many there are and when to bring one up. */
export const leftOut = (n: number): string => (n === 0 ? "" : `${n} more need a key or a sign-in the user has not added: find("<words>") names one when it fits best; then tell the user.`);

/** Categories with nothing in use: without this line the agent would not know to search for them at all. */
function notInUse(cats: ReadonlyMap<string, string[]>, described: boolean): string {
  if (cats.size === 0) return "";
  return ` Only with a key: ${[...cats].sort(([a], [b]) => (a < b ? -1 : 1)).map(([cat, titles]) => (described ? categoryShort(cat, titles) : cat)).join("; ")}`;
}

type Group = { cat: string; ids: number; titles: string[]; described: boolean };

/** The directory lines: each category with its count and, when its `described` is set, what it covers. */
function lines(groups: Group[]): string {
  return groups.map(({ cat, ids, titles, described }) => `\n${cat} (${ids})${described ? `: ${categoryInfo(cat, titles)}` : ""}`).join("");
}

/**
 * The instructions with this daemon's connector directory: each category with what its connectors cover, and the
 * rule to list them all with find("") before the first data task. Claude Code cuts server instructions at 4,096
 * characters, so the instructions name categories, not connectors: a tool answer has no such limit. When even the
 * descriptions do not fit they are dropped one by one (categories and counts stay); past that only the find("") line
 * is left.
 * Built when a session starts. `extra` (who else the session can talk to) is kept whole and stands last.
 */
export function instructionsFor(core: Pick<Core, "registry">, opts: { keysOnHub?: boolean; extra?: string } = {}): string {
  const extra = opts.extra !== undefined ? `\n\n${opts.extra}` : "", max = MAX_CHARS - extra.length;
  const byCat = new Map<string, Group>();
  let without = 0;
  const keyed = new Map<string, string[]>();
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") continue;   // a bundle's own tools are in the tool list
    const cat = def.category ?? "other";
    // A PC attached to a hub keeps no keys of its own: its empty vault says nothing about what the user has.
    if (!opts.keysOnHub && !core.registry.usable(def.id)) { without++; keyed.set(cat, [...(keyed.get(cat) ?? []), def.title]); continue; }
    const g = byCat.get(cat) ?? { cat, ids: 0, titles: [], described: true };
    g.ids++;
    g.titles.push(def.title);
    byCat.set(cat, g);
  }
  if (byCat.size === 0 && without === 0) return `${INSTRUCTIONS}${extra}`;
  for (const cat of byCat.keys()) keyed.delete(cat);   // find brings those up beside what is in use
  const groups = [...byCat.values()].sort((a, b) => (a.cat === "other" ? 1 : b.cat === "other" ? -1 : a.cat < b.cat ? -1 : 1));
  const head = opts.keysOnHub ? HUB_HEAD : HEAD;
  // Connectors the user switched off stay named, so the agent can say what exists instead of missing it.
  const off = core.registry.disabledIds?.() ?? [];
  const offText = (described: boolean | "count only"): string => (without > 0 ? `\n${leftOut(without)}${described === "count only" ? "" : notInUse(keyed, described)}` : "") + (off.length ? `\nOff (connectors.disabled; the user can turn one on with config): ${off.join(", ")}` : "");
  const space = max - INSTRUCTIONS.length - head.length;
  // What is in use keeps its descriptions before what is not.
  const offLine = offText(lines(groups).length + offText(true).length <= space);
  const room = space - offLine.length;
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
  body += body.length + offLine.length <= space ? offLine : offText("count only");
  const at = INSTRUCTIONS.indexOf(DIRECTORY_AT);
  const out = `${INSTRUCTIONS.slice(0, at)}${head}${body}${INSTRUCTIONS.slice(at)}`;
  // Too many categories even for counts alone: keep the instructions whole and point to find.
  return `${out.length <= max ? out : `${INSTRUCTIONS.slice(0, at)}${head}${ALL}${INSTRUCTIONS.slice(at)}`}${extra}`;
}

/** Claude Code's limit on the description of a tool that loads upfront (find, with its ids). */
export const UPFRONT_DESCRIPTION_MAX = 4096;

/**
 * Every connector id by category, for find's description: find loads upfront in Claude Code (alwaysLoad), so the
 * agent sees the ids with no call, apart from the 4,096 characters of the instructions. Those without keys are not
 * in use and not named. Over `room` characters each category names fewer ids; every category keeps its line.
 */
export function connectorIds(core: Pick<Core, "registry">, room: number, opts: { keysOnHub?: boolean } = {}): string {
  const byCat = new Map<string, { cat: string; usable: string[] }>();
  for (const { def } of core.registry.list()) {
    if (def.kind === "bundle") continue;
    const cat = def.category ?? "other";
    if (!opts.keysOnHub && !core.registry.usable(def.id)) continue;
    const g = byCat.get(cat) ?? { cat, usable: [] };
    g.usable.push(def.id);
    byCat.set(cat, g);
  }
  const groups = [...byCat.values()].sort((a, b) => (a.cat === "other" ? 1 : b.cat === "other" ? -1 : a.cat < b.cat ? -1 : 1));
  for (const g of groups) g.usable.sort();
  const render = (k: number): string => groups.map(({ cat, usable }) => {
    const named = usable.slice(0, k), parts = [...named];
    if (usable.length > named.length) parts.push(`+${usable.length - named.length} more`);
    return `\n${cat}: ${parts.join(", ")}`;
  }).join("");
  let out = render(Infinity);
  for (let k = Math.max(0, ...groups.map((g) => g.usable.length)); out.length > room && k >= 0; k--) out = render(k);
  return out.length > room ? "" : out;
}

