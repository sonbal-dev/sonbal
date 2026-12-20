// batch: several reads in one call, run in parallel. Each item goes through the normal pipeline (limits, cache,
// audit, redaction), so a failing item fails alone. The list of results is what the view options page over.
import type { Envelope } from "../../core/types.js";
import { stepCall, withMain, type ToolSpec, type Toolset } from "../toolset.js";
import { fail, isPlain } from "./common.js";
import { DEFAULT_MAX_CHARS, narrow, whereProblem } from "../../core/envelope.js";

const VIEW_KEYS = ["offset", "fields", "where", "fmt", "max_chars", "save"];
/** View options an item may carry: they narrow that item's own rows (its answer is not paged on its own). */
const ITEM_KEYS = ["fields", "where", "save"];
/**
 * Tools whose answer is a document paged by characters (read_url): inside batch each item is cut to a part of its own,
 * by the item's own offset and max_chars, or else to an equal share of the batch's max_chars, so a batch of pages is a
 * look at each of them, not the first page or two in full.
 */
const DOCUMENT_TOOLS = new Set(["read_url"]);
const PART_KEYS = ["offset", "max_chars"];

export const BATCH_MAX = 20;
const READS_ONLY = "batch runs reads only; use send or the tool itself";

/**
 * Transport details dropped from each item; every other answer field stays (failures carry their own advice, and
 * annotations such as tried, coverage, as_of, adjusted or provider_note say what the data is and where it came from).
 */
const DROP = new Set(["ok", "data", "endpoint", "params", "retrieved_at", "elapsed_ms", "cached", "upstream", "effect", "http_status", "paging", "_images"]);
const NO_IMAGES = "image blocks are returned only when read_url or read_image is called on its own, not inside batch";

export function batchTool(toolset: Toolset): ToolSpec {
  return {
    name: "batch",
    description: `Run up to ${BATCH_MAX} reads at once, in parallel: batch({"calls": [{"tool": "get", "args": {...}}, {"tool": "fred_series", "args": {...}}]}). `
      + "Each call is get or a connector's read tool (any tool name, also one not in your tool list); writes are refused per item. "
      + "Answer: data is a list of {i, tool, ok, data, source, audit_id, cause, error, ...} with each answer's own notes (tried, coverage, as_of, etc.; "
      + "transport details such as endpoint and retrieved_at are left out); one failing item does not fail the others. "
      + "fields and where inside a call's args narrow that item's rows (its answer says narrowed); save inside a call's args writes that item's answer to its own file and returns only its summary; "
      + "the results list is paged by whole items (offset, max_chars, fmt, save go next to calls, not inside a call; fields and where next to calls act on the results list); "
      + "a read_url item is cut to a part of its text: its own max_chars and offset in its args, else an equal share of the batch's max_chars, with its own page.next_offset; "
      + "each page reruns the calls (cheap for cached reads). all: true (and max_pages) go inside a call's args: that item fetches every page and carries pages. "
      + "For large sets pass save (a .csv, .json or .ndjson file name) next to calls: the results list goes to the workspace and only a summary comes back.",
    input: {
      calls: {
        type: "array", required: true, items: { type: "object" },
        description: `1 to ${BATCH_MAX} items {tool, args?}.`,
      },
    },
    readOnly: true,
    view: true,
    auditArgs: [],             // calls carry the inner tools' arguments; the inner calls are audited on their own
    async handler(a, t) {
      const calls = a.calls as unknown[];
      if (calls.length < 1 || calls.length > BATCH_MAX) {
        return fail(`batch takes 1 to ${BATCH_MAX} calls, got ${calls.length}.`, "bad_request", {
          next_steps: [`Split the calls into groups of at most ${BATCH_MAX}.`],
        });
      }
      const documents = calls.filter((c) => isPlain(c) && typeof c.tool === "string" && DOCUMENT_TOOLS.has(c.tool)).length;
      const share = Math.floor((t.view?.max_chars || DEFAULT_MAX_CHARS) / Math.max(1, documents));
      const items = await Promise.all(calls.map(async (c, i) => {
        const tool = isPlain(c) && typeof c.tool === "string" ? c.tool : undefined;
        if (tool === undefined) return stepItem(i, "", fail(`Call ${i} needs a "tool" name.`, "bad_request"));
        const args = isPlain(c) ? c.args : undefined;
        if (args !== undefined && !isPlain(args)) return stepItem(i, tool, fail(`Call ${i}: "args" must be an object.`, "bad_request"));
        // batch itself is read-only but would nest without a bound; every other tool is judged by its own read-only status.
        if (tool === "batch" || toolset.readOnlyOf(tool) === false) return stepItem(i, tool, fail(READS_ONLY, "bad_request"));
        if (tool === "secret_request") {
          return stepItem(i, tool, fail("secret_request opens a page in the user's browser; call it directly, not in a batch.", "bad_request", {
            next_steps: [`Call secret_request on its own.`],
          }));
        }
        const document = DOCUMENT_TOOLS.has(tool);
        const given = args ? VIEW_KEYS.filter((k) => Object.hasOwn(args, k) && !ITEM_KEYS.includes(k) && !(document && PART_KEYS.includes(k))) : [];
        if (given.length) {
          return stepItem(i, tool, fail(`Call ${i}: ${given.join(", ")} in an item's args would be dropped; paging options apply to the whole batch (fields and where may go inside a call).`, "bad_request", {
            next_steps: [`Put ${given.join(", ")} next to "calls" in the batch arguments (they page the list of results), not inside a call.`],
          }));
        }
        const whereBad = whereProblem(args?.where);
        if (whereBad !== undefined) return stepItem(i, tool, fail(`Call ${i}: ${whereBad}.`, "bad_request"));
        // The caller's session is passed on, so a remote session stays remote; mode get keeps the item a read. An item
        // that answers now (needs_decision) answers the batch, naming the item; the other items go on. Items run in
        // parallel, so their progress steps interleave and running_step shows the last-started item's extras.
        const inner = args ? Object.fromEntries(Object.entries(args).filter(([k]) => !ITEM_KEYS.includes(k))) : {};
        const run = await toolset.run(tool, inner, { ...t, mode: "get", via: "batch", ...stepCall(t, `item ${i + 1}/${calls.length}: ${tool}`) });
        const env = document ? run : narrow(run, args?.fields as string[] | undefined, args?.where as Record<string, unknown> | undefined);
        if (typeof args?.save === "string" && args.save.trim() !== "") return stepItem(i, tool, await toolset.saveItem(env, args.save, t));
        if (!document) return stepItem(i, tool, env);
        const own = (k: string): number | undefined => (typeof args?.[k] === "number" ? args[k] as number : undefined);
        return stepItem(i, tool, toolset.documentPart(env, { offset: own("offset") ?? 0, max_chars: own("max_chars") ?? share }));
      }));
      const ok = items.some((x) => x.ok);
      // The item list is the collection the view options page over, whatever its items hold.
      return withMain({
        ok,
        ...(ok ? {} : { error: "Every call failed; see data[].", cause: items.find((x) => typeof x.cause === "string")?.cause ?? "bad_request" }),
        data: items,
      }, []);
    },
  };
}

export function stepItem(i: number, tool: string, env: Envelope): Record<string, unknown> {
  const out: Record<string, unknown> = { i, tool, ok: env.ok };
  for (const [k, v] of Object.entries(env)) if (!DROP.has(k) && !Object.hasOwn(out, k) && v !== undefined) out[k] = v;
  if (Array.isArray(env._images) && env._images.length > 0) out.images_note = NO_IMAGES;
  if (env.data !== undefined) out.data = env.data;
  return out;
}
