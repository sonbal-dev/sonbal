// The offscreen document's script (B4 Task 4): copies the text the service worker posts. A `copy` listener sets the
// clipboard data itself (`setData("text/plain", text)`), so an empty text clears the clipboard (F3).
import { CLIPBOARD_WRITE_MESSAGE, type ClipboardWriteAnswer, type ClipboardWriteMessage } from "./clipboard.js";

function copy(text: string): ClipboardWriteAnswer {
  let fired = false;
  const onCopy = (e: ClipboardEvent): void => {
    fired = true;
    e.clipboardData?.setData("text/plain", text);
    e.preventDefault();
  };
  const field = document.getElementById("t") as HTMLTextAreaElement;
  document.addEventListener("copy", onCopy, { once: true });
  try {
    field.value = "x";
    field.select();
    const ok = document.execCommand("copy");
    return ok && fired ? { ok: true } : { ok: false, error: "copy was refused" };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    document.removeEventListener("copy", onCopy);
    field.value = "";
  }
}

chrome.runtime.onMessage.addListener((msg: ClipboardWriteMessage, sender, reply: (a: ClipboardWriteAnswer) => void) => {
  if (msg?.type !== CLIPBOARD_WRITE_MESSAGE || sender.id !== chrome.runtime.id || typeof msg.text !== "string") return false;
  reply(copy(msg.text));
  return false;
});
