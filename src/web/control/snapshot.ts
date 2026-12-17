// The page of a control tab as the converter reads it (B2 Task 18, design 5 7): Backend.snapshot is a raw call (the
// extension's executeScript bypasses the debugger and the gate), so everything the gate would judge is checked here
// first (P16): ownership, the session's guards (a pause, a warning page, a blocked file), and the tab's current address
// against the local-file rule (J15). Frames on a blocked file: address are dropped from the answer as well.
import { SonbalError } from "../../core/types.js";
import type { Snapshot } from "../page-snapshot.js";
import type { RenderResult } from "../render-types.js";
import type { ToolSession } from "./tool-session.js";
import { CommandTimeoutError, untilAborted } from "./types.js";

/** The bound of one snapshot (the extension's request limit, the pipe's per-command limit). */
export const SNAPSHOT_TIMEOUT_MS = 15_000;

export interface TabSnapshot { main: Snapshot; frames: Snapshot[]; notes: string[] }

/** The tab's snapshot after the guards (see the file head); a frame on a blocked file is left out, with a note. */
export async function snapshotTab(ts: ToolSession, tab: number, o: { signal?: AbortSignal } = {}): Promise<TabSnapshot> {
  const s = ts.session;
  // Ownership first (tab_not_owned), then what a command to the tab would be refused for.
  if (!s.owns(tab)) await s.runStaged(tab, "Runtime.evaluate", async () => undefined);
  const guard = s.guardError(tab);
  if (guard) throw guard;
  const url = s.owned().find((t) => t.tabId === tab)?.url;
  const blocked = url !== undefined ? s.fileBlockedFailure(tab, url) : undefined;
  if (blocked) throw blocked;
  let got: { main: Snapshot; frames: Snapshot[] };
  try {
    got = await untilAborted(s.runStaged(tab, "Runtime.evaluate", () => s.backend.snapshot(tab, { allowFile: s.fileUrlsAllowed, timeoutMs: SNAPSHOT_TIMEOUT_MS, ...(ts.quiet.isQuiet(tab) ? { quiet: true } : {}) })), o.signal);
  } catch (e) {
    if (e instanceof CommandTimeoutError) {
      throw new SonbalError("unreachable", `the tab did not give its page within ${SNAPSHOT_TIMEOUT_MS / 1000} s`, { next_steps: ["Try again: the tab may be busy or showing a dialog (browser_tabs status)."] });
    }
    throw e;
  }
  const notes: string[] = [];
  if (s.fileBlockedFailure(tab, got.main.url)) throw s.fileBlockedFailure(tab, got.main.url)!;
  const frames = got.frames.filter((f) => s.fileBlockedFailure(tab, f.url) === undefined);
  if (frames.length < got.frames.length) notes.push(`left out: ${got.frames.length - frames.length} frame${got.frames.length - frames.length === 1 ? "" : "s"} on local files that are not read`);
  return { main: got.main, frames, notes };
}

/** A tab's snapshot as the renderers' answer, for the converter (`readRendered`). */
export function snapshotResult(t: TabSnapshot, tabTitle?: string): RenderResult {
  const m = t.main;
  const title = m.title !== "" ? m.title : tabTitle;
  return {
    kind: "html", html: m.html, final_url: m.url, status: m.status, challenge: "none",
    ...(title !== undefined && title !== "" ? { title } : {}),
    ...(t.frames.length > 0 ? { frames: t.frames.map((f) => ({ url: f.url, html: f.html })) } : {}),
    ...(t.notes.length > 0 ? { notes: t.notes } : {}),
  };
}
