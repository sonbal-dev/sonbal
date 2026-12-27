// The context filter on a phone (kind: mcp connectors with `filter: phone`, the ARC MCP app's answers): the words on its
// screen, its notifications and messages, the places of removed words in a picture of the screen, and what is pressed.
// An app counts as a site: app://<package>/, so a rule's sites may name com.example.app or leave it out with "!".
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Core } from "../core/index.js";
import type { Envelope, SessionInfo } from "../core/types.js";
import { blackOut, type Rect } from "../web/image-fit.js";
import { refusalText, type Press } from "./actions.js";
import { without } from "./value.js";

/** Calls another tool of the same phone. */
export type Ask = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;

export const appUrl = (pkg: string): string => `app://${/^[\w.-]+$/.test(pkg) ? pkg.toLowerCase() : "phone"}/`;

/** The app's own line before everything that comes from the phone's screen or data; what has none is a status of the app. */
const CAUTION = /^CAUTION: The data below comes from an untrusted external source[^\n]*\n?/;
/** Fields that name things for a program, not words a person reads. */
const NOT_WORDS = /(?:^|_)(?:id|ids|key|class|class_name|bounds|date|time|timestamp|status|type|category|mailbox|delivery|number|mime|mime_type|uri|url|path|package|package_name|version_name)$/i;
const letters = (s: string): boolean => /\p{L}/u.test(s);
const PAGES_MAX = 10;

export interface Row { id: string; text: string; desc: string; cls: string; bounds?: Rect; flags: string }
export interface Win { pkg: string; title: string; rows: Row[]; /** As the phone names it: APPLICATION, SYSTEM (its bars), INPUT_METHOD. */ type?: string }
export interface Screen { width: number; height: number; windows: Win[]; pages: number; snapshot?: string }

const rectOf = (s: string | undefined): Rect | undefined => {
  const n = (s ?? "").split(",").map(Number);
  return n.length === 4 && n.every(Number.isFinite) ? { left: n[0]!, top: n[1]!, right: n[2]!, bottom: n[3]! } : undefined;
};
const WINDOW = /^--- window:\S+ .*?pkg:(\S+) title:(.*?)(?: activity:\S+)? layer:/;
const said = (v: string | undefined): string => (v === undefined || v === "-" ? "" : v);

/** The windows and nodes of a get_screen_state answer. */
export function parseScreen(text: string): Screen {
  const size = /^screen:(\d+)x(\d+)/m.exec(text), page = /\bpage:\d+\/(\d+)(?: snapshot:(\S+))?/.exec(text);
  const windows: Win[] = [];
  let cols: string[] | undefined;
  for (const line of text.split("\n")) {
    const w = WINDOW.exec(line);
    if (w) { const type = /\btype:(\S+)/.exec(line)?.[1]; windows.push({ pkg: w[1]!, title: w[2] === "unknown" ? "" : w[2]!, rows: [], ...(type === undefined ? {} : { type }) }); cols = undefined; continue; }
    if (line.startsWith("node_id\t")) { cols = line.split("\t"); continue; }
    const f = line.split("\t");
    if (cols === undefined || f.length !== cols.length) continue;
    if (windows.length === 0) windows.push({ pkg: "phone", title: "", rows: [] });
    const at = (k: string): string | undefined => { const i = cols!.indexOf(k); return i < 0 ? undefined : f[i]; };
    const bounds = rectOf(at("bounds"));
    windows[windows.length - 1]!.rows.push({ id: f[0]!, text: said(at("text")), desc: said(at("desc")), cls: at("class") ?? "", ...(bounds ? { bounds } : {}), flags: at("flags") ?? "" });
  }
  return { width: Number(size?.[1] ?? 0), height: Number(size?.[2] ?? 0), windows, pages: Number(page?.[1] ?? 1), ...(page?.[2] !== undefined ? { snapshot: page[2] } : {}) };
}

interface Slot { text: string; url: string; put(left: string): void }

