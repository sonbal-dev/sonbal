// The extension's clipboard write (B4 Task 4): a hidden offscreen document (reasons: CLIPBOARD) copies the text with a
// `copy` listener, so the text is set without the page or a user gesture, and with Chrome in the background (F3). The
// service worker makes the document once and posts it the text. Reading is the daemon's (the OS), not the extension's:
// `clipboardRead` would be a new permission.

/** The message the service worker posts to the offscreen document, and the document's answer. */
export const CLIPBOARD_WRITE_MESSAGE = "sonbal.clipboard.write";
export interface ClipboardWriteMessage { type: typeof CLIPBOARD_WRITE_MESSAGE; text: string }
export type ClipboardWriteAnswer = { ok: true } | { ok: false; error: string };

const OFFSCREEN_PAGE = "offscreen.html";
let creating: Promise<void> | undefined;

/** The offscreen document exists after this (made once; a concurrent write waits for the same creation). */
async function ensureDocument(): Promise<void> {
  const url = chrome.runtime.getURL(OFFSCREEN_PAGE);
  const have = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
  if (have.length > 0) return;
  creating ??= chrome.offscreen.createDocument({
    url: OFFSCREEN_PAGE,
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: "Puts text on the clipboard for the paste command of browser control.",
  }).finally(() => { creating = undefined; });
  await creating;
}

/** Puts `text` on the clipboard (`""` clears it). */
export async function writeClipboard(text: string): Promise<void> {
  await ensureDocument();
  const answer = await chrome.runtime.sendMessage({ type: CLIPBOARD_WRITE_MESSAGE, text } satisfies ClipboardWriteMessage) as ClipboardWriteAnswer | undefined;
  if (answer?.ok !== true) throw new Error(`the clipboard could not be written${answer && !answer.ok ? ` (${answer.error})` : ""}`);
}
