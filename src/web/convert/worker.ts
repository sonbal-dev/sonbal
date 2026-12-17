// Worker-thread entry (bundled as dist/convert-worker.mjs): one conversion per message, result or error posted back.
import { parentPort } from "node:worker_threads";
import { SonbalError } from "../../core/types.js";
import { runConverter } from "./run.js";

parentPort!.on("message", async (m: { format: Parameters<typeof runConverter>[0]; bytes: Uint8Array; options: Parameters<typeof runConverter>[2] }) => {
  try {
    parentPort!.postMessage({ ok: true, result: await runConverter(m.format, m.bytes, m.options) });
  } catch (e) {
    const err = e instanceof SonbalError ? { cause: e.cause, message: e.message } : { cause: "upstream_error", message: `the converter failed: ${e instanceof Error ? e.message : String(e)}` };
    parentPort!.postMessage({ ok: false, error: err });
  }
});
