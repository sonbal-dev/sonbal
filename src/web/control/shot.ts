// Screenshots of a control tab (B2 Task 8, design 5 7): Sonbal's own capture, sent through ControlSession.command so the
// page-route rules and the guards apply (a tab on a blocked local file refuses with local_file_blocked). The answer is
// kept small enough for an image block: the long side at most SHOT_MAX_SIDE px, a PNG at most SHOT_PNG_MAX bytes.
import { createHash } from "node:crypto";
import { SonbalError } from "../../core/types.js";
import { fitImageInWorker } from "../convert/index.js";
import { maskTab, unmasked } from "./shot-mask.js";
import type { ToolSession } from "./tool-session.js";
import { CommandTimeoutError, untilAborted } from "./types.js";

export const SHOT_MAX_SIDE = 2000;
export const SHOT_PNG_MAX = 5 * 1024 * 1024;
export const SHOT_JPEG_QUALITY = 60;
export const SHOT_TIMEOUT_MS = 15_000;
/** A page that went to another one while its picture was taken is taken again this often. */
const SHOT_AGAIN = 3;
/** A larger area (device px) is scaled by the browser itself: holding it whole would take too much memory. */
const SHOT_WHOLE_MAX_PX = 24_000_000;
const SHRINK_MS = 5_000;

export interface ShotOptions {
  fullPage?: boolean;
  /** A region in CSS px of the page (not of the window). */
  clip?: { x: number; y: number; width: number; height: number };
  format?: "png" | "jpeg";
  /** Shrinks the image (CSS px × scale × dpr); it is shrunk further when the long side would pass SHOT_MAX_SIDE. */
  scale?: number;
}

export interface ShotResult {
  mime: string;
  base64: string;
  /** The image's size in px. */
  width: number;
  height: number;
  /** The scale the capture was made with (1: none). */
  scale: number;
  /** The tab's device pixel ratio. */
  dpr: number;
  notes: string[];
  bytes: number;
  sha256: string;
}

/** The last picture of each tab: its corner on the page (CSS px) and how many image px one CSS px is. */
export interface ShotPlace { x: number; y: number; perPx: number }
const places = new WeakMap<object, Map<number, ShotPlace>>();
export function shotsOf(ts: object): Map<number, ShotPlace> {
  let m = places.get(ts);
  if (m === undefined) places.set(ts, m = new Map());
  return m;
}

interface Box { x: number; y: number; width: number; height: number }

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null ? v as Record<string, unknown> : undefined);

/** The viewport and the whole page in CSS px, from Page.getLayoutMetrics (the css* fields, else the older ones). */
function sizesOf(m: unknown): { viewport: Box; page: { width: number; height: number } } {
  const r = obj(m) ?? {};
  const vv = obj(r.cssVisualViewport) ?? obj(r.visualViewport) ?? {};
  const lv = obj(r.cssLayoutViewport) ?? obj(r.layoutViewport) ?? {};
  const cs = obj(r.cssContentSize) ?? obj(r.contentSize) ?? {};
  const width = num(vv.clientWidth) ?? num(lv.clientWidth);
  const height = num(vv.clientHeight) ?? num(lv.clientHeight);
  if (width === undefined || height === undefined) throw new SonbalError("engine_failed", "the browser gave no page size for the screenshot");
  return {
    viewport: { x: num(vv.pageX) ?? 0, y: num(vv.pageY) ?? 0, width, height },
    page: { width: num(cs.width) ?? width, height: num(cs.height) ?? height },
  };
}

/**
 * The tab's device pixel ratio: from the layout metrics when they give both the device and the CSS viewport size, else
 * from the page (`window.devicePixelRatio`); undefined when neither tells (the caller assumes 1 and says so).
 */
async function dprOf(ts: ToolSession, tab: number, metrics: unknown, signal: AbortSignal | undefined): Promise<number | undefined> {
  const m = obj(metrics) ?? {};
  const dev = num((obj(m.visualViewport) ?? {}).clientWidth);
  const css = num((obj(m.cssVisualViewport) ?? {}).clientWidth);
  if (dev !== undefined && css !== undefined && dev > 0 && css > 0) return dev / css;
  return pageDpr(ts, tab, signal);
}

/** `window.devicePixelRatio` of the tab's page; undefined when it cannot be read. */
async function pageDpr(ts: ToolSession, tab: number, signal: AbortSignal | undefined): Promise<number | undefined> {
  try {
    const r = obj(await untilAborted(ts.session.command(tab, "Runtime.evaluate", { expression: "window.devicePixelRatio", returnByValue: true }, { timeoutMs: SHOT_TIMEOUT_MS }), signal));
    const v = num(obj(r?.result)?.value);
    return v !== undefined && v > 0 ? v : undefined;
  } catch (e) {
    // A refusal by a guard, or the call's end, is the answer; anything else only means the ratio is unknown.
    if (e instanceof SonbalError && e.cause === "local_file_blocked") throw e;
    if (signal?.aborted === true) throw e;
    return undefined;
  }
}