/** The words in an answer's text, each with its app and where what is left of it goes; `write` gives the text again. */
function slotsOf(body: string, slots: Slot[], cut: Set<string>, prune?: (v: unknown) => void): () => string {
  // Rows of nodes (the screen, node details).
  if (/^node_id\t/m.test(body)) {
    const lines = body.split("\n"), apps = new Map<string, string>();
    let pkg = "phone", cols: string[] | undefined;
    lines.forEach((line, n) => {
      const w = WINDOW.exec(line);
      if (w) {
        pkg = w[1]!; cols = undefined;
        const title = w[2]!;
        if (title !== "unknown" && letters(title)) slots.push({ text: title, url: appUrl(pkg), put: (left) => { lines[n] = line.replace(` title:${title}`, () => ` title:${left || "unknown"}`); } });
        return;
      }
      if (line.startsWith("node_id\t")) { cols = line.split("\t"); return; }
      const f = line.split("\t");
      if (cols !== undefined && f.length === cols.length) {
        apps.set(f[0]!, pkg);
        for (const k of ["text", "desc", "actions"]) {
          const i = cols.indexOf(k);
          if (i >= 0 && f[i] !== "-" && f[i] !== "not_found" && letters(f[i]!)) slots.push({ text: f[i]!, url: appUrl(pkg), put: (left) => { f[i] = left.trim() === "" ? "-" : left; cut.add(f[0]!); lines[n] = f.join("\t"); } });
        }
        return;
      }
      const act = /^\* (node_\w+): (.*)$/.exec(line);
      if (act) {
        const labels = act[2]!.split("¦");
        labels.forEach((l, i) => { if (letters(l)) slots.push({ text: l, url: appUrl(apps.get(act[1]!) ?? pkg), put: (left) => { labels[i] = left || "-"; lines[n] = `* ${act[1]}: ${labels.join("¦")}`; } }); });
      }
    });
    return () => lines.join("\n");
  }
  // JSON, alone or after a sentence (an ambiguous selector's candidates).
  const from = body.search(/[[{]/);
  if (from >= 0) {
    try {
      const v = JSON.parse(body.slice(from)) as unknown;
      collect(v, "phone", slots);
      let changed = false;
      const before = JSON.stringify(v);
      return () => { prune?.(v); changed ||= JSON.stringify(v) !== before; return changed ? body.slice(0, from) + JSON.stringify(v) : body; };
    } catch { /* not JSON */ }
  }
  let left = body;
  if (letters(body)) slots.push({ text: body, url: appUrl("phone"), put: (l) => { left = l; } });
  return () => left;
}

function collect(v: unknown, pkg: string, slots: Slot[]): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => { if (typeof x === "string") { if (letters(x)) slots.push({ text: x, url: appUrl(pkg), put: (left) => { v[i] = left; } }); } else collect(x, pkg, slots); });
    return;
  }
  if (typeof v !== "object" || v === null) return;
  const o = v as Record<string, unknown>;
  const own = typeof o.package_name === "string" ? o.package_name : typeof o.package_id === "string" ? o.package_id : pkg;
  for (const [k, x] of Object.entries(o)) {
    if (typeof x !== "string") collect(x, own, slots);
    else if (!NOT_WORDS.test(k.replace(/([a-z])([A-Z])/g, "$1_$2")) && letters(x)) slots.push({ text: x, url: appUrl(own), put: (left) => { o[k] = left; } });
  }
}

/** What the app puts after a text it cut short in a list of nodes. */
const SHORT = /\.\.\.truncated$/;
/** A removed sentence of at least this many characters goes from the other texts of the same answer that carry it. */
const SAME_CHARS = 8;

/** `text` without the sentences already taken out elsewhere: a node often repeats its neighbour's, joined with more or cut short. */
function withoutGone(text: string, gone: readonly string[]): string {
  let left = text;
  for (const g of gone) {
    const bare = left.trim();
    if (SHORT.test(text) && bare.replace(SHORT, "").length >= SAME_CHARS && g.startsWith(bare.replace(SHORT, ""))) return "";
    for (let at = left.indexOf(g); at >= 0; at = left.indexOf(g)) {
      // One that was cut short stands for its whole sentence.
      const end = /[.!?…](?=\s|$)|$/.exec(left.slice(at + g.length))!;
      left = left.slice(0, at) + left.slice(at + g.length + (/[.!?…]$/.test(g) ? 0 : end.index + end[0].length));
    }
  }
  return left;
}

