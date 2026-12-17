// Run inside a page by both browser renderers (chrome.scripting.executeScript in the extension, page.evaluate in the
// dedicated window). Chrome and playwright serialize the function's source, so it uses nothing from outside its body.

/**
 * Scrolls a page taller than its window down one window at a time, `stepMs` apart, at most `steps` times or until the
 * bottom, then back to where it was. Sections a page loads only when they come into view (lazy images, a shop's lower
 * rows, "more stories") are then requested; the wait after it reads them. Resolves to the number of steps scrolled.
 */
export function scrollThrough(o: { steps: number; stepMs: number }): Promise<number> {
  return new Promise((resolve) => {
    const el = document.scrollingElement || document.documentElement;
    if (!el) { resolve(0); return; }
    const x = window.scrollX;
    const y = window.scrollY;
    let n = 0;
    const step = (): void => {
      const h = window.innerHeight || 800;
      if (window.scrollY + h >= el.scrollHeight - 2 || n >= o.steps) {
        if (n > 0) window.scrollTo({ left: x, top: y, behavior: "instant" });
        resolve(n);
        return;
      }
      window.scrollBy({ top: h, behavior: "instant" });
      n++;
      setTimeout(step, o.stepMs);
    };
    step();
  });
}
