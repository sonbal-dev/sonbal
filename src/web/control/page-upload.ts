// Sonbal's in-page upload (B2 Task 13, F5): what the extension backend does with DOM.setFileInputFiles when Chrome
// refuses it. With the extension's "Allow access to file URLs" on (Chrome's default for an unpacked extension),
// chrome.debugger takes DOM.setFileInputFiles as the pipe does. With it off, Chrome answers
// {"code":-32000,"message":"Not allowed"}; the daemon then reads the files itself (the guards checked their paths
// before the command reached the backend), sends their bytes to the page in 1 MB base64 pieces, and sets them on the
// file input from an isolated world, as a DataTransfer, firing input and change the way the browser does.
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { BRAND } from "../../brand.js";
import { SonbalError } from "../../core/types.js";

/** The most the in-page path uploads in one command, all files together. */
export const PAGE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Raw bytes per piece: their base64 is exactly 1 MiB, well under the extension link's 4 MiB message. */
export const PAGE_UPLOAD_PIECE_BYTES = 768 * 1024;
export const PAGE_UPLOAD_TOO_LARGE = "files over 50 MB cannot be uploaded while the extension's \"Allow access to file URLs\" is off; turn it on in chrome://extensions, or use the dedicated window for this site (web.browser.use: dedicated), which has no such limit";

/** Whether a dbg.send failure is Chrome's refusal of DOM.setFileInputFiles without file access (F5: the JSON as the error text). */
export function isNotAllowed(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const text = e.message.trim();
  if (text === "Not allowed") return true;
  try {
    const j = JSON.parse(text) as { code?: unknown; message?: unknown };
    return j.code === -32000 && j.message === "Not allowed";
  } catch { return false; }
}

/** The MIME type Chrome gives a picked file of these common extensions; anything else is "" (as Chrome's unknown). */
const TYPES: Record<string, string> = {
  ".txt": "text/plain", ".csv": "text/csv", ".html": "text/html", ".htm": "text/html", ".json": "application/json", ".xml": "text/xml",
  ".pdf": "application/pdf", ".zip": "application/zip", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".mp3": "audio/mpeg",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".hwp": "application/x-hwp", ".hwpx": "application/haansofthwpx",
};

/** Sends one command to the tab (or its child session) and answers its result. */
export type PageSend = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Collects a piece in the isolated world's own global (a new world per upload: the page never sees it). */
const PIECE_FN = "function (key, piece) { (globalThis[key] = globalThis[key] || []).push(piece); }";
/** Builds the files from the pieces, sets them on the input and fires input and change, as Chrome's own setter does. */
const SET_FN = `function (key, files) {
  const pieces = globalThis[key] || [];
  delete globalThis[key];
  const dt = new DataTransfer();
  let at = 0;
  for (const f of files) {
    const parts = [];
    for (let i = 0; i < f.pieces; i++) {
      const bin = atob(pieces[at++]);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      parts.push(bytes);
    }
    dt.items.add(new File(parts, f.name, { type: f.type, lastModified: f.lastModified }));
  }
  this.files = dt.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
}`;

const objectIdOf = (v: unknown): string | undefined => {
  const o = (v as { object?: { objectId?: unknown } } | undefined)?.object;
  return typeof o?.objectId === "string" ? o.objectId : undefined;
};

/**
 * Uploads `params.files` (paths the guards allowed) to the file input `params` names (nodeId, backendNodeId or
 * objectId) through the page. Answers `{}` as Chrome does. Over PAGE_UPLOAD_MAX_BYTES in all: bad_request, nothing sent.
 */
