// A large page turned into Markdown by an attached PC (docs/design/2026-12-26-pc-convert.md): a home server's processor
// takes three or four times as long, and the page's HTML travels in a tenth of a second. Only between equal builds, so the
// text is the same wherever it was made; whatever goes wrong, this side converts the page itself.
import { gunzipSync, gzipSync } from "node:zlib";
import type { Core } from "../core/index.js";
import { timed } from "../core/phases.js";
import { SonbalError } from "../core/types.js";
import { isRecord } from "../core/util.js";
import { PC_FILE_MAX_BYTES, WEB_CONVERT } from "../node-link.js";
import { BUILD } from "../version.js";
import { convert, type Converted, type ConvertOptions } from "./convert/index.js";

/** A smaller page is converted sooner than it is asked about. */
export const PC_CONVERT_MIN_BYTES = 150_000;
/**
 * Longer than a PC takes for a page of this size; then this side starts itself, and all that time was lost. An 11 MB page
 * takes a PC 15 s and a home server 45.
 */
const answerMs = (bytes: number): number => 8_000 + Math.floor(bytes / 1e6) * 2_500;
/** A PC that failed is not asked again for this long; one that was late with a page, not for pages at least half as large. */
export const PC_CONVERT_REST_MS = 10 * 60_000;

/** The args of a `web.convert` job; the answer is a Converted. */
export interface WebConvertJob { build: string; html_gzip: string; options: ConvertOptions }

/** Builds are named by their commit, shortened differently here and there. */
const sameBuild = (a: string, b: string): boolean => a === b || (Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a)));

const resting = new WeakMap<Core, Map<string, { until: number; from: number }>>();

const asConverted = (v: unknown): Converted | undefined => (isRecord(v) && typeof v.markdown === "string" && Array.isArray(v.notes) && isRecord(v.page) ? v as unknown as Converted : undefined);

/** `convert("html", ...)`, on an attached PC when the page is large and one can take it. */
export async function convertNear(core: Core, bytes: Uint8Array, options: ConvertOptions, preferNode?: string): Promise<Converted> {
  const jobs = core.nodeJobs;
  if (jobs !== undefined && bytes.length >= PC_CONVERT_MIN_BYTES) {
    const node = jobs.pick(WEB_CONVERT, preferNode)?.id;
    let rests = resting.get(core);
    if (rests === undefined) resting.set(core, rests = new Map());
    if (node !== undefined && !(core.clock.now() < (rests.get(node)?.until ?? 0) && bytes.length >= rests.get(node)!.from)) {
      const limit = answerMs(bytes.length), started = core.clock.now();
      try {
        const job: WebConvertJob = { build: BUILD, html_gzip: gzipSync(bytes, { level: 1 }).toString("base64"), options };
        const got = asConverted(await timed("convert", () => jobs.send(node, WEB_CONVERT, job, limit)));
        if (got !== undefined) return got;
        throw new SonbalError("upstream_error", "the PC sent a malformed conversion");
      } catch (e) {
        const now = core.clock.now();
        rests.set(node, { until: now + PC_CONVERT_REST_MS, from: now - started >= limit ? bytes.length / 2 : 0 });
        core.log.info(`a page was converted here, not on the PC: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return convert("html", bytes, options);
}

/** The PC's side of the job. */
export async function convertForHub(raw: unknown): Promise<Converted> {
  if (!isRecord(raw) || typeof raw.build !== "string" || typeof raw.html_gzip !== "string" || !isRecord(raw.options)) throw new SonbalError("bad_request", "web.convert takes build, html_gzip and options");
  if (!sameBuild(raw.build, BUILD)) throw new SonbalError("bad_request", `this PC runs another build (${BUILD}) than the hub (${raw.build})`);
  const o = raw.options;
  if (typeof o.baseUrl !== "string" || (o.mode !== "article" && o.mode !== "full") || typeof o.contentType !== "string") throw new SonbalError("bad_request", "web.convert: the options are not those of a page");
  return convert("html", gunzipSync(Buffer.from(raw.html_gzip, "base64"), { maxOutputLength: PC_FILE_MAX_BYTES }), o as unknown as ConvertOptions);
}
