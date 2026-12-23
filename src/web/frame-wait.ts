// A page's large frames (a tool, a chart, a viewer) load after the page around them, so the page's own text settles
// first. Both browser renderers ask every frame with `frameProbe` and wait a little while one has nothing in it.

/** How long a large empty frame is waited for at most, and how often it is asked. */
export const FRAME_WAIT_MS = 5_000, FRAME_POLL_MS = 500;
/** Large: bigger than any advertisement's box. */
export const FRAME_MIN = { width: 480, height: 380 } as const;

export interface FrameState { top: boolean; /** Large frames in this document that have a web address. */ large: number; width: number; height: number; /** It shows text, or a picture, video or drawing. */ said: boolean }

/** Run inside each frame (its source is serialized: nothing from outside its body). */
export function frameProbe(min: { width: number; height: number }): FrameState {
  const big = (e: Element): boolean => { const r = e.getBoundingClientRect(); return r.width >= min.width && r.height >= min.height; };
  const large = Array.from(document.querySelectorAll("iframe")).filter((f) => /^https?:/.test(f.src) && big(f)).length;
  const text = ((document.body && document.body.innerText) || "").trim().length;
  const drawn = Array.from(document.querySelectorAll("img, video, canvas, svg, embed, object")).some((e) => { const r = e.getBoundingClientRect(); return r.width >= 100 && r.height >= 100; });
  return { top: window === window.top, large, width: window.innerWidth, height: window.innerHeight, said: text >= 20 || drawn || large > 0 };
}

/** Whether a large frame of the page still has nothing in it (or is not there yet). */
export function frameLate(states: ReadonlyArray<FrameState | undefined>): boolean {
  const all = states.filter((s): s is FrameState => s !== undefined && s !== null);
  const wanted = all.find((s) => s.top)?.large ?? 0;
  if (wanted === 0) return false;
  return all.filter((s) => !s.top && s.said && s.width >= FRAME_MIN.width - 20 && s.height >= FRAME_MIN.height - 20).length < wanted;
}

/** Waits for the large frames. True when it waited at all: the frames are then to be read again. */
export async function waitForFrames(ask: () => Promise<ReadonlyArray<FrameState | undefined>>, sleep: (ms: number) => Promise<void>, stop: () => boolean = () => false): Promise<boolean> {
  let waited = false;
  for (let left = FRAME_WAIT_MS; left > 0 && !stop(); left -= FRAME_POLL_MS) {
    if (!frameLate(await ask().catch(() => []))) return waited;
    waited = true;
    await sleep(FRAME_POLL_MS);
  }
  return waited;
}
