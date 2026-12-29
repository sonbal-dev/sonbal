// call_result: the result of a call that answered still_running. It only reads: it never runs anything again.
import type { Core } from "../../core/index.js";
import type { Envelope, ViewOptions } from "../../core/types.js";
import { budgetFor } from "../calls/budget.js";
import { clientKey, KEEP_MS, type CallRecord } from "../calls/tracker.js";
import { asItIs, STORED, withMain, type ToolSpec, type Toolset } from "../toolset.js";
import { fail } from "./common.js";

const VIEW_KEYS = ["offset", "fields", "where", "fmt", "max_chars", "save"];

export function callResultTool(core: Core, toolset: Toolset): ToolSpec {
  return {
    name: "call_result",
    description: "The result of a call that answered still_running (pass its call_id): waits a while for its end (20 s by default); still_running again with the current step if it goes on, "
      + "otherwise the result exactly as the call would have answered; view options (offset, max_chars, fields, where, fmt, save) page or shape it. "
      + "A result is kept 30 minutes. Read-only. Use it after still_running instead of sending the call again.",
    input: {
      call_id: { type: "string", required: true, description: "The call_id of the still_running answer." },
      wait_s: { type: "number", description: "Seconds to wait for its end (0: only look). Never longer than this client's own limit, which is the default." },
    },
    readOnly: true,
    view: true,
    auditArgs: ["call_id", "wait_s"],
    async handler(a, t) {
      const id = String(a.call_id ?? "");
      const info = t.session.info;
      const rec = toolset.calls.get(id);
      const known = rec !== undefined && rec.clientKey === clientKey(info) && !(rec.endedAt !== undefined && Date.now() - rec.endedAt > KEEP_MS);
      if (!known) {
        const lost = toolset.calls.interrupted(id, clientKey(info));
        return lost !== undefined ? interrupted(lost.readOnly) : unknown(core, id, t.session.info);
      }
      const most = budgetFor(info, core.config.get()).waitMs;
      await toolset.calls.settled(rec, typeof a.wait_s === "number" ? Math.min(Math.max(a.wait_s, 0) * 1000, most) : most);
      return answer(toolset, rec, t.view);
    },
  };
}

/** A call the daemon's restart cut off: nothing is kept of it. */
function interrupted(readOnly: boolean): Envelope {
  return readOnly
    ? fail("The daemon restarted while this read ran; nothing is kept. It is safe to send it again.", "bad_request")
    : fail("The daemon restarted while this call ran; whether it took effect is unknown.", "outcome_unknown",
      { next_steps: ["Check the audit log (audit_query) and the provider before sending it again."] });
}

function answer(toolset: Toolset, rec: CallRecord, view: ViewOptions | undefined): Envelope {
  const fin = rec.finished;
  if (fin === undefined) return toolset.calls.runningEnv(rec);
  rec.delivered = true;
  const given = view !== undefined && VIEW_KEYS.some((k) => (view as Record<string, unknown>)[k] !== undefined);
  // The call wrote its answer to a file itself (save): what is kept is that file's summary, which is no answer to save or cut.
  const file = savedFile(fin.env.data);
  if (given && file !== undefined) return asItIs({ ...fin.env, call_id: rec.id, note: [fin.env.note, `the call saved its whole answer to ${file}: read that file; nothing was written again`].filter(Boolean).join("; ") });
  if (!given) {
    // As the call answered, not rendered again; the envelope is what the audit record of this read keeps.
    const out: Envelope = { ...fin.env };
    Object.defineProperty(out, STORED, { value: fin.result, enumerable: true, configurable: true });
    return out;
  }
  const { ok, ...rest } = fin.env;
  const out: Envelope = { ok, call_id: rec.id, ...rest };
  // The images were taken out of the stored envelope; they stay in the stored answer's blocks and are attached again.
  const images = fin.result.content.flatMap((c) => (c.type === "image" ? [{ mime: c.mimeType, base64: c.data }] : []));
  if (images.length > 0) out._images = images;
  return fin.main !== undefined ? withMain(out, fin.main) : out;
}

/** The file of an answer that is a save's summary ({saved, bytes or rows, ...}). */
function savedFile(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const d = data as Record<string, unknown>;
  return typeof d.saved === "string" && (typeof d.rows === "number" || typeof d.bytes === "number" || typeof d.chars === "number") ? d.saved : undefined;
}

async function unknown(core: Core, id: string, info: { client: string; route: string }): Promise<Envelope> {
  let traced = false;
  if (id !== "") {
    try {
      const hits = await core.audit.query({ text: id, limit: 20 });
      traced = hits.some((r) => r.call_id === id && r.session.client === info.client && r.session.route === info.route);
    } catch { /* the audit log is only a pointer here */ }
  }
  return fail(
    `No call "${id}" is kept for this client (results are kept 30 minutes, and only the client that made the call can read it).`
      + (traced ? ` It was recorded: audit_query {"text": "${id}"} shows what happened to it.` : ""),
    "bad_request",
    { next_steps: ["Check the call_id of the still_running answer. Do not send the call again before checking its outcome."] },
  );
}
