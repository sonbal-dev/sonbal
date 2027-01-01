// read_url: one web address read into Markdown (design 5.1), in character pages, with images attached as image
// blocks when asked and the received file saved when asked. The read itself is src/web/read.ts.
import { SEARCH_FIRST, sentElsewhere } from "../web-search.js";
import { tablesAsked } from "../../core/text-rows.js";
import { LINKS_DESCRIPTION, LINKS_MODES, shortenLinks, type LinksMode } from "../../web/links.js";
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { checkSaveTarget, saveOriginal, type OriginalSaveResult } from "../../core/save.js";
import { stamp } from "../../core/time.js";
import { SonbalError, type Envelope } from "../../core/types.js";
import { fetchImage } from "../../web/image.js";
import { readUrl, type ReadArgs, type ReadResult, type Step } from "../../web/read.js";
import { addressShown, stepsShown } from "../../web/shown.js";
import { originalExtension } from "../../web/sniff.js";
import { SAVE_JOB_DEADLINE_MS, type EnvelopeImage, type ToolCtx, type ToolSpec } from "../toolset.js";
import { fail, saveOnSessionPc } from "./common.js";

export const MAX_IMAGES = 5;
/** The largest original sent to an attached PC for saving (controller ruling R7; the PC's browser.read file cap, design 6.8). */
export const PC_ORIGINAL_MAX_BYTES = 20 * 1048576;
const mb = (n: number): string => String(+(n / 1048576).toFixed(1));
const DEFAULT_IMAGES = 3;
const REREAD = "re-read (content may have changed)";

/** The advice of a failed web read: the error's own next_steps, else one for its cause. */
function nextSteps(e: SonbalError): string[] {
  if (e.extra.next_steps?.length) return e.extra.next_steps;
  const status = e.extra.http_status;
  switch (e.cause) {
    case "rate_limited": return [`Wait ${e.extra.retry_in_s ?? 60} s (the site asked to), then call again.`];
    case "unreachable": return ["Check the address; if it is right the site may be down: try again later, or read the same content from another source (say so)."];
    case "upstream_error":
      if (status === 404 || status === 410) return [`Check the address: the site says there is no such page. ${SEARCH_FIRST}.`];
      if (status === 401 || status === 403) return ["The site refused the read (steps show each attempt). Try again later, or another source for the same content (say so)."];
      return ["Try again later, or another source for the same content (say so)."];
    case "blocked_by_policy": return [`Tell the user which setting refused it${e.extra.setting ? ` (${e.extra.setting})` : ""}.`];
    case "bad_request":
      if (e.extra.setting === "web.max_bytes") {
        const size = e.extra.body?.bytes;
        const more = size !== undefined ? `more than ${size}` : "more than the file's size";
        return [`Raise the limit: config(action: "set", key: "web.max_bytes", value: <bytes, ${more}>), or web.max_bytes in config.yaml; then call again.`];
      }
      return ['Fix the address or the arguments; help("web") explains read_url and read_image.'];
    default: return [];
  }
}

/** The ok:false answer of a web read: cause, error, steps (the attempts) and next_steps. Not a SonbalError: thrown on. */
export function webFailure(e: unknown): Envelope {
  if (!(e instanceof SonbalError)) throw e;
  const x = e.extra;
  return fail(e.message, e.cause, {
    source: "web",
    ...(x.http_status !== undefined ? { http_status: x.http_status } : {}),
    steps: x.steps ?? [],
    ...(x.retry_in_s !== undefined ? { retry_in_s: x.retry_in_s } : {}),
    ...(e.cause === "rate_limited" ? { rate_limited: true } : {}),
    ...(x.setting !== undefined ? { setting: x.setting } : {}),
    next_steps: nextSteps(e),
  });
}

const isFolder = (name: string): boolean => /[\\/]$/.test(name);

