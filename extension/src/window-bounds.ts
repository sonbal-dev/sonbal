// Where a window that Sonbal opens in the user's browser is put.
import type { WindowInfo } from "../../src/web/extension/wire.js";

type Bounds = Pick<WindowInfo, "left" | "top" | "width" | "height">;

/** A session's new window lies this far inside the last focused one, on every side. */
export const NEW_WINDOW_OFFSET_PX = 40;
/** Smaller than this it is not made (the browser would not either): a small window's copy keeps its size and only moves. */
const MIN_INSIDE = { width: 520, height: 400 } as const;
/** A new window's bounds when there is no normal window to take them from. */
export const DEFAULT_WINDOW_BOUNDS = { left: 40, top: 40, width: 1280, height: 800 } as const;

/**
 * The largest shift d (each way) that keeps at least half of a w x h window on its old area: (w - d)(h - d) >= wh / 2.
 */
function halfShift(w: number, h: number): number {
  const s = w + h;
  return Math.max(0, Math.floor((s - Math.sqrt(s * s - 2 * w * h)) / 2));
}

/**
 * A session's new window: inside the last focused window, 40 px from each of its edges. For the moment before it goes to
 * the back it lies on top, and a window it covers whole counts as hidden: a video in it stopped, or left the page for a
 * picture-in-picture window. (The same size moved by 40 px was moved back by the browser over a maximized window, and
 * covered it.) A window too small for that keeps its size and is moved, never so far that more than half of it leaves
 * the old area. Without a usable window (none, or a minimized one whose bounds are off the screen), DEFAULT_WINDOW_BOUNDS.
 */
export function newWindowBounds(lastFocused: WindowInfo | undefined): Bounds {
  const w = lastFocused;
  if (!w || w.state === "minimized" || ![w.left, w.top, w.width, w.height].every((n) => Number.isFinite(n)) || w.width <= 0 || w.height <= 0) {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
  const width = w.width - 2 * NEW_WINDOW_OFFSET_PX, height = w.height - 2 * NEW_WINDOW_OFFSET_PX;
  if (width >= MIN_INSIDE.width && height >= MIN_INSIDE.height) return { left: w.left + NEW_WINDOW_OFFSET_PX, top: w.top + NEW_WINDOW_OFFSET_PX, width, height };
  const d = Math.min(NEW_WINDOW_OFFSET_PX, halfShift(w.width, w.height));
  return { left: w.left + d, top: w.top + d, width: w.width, height: w.height };
}

export function windowInfo(w: chrome.windows.Window): WindowInfo {
  return { windowId: w.id ?? -1, left: w.left ?? 0, top: w.top ?? 0, width: w.width ?? 0, height: w.height ?? 0, state: w.state ?? "normal", focused: w.focused === true };
}

/** The normal window the user was last in. */
export async function lastFocusedWindow(): Promise<WindowInfo | undefined> {
  const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => undefined);
  if (!w || w.left === undefined || w.top === undefined || w.width === undefined || w.height === undefined) return undefined;
  return windowInfo(w);
}
