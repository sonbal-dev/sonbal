// sequence: calls run one after another, and a later call can take a value from an earlier answer with $ref.
// Unlike batch (reads, in parallel) it runs any tool, writes and trades included, and stops at the first failure.
import { bareName } from "../names.js";
import { randomBytes } from "node:crypto";
import type { Core } from "../../core/index.js";
import type { Cause, Envelope } from "../../core/types.js";
import { SonbalError } from "../../core/types.js";
import { resolveRefs } from "../calls/ref.js";
import { stepCall, withMain, type ToolCtx, type ToolSpec, type Toolset } from "../toolset.js";
import { screenAfter, screenStep, withScreen } from "../../mcp-ext/screen-after.js";
import { stepItem } from "./batch.js";
import { fail } from "./common.js";
import { isRecord } from "../../core/util.js";

export const SEQUENCE_MAX = 20;

interface Step { tool: string; args: Record<string, unknown>; optional: boolean }

const VIEW_KEYS = ["offset", "fields", "where", "fmt", "max_chars", "save"];
/** read_url's own paging arguments are tool arguments, not view options (as in batch). */
const OWN_PAGING: Record<string, string[]> = { read_url: ["offset", "max_chars"] };
/** These stop the sequence even on an optional step: what happened is unknown or waits for the user. */
const ALWAYS_STOP = new Set("needs_approval outcome_unknown".split(" "));

const hasSecret = (core: Core, v: unknown): boolean =>
  typeof v === "string" || typeof v === "number" ? core.redactor.count(String(v)) > 0
    : Array.isArray(v) ? v.some((x) => hasSecret(core, x))
      : typeof v === "object" && v !== null ? Object.entries(v).some(([k, x]) => hasSecret(core, k) || hasSecret(core, x)) : false;

export function sequenceTool(core: Core, toolset: Toolset): ToolSpec {
  return {
    name: "sequence",
    description: `Run up to ${SEQUENCE_MAX} calls in order, one by one, stopping at the first failure: `
      + 'sequence({"calls": [{"tool": "get", "args": {...}}, {"tool": "send", "args": {"body": {"price": {"$ref": "0.data.price"}}}}]}). '
      + 'An argument whose whole value is {"$ref": "<i>.<path>"} gets that value of earlier step i\'s answer, e.g. "0.data.price" or "1.data.rows[0].id". '
      + "Any tool except sequence may be a step, writes and trades too (a trade waits for approval and stops the sequence there). "
      + "A step with optional: true may fail without stopping the rest, except needs_approval and outcome_unknown, which always stop it. "
      + "A $ref whose value holds a registered key is refused (bad_request): keys are not passed between steps. "
      + "Answer: {ok, sequence_id, ran, stopped_at?, stopped_because?, data: [{i, tool, ok, ...}]}; steps that did not run are {cause: \"not_executed\"}. "
      + "Unlike batch (reads only, in parallel) steps can depend on each other. "
      + "View options (save, fields, where, max_chars, offset, fmt) go next to calls, not inside a step; a step carrying one is refused. "
      + "If it answers still_running, read the finished steps and the result with call_result; do not send it again.",
    input: {
      calls: {
        type: "array", required: true, items: { type: "object" },
        description: `1 to ${SEQUENCE_MAX} items {tool, args?, optional?}.`,
      },
    },
    readOnly: false,
    view: true,
    auditArgs: [],             // the steps are audited on their own, with the sequence_id
    async handler(a, t) {
      // A sequence inside a sequence, however it is reached (use, a connector's ctx.use), is refused.
      if (t.sequenceId !== undefined || t.via === "sequence") {
        return fail("A sequence cannot contain another sequence.", "bad_request");
      }
      const parsed = parse(a.calls);
      if (typeof parsed === "string") return fail(parsed, "bad_request", { next_steps: [`calls: 1 to ${SEQUENCE_MAX} items {tool, args?, optional?}.`] });
      const steps = parsed;
      // A request sent again whose first try the tracker no longer knows: a step may have taken effect, so none runs again.
      if (t.resent && steps.some((s) => toolset.readOnlyOf(s.tool) !== true)) {
        return fail("This sequence was sent again and its first try is unknown; it has a step that is not read-only, so nothing ran.", "outcome_unknown", {
          next_steps: ["Check the audit log (audit_query) for sequence steps before sending it again."],
        });
      }
      const n = steps.length;
      const sequenceId = `seq_${randomBytes(6).toString("hex")}`;
      const results: Array<Envelope | undefined> = [];
      let ran = 0;
      const sent: number[] = [];
      let sentBefore: number[] = [];
      let running: { i: number; tool: string } | undefined;
      const items: Array<Record<string, unknown>> = [];
      t.call?.extras(() => ({ sequence_id: sequenceId, ran, done: items.slice(), ...(running !== undefined ? { running } : {}) }));
      const { view: _view, pages: _pages, mode: _mode, ...base } = t;
      let stopped: { i: number; why: string; env: Envelope } | undefined;
      for (let i = 0; i < n && stopped === undefined; i++) {
        const { tool, args, optional } = steps[i]!;
        const before = sent.slice();
        if (t.call?.signal.aborted) { sentBefore = before; stopped = { i, why: "the call was cancelled", env: fail("cancelled", "not_executed") }; break; }
        let env: Envelope;
        const given = VIEW_KEYS.filter((k) => Object.hasOwn(args, k) && !(OWN_PAGING[tool] ?? []).includes(k));
        if (tool === "sequence") {
          env = fail("A sequence cannot contain another sequence.", "bad_request");
        } else if (given.length > 0) {
          env = fail(`Step ${i}: ${given.join(", ")} in args would shape this step's answer; view options go next to calls, not inside a step.`, "bad_request");
        } else {
          try {
            const resolved = resolveRefs(args, results, i, (v, ref) => {
              if (hasSecret(core, v)) throw new SonbalError("bad_request", `$ref "${ref}": a $ref carries a registered key; keys are not passed between steps.`);
            }) as Record<string, unknown>;
            ran++;
            sent.push(i);
            running = { i, tool };
            // A step that answers now (needs_decision) answers the sequence, naming the step; the sequence goes on.
            env = await toolset.run(tool, resolved, { ...base, via: "sequence", sequenceId, ...stepCall(t, `step ${i + 1}/${n}: ${tool}`) });
          } catch (e) {
            env = e instanceof SonbalError
              ? fail(e.message, e.cause, e.extra as Record<string, unknown>)
              : fail(`step ${i} failed: ${e instanceof Error ? e.message : String(e)}`, "plugin_error");
          }
        }
        results[i] = env;
        running = undefined;
        items.push(stepItem(i, tool, env));
        if (!env.ok && (!optional || ALWAYS_STOP.has(String(env.cause)))) {
          sentBefore = before;
          stopped = { i, why: `step ${i} (${tool}) failed${typeof env.cause === "string" ? `: ${env.cause}` : ""}${typeof env.error === "string" ? `: ${env.error}` : ""}`, env };
        }
      }
      for (let i = results.length; i < n; i++) items.push({ i, tool: steps[i]!.tool, ok: false, cause: "not_executed" });
      const out: Envelope = {
        ok: stopped === undefined,
        sequence_id: sequenceId,
        ran,
        ...(stopped !== undefined ? { stopped_at: stopped.i, stopped_because: stopped.why, ...stopFields(stopped.i, sentBefore, stopped.env) } : {}),
        data: items,
      };
      return withMain(await withLastScreen(core, out, steps, results, t), []);
    },
  };
}