export async function uploadInPage(send: PageSend, params: Record<string, unknown>): Promise<Record<string, never>> {
  const paths = Array.isArray(params.files) ? params.files.filter((f): f is string => typeof f === "string") : [];
  const stats = paths.map((p) => {
    try { return statSync(p); } catch (e) { throw new SonbalError("bad_request", `${p}: the file cannot be read (${e instanceof Error ? e.message : String(e)})`); }
  });
  const total = stats.reduce((n, s) => n + s.size, 0);
  if (total > PAGE_UPLOAD_MAX_BYTES) {
    throw new SonbalError("bad_request", PAGE_UPLOAD_TOO_LARGE, {
      next_steps: ["Ask the user to turn on \"Allow access to file URLs\" for the extension in chrome://extensions (edge://extensions in Edge).", "Or ask the user to set web.browser.use: dedicated in config.yaml for this work."],
    });
  }
  // The isolated world of the frame the command is for (the tab's, or the child session's): a node of a same-process
  // child frame resolves in it too (checked on Chrome 158).
  const tree = await send("Page.getFrameTree", {}) as { frameTree?: { frame?: { id?: unknown } } };
  const frameId = tree.frameTree?.frame?.id;
  if (typeof frameId !== "string") throw new SonbalError("upstream_error", "the browser did not name the page's frame for the upload");
  const world = await send("Page.createIsolatedWorld", { frameId, worldName: `${BRAND.product} upload`, grantUniveralAccess: false }) as { executionContextId?: unknown };
  const executionContextId = world.executionContextId;
  if (typeof executionContextId !== "number") throw new SonbalError("upstream_error", "the browser made no isolated world for the upload");
  let node: Record<string, unknown>;
  if (typeof params.backendNodeId === "number") node = { backendNodeId: params.backendNodeId };
  else if (typeof params.nodeId === "number") node = { nodeId: params.nodeId };
  else if (typeof params.objectId === "string") {
    const d = await send("DOM.describeNode", { objectId: params.objectId }) as { node?: { backendNodeId?: unknown } };
    if (typeof d.node?.backendNodeId !== "number") throw new SonbalError("upstream_error", "the browser did not describe the file input");
    node = { backendNodeId: d.node.backendNodeId };
  } else throw new SonbalError("bad_request", "DOM.setFileInputFiles needs nodeId, backendNodeId or objectId");
  const objectId = objectIdOf(await send("DOM.resolveNode", { ...node, executionContextId }));
  if (objectId === undefined) throw new SonbalError("upstream_error", "the browser did not resolve the file input in the upload's world");
  const key = `__upload_${Date.now().toString(36)}`;
  const files: Array<{ name: string; type: string; lastModified: number; size: number; pieces: number }> = [];
  for (const [i, path] of paths.entries()) {
    let bytes: Buffer;
    try { bytes = readFileSync(path); } catch (e) { throw new SonbalError("bad_request", `${path}: the file cannot be read (${e instanceof Error ? e.message : String(e)})`); }
    let pieces = 0;
    for (let at = 0; at < bytes.length; at += PAGE_UPLOAD_PIECE_BYTES) {
      const piece = bytes.subarray(at, at + PAGE_UPLOAD_PIECE_BYTES).toString("base64");
      await send("Runtime.callFunctionOn", { objectId, functionDeclaration: PIECE_FN, arguments: [{ value: key }, { value: piece }] });
      pieces++;
    }
    files.push({ name: basename(path), type: TYPES[extname(path).toLowerCase()] ?? "", lastModified: Math.round(stats[i]!.mtimeMs), size: bytes.length, pieces });
  }
  const set = await send("Runtime.callFunctionOn", { objectId, functionDeclaration: SET_FN, arguments: [{ value: key }, { value: files }], awaitPromise: true }) as
    { exceptionDetails?: { text?: unknown; exception?: { description?: unknown } } } | undefined;
  const ex = set?.exceptionDetails;
  if (ex !== undefined) {
    const why = typeof ex.exception?.description === "string" ? ex.exception.description : typeof ex.text === "string" ? ex.text : "an exception";
    throw new SonbalError("upstream_error", `the page did not take the files (${why.split("\n")[0]})`);
  }
  return {};
}