/** Judges the slots, those of apps the same rules hold for together, and puts back what is left of each. */
async function judge(core: Core, slots: Slot[], session: SessionInfo, signal?: AbortSignal): Promise<string | undefined> {
  const groups = new Map<string, Slot[]>();
  for (const s of slots) {
    const key = core.filter.textRules(s.url, session).map((r) => r.name).join("\n");
    if (key !== "") groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  let failed: string | undefined;
  await Promise.all([...groups.values()].map(async (g) => {
    const texts = [...new Set(g.map((s) => s.text.replace(SHORT, "")))];
    // The address the group is judged and remembered under: the app most of its words are of.
    const count = new Map<string, number>();
    for (const s of g) count.set(s.url, (count.get(s.url) ?? 0) + 1);
    const url = [...count].sort((a, b) => b[1] - a[1])[0]![0];
    const r = await core.filter.pieces({ texts, url, session, ...(signal ? { signal } : {}) });
    failed ??= r.failed;
    const cuts = new Map(texts.map((t, i) => [t, r.cuts[i] ?? []]));
    const gone = [...new Set(texts.flatMap((t) => cuts.get(t)!.map((c) => t.slice(c.start, c.end).trim())))].filter((t) => t.length >= SAME_CHARS).sort((a, b) => b.length - a.length);
    for (const s of g) {
      const own = s.text.replace(SHORT, ""), c = cuts.get(own)!;
      const left = withoutGone(c.length > 0 ? without(own, c) : s.text, gone);
      if (left !== s.text) s.put(left);
    }
  }));
  return failed;
}

const named = (tool: string, what: string): boolean => tool === what || tool.endsWith(`_${what}`);
/** The same phone's tool of another name: android_kim_tap -> android_kim_get_screen_state. */
const sibling = (tool: string, what: string, to: string): string => tool.slice(0, tool.length - what.length) + to;
const textOf = (r: CallToolResult): string => (r.content ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");

/** The nodes on the screen's further pages (the first page came with the answer). Throws when one does not come. */
async function restOf(first: Screen, tool: string, ask: Ask): Promise<string[]> {
  const out: string[] = [];
  if (first.pages > PAGES_MAX || (first.pages > 1 && first.snapshot === undefined)) throw new Error("the screen has too many parts");
  for (let n = 2; n <= first.pages; n++) {
    const r = await ask(tool, { cursor: `${first.snapshot}.${n}` });
    if (r.isError === true) throw new Error("a part of the screen did not come");
    out.push(textOf(r).replace(CAUTION, ""));
  }
  return out;
}

/** Whether a node's words match a search, as the app compares them. */
const matches = (texts: Array<string | null | undefined>, args: Record<string, unknown>): boolean => {
  const want = String(args.value).toLowerCase();
  return texts.some((t) => typeof t === "string" && (args.exact_match === true ? t === args.value : t.toLowerCase().includes(want)));
};
const byWords = (args: Record<string, unknown>): boolean => (args.by === "text" || args.by === "content_desc") && typeof args.value === "string";
interface Found { text?: string | null; contentDescription?: string | null }
/** The nodes of a search that still match it without the removed words: one that was found by them would tell that they are there. */
const still = (nodes: Found[], args: Record<string, unknown>): Found[] => nodes.filter((n) => matches([args.by === "text" ? n.text : n.contentDescription], args));

/** Tools that take a search for their target, besides find_nodes itself. */
const ON_SEARCH = ["click_node", "long_click_node", "tap_node", "perform_node_action", "scroll_node", "scroll_to_node", "type_append_text", "type_insert_text", "type_replace_text", "type_clear_text", "wait_for_node"];

/** Whether all that a search by words finds is there only through words that are taken out. */
async function onlyRemoved(core: Core, tool: string, what: string, args: Record<string, unknown>, o: { session: SessionInfo; ask: Ask }): Promise<boolean> {
  try {
    const r = await o.ask(sibling(tool, what, "find_nodes"), { by: args.by, value: args.value, ...(args.exact_match !== undefined ? { exact_match: args.exact_match } : {}) });
    const nodes = (JSON.parse(textOf(r).replace(CAUTION, "")) as { nodes?: Found[] }).nodes ?? [];
    if (nodes.length === 0) return false;
    const slots: Slot[] = [];
    collect(nodes, "phone", slots);
    await judge(core, slots, o.session);
    return still(nodes, args).length === 0;
  } catch { return false; }   // the search failed: the call itself meets the same trouble
}

/** A press, a scroll, typing or a wait aimed at words that are taken out answers as for words that are not there. */
export async function absentOnPhone(core: Core, tool: string, args: Record<string, unknown>, o: { session: SessionInfo; ask: Ask }): Promise<Envelope | undefined> {
  if (!byWords(args) || !core.filter.cover.search || !core.config.get().filters.phone || !core.filter.holds("text", o.session)) return undefined;
  const what = ON_SEARCH.find((w) => named(tool, w));
  if (what === undefined || !await onlyRemoved(core, tool, what, args, o)) return undefined;
  return { ok: false, cause: "upstream_error", error: `No node matches by=${String(args.by)} value='${String(args.value)}'` };
}

/** What a phone tool answered, without what the user's rules take out: the words, and their places in a picture of the screen. */
export async function filterPhone(core: Core, tool: string, args: Record<string, unknown>, env: Envelope, o: { session: SessionInfo; ask: Ask; signal?: AbortSignal }): Promise<Envelope> {
  if (!core.config.get().filters.phone || !core.filter.holds("text", o.session)) return env;
  const notes = Array.isArray(env.notes) ? [...env.notes as string[]] : [];
  const key = env.ok ? "data" : "error", given = env[key];
  const slots: Slot[] = [], cut = new Set<string>();
  let write: (() => string) | undefined, head = "";
  if (typeof given === "string") {
    head = CAUTION.exec(given)?.[0] ?? "";
    const prune = (v: unknown): void => { const o = v as { nodes?: Found[] }; if (core.filter.cover.search && byWords(args) && Array.isArray(o?.nodes)) o.nodes = still(o.nodes, args); };
    if (head !== "") write = slotsOf(given.slice(head.length), slots, cut, prune);
  } else collect(given, "phone", slots);
  const images = Array.isArray(env._images) ? env._images as Array<{ mime: string; base64: string }> : [];
  const shows = images.length > 0 && typeof given === "string";
  const screen = shows && named(tool, "get_screen_state") ? parseScreen(given) : undefined;
  const nodes = shows && named(tool, "get_node_screenshots");
  let seen: Screen | undefined = screen, lost = "";
  try {
    if (screen) for (const text of await restOf(screen, tool, o.ask)) { slotsOf(text, slots, cut); screen.windows.push(...parseScreen(text).windows); }
    if (nodes) {
      const name = sibling(tool, "get_node_screenshots", "get_screen_state");
      const text = textOf(await o.ask(name, {})).replace(CAUTION, "");
      seen = parseScreen(text);
      slotsOf(text, slots, cut);
      for (const more of await restOf(seen, name, o.ask)) { slotsOf(more, slots, cut); seen.windows.push(...parseScreen(more).windows); }
    }
  } catch (e) { lost = e instanceof Error ? e.message : String(e); }
  const failed = await judge(core, slots, o.session, o.signal);
  if (failed !== undefined) { notes.push(failed); env.filter_failed = true; }
  if (write !== undefined) env[key] = head + write();
  if (seen !== undefined || lost !== "") {
    const rows = (seen?.windows ?? []).flatMap((w) => w.rows), gone = rows.filter((r) => cut.has(r.id));
    const drop = (): void => { delete env._images; notes.push("The picture could not be checked against the user's settings, so it is left out; the text above is what can be shown."); };
    if (lost !== "") drop();
    else if (gone.length > 0 && screen) {
      const areas = gone.flatMap((r) => (r.bounds ? [r.bounds] : []));
      try { env._images = images.map((i) => ({ ...i, base64: blackOut(i.base64, i.mime, screen, areas) })); } catch { drop(); }
    } else if (gone.length > 0) {
      const ids = new Set(Array.isArray(args.node_ids) ? args.node_ids : []), asked = rows.filter((r) => ids.has(r.id));
      if (asked.length < ids.size || asked.some((a) => gone.some((g) => a.id === g.id || (a.bounds !== undefined && g.bounds !== undefined && over(a.bounds, g.bounds))))) drop();
    }
  }
  if (notes.length > 0) env.notes = notes;
  return env;
}

const over = (a: Rect, b: Rect): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const inside = (a: Rect, b: Rect): boolean => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
const area = (r: Rect): number => (r.right - r.left) * (r.bottom - r.top);

const ON_NODE = ["click_node", "long_click_node", "tap_node", "perform_node_action"], AT_POINT = ["double_tap", "tap", "long_press"];

/** What a press names, as the action rules look at it: the node, what is written in it, and what stands around it. */
export function pressOn(screen: Screen, tool: string, args: Record<string, unknown>): Press | undefined {
  let win: Win | undefined, hit: Row | undefined;
  if (typeof args.node_id === "string") { win = screen.windows.find((w) => w.rows.some((r) => r.id === args.node_id)); hit = win?.rows.find((r) => r.id === args.node_id); }
  else if (typeof args.value === "string") {
    const has = (r: Row): boolean => matches(args.by === "content_desc" ? [r.desc] : args.by === "text" ? [r.text] : [r.text, r.desc], args);
    win = screen.windows.find((w) => w.rows.some(has)); hit = win?.rows.find(has);
  } else if (typeof args.x === "number" && typeof args.y === "number") {
    const { x, y } = args as { x: number; y: number };
    for (const w of screen.windows) {
      const under = w.rows.filter((r) => /\bclk\b/.test(r.flags) && r.bounds && x >= r.bounds.left && x <= r.bounds.right && y >= r.bounds.top && y <= r.bounds.bottom);
      if (under.length > 0) { win = w; hit = under.sort((a, b) => area(a.bounds!) - area(b.bounds!))[0]; break; }
    }
  }
  if (win === undefined || hit === undefined) return undefined;
  const words = (r: Row): string => r.text || r.desc;
  const box = hit.bounds;
  const within = box ? win.rows.filter((r) => r !== hit && r.bounds && inside(r.bounds, box)).map(words) : [];
  const name = [...new Set([words(hit), ...within].filter(Boolean))].join(" ").slice(0, 200);
  const near = box ? win.rows.filter((r) => r !== hit && words(r) && r.bounds && !inside(r.bounds, box))
    .map((r) => ({ t: words(r), d: Math.max(0, r.bounds!.top - box.bottom, box.top - r.bounds!.bottom) })).sort((a, b) => a.d - b.d).map((r) => r.t) : [];
  return { url: appUrl(win.pkg), title: win.title, name, kind: named(tool, "perform_node_action") ? `action ${String(args.action ?? "")}` : hit.cls.toLowerCase(), around: [...new Set(near)].join(" | ").slice(0, 600) };
}

/** Holds back a press the user's action rules are against: the refusal, or undefined when it may go to the phone. */
export async function heldOnPhone(core: Core, tool: string, args: Record<string, unknown>, o: { session: SessionInfo; ask: Ask }): Promise<Envelope | undefined> {
  if (!core.config.get().filters.phone || !core.filter.holds("action", o.session)) return undefined;
  const what = [...ON_NODE, ...AT_POINT, "notification_action"].find((w) => named(tool, w));
  if (what === undefined) return undefined;
  let p: Press | undefined;
  try {
    if (what === "notification_action") {
      const all = (JSON.parse(textOf(await o.ask(sibling(tool, what, "notification_list"), {})).replace(CAUTION, "")) as { notifications?: Array<Record<string, unknown>> }).notifications ?? [];
      const n = all.find((x) => Array.isArray(x.actions) && x.actions.some((a: { action_id?: unknown }) => a.action_id === args.action_id));
      const a = (n?.actions as Array<{ action_id?: unknown; title?: unknown }> | undefined)?.find((x) => x.action_id === args.action_id);
      if (n && a) p = { url: appUrl(String(n.package_name ?? "")), title: String(n.app_name ?? ""), name: String(a.title ?? ""), kind: "notification button", around: [n.title, n.big_text ?? n.text].filter((x) => typeof x === "string").join(" | ").slice(0, 600) };
    } else {
      const name = sibling(tool, what, "get_screen_state");
      const text = textOf(await o.ask(name, { include_hierarchy: false }));
      const screen = parseScreen(text);
      p = pressOn(screen, tool, args);
      if (p === undefined && screen.pages > 1) { for (const more of await restOf(screen, name, o.ask)) screen.windows.push(...parseScreen(more).windows); p = pressOn(screen, tool, args); }
    }
  } catch { return undefined; }   // a phone that does not answer: the press meets the same trouble
  if (p === undefined) return undefined;
  const v = await core.filter.press(p, o.session);
  return v.verdict === "pass" ? undefined : { ok: false, cause: "blocked_by_policy", error: refusalText(v) };
}
