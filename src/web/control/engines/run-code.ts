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
