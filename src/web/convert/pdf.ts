// PDF text through unpdf (pdf.js). Known limit: PDFs that rely on non-embedded CJK character maps can extract poorly.
import { SonbalError } from "../../core/types.js";
import { getDocumentProxy } from "../deps.js";
import type { Converted } from "./index.js";
import { pageText, type PdfItem } from "./pdf-layout.js";

export const GARBLED_NOTE = "the PDF's text looks garbled (fonts without a Unicode map); save_original keeps the file";
const UNREADABLE_ADVICE = 'The text cannot be read: call again with save_original: "name" to keep the PDF and open it in a PDF viewer, or find the same document in another format (say so).';
/** Over this share of the non-space characters unreadable: a note. */
const GARBLED_SHARE = 0.3;
/** Over this share: the text is no use at all, and next_steps says what to do instead. */
const UNREADABLE_SHARE = 0.9;
// U+FFFD, private-use characters (where fonts without a ToUnicode map land) and control characters.
const UNREADABLE = /[�-\u{f0000}-\u{10ffff}\u0000-\u0008\u000e-\u001f]/gu;

/** The note (and, when nearly all of it is unreadable, next_steps) for extracted text that is mostly not text. */
export function garbledText(pages: string[]): { notes: string[]; next_steps: string[] } {
  let chars = 0;
  let bad = 0;
  for (const p of pages) {
    chars += p.replace(/\s+/g, "").length;
    bad += p.match(UNREADABLE)?.length ?? 0;
  }
  // Supplementary private-use characters count twice in .length (surrogate pairs) but once in matches: close enough.
  const share = chars === 0 ? 0 : bad / chars;
  if (share <= GARBLED_SHARE) return { notes: [], next_steps: [] };
  return { notes: [GARBLED_NOTE], next_steps: share > UNREADABLE_SHARE ? [UNREADABLE_ADVICE] : [] };
}

function mapError(e: unknown): SonbalError {
  const name = e instanceof Error ? e.name : "";
  if (name === "PasswordException") return new SonbalError("bad_request", "this PDF is password-protected");
  if (name === "InvalidPDFException" || name === "FormatError") return new SonbalError("bad_request", "the PDF is damaged");
  return new SonbalError("bad_request", `the PDF could not be read: ${e instanceof Error ? e.message : String(e)}`);
}

export async function pdfToMarkdown(bytes: Uint8Array): Promise<Converted> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 }); // pdf.js takes ownership of the buffer
    const totalPages = pdf.numPages, pages: string[] = [];
    for (let n = 1; n <= totalPages; n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      pages.push(pageText(items.filter((it) => "str" in it) as PdfItem[]).trim());
      page.cleanup();
    }
    if (pages.every((t) => t === "")) {
      return { markdown: "", notes: [`this PDF has no text (it may be a scan); ${totalPages} page${totalPages === 1 ? "" : "s"}`], pages: totalPages };
    }
    const garbled = garbledText(pages);
    return {
      markdown: pages.join("\n\n---\n\n"), notes: garbled.notes, pages: totalPages,
      ...(garbled.next_steps.length ? { next_steps: garbled.next_steps } : {}),
    };
  } catch (e) {
    throw e instanceof SonbalError ? e : mapError(e);
  } finally {
    await pdf?.loadingTask.destroy(); // frees the worker and the parsed document
  }
}
