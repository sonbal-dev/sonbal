// Many notices of offices are a title, a date and a file: their text stands in the attachment. A reader that is not told
// so summarises the title. The note names the file to read.

/** Kinds of file read_url turns into text, those that keep tables and order best first. */
const KINDS = ["hwpx", "docx", "odt", "pdf", "pptx", "xlsx", "hwp"];
const KIND = new RegExp(`\\.(${KINDS.join("|")})(?=$|[?#&\\s)\\]"'(])`, "i");
/** More files than this are a shelf to choose from, not one notice's attachments. */
const FILES_MAX = 10;
/** A paragraph this long is text; the page has its own when its paragraphs come to OWN_TEXT_MIN together. */
const PARAGRAPH_MIN = 40, OWN_TEXT_MIN = 300;
const LINK = /(!?)\[((?:\\.|[^\]\\])*)\]\(<?([^)\s>]*)>?(?:\s+"(?:\\.|[^"\\])*")?\)/g;

const decoded = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/** What to say of a page that is little more than its attachments; undefined for any other page. */
export function attachedText(markdown: string): string | undefined {
  if (!/첨부|붙임|별첨|attach/i.test(markdown)) return undefined;
  const files = new Map<string, string>();
  for (const m of markdown.matchAll(LINK)) {
    const [, picture, name, url] = m as unknown as [string, string, string, string];
    if (picture !== "" || !/^https?:/.test(url) || !URL.canParse(url)) continue;
    const path = new URL(url).pathname, kind = KIND.exec(path)?.[1] ?? KIND.exec(name.trim())?.[1] ?? KIND.exec(decoded(url))?.[1];
    // A viewer's address that names the file in a parameter is not the file.
    if (kind !== undefined && !/viewer/i.test(path)) files.set(url, kind.toLowerCase());
  }
  if (files.size === 0 || files.size > FILES_MAX) return undefined;
  const own = markdown.replace(LINK, " ").split("\n").map((l) => l.trim()).filter((l) => l.length >= PARAGRAPH_MIN && !l.startsWith("#")).reduce((n, l) => n + l.length, 0);
  if (own >= OWN_TEXT_MIN) return undefined;
  const best = [...files].sort((a, b) => KINDS.indexOf(a[1]) - KINDS.indexOf(b[1]))[0]!;
  return `this page has little text of its own: what it is about stands in the ${files.size === 1 ? "file" : `${files.size} files`} attached to it. Read it before answering: read_url({url: "${best[0]}"})`;
}
