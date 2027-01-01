// One image from the web for an MCP image block (design 5.2): read_image, and read_url's images: attach. The address
// gets the same checks as a page (http(s), the admin page, PC-side addresses for an attached session, every redirect);
// the answer must be PNG, JPEG, WebP, AVIF or GIF by its own bytes, and at most 1.2 MB.
import { fitImageInWorker } from "./convert/index.js";
import { IMAGE_MAX_SIDE, type Fitted } from "./image-fit.js";
import type { Core } from "../core/index.js";
import { SonbalError, type SessionInfo } from "../core/types.js";
import { fetchRaw, type RawResponse } from "./fetch.js";
import { blockFailure, BLOCK_REST_MS, BlockRests, blockSkipDetail, pcNetwork, SELF_NETWORK } from "./block-rest.js";
import { routeOfError, routeOfStatus, stepCode } from "./direct-failure.js";
import { isPcSideAddress } from "./pc-address.js";
import { isBadPcAnswer, pcFetchNode, pcFetchRaw } from "./pc-fetch.js";
import { hopCheck, PC_SIDE_REFUSAL, parseAddress, readUrl, refuseAdminPage, sizeText, statusFailure, type Step } from "./read.js";
import { imageMime, sniff } from "./sniff.js";

/** The largest image handed back (the same as Markdown MCP). */
export const IMAGE_MAX_BYTES = 1_200_000;
/** What is fetched: a larger JPEG or PNG may still fit IMAGE_MAX_BYTES once shrunk to IMAGE_MAX_SIDE (image-fit.ts). */
export const IMAGE_FETCH_MAX_BYTES = 10_000_000;
export const IMAGE_TYPES = "PNG, JPEG, WebP, AVIF or GIF";

export interface WebImage { final_url: string; mime: string; bytes: Uint8Array; steps: Step[] }

/**
 * The image as the user's browser gets it, where the site cuts a program's request off or refuses it (용인시청 resets every
 * connection for its pictures but the browser's; read_url opened the same address). Undefined when the browser has none either.
 */
async function throughBrowser(core: Core, url: string, session: SessionInfo, steps: Step[]): Promise<RawResponse | undefined> {
  if (core.renderers.length === 0) return undefined;
  try {
    const r = await readUrl(core, { url, render: "always", via: "auto", mode: "full", images: "none", max_images: 0, fresh: true, save_original: true }, session);
    steps.push(...r.steps.filter((s) => s.step === "render"));
    return r.original === undefined || imageMime(r.original.bytes) === undefined ? undefined
      : { status: 200, contentType: r.original.mime, bytes: r.original.bytes, finalUrl: r.final_url } as RawResponse;
  } catch (e) {
    if (e instanceof SonbalError && Array.isArray(e.extra.steps)) steps.push(...(e.extra.steps as Step[]).filter((s) => s.step === "render"));
    return undefined;
  }
}

