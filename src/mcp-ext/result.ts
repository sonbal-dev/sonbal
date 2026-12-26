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
  const data = r.structuredContent !== undefined ? r.structuredContent : text;
  return {
    ok: true, ...source, ...(typeof data === "string" && o.read === true ? { paging: "chars" } : {}), data,
    ...(r.structuredContent !== undefined && text !== "" && !repeats(text, r.structuredContent) ? { text } : {}),
    ...(resources.length ? { resources } : {}),
    ...(images.length ? { _images: images } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