/** The file name of a saved original: the given name (or, for a folder ending in / or \, the received file's name) with the format's extension. */
function originalFileName(given: string, r: ReadResult): string {
  const o = r.original!;
  const ext = originalExtension(r.format, o.mime);
  const name = isFolder(given) ? `${given}${o.name}` : given;
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
}

/** Refuses a save_original that can never work, before anything is fetched; undefined when it can. */
function refuseOriginal(core: Core, given: string, t: ToolCtx): Envelope | undefined {
  try {
    if (given.trim() === "" || given.includes("\0")) throw new SonbalError("bad_request", 'save_original needs a file name, e.g. "report" (the extension follows the file\'s format).');
    // An attached session's file is written on its PC, under that PC's own rules.
    if (t.session.info.route !== "attached") {
      checkSaveTarget({ name: isFolder(given) ? `${given}download` : given, paths: core.paths, config: core.config.get(), route: t.session.info.route });
    }
    return undefined;
  } catch (e) {
    if (!(e instanceof SonbalError)) throw e;
    return fail(`${e.message} Nothing was read.`, e.cause, {
      source: "web", steps: [],
      next_steps: e.extra.next_steps ?? ['Pass save_original a plain base name inside the workspace (e.g. "report"), or a folder ending in /; or leave it out to read only the text.'],
    });
  }
}

async function keepOriginal(core: Core, given: string, r: ReadResult, t: ToolCtx): Promise<Record<string, unknown>> {
  const o = r.original!;
  const name = originalFileName(given, r);
  const about = { received_name: o.name, mime: o.mime };
  try {
    let saved: OriginalSaveResult;
    if (t.session.info.route === "attached") {
      // Nothing is written on the hub: the bytes go to the session's own PC (base64), which writes them under its rules.
      if (o.bytes.length > PC_ORIGINAL_MAX_BYTES) {
        throw new SonbalError("bad_request", `the file is ${mb(o.bytes.length)} MB; an attached PC receives originals up to ${mb(PC_ORIGINAL_MAX_BYTES)} MB`, {
          next_steps: [
            "The Markdown in data is complete; only the file was not saved.",
            `To keep the file, download final_url with a browser on this PC, or read it with ${BRAND.product} on this PC while it is not attached to the hub.`,
          ],
        });
      }
      const ext = originalExtension(r.format, o.mime);
      const text = Buffer.from(o.bytes).toString("base64");
      // The job carries the base64 text: allow 1 s per MB of it on top of the usual deadline.
      const deadline = SAVE_JOB_DEADLINE_MS + Math.ceil(text.length / 1048576) * 1000;
      const pc = await saveOnSessionPc(core, t.session, { name, ext, text, encoding: "base64" }, deadline);
      saved = pc.result as OriginalSaveResult;
      core.log.info(`save_original: ${r.final_url} written on PC "${pc.pc}"`);
    } else {
      saved = saveOriginal({ bytes: o.bytes, name, paths: core.paths, config: core.config.get(), route: t.session.info.route });
      core.log.info(`save_original: ${r.final_url} written to ${saved.saved} (${saved.bytes} bytes)`);
    }
    return { saved_original: { ...saved, ...about } };
  } catch (e) {
    if (!(e instanceof SonbalError)) throw e;
    return { save_original_error: { cause: e.cause, error: e.message, ...about, ...(e.extra.next_steps ? { next_steps: e.extra.next_steps } : {}) } };
  }
}

/** Up to `max` images of the result as image blocks; one that cannot be read becomes a note. */
export async function attachImages(core: Core, r: ReadResult, max: number, t: ToolCtx, notes: string[]): Promise<{ images: EnvelopeImage[]; urls: string[] }> {
  const all = r.images ?? [];
  if (all.length === 0) { notes.push("images: attach found no images in this result"); return { images: [], urls: [] }; }
  const picked = all.slice(0, max);
  const got = await Promise.all(picked.map((u) => fetchImage(core, u, t.session.info).then((i) => ({ u, i }), (e: unknown) => ({ u, e }))));
  const images: EnvelopeImage[] = [];
  const urls: string[] = [];
  for (const g of got) {
    if ("i" in g) { images.push({ mime: g.i.mime, base64: Buffer.from(g.i.bytes).toString("base64") }); urls.push(g.u); }
    else notes.push(`image ${g.u} was not attached: ${g.e instanceof Error ? g.e.message : String(g.e)}`);
  }
  if (all.length > max) notes.push(`${all.length - max} more image${all.length - max === 1 ? "" : "s"} not attached (max_images ${max}; their links are in the text)`);
  return { images, urls };
}

