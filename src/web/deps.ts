// One place for the third-party libraries web reading builds on, so any of them can be swapped here.
export { parseHTML, DOMParser } from "./deps-dom.js";
export { Readability } from "@mozilla/readability";
export { default as TurndownService } from "turndown";
export { gfm } from "turndown-plugin-gfm";
export { extractText, getDocumentProxy } from "unpdf";
export { unzipSync, strFromU8, Inflate } from "./deps-zip.js";
export { default as mammoth } from "mammoth";