/** Fetches one image; throws a SonbalError (with extra.steps) when it cannot be read or is not an image this takes. */
export async function fetchImage(core: Core, url: string, session: SessionInfo, o: { signal?: AbortSignal; /** Ask the user's browser where the site refuses a program. */ browser?: boolean } = {}): Promise<WebImage> {
  const u = parseAddress(url);
  const attached = session.route === "attached";
  // An attached session's PC fetches PC-side addresses itself, when it takes web.fetch.
  const pcNode = attached && isPcSideAddress(u) ? pcFetchNode(core, session) : undefined;
  const via = pcNode !== undefined ? "pc" : "direct";
  if (attached && isPcSideAddress(u) && pcNode === undefined) throw new SonbalError("bad_request", PC_SIDE_REFUSAL, { steps: [] });
  const steps: Step[] = [];
  refuseAdminPage(core, u.href, steps);
  // A host that blocked the network this fetch leaves from rests: nothing is requested there (as for read_url).
  const rests = BlockRests.of(core);
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  const rest = rests.active(pcNode !== undefined ? pcNetwork(pcNode) : SELF_NETWORK, host);
  if (rest) {
    steps.push({ step: "fetch", via, ok: false, cause: "rate_limited", detail: blockSkipDetail(rest.leftMs) });
    const b = blockFailure(rest, core.config.get().timezone);
    throw new SonbalError("rate_limited", b.message, { retry_in_s: b.retry_in_s, next_steps: b.next_steps, steps });
  }
  let raw: RawResponse, seen: RawResponse | undefined;
  try {
    raw = pcNode !== undefined
      ? await pcFetchRaw(core, pcNode, u.href, { hop: (next) => refuseAdminPage(core, next, steps), maxBytes: IMAGE_FETCH_MAX_BYTES, ...(o.signal ? { signal: o.signal } : {}) })
      : await fetchRaw(core, u.href, { hop: hopCheck(core, attached, steps), maxBytes: IMAGE_FETCH_MAX_BYTES, ...(o.signal ? { signal: o.signal } : {}) });
  } catch (e) {
    const se = e instanceof SonbalError ? e : new SonbalError("unreachable", e instanceof Error ? e.message : String(e));
    // The PC refused: its own network rests on the host. The hub keeps that rest for the PC's network, as read_url does.
    if (pcNode !== undefined && se.extra.block_rest) {
      const m = rests.mirror(pcNetwork(pcNode), se.extra.block_rest.host ?? host, se.extra.block_rest.why, se.extra.retry_in_s ?? BLOCK_REST_MS / 1000);
      await m.saved;
      steps.push({ step: "fetch", via, ok: false, cause: "rate_limited", detail: blockSkipDetail(m.rest.leftMs) });
      const b = blockFailure(m.rest, core.config.get().timezone, m.resting, true);
      throw new SonbalError("rate_limited", b.message, { retry_in_s: b.retry_in_s, next_steps: b.next_steps, steps });
    }
    const tooBig = se.extra.setting === "web.max_bytes";
    const b = se.extra.body;
    const what = [b?.content_type, b?.bytes !== undefined ? sizeText(b.bytes) : undefined].filter(Boolean).join(", ");
    const message = tooBig
      ? `the answer is larger than ${IMAGE_FETCH_MAX_BYTES / 1_000_000} MB, the most an image fetch takes${what ? ` (${what})` : ""}`
      : se.message;
    steps.push({ step: "fetch", via, ok: false, cause: se.cause, detail: message, code: stepCode(se, isBadPcAnswer(se)) });
    if (o.browser && pcNode === undefined && routeOfError(se, u.href) === "browser") seen = await throughBrowser(core, u.href, session, steps);
    if (seen === undefined) throw new SonbalError(se.cause, message, { ...(tooBig ? {} : se.extra), steps });
    raw = seen;
  }
  if (raw.status >= 400) {
    const failure = statusFailure(raw, steps, via);   // adds its step before the browser's
    if (o.browser && pcNode === undefined && routeOfStatus(raw) !== "final") seen = await throughBrowser(core, u.href, session, steps);
    if (seen === undefined) throw failure;
    raw = seen;
  }
  if (seen === undefined) steps.push({ step: "fetch", via, ok: true, detail: `${raw.status} ${raw.contentType}, ${raw.bytes.length} bytes` });
  const mime = imageMime(raw.bytes);
  if (!mime) {
    const s = sniff({ bytes: raw.bytes, contentType: raw.contentType, ...(raw.filename !== undefined ? { filename: raw.filename } : {}), url: raw.finalUrl });
    throw new SonbalError("bad_request", `not an image this takes (${IMAGE_TYPES}): the answer is ${s.format} (${s.mime}, ${sizeText(raw.bytes.length)})`, {
      steps, next_steps: [s.format === "image" ? "This image type cannot be shown as an image block." : "read_url reads this address as text."],
    });
  }
  let fitted: Fitted;
  try { fitted = await fitImageInWorker(raw.bytes, mime); } catch (e) {
    throw new SonbalError("bad_request", `${e instanceof Error ? e.message : String(e)}; nothing was attached`, {
      steps, next_steps: [`Open it in the browser (browser_open or browser_tabs new) and take browser_shot, which keeps the long side within ${IMAGE_MAX_SIDE} px.`],
    });
  }
  if (fitted.note) steps.push({ step: "fit", via, ok: true, detail: fitted.note });
  if (fitted.bytes.length > IMAGE_MAX_BYTES) {
    throw new SonbalError("bad_request", `the image is ${sizeText(fitted.bytes.length)}${fitted.note ? " after it was shrunk" : ""}, over ${IMAGE_MAX_BYTES / 1_000_000} MB, the most an image block takes`, {
      steps, next_steps: ["Open it in the browser (browser_open or browser_tabs new) and take browser_shot, which keeps a screenshot small enough."],
    });
  }
  return { final_url: raw.finalUrl, mime: fitted.mime, bytes: fitted.bytes, steps };
}
