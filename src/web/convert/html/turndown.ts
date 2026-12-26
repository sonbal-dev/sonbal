// The page to Markdown text.
import { TurndownService, gfm } from "../../deps.js";
import { TEX, flattenBold } from "./clean.js";
import type { El, Td } from "./dom.js";

/** A link longer than this is a whole passage, not a card: it stays as it is. */
const CARD_LINK_MAX = 2_000;

export function newTurndown(): Td {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  td.use(gfm);
  td.remove(["script", "style", "noscript", "template"]);
  td.addRule("formula", {
    filter: (n: { nodeName: string; getAttribute?(a: string): string | null }) => n.nodeName === "SPAN" && !!n.getAttribute?.(TEX),
    replacement: (_c: string, n: { textContent: string | null; getAttribute(a: string): string | null }) => {
      const mark = n.getAttribute(TEX) === "block" ? "$$" : "$";
      return `${mark}${(n.textContent ?? "").trim()}${/\\(?:vert|Vert)\s*$/.test(n.textContent ?? "") ? " " : ""}${mark}`;
    },
  });
  // A cell with blocks in it (a paragraph) broke the row over several lines: a GFM row is one line.
  td.addRule("oneLineCell", {
    filter: ["th", "td"],
    replacement: (content: string, n: { previousSibling: unknown }) => `${n.previousSibling ? " " : "| "}${content.trim().replace(/\s*\n\s*/g, " ").replace(/^(\d+)\\\. /, "$1. ").replace(/^\\-$/, "-")} |`,
  });
  // "-13.66%" came out as "\-13.66%": a minus sign before a figure starts no list.
  const escape = td.escape.bind(td);
  td.escape = (s: string): string => escape(s).replace(/^\\-(?=[\d.,$€£¥₩])/, "-");
  // A link around a card (a picture, a name, a price, each a block of its own) came out as a link broken over a dozen
  // lines, which is no Markdown link at all: its text is put on one line.
  td.addRule("cardLink", {
    filter: (n: { nodeName: string; getAttribute(a: string): string | null }) => n.nodeName === "A" && !!n.getAttribute("href"),
    replacement: (content: string, n: { getAttribute(a: string): string | null }) => {
      const href = (n.getAttribute("href") ?? "").replace(/([()])/g, "\\$1");
      const t = n.getAttribute("title")?.replace(/\s*\n\s*/g, " ").replace(/"/g, '\\"');
      const plainLink = (c: string): string => `[${c}](${href}${t ? ` "${t}"` : ""})`;
      if (!content.includes("\n") || content.length > CARD_LINK_MAX || /^\s*(?:```|\|)/m.test(content)) return plainLink(content);
      const lines = content.split("\n").map((l) => l.replace(/^\s*(?:#{1,6}|-|\*|>)\s+/, "").trim()).filter((l) => l !== "" && l !== "* * *");
      const heading = /^\s*(#{1,6})\s+\S/m.exec(content)?.[1];
      const one = plainLink(lines.join(" "));
      return heading !== undefined ? `\n\n${heading} ${one}\n\n` : /^\s*\n|\n\s*$/.test(content) ? `\n\n${one}\n\n` : one;
    },
  });
  return td;
}

/** What a picture font draws (letters of the private-use area) and the invisible pictures that only take up room. */
const ICON_LETTERS = /[\uE000-\uF8FF]+/g, EMPTY_PICTURE = /!\[[^\]\n]*\]\([^)\s]*\/(?:1x1|cleardot|spacer|blank|transparent)(?:[-_.][\w.-]*)?\.(?:gif|png|svg)[^)\s]*\)/gi;
const withoutIcons = (md: string): string => (/[\uE000-\uF8FF]|\/(?:1x1|cleardot|spacer|blank|transparent)/i.test(md)
  ? md.replace(ICON_LETTERS, "").replace(EMPTY_PICTURE, "").replace(/^[ \t]*[-*][ \t]*\n(?![ \t]+\S)/gm, "") : md);

export function toMarkdown(td: Td, root: El): string {
  flattenBold(root);
  return withoutIcons(td.turndown(root.innerHTML)).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    // Lines between parts that were empty (ESA: four in a row) part nothing.
    .replace(/\n\* \* \*(?:\n\n\* \* \*)+(?=\n)/g, "\n* * *").trim().replace(/^(?:\* \* \*\n+)+|(?:\n+\* \* \*)+$/g, "");
}

const LONG_LINE_CHARS = 1000, LINE_MARKS = 5, LINE_MARK = / ?(?=[□○◇■●▶※][ ]?[^\s□○◇■●▶※)])/g;

/** A Korean public notice pasted as one line: it starts its paragraphs with □ and ○, and is broken there. Tables stay. */
export function breakAtMarks(md: string): string {
  if (!/[□○◇■●▶※]/.test(md)) return md;
  return md.split("\n").map((l) => (l.length >= LONG_LINE_CHARS && !l.startsWith("|") && !/^\s*(?:-|\d+\.)\s/.test(l) && (l.match(LINE_MARK)?.length ?? 0) >= LINE_MARKS ? l.replace(LINE_MARK, (_m, at: number) => (at === 0 ? "" : "\n\n")) : l)).join("\n");
}
