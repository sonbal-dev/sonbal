// Text decoding: charset from Content-Type, then (HTML only) a meta tag in the first 8 KB, else utf-8.
const ALIASES: Record<string, string> = {
  "ks_c_5601-1987": "euc-kr", ks_c_5601: "euc-kr", cp949: "euc-kr", "x-windows-949": "euc-kr",
  "ms949": "euc-kr", uhc: "euc-kr", "utf8": "utf-8",
};

function normalize(label: string): string | undefined {
  const l = label.trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (!l) return undefined;
  const name = ALIASES[l] ?? l;
  try { new TextDecoder(name); return name; } catch { return undefined; }
}

function headerCharset(contentType: string): string | undefined {
  const m = /charset\s*=\s*("[^"]*"|'[^']*'|[^\s;]+)/i.exec(contentType);
  return m?.[1] ? normalize(m[1]) : undefined;
}

function metaCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 8192));
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = new Map<string, string>();
    for (const m of tag.matchAll(/([^\s=\/>"']+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g)) {
      const name = m[1]!.toLowerCase();
      if (!attrs.has(name)) attrs.set(name, m[2]!.replace(/^["']|["']$/g, ""));
    }
    let label: string | undefined;
    if (attrs.has("charset")) label = attrs.get("charset")!.trim();
    else if (attrs.get("http-equiv")?.trim().toLowerCase() === "content-type") {
      label = /charset\s*=\s*([^\s"';]+)/i.exec(attrs.get("content") ?? "")?.[1];
    }
    if (label) { const n = normalize(label); if (n) return n; }
  }
  return undefined;
}

export function decodeText(bytes: Uint8Array, contentType: string, isHtml: boolean): string {
  let bom: string | undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bom = "utf-8";
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) bom = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) bom = "utf-16be";
  const declared = bom ?? headerCharset(contentType) ?? (isHtml ? metaCharset(bytes) : undefined);
  // TextDecoder strips a BOM by default (ignoreBOM false).
  if (declared) return new TextDecoder(declared).decode(bytes);
  const text = new TextDecoder("utf-8").decode(bytes);
  if (!text.includes("�")) return text;
  // Undeclared legacy Korean pages: use EUC-KR only when it decodes cleanly.
  try { return new TextDecoder("euc-kr", { fatal: true }).decode(bytes); } catch { return text; }
}
