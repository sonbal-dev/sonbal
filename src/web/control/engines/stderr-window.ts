// The kept window of an engine's stderr (agent-browser, browser_run's child): once it filled, it was cut at its front.

/**
 * The window's text from its first whole line on. A window cut at its front starts mid-line, and that first line may
 * hold half a value (which masking no longer matches), so it is left out; a cut window with no line break in it is one
 * part of a line, and is left out whole.
 */
export function wholeLines(text: string, cut: boolean): string {
  if (!cut) return text;
  const at = text.search(/\n/);
  return at < 0 ? "" : text.slice(at + 1);
}
