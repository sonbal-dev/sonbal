import { Buffer } from "node:buffer";
import { SonbalError } from "../../core/types.js";
import { mammoth } from "../deps.js";
import { htmlToMarkdown } from "./html.js";
import { readZip } from "./zip.js";
import type { Converted } from "./index.js";

export async function docxToMarkdown(bytes: Uint8Array): Promise<Converted> {
  // mammoth inflates the whole package itself: check sizes and CRCs first so a bomb or forged sizes never reach it.
  readZip(bytes, () => true);
  let html: string;
  let images = 0;
  try {
    const r = await mammoth.convertToHtml(
      { buffer: Buffer.from(bytes) },
      // Embedded pictures would become huge data: URIs; drop them and say so.
      { convertImage: mammoth.images.imgElement(async () => { images++; return { src: "" }; }) },
    );
    html = r.value;
  } catch (e) {
    throw new SonbalError("bad_request", `the file is not a readable DOCX document: ${e instanceof Error ? e.message : String(e)}`);
  }
  const md = htmlToMarkdown(html, { baseUrl: "https://document.invalid/", mode: "full" });
  const notes = images > 0 ? [`${images} embedded image${images === 1 ? "" : "s"} not included`] : [];
  const heading = /^#{1,6}\s+(.+)$/m.exec(md.markdown)?.[1]?.trim();
  return { markdown: md.markdown, title: md.title ?? heading, notes };
}
