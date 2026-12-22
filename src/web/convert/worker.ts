// Worker-thread entry (bundled as dist/convert-worker.mjs): one conversion per message, result or error posted back.
import { parentPort } from "node:worker_threads";
import { SonbalError } from "../../core/types.js";
import { fitImage, shrinkPng } from "../image-fit.js";
import { runConverter } from "./run.js";

parentPort!.on("message", async (m: { format: Parameters<typeof runConverter>[0]; bytes: Uint8Array; options: Parameters<typeof runConverter>[2]; fit?: string; by?: number; jpeg?: number }) => {
  try {
    // An image to shrink (fitImageInWorker), else a document to convert.
    if (m.fit !== undefined) { parentPort!.postMessage({ ok: true, result: m.by !== undefined ? shrinkPng(m.bytes, m.by, m.jpeg) : fitImage(m.bytes, m.fit) }); return; }
    parentPort!.postMessage({ ok: true, result: await runConverter(m.format, m.bytes, m.options) });
  } catch (e) {
    // A picture that cannot be shrunk is the caller's bad_request, said as image-fit said it.
    if (m.fit !== undefined) { parentPort!.postMessage({ ok: false, error: { cause: "bad_request", message: e instanceof Error ? e.message : String(e) } }); return; }
    const err = e instanceof SonbalError ? { cause: e.cause, message: e.message } : { cause: "upstream_error", message: `the converter failed: ${e instanceof Error ? e.message : String(e)}` };
    parentPort!.postMessage({ ok: false, error: err });
  }
});
