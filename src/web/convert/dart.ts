// A DART filing's viewer page (dart.fss.or.kr/dsaf001/main.do): its text is in a frame that shows one part at a time, and
// the list of parts is built by a script. The script's data is in the page the server sends, so the parts are listed
// from there, each with the address of its own document. Without this a read answered the cover and names without links.

export function isDartFiling(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  return u.hostname === "dart.fss.or.kr" && u.pathname === "/dsaf001/main.do" && u.searchParams.has("rcpNo");
}

const words = (s: string): string => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const linkText = (s: string): string => s.replace(/[[\]]/g, "\\$&");

/**
 * The address of the text of a filing that is one document without a list of parts (those filed through the exchange:
 * earnings, dividends, contracts). Its page loads it with a script; a browser took 10 to 35 s to show what this address
 * answers in 0.1 s.
 */
export function dartDocument(html: string): string | undefined {
  const m = /\bviewDoc\(\s*"(\d+)"\s*,\s*"(\d+)"\s*,\s*"(\d*)"\s*,\s*"(\d*)"\s*,\s*"(\d*)"\s*,\s*"([\w.]*)"/.exec(html);
  if (m === null) return undefined;
  const q = ["rcpNo", "dcmNo", "eleId", "offset", "length", "dtd"].map((k, i) => `${k}=${m[i + 1]!}`).join("&");
  return `https://dart.fss.or.kr/report/viewer.do?${q}`;
}

/** The filing's parts and its other documents as Markdown; undefined when the page holds no list of parts. */
export function dartFiling(html: string, url: string): { markdown: string; title: string; parts: number } | undefined {
  const parts: { depth: number; text: string; at: Record<string, string> }[] = [];
  // node1['text'] = "..."; node1['rcpNo'] = "..."; ... : the digit is the depth in the list.
  for (const m of html.matchAll(/\bnode(\d)\['(\w+)'\]\s*=\s*"((?:[^"\\\n]|\\.)*)"/g)) {
    const [, depth, key, value] = m as unknown as [string, string, string, string];
    if (key === "text") parts.push({ depth: Number(depth), text: words(value.replace(/\\(.)/g, "$1")), at: {} });
    else { const p = parts.at(-1); if (p !== undefined) p.at[key] ??= value; }
  }
  const keys = ["rcpNo", "dcmNo", "eleId", "offset", "length", "dtd"];
  if (parts.length === 0 || !parts.every((p) => keys.every((k) => p.at[k] !== undefined))) return undefined;
  const title = words(/<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "") || "DART filing";
  const list = parts.map((p) => {
    const q = keys.map((k) => `${k}=${encodeURIComponent(p.at[k]!)}`).join("&");
    return `${"  ".repeat(Math.max(0, p.depth - 1))}- [${linkText(p.text)}](https://dart.fss.or.kr/report/viewer.do?${q}) (${Number(p.at.length).toLocaleString("en-US")} bytes)`;
  });
  const own = new URL(url).searchParams.get("rcpNo"), others = new Map<string, string>();
  for (const m of html.matchAll(/<option\s+value="(rcpNo=\d+(?:&(?:amp;)?dcmNo=\d+)?)"[^>]*>([^<]*)/g)) {
    const q = m[1]!.replace("&amp;", "&"), name = words(m[2]!);
    if (name !== "" && q !== `rcpNo=${own}` && !others.has(q)) others.set(q, name);
  }
  const first = parts[0]!.at;
  return {
    title, parts: parts.length,
    markdown: [
      `# ${title}`, "Each part is a document of its own: read its link.", list.join("\n"),
      `[Download page (PDF, original)](https://dart.fss.or.kr/pdf/download/main.do?rcp_no=${first.rcpNo}&dcm_no=${first.dcmNo})`,
      ...(others.size > 0 ? ["## Other documents of this filing", [...others].map(([q, name]) => `- [${linkText(name)}](https://dart.fss.or.kr/dsaf001/main.do?${q})`).join("\n")] : []),
    ].join("\n\n"),
  };
}
