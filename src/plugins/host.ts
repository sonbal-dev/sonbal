// A plugin's child process (bundled as dist/plugin-host.mjs): loads the plugin's entry module (argv[2]) and answers the
// daemon's calls over IPC. One call runs at a time per plugin is not required: calls carry ids.
import { pathToFileURL } from "node:url";
import type { CallMessage, CancelMessage, PluginErrorShape, ReplyMessage } from "./protocol.js";

const entry = process.argv[2];
if (!entry || !process.send) {
  process.stderr.write("plugin-host: run by the daemon with the entry file and an IPC channel\n");
  process.exit(2);
}
const send = (m: unknown): void => { process.send!(m); };
const running = new Map<number, AbortController>();

function errorShape(e: unknown): PluginErrorShape {
  if (e instanceof Error) {
    const x = e as Error & { sonbalCause?: unknown; retryInS?: unknown };
    return {
      message: e.message || e.name,
      ...(typeof x.sonbalCause === "string" ? { cause: x.sonbalCause } : {}),
      ...(typeof x.retryInS === "number" ? { retry_in_s: x.retryInS } : {}),
    };
  }
  return { message: String(e) };
}

const mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
const methods = ["render"].filter((m) => typeof mod[m] === "function");
send({ ready: true, methods });

process.on("message", (raw: unknown) => {
  const m = raw as CallMessage | CancelMessage;
  if ("cancel" in m) { running.get(m.id)?.abort(); return; }
  const fn = mod[m.method];
  if (typeof fn !== "function") { send({ id: m.id, ok: false, error: { message: `the plugin has no ${m.method} function` } } satisfies ReplyMessage); return; }
  const ac = new AbortController();
  running.set(m.id, ac);
  Promise.resolve()
    .then(() => (fn as (p: unknown, ctx: unknown) => unknown)(m.params, { keys: m.keys, stateDir: m.stateDir, signal: ac.signal }))
    .then((result) => send({ id: m.id, ok: true, result } satisfies ReplyMessage), (e: unknown) => send({ id: m.id, ok: false, error: errorShape(e) } satisfies ReplyMessage))
    .finally(() => running.delete(m.id));
});
process.on("disconnect", () => process.exit(0));
