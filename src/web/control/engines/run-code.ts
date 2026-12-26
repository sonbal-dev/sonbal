// The browser_run code as the body of its async function. The function's parameters (page, context, browser, args,
// state, sonbal, files) are the code's names to use; the code runs inside its own block, so it may also declare one of
// those names itself (`const state = ...`) without "Identifier has already been declared".

export const RUN_PARAMS = ["page", "context", "browser", "args", "state", "sonbal", "files"] as const;

/** The lines before the code's first in a stack: the two of an async function's head, and the body's own brace. */
export const CODE_LINES_BEFORE = 3;

/** The function body for the user's code. */
export function runBody(code: string): string {
  return `{\n${code}\n}`;
}

/** Names that only the page has, and names that only the code beside it has (a word in a string counts: when unsure, it is not page code). */
const PAGE_NAMES = /\b(?:document|window|localStorage|sessionStorage|getComputedStyle)\b/;
const RUN_NAMES = new RegExp(`\\b(?:${RUN_PARAMS.join("|")}|require|process|import|Buffer|globalThis)\\b`);
/**
 * Code written for the page itself (`return document.title`), which would fail beside it with "document is not defined":
 * 17 times on 14 sites in two weeks of use. It runs in the page as it is meant.
 */
export const isPageCode = (code: string): boolean => PAGE_NAMES.test(code) && !RUN_NAMES.test(code);
/** The same code as one expression for page.evaluate. */
export const inPage = (code: string): string => `(async () => {\n${code}\n})()`;
