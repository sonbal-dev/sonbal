// The converters themselves, runnable in a worker thread (worker.ts) or in this thread (tests, source runs).
import { SonbalError } from "../../core/types.js";
import { decodeText } from "../charset.js";
import type { WebFormat } from "../sniff.js";
import { docxToMarkdown } from "./docx.js";
import { htmlToMarkdown } from "./html.js";
import { hwpxToMarkdown } from "./hwpx.js";
import { odtToMarkdown } from "./odt.js";
import { pdfToMarkdown } from "./pdf.js";
import { pptxToMarkdown } from "./pptx.js";
import { xlsToMarkdown } from "./xls.js";
import { xlsxSheet, xlsxToMarkdown } from "./xlsx.js";
import { isBotCheck, isLoginPage, isLoginUrl, isNotFoundPage, isSignInRedirect, metaRefresh } from "../detect.js";
import { MEMBERS_ONLY_MAX_CHARS } from "../render-need.js";
import type { ConvertOptions, Converted, PageSignals } from "./index.js";

/**
 * A page with less text of its own than this that holds a frame at a sign-in address is a sign-in page: the frame is the
 * page (a data portal that shows only its login frame to a reader without a session).
 */
const FRAME_HOST_MAX_CHARS = 200;

/** renderNeed looks at the first 1500 characters of the visible text, and at 3000 for a login host's notice. */
const TEXT_HEAD_CHARS = MEMBERS_ONLY_MAX_CHARS;

export async function runConverter(format: WebFormat, bytes: Uint8Array, o: ConvertOptions): Promise<Converted> {
  switch (format) {
    case "html": {
      const html = decodeText(bytes, o.contentType, true);
      const r = htmlToMarkdown(html, { baseUrl: o.baseUrl, mode: o.mode, select: o.select, ...(o.frames?.length ? { frames: o.frames } : {}), ...(o.hiddenMarks ? { hiddenMarks: true } : {}), ...(o.asShown ? { asShown: true } : {}) });
      const page: PageSignals = {
        visibleChars: r.visibleChars, meaningfulImages: r.meaningfulImages, textHead: r.text.slice(0, TEXT_HEAD_CHARS), contentChars: r.contentChars, bodyChars: r.bodyChars, bodyHead: r.bodyText.slice(0, TEXT_HEAD_CHARS), mainMissed: r.mainMissed, ...(r.toFill !== undefined ? { toFill: r.toFill } : {}),
        // Judged on the page itself: an inlined frame's challenge widget or sign-in box does not make the page one,
        // unless the page is little more than a frame at a sign-in address.
        botCheck: isBotCheck(html, r.title, o.baseUrl, r.ownText),
        login: isLoginPage(o.baseUrl, html, r.ownText.length, r.title, { hiddenMarks: o.hiddenMarks === true })
          || isSignInRedirect(o.baseUrl, r.title, r.ownText.length)
          || (r.ownText.length < FRAME_HOST_MAX_CHARS && (o.frames ?? []).some((f) => isLoginUrl(f.url))),
        notFound: isNotFoundPage(o.baseUrl, r.title, r.ownText),
      };
      const refresh = metaRefresh(html, o.baseUrl);
      if (refresh) page.refresh = refresh;
      return { markdown: r.markdown, title: r.title, notes: r.notes, images: r.images, page };
    }
    case "pdf": return pdfToMarkdown(bytes);
    case "hwpx": return hwpxToMarkdown(bytes);
    case "docx": return docxToMarkdown(bytes);
    case "odt": return odtToMarkdown(bytes);
    case "pptx": return pptxToMarkdown(bytes);
    case "xls": return xlsToMarkdown(bytes);
    case "xlsx": {
      if (o.sheet === undefined) return xlsxToMarkdown(bytes);
      const want = o.sheet.replace(/\s/g, "");
      return { markdown: "", notes: [], sheet: xlsxSheet(bytes, (n) => n.replace(/\s/g, "").includes(want)) };
    }
    default: throw new SonbalError("bad_request", `the ${format} format is not converted to Markdown here`);
  }
}
