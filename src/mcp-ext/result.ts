// An external MCP tool's answer as a Sonbal envelope (design 7 section 6): text blocks joined, structured content as
// data, images as image blocks, resources as their addresses; an error result as upstream_error with the server's text.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Envelope } from "../core/types.js";
import type { EnvelopeImage } from "../mcp/toolset.js";

export const RESTARTED_NOTE = "the server was restarted before this call: anything it held (sessions, open files, debugger state) may be gone";
const IMAGE_MAX_BYTES = 1_200_000;

/** Whether a text block is only the structured content again as JSON (servers send both for older clients). */
function repeats(text: string, structured: unknown): boolean {
  try { return canonical(JSON.parse(text)) === canonical(structured); } catch { return false; }
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** A text this long takes the room of the data beside it. */
const TWIN_CHARS = 4_000, TWIN_SHARE = 0.9, TWIN_WORDS = 10;
/** Whether a long text only wraps the structured content in words: nearly every string of the data stands in it. */
function wraps(text: string, structured: unknown): boolean {
  if (text.length < TWIN_CHARS) return false;
  const bare = (s: string): string => s.replace(/[\\\s]+/g, ""), all = bare(text), words = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") { const w = bare(JSON.stringify(v).slice(1, -1)); if (w.length >= 4) words.add(w); }
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(structured);
  return words.size >= TWIN_WORDS && [...words].filter((w) => all.includes(w)).length >= words.size * TWIN_SHARE;
}

/** The reason a server gives in its data beside an empty list, while it calls the answer a success ("0 flights"). */
function saidError(structured: unknown): string | undefined {
  if (structured === null || typeof structured !== "object" || Array.isArray(structured)) return undefined;
  const { error } = structured as { error?: unknown }, lists = Object.values(structured).filter(Array.isArray);
  return typeof error === "string" && error.trim() !== "" && lists.length > 0 && lists.every((l) => l.length === 0) ? error : undefined;
}

/** What a server says in place of data while it calls the answer a success: {"error": "..."} alone, or {"status": "error", "message": "..."}. */
function onlyError(data: unknown): string | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const d = data as { error?: unknown; status?: unknown; message?: unknown };
  const why = Object.keys(d).length === 1 ? d.error : d.status === "error" ? d.message : undefined;
  return typeof why === "string" && why.trim() !== "" ? why : undefined;
}

/** `read`: a long text answer pages by characters (offset calls the tool again, which only a read may). */
/**
 * What an answer's "call get_flight_results next" is called here: Sonbal lists that tool as letsfg_get_flight_results, and a
 * model that looked for the server's own name found nothing and answered from another source. `names`: the server's
 * tools by their own name, with the name to call.
 */
export function namedTools(env: Envelope, names: ReadonlyMap<string, string>, tool: string): Envelope {
  if (!env.ok) return env;
  const text = [env.data, env.text].map((v) => (typeof v === "string" ? v : JSON.stringify(v ?? ""))).join("\n");
  const words = new Set(text.match(/[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+/g) ?? []);
  const said = [...names].filter(([own, here]) => own !== tool && own !== here && words.has(own));
  if (said.length === 0) return env;
  return { ...env, tools_named: { ...Object.fromEntries(said), how: `the answer names tools of its server; call them by the name on the right: use("${said[0]![1]}", {args})` } };
}

export function toEnvelope(r: CallToolResult, o: { connector: string; tool: string; restarted: boolean; read?: boolean }): Envelope {
  const texts: string[] = [], images: EnvelopeImage[] = [], resources: Array<{ uri: string; name?: string }> = [];
  const dropped: string[] = [];
  for (const b of r.content ?? []) {
    if (b.type === "text") texts.push(b.text);
    else if (b.type === "image") {
      if (Buffer.byteLength(b.data, "base64") <= IMAGE_MAX_BYTES) images.push({ mime: b.mimeType, base64: b.data });
      else dropped.push(`an image over ${IMAGE_MAX_BYTES} bytes was left out`);
    } else if (b.type === "resource_link") resources.push({ uri: b.uri, ...(b.name ? { name: b.name } : {}) });
    else if (b.type === "resource") {
      const res = b.resource as { uri: string; text?: string };
      if (typeof res.text === "string") texts.push(res.text);
      else resources.push({ uri: res.uri });
    } else dropped.push(`a ${b.type} block was left out`);
  }
  const text = texts.join("\n\n");
  const notes = [...(o.restarted ? [RESTARTED_NOTE] : []), ...dropped];
  const source = { source: `mcp:${o.connector}`, endpoint: o.tool };
  if (r.isError === true) {
    return { ok: false, cause: "upstream_error", error: text || "the server reported an error without a reason", ...source, ...(notes.length ? { notes } : {}) };
  }
  // Some servers send "" or {} as the structured part and everything in the text: the text is the answer then.
  const structured = r.structuredContent as unknown, hollow = structured === undefined || structured === null || structured === "" || (typeof structured === "object" && Object.keys(structured).length === 0 && text !== "");
  const data = hollow ? text : structured;
  const failed = saidError(structured);
  if (failed !== undefined) return { ok: false, cause: "upstream_error", error: `the server found nothing because it failed: ${failed}`, ...source, data, ...(notes.length ? { notes } : {}) };
  const instead = onlyError(structured);
  if (instead !== undefined) return { ok: false, cause: "upstream_error", error: `the server answered no data, only this: ${instead}`, ...source, data, ...(notes.length ? { notes } : {}) };
  const twin = !hollow && wraps(text, structured);
  if (twin) notes.push(`the server also said the same in a text of ${text.length} characters, left out`);
  return {
    ok: true, ...source, ...(typeof data === "string" && o.read === true ? { paging: "chars" } : {}), data,
    ...(!hollow && !twin && text !== "" && !repeats(text, structured) ? { text } : {}),
    ...(resources.length ? { resources } : {}),
    ...(images.length ? { _images: images } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
