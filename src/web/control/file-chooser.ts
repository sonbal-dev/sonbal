// A button that opens the operating system's file window: a click on one put that window on the user's screen, where no
// command can reach it, and the answer said nothing. While a click runs, the browser is asked to report the file window
// instead of opening it; `upload <button> <file>` then gives the files to the field behind the button. It is asked for a
// click only: between calls the tab is the user's, whose own clicks must open the window as ever.
import type { ToolSession } from "./tool-session.js";

export interface Chooser { backendNodeId: number; multiple: boolean }
export interface ChooserWatch {
  /** The file window the page asked for meanwhile; waited for at most `ms` when none came yet. */
  asked(ms?: number): Promise<Chooser | undefined>;
  stop(): Promise<void>;
}

const COMMAND_MS = 2_000;

export async function watchChooser(ts: ToolSession, tab: number): Promise<ChooserWatch> {
  const s = ts.session;
  let got: Chooser | undefined;
  let wake: (() => void) | undefined;
  const unlisten = s.listen(tab, ["Page.fileChooserOpened"], (_m, p, child) => {
    if (child !== undefined || typeof p.backendNodeId !== "number") return;
    got = { backendNodeId: p.backendNodeId, multiple: p.mode === "selectMultiple" };
    wake?.();
  });
  const set = (enabled: boolean): Promise<unknown> => s.command(tab, "Page.setInterceptFileChooserDialog", { enabled }, { timeoutMs: COMMAND_MS }).catch(() => undefined);
  await set(true);
  return {
    async asked(ms = 0) {
      if (got === undefined && ms > 0) await new Promise<void>((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
      return got;
    },
    async stop() { unlisten(); if (s.live && s.owns(tab)) await set(false); },
  };
}
