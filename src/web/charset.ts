// Text decoding: charset from Content-Type, then (HTML only) a meta tag in the first 8 KB, else utf-8; what is called
// utf-8 and is Korean of the old encoding is read as that.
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

/** Of the two-byte characters of Korean in EUC-KR, this share at least lies in its own range; the rest are CP949's rare syllables, which stray bytes of other encodings ("it\x92s") turn into. */
const KOREAN_SHARE = 0.75;

/** The text of bytes that are EUC-KR (CP949) and nothing else; undefined for any others. */
function oldKorean(bytes: Uint8Array): string | undefined {
  let pairs = 0, own = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! < 0x80) continue;
    pairs++;
    if (bytes[i]! >= 0xa1 && (bytes[++i] ?? 0) >= 0xa1) own++;
  }
  if (pairs === 0 || own < KOREAN_SHARE * pairs) return undefined;
  try { return new TextDecoder("euc-kr", { fatal: true }).decode(bytes); } catch { return undefined; }
}

/** Of the two-byte characters of Japanese text, this share at least is kana. */
const KANA_SHARE = 0.1;
/** The text of bytes that are Shift_JIS and nothing else (Japan's offices give their CSV files so, and do not say it). */
function oldJapanese(bytes: Uint8Array): string | undefined {
  let pairs = 0, kana = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b < 0x80 || (b >= 0xa1 && b <= 0xdf)) continue;   // ASCII, half-width kana
    const next = bytes[++i] ?? 0;
    pairs++;
    if ((b === 0x82 && next >= 0x9f && next <= 0xf1) || (b === 0x83 && next >= 0x40 && next <= 0x96)) kana++;
  }
  if (pairs === 0 || kana < KANA_SHARE * pairs) return undefined;
  try { return new TextDecoder("shift_jis", { fatal: true }).decode(bytes); } catch { return undefined; }
}

export function decodeText(bytes: Uint8Array, contentType: string, isHtml: boolean): string {
  let bom: string | undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bom = "utf-8";
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) bom = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) bom = "utf-16be";
  const declared = bom ?? headerCharset(contentType) ?? (isHtml ? metaCharset(bytes) : undefined);
  // TextDecoder strips a BOM by default (ignoreBOM false).
  if (declared !== undefined && declared !== "utf-8") return new TextDecoder(declared).decode(bytes);
  const text = new TextDecoder("utf-8").decode(bytes);
  // Said to be utf-8, or nothing said: data.go.kr calls every file utf-8, and most of its CSV files are not.
  return bom === undefined && text.includes("\uFFFD") ? oldKorean(bytes) ?? oldJapanese(bytes) ?? text : text;
}
