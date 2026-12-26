// browser_shot (B2 Task 8, design 5 7): a screenshot of one tab of the browser session, as an image block. The capture and
// its size guards are in src/web/control/shot.ts; this file is the tool's arguments and answer.
import { SonbalError } from "../../../core/types.js";
import type { Core } from "../../../core/index.js";
import { captureTab, SHOT_MAX_SIDE, type ShotOptions } from "../../../web/control/shot.js";
import type { ToolSpec } from "../../toolset.js";
import { BROWSER_COMMON_INPUT, noSessionError, runBrowserCall } from "./common.js";
import { openFirst, PAGE_URL_INPUT, urlOverTab } from "./tabs.js";

const bad = (message: string): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`);

/** The tool's own arguments, checked (browser_run's sonbal.screenshot checks its options with it too). */
export function shotOptions(a: Record<string, unknown>): ShotOptions {
  const o: ShotOptions = {};
  if (a.full_page !== undefined) {
    if (typeof a.full_page !== "boolean") throw bad("full_page must be true or false");
    o.fullPage = a.full_page;
  }
  if (a.clip !== undefined) {
    const c = a.clip as Record<string, unknown> | null;
    const n = (k: string): number => {
      const v = c?.[k];
      if (typeof v !== "number" || !Number.isFinite(v)) throw bad("clip must be {x, y, width, height} in CSS px of the page");
      return v;
    };
    if (typeof c !== "object" || c === null || Array.isArray(c)) throw bad("clip must be {x, y, width, height} in CSS px of the page");
    const clip = { x: n("x"), y: n("y"), width: n("width"), height: n("height") };
    if (clip.width <= 0 || clip.height <= 0) throw bad("clip's width and height must be above 0");
    o.clip = clip;
  }
  if (a.format !== undefined) {
    if (a.format !== "png" && a.format !== "jpeg") throw bad(`format must be "png" or "jpeg" (got ${JSON.stringify(a.format)})`);
    o.format = a.format;
  }
  if (a.scale !== undefined) {
    if (typeof a.scale !== "number" || !(a.scale >= 0.1 && a.scale <= 1)) throw bad(`scale must be a number from 0.1 to 1 (got ${JSON.stringify(a.scale)})`);
    o.scale = a.scale;
  }
  return o;
}

export function shotSpec(core: Core): ToolSpec {
  return {
    name: "browser_shot",
    description: "Screenshot a tab of the browser session, as an image. By default the visible part; full_page captures "
      + `the whole page when its long side is at most ${SHOT_MAX_SIDE} px (else the visible part, with a note). `
      + "The long side is kept to " + `${SHOT_MAX_SIDE} px and a PNG over 5 MB is sent as a JPEG; the answer says what was changed. `
      + "To click a point of it: browser_input mouse {x, y, in: \"image\"}; css_px tells how to turn image px into CSS px.",
    readOnly: true,
    input: {
      ...BROWSER_COMMON_INPUT,
      url: PAGE_URL_INPUT,
      full_page: { type: "boolean", description: "Capture the whole page (when it fits)." },
      clip: { type: "object", description: "A region of the page in CSS px: {x, y, width, height}." },
      format: { type: "string", enum: ["png", "jpeg"], description: "Image format; default png." },
      scale: { type: "number", description: "Shrink the image by this factor (0.1 to 1); default 1." },
    },
    handler: (given, t) => {
      const a = urlOverTab(given);
      let opts: ShotOptions = {};
      return runBrowserCall(core, t, a, {
        label: "browser_shot", line: true, needsTab: true, ...openFirst(a),
        // Checked before anything is opened, and without a session no browser is started for a shot of nothing (I1).
        check: () => { opts = shotOptions(a); },
        whenMissing: () => { throw noSessionError("browser_shot"); },
      }, async (x) => {
        const r = await captureTab(x.ts, x.tab!, opts, { signal: x.running.signal });
        const url = x.ts.session.owned().find((o) => o.tabId === x.tab)?.url;
        return {
          data: {
            tab: x.tab, ...(url !== undefined ? { url } : {}), width: r.width, height: r.height, scale: r.scale, dpr: r.dpr,
            css_px: `CSS px = image px ÷ ${r.scale} ÷ ${r.dpr}`,
          },
          images: [{ mime: r.mime, base64: r.base64 }],
          ...(r.notes.length > 0 ? { hints: r.notes } : {}),
          audit: { ...(url !== undefined ? { url } : {}), received: { bytes: r.bytes, sha256: r.sha256 } },
        };
      });
    },
  };
}