/** The screen a sequence left behind on a phone, unless a step after its last press showed it. */
async function withLastScreen(core: Core, out: Envelope, steps: readonly Step[], results: ReadonlyArray<Envelope | undefined>, t: ToolCtx): Promise<Envelope> {
  for (let i = results.length - 1; i >= 0; i--) {
    if (results[i]?.ok !== true) continue;
    const { tool, args } = steps[i]!, inner = tool === "use" ? args.name ?? args.tool : tool;
    const s = typeof inner === "string" ? screenStep(core, inner) : undefined;
    if (s === undefined) continue;
    return s.pressed ? withScreen(out, await screenAfter(core, s.def, { session: t.session.info, ...(t.call ? { signal: t.call.signal } : {}) })) : out;
  }
  return out;
}

/**
 * Cause and advice of a stopped sequence. `sent` are the steps that were actually sent before the stop. With none, the
 * stopped step's own cause and advice stand (not_executed: safe to send again). Otherwise earlier steps took effect:
 * the answer never promises a safe resend. not_executed becomes upstream_error with "send only the steps from here on";
 * any other cause keeps the step's own advice (approval_result, audit_query) after a note on what ran.
 */
function stopFields(at: number, sent: number[], env: Envelope): Record<string, unknown> {
  const cause = (typeof env.cause === "string" ? env.cause : "bad_request") as Cause;
  const own = Array.isArray(env.next_steps) ? env.next_steps as unknown[] : [];
  if (sent.length === 0) {
    return { error: `The sequence stopped at step ${at}; no step was sent before it and later steps did not run.`, cause, ...(own.length ? { next_steps: own } : {}) };
  }
  const ran = sent.length === 1 ? `Step ${sent[0]} ran` : `Steps ${sent.join(", ")} ran`;
  const error = `The sequence stopped at step ${at}. ${ran}; later steps did not run.`;
  if (cause === "not_executed") {
    return { error, cause: "upstream_error", next_steps: [`${ran}; send only the steps from ${at} on (check the audit log first).`] };
  }
  return { error, cause, next_steps: [`${ran}.`, ...own] };
}

/** The calls as steps, or why they are not a valid list. */
function parse(calls: unknown): Step[] | string {
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > SEQUENCE_MAX) {
    return `sequence takes 1 to ${SEQUENCE_MAX} calls, got ${Array.isArray(calls) ? calls.length : "none"}.`;
  }
  const steps: Step[] = [];
  for (const [i, c] of calls.entries()) {
    if (!isRecord(c) || typeof c.tool !== "string" || c.tool === "") return `Call ${i} needs a "tool" name.`;
    if (c.args !== undefined && !isRecord(c.args)) return `Call ${i}: "args" must be an object.`;
    if (c.optional !== undefined && typeof c.optional !== "boolean") return `Call ${i}: "optional" must be true or false.`;
    steps.push({ tool: bareName(c.tool), args: (c.args as Record<string, unknown> | undefined) ?? {}, optional: c.optional === true });
  }
  return steps;
}