/** The pixel size of a PNG or JPEG from its header (undefined when it is neither). */
export function imageSize(b: Buffer): { width: number; height: number } | undefined {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("ascii", 12, 16) === "IHDR") return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;

/**
 * Chrome drops a capture, with no answer, when the tab goes to another page just then (Chrome 159, a site whose first page
 * goes on at once: four of ten). A second one is asked for after this long, and the first answer counts.
 */
const CAPTURE_AGAIN_MS = 2_000;
async function captured(ts: ToolSession, tab: number, params: Record<string, unknown>): Promise<unknown> {
  const ask = (timeoutMs: number): Promise<unknown> => ts.session.command(tab, "Page.captureScreenshot", params, { timeoutMs });
  const first = ask(SHOT_TIMEOUT_MS);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), CAPTURE_AGAIN_MS); });
  try {
    if (await Promise.race([first, late]) !== "late") return await first;
  } finally { clearTimeout(timer); }
  try {
    return await Promise.any([first, ask(SHOT_TIMEOUT_MS - CAPTURE_AGAIN_MS)]);
  } catch { return first; }   // both failed: the first one's reason
}

/** One picture, bounded: past SHOT_TIMEOUT_MS (or the call's end) only this capture fails (P20). */
async function capture(ts: ToolSession, tab: number, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<Buffer> {
  try {
    const r = obj(await untilAborted(captured(ts, tab, params), signal));
    if (typeof r?.data !== "string" || r.data === "") throw new SonbalError("engine_failed", "the browser returned no image data");
    return Buffer.from(r.data, "base64");
  } catch (e) {
    if (e instanceof CommandTimeoutError) {
      throw new SonbalError("unreachable", `the capture did not finish within ${SHOT_TIMEOUT_MS / 1000} s`, {
        next_steps: ["Capture a smaller part with clip, or try again: the tab may be busy or covered."],
      });
    }
    throw e;
  }
}

/** Page.getLayoutMetrics, bounded by SHOT_TIMEOUT_MS (P20): a tab that gives no answer fails unreachable, saying so. */
async function metricsOf(ts: ToolSession, tab: number): Promise<unknown> {
  try {
    return await ts.session.command(tab, "Page.getLayoutMetrics", {}, { timeoutMs: SHOT_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof CommandTimeoutError) {
      throw new SonbalError("unreachable", `the tab did not give its page size within ${SHOT_TIMEOUT_MS / 1000} s`, {
        next_steps: ["Check the tab (browser_tabs status), then try again: the tab may be busy."],
      });
    }
    throw e;
  }
}

/**
 * Takes a screenshot of `tab` (see the file head, and the notes it returns for what was changed to fit). `signal` (the
 * running call's) ends every command of it, the layout metrics first (m1); each is bound by SHOT_TIMEOUT_MS as well, so
 * a tab that does not answer one is not marked unresponsive (P20).
 */
export async function captureTab(ts: ToolSession, tab: number, o: ShotOptions, bound: { signal?: AbortSignal; again?: number } = {}): Promise<ShotResult> {
  const notes: string[] = [];
  const { signal } = bound;
  const metrics = await untilAborted(metricsOf(ts, tab), signal);
  const { viewport, page } = sizesOf(metrics);
  const known = await dprOf(ts, tab, metrics, signal);
  let dpr = known ?? 1;
  if (known === undefined) notes.push("the device pixel ratio could not be read and 1 is assumed; on a high-density screen the image is larger than the css_px note says");

  let region: Box | undefined;
  let beyond = false;
  if (o.clip !== undefined) {
    region = { ...o.clip };
    beyond = true;
  } else if (o.fullPage === true) {
    if (Math.max(page.width, page.height) > SHOT_MAX_SIDE) {
      notes.push(`the page is ${Math.round(page.width)}×${Math.round(page.height)} px; only the visible part was captured; capture it in parts with clip`);
    } else {
      region = { x: 0, y: 0, width: page.width, height: page.height };
      beyond = true;
    }
  }
  const area = region ?? viewport;
  const asked = o.scale ?? 1;
  /** The scale that keeps the long side within SHOT_MAX_SIDE at `ratio`. */
  const fit = (ratio: number): number => {
    const side = Math.max(area.width, area.height) * ratio * asked;
    return side > SHOT_MAX_SIDE ? Math.floor((asked * SHOT_MAX_SIDE / side) * 1000) / 1000 : asked;
  };
  let scale = fit(dpr);
  const paramsFor = (s: number): Record<string, unknown> => {
    const p: Record<string, unknown> = { format: o.format ?? "png" };
    if (p.format === "jpeg") p.quality = SHOT_JPEG_QUALITY;
    if (region !== undefined || s !== 1) p.clip = { ...area, scale: s };
    if (beyond) p.captureBeyondViewport = true;
    return p;
  };
  /**
   * The picture at `s`. Below 1 it is taken whole and shrunk here: the browser's own scaled capture leaves out lines
   * thinner than a pixel (a field's border). What cannot be shrunk here in time is scaled by the browser.
   */
  const shoot = async (s: number): Promise<Buffer> => {
    const p = paramsFor(s);
    if (s < 1 && area.width * area.height * dpr * dpr <= SHOT_WHOLE_MAX_PX) {
      // The clip keeps the window's scroll bar out, as in a scaled capture.
      const { quality, ...whole } = { ...paramsFor(1), clip: { ...area, scale: 1 }, format: "png" } as Record<string, unknown>;
      const b = await capture(ts, tab, whole, signal);
      try {
        return Buffer.from((await fitImageInWorker(b, "image/png", { documentMs: SHRINK_MS, queueMs: SHRINK_MS }, { by: s, ...(p.format === "jpeg" ? { jpeg: quality as number ?? SHOT_JPEG_QUALITY } : {}) })).bytes);
      } catch { /* the browser scales it below */ }
    }
    return capture(ts, tab, p, signal);
  };
  let params = paramsFor(scale);
  let format: "png" | "jpeg" = params.format as "png" | "jpeg";
  let img: Buffer;
  // What the user's context filter takes out is painted over while the picture is taken.
  const mask = ts.session.filterCover?.screenshots === false ? undefined : await maskTab(ts, tab, area, signal);
  if (mask !== undefined) notes.push(...mask.notes);
  let held = true;
  try {
    img = await shoot(scale);
    // An emulated device scale factor (Emulation.setDeviceMetricsOverride) is not in the layout metrics: Chrome 158 keeps the
    // screen's ratio there while the image is drawn at the emulated one (Task 28 e2e). An image whose size does not match
    // the ratio (more than a scrollbar's worth) has the page asked for its own ratio, which follows the emulation.
    const drawn = imageSize(img);
    const off = (want: number, got: number | undefined): boolean => got !== undefined && want > 0 && Math.abs(got - want) > 0.03 * want;
    if (drawn !== undefined && (off(area.width * dpr * scale, drawn.width) || off(area.height * dpr * scale, drawn.height))) {
      const own = await pageDpr(ts, tab, signal);
      if (own !== undefined && off(dpr, own)) {
        dpr = own;
        const refit = fit(dpr);
        if (refit < scale) {
          scale = refit;
          params = paramsFor(scale);
          img = await shoot(scale);
        }
      }
    }
    if (scale !== asked) notes.push(`scaled to ${scale}`);
    if (format === "png" && img.length > SHOT_PNG_MAX) {
      notes.push(`the PNG was ${mb(img.length)}, over ${mb(SHOT_PNG_MAX)}; captured again as JPEG (quality ${SHOT_JPEG_QUALITY})`);
      format = "jpeg";
      img = await capture(ts, tab, { ...params, format, quality: SHOT_JPEG_QUALITY }, signal);
    }
    if (img.length > SHOT_PNG_MAX) {
      notes.push(`the ${format.toUpperCase()} is ${mb(img.length)}, over ${mb(SHOT_PNG_MAX)}; capture a smaller part with clip or a smaller scale`);
    }
    held = mask === undefined || await mask.held();
  } finally { await mask?.restore(); }
  // The page went to another one after it was painted over: this picture may show what the filter takes out.
  if (!held) {
    const again = (bound.again ?? 0) + 1;
    if (again <= SHOT_AGAIN) return captureTab(ts, tab, o, { ...bound, again });
    notes.push(unmasked(ts, "it kept going to another page"));
  }
  // Where the picture is on the page, for a click given in its px (browser_input mouse in: "image").
  shotsOf(ts).set(tab, { x: area.x, y: area.y, perPx: dpr * scale });
  const size = imageSize(img) ?? { width: Math.round(area.width * dpr * scale), height: Math.round(area.height * dpr * scale) };
  return {
    mime: `image/${format}`, base64: img.toString("base64"), ...size, scale, dpr, notes,
    bytes: img.length, sha256: createHash("sha256").update(img).digest("hex"),
  };
}