export function readUrlTool(core: Core): ToolSpec {
  return {
    name: "read_url",
    description: "Read a web page or document (HTML, PDF, HWPX, DOCX, ODT, PPTX, XLSX, XLS, JSON, text) at an http(s) address into Markdown (it only reads: to click, right-click, hover, type or drag and see what the page does then, use browser_run or browser instead, never guess it from the text), "
      + "from this machine with its own network. data is the Markdown; long results come in character parts: while page.next_offset is set, "
      + "call again with offset=next_offset (later parts come from a 5-minute cache). steps lists every attempt; notes say what to keep in mind "
      + "(cut results, fallbacks, a page that needs a browser). Page frames are read in place. To give the user a file, no other tool is needed: save: \"page.md\" writes the whole Markdown, save: \"table.csv\" the largest table of the page.",
    input: {
      url: { type: "string", required: true, description: `http(s) address, at most 4096 characters. ${SEARCH_FIRST}.` },
      render: { type: "string", enum: ["auto", "always", "never"], description: "auto (default): a browser when the page needs one (JavaScript only, a bot check, a sign-in page): the user's own Chrome or Edge when its extension is paired, else this computer's dedicated browser. If the browser read fails, the server HTML comes back with a note." },
      via: { type: "string", description: "auto (default); for diagnosis, force one route: direct (no browser), browser or local (the browser at once, no direct read); pc (hub: render on an attached PC only; an attached session's own PC fetches too); server (hub: the hub's own browser only); plugin:<id> (only that installed renderer plugin; in auto installed ones also follow the built-in renderers)." },
      mode: { type: "string", enum: ["article", "full"], description: "article (default): the main text only; full: the whole page." },
      table: { type: "string", description: "Only this table of the page, not its text: words of its heading or column names (\"population by year\"), or its number. where: {\"year\": \">=2020\"} keeps some of its rows. With save: \"x.csv\" it goes to a file. No table fits: the list of the page's tables." },
      search: { type: "string", description: "Only the places with these words, each with its paragraph and its offset (offset=<it> reads on from there): for one point of a long page or document. The page's own language." },
      images: { type: "string", enum: ["links", "none", "attach"], description: "links (default): Markdown image links; none; attach: image blocks as well." },
      links: { type: "string", enum: [...LINKS_MODES], words: { all: "full", true: "short", false: "none" }, description: LINKS_DESCRIPTION },
      max_images: { type: "integer", description: `With images: "attach", how many of the first images: 1-${MAX_IMAGES} (default ${DEFAULT_IMAGES}).` },
      fresh: { type: "boolean", description: "true: skip the 5-minute cache (with the first part; later parts page through that read)." },
      save_original: { type: ["string", "boolean"], description: "Keep the received file: a base name (extension from its format: report -> report.pdf), or a folder ending in / for its own name; true: its own name in the workspace. Same rules as save." },
    },
    readOnly: true,
    view: true,
    viewOmit: ["fields", "where", "fmt"],
    auditArgs: ["url", "render", "via", "mode", "table", "search", "images", "links"],
    async handler(a, t) {
      const offset = t.view?.offset ?? 0;
      const maxImages = a.max_images === undefined ? DEFAULT_IMAGES : Number(a.max_images);
      if (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > MAX_IMAGES) {
        return fail(`max_images must be a whole number from 1 to ${MAX_IMAGES} (got ${String(a.max_images)}); nothing was read.`, "bad_request", {
          source: "web", steps: [], next_steps: [`Call again with max_images from 1 to ${MAX_IMAGES}, or leave it out (${DEFAULT_IMAGES}).`],
        });
      }
      // save_original: true (often passed as a flag, and coerced to "true") keeps the file under its own received name.
      const flag = a.save_original === true || a.save_original === "true";
      const given = flag ? "./" : typeof a.save_original === "string" ? a.save_original : undefined;
      if (given !== undefined) { const refused = refuseOriginal(core, given, t); if (refused) return refused; }
      // Like images: attach, the original goes with the first part: later parts come from the cache, and no copy is saved again.
      const keep = offset > 0 ? undefined : given;
      const args: ReadArgs = {
        url: String(a.url),
        render: (a.render as ReadArgs["render"] | undefined) ?? "auto",
        via: typeof a.via === "string" ? a.via : "auto",
        mode: (a.mode as ReadArgs["mode"] | undefined) ?? "article",
        images: (a.images as ReadArgs["images"] | undefined) ?? "links",
        max_images: maxImages,
        // fresh re-reads for the first part; later parts (same arguments, offset > 0) page through what it cached.
        fresh: a.fresh === true && offset === 0,
        ...(keep !== undefined ? { save_original: true } : {}),
      };
      let r: ReadResult;
      // The tracker sends the progress; the steps so far go into still_running while the read goes on.
      const steps: Step[] = [];
      t.call?.extras(() => ({ steps }));
      try {
        r = await readUrl(core, args, t.session.info, { onProgress: (m) => t.call?.step(m), ...(t.call ? { signal: t.call.signal } : {}), steps });
      } catch (e) { return webFailure(e); }

      const notes = [...r.notes];
      if (offset === 0 && sentElsewhere(args.url, r.final_url)) notes.push(`the site sent this address on to another page of its own (${r.final_url}): there may be no page at the address asked for. ${SEARCH_FIRST}`);
      if (offset > 0 && !r.cached) notes.push(REREAD);
      if (given !== undefined && keep === undefined) notes.push("the original is saved with the first part (offset 0) only");
      let attached: { images: EnvelopeImage[]; urls: string[] } | undefined;
      if (args.images === "attach") {
        if (offset > 0) notes.push("images are attached to the first part only (offset 0)");
        else attached = await attachImages(core, r, maxImages, t, notes);
      }
      const links = (LINKS_MODES as readonly string[]).includes(String(a.links)) ? (a.links as LinksMode) : "short";
      let markdown = shortenLinks(r.markdown, links).markdown;
      if (typeof a.table === "string" && a.table.trim() !== "") {
        const asked = tablesAsked(markdown, a.table);
        if (asked.of === 0) notes.push(`the page has no table as it was read, so its text is shown${args.mode === "article" ? "; mode: \"full\" or render: \"always\" may bring one" : ""}`);
        else {
          markdown = asked.text;
          notes.push(asked.found > 0 ? `only the ${asked.found === 1 ? "table" : `${asked.found} tables`} asked for, of ${asked.of} on the page` : `no table of the page has the words asked for: this is the list of its ${asked.of} tables; call again with table: "<its number>"`);
        }
      }
      const env: Envelope = {
        ok: true, source: "web", final_url: addressShown(r.final_url), ...(r.title !== undefined ? { title: r.title } : {}), format: r.format, via: r.via,
        retrieved_at: stamp(r.fetchedAt, core.config.get().timezone), cached: r.cached === true, steps: stepsShown(r.steps), notes,
        ...(attached ? { images_attached: attached.urls } : {}),
        ...(r.next_steps?.length ? { next_steps: r.next_steps } : {}),
        ...(r.retry_in_s !== undefined ? { retry_in_s: r.retry_in_s } : {}),
        ...(keep !== undefined && r.original ? await keepOriginal(core, keep, r, t) : {}),
        paging: "chars",
        data: markdown,
      };
      if (attached?.images.length) env._images = attached.images;
      return env;
    },
  };
}
