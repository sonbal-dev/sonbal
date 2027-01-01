// batch: several reads in one call, run in parallel. Each item goes through the normal pipeline (limits, cache,
// audit, redaction), so a failing item fails alone. The list of results is what the view options page over.
import { bareName } from "../names.js";
import type { Envelope, ViewOptions } from "../../core/types.js";
import { stepCall, withMain, type ToolSpec, type Toolset } from "../toolset.js";
import { fail } from "./common.js";
import { withRowNames } from "./row-names.js";
import { DEFAULT_MAX_CHARS, HARD_MAX_CHARS, narrow, notAllIn, numbersIn, rowsOf, tabled } from "../../core/envelope.js";
import { withFormat } from "../../core/save.js";
import { whereProblem } from "../../core/where.js";
import { isRecord } from "../../core/util.js";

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
/** A list a little over the limit is no reason to answer nothing: it runs in groups of BATCH_MAX. */
const BATCH_MOST = 2 * BATCH_MAX;
const READS_ONLY = "batch runs reads only; use send or the tool itself";

/**
 * Transport details dropped from each item; every other answer field stays (failures carry their own advice, and
 * annotations such as tried, coverage, as_of, adjusted or provider_note say what the data is and where it came from).
 */
const DROP = new Set(["ok", "data", "endpoint", "params", "retrieved_at", "elapsed_ms", "cached", "upstream", "effect", "http_status", "paging", "_images"]);
const NO_IMAGES = "image blocks are returned only when read_url or read_image is called on its own, not inside batch";

/** An item written as use("<tool>", {args}) is that tool's own item: judged and narrowed under its own name. */
function named(given: unknown): unknown {
  const c = isRecord(given) && typeof given.tool === "string" ? { ...given, tool: bareName(given.tool) } : given;
  if (!isRecord(c) || c.tool !== "use" || !isRecord(c.args) || typeof c.args.tool !== "string" || (c.args.args !== undefined && !isRecord(c.args.args))) return c;
  const { tool, args, ...beside } = c.args;
  return { ...c, tool: bareName(tool as string), args: { ...beside, ...(args as Record<string, unknown> | undefined) } };
}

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
      + "For large sets pass save (a .csv, .json or .ndjson file name) next to calls: the results list goes to the workspace and only a summary comes back; in a .csv the rows of all the calls are one table, each row beginning with the arguments that differ between the calls. An item of 30 rows or more has numbers: the sum, mean, lowest and highest of its columns.",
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
      const calls = (a.calls as unknown[]).map(named);
      if (calls.length < 1 || calls.length > BATCH_MOST) {
        return fail(`batch takes 1 to ${BATCH_MAX} calls, got ${calls.length}.`, "bad_request", {
          next_steps: [`Split the calls into groups of at most ${BATCH_MAX}.`],
        });
      }
      const documents = calls.filter((c) => isRecord(c) && typeof c.tool === "string" && DOCUMENT_TOOLS.has(c.tool)).length;
      // The other items together count as one more document, so that a long page leaves room for them.
      const share = Math.floor((t.view?.max_chars || DEFAULT_MAX_CHARS) / Math.max(1, documents + (documents > 0 && documents < calls.length ? 1 : 0)));
      // As on its own, a provider's rows come as a table when shorter; a file and options that name row keys get the rows.
      const v = t.view;
      const tables = t.via === undefined && v?.fmt !== "json" && !v?.save && !v?.fields?.length && Object.keys(v?.where ?? {}).length === 0;
      const one = async (c: unknown, i: number): Promise<Record<string, unknown>> => {
        const tool = isRecord(c) && typeof c.tool === "string" ? c.tool : undefined;
        if (tool === undefined) return stepItem(i, "", fail(`Call ${i} needs a "tool" name.`, "bad_request"));
        const all = isRecord(c) ? c.args : undefined;
        // How long and in what form an item is shown is the whole batch's: a guess at it inside an item costs no answer.
        const loose = isRecord(all) && !DOCUMENT_TOOLS.has(tool) ? ["max_chars", "fmt"].filter((k) => Object.hasOwn(all, k)) : [];
        const args = loose.length > 0 ? Object.fromEntries(Object.entries(all as Record<string, unknown>).filter(([k]) => !loose.includes(k))) : all;
        if (args !== undefined && !isRecord(args)) return stepItem(i, tool, fail(`Call ${i}: "args" must be an object.`, "bad_request"));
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
        // The rows of a page's table are narrowed where they are read.
        const pageTable = document && typeof args?.table === "string";
        const inner = args ? Object.fromEntries(Object.entries(args).filter(([k]) => !ITEM_KEYS.includes(k) || (pageTable && k !== "save"))) : {};
        const ask = (a: Record<string, unknown>): Promise<Envelope> => toolset.run(tool, a, { ...t, mode: "get", via: "batch", ...stepCall(t, `item ${i + 1}/${calls.length}: ${tool}`) });
        let run = await ask(inner);
        const rest = pageTable ? undefined : toolset.forWhere(tool, run, args?.where, inner);
        if (rest !== undefined) { const whole = await ask(rest); if (whole.ok) run = whole; }
        // The item's fields and where are kept back from get, which names the columns of candles for them.
        if (tool === "get" && args !== undefined) run = withRowNames(run, String(inner.path), toolset.connectorDef(String(inner.connector)), Object.fromEntries(Object.entries(args).filter(([k]) => ITEM_KEYS.includes(k))) as ViewOptions);
        const env = pageTable ? run : narrow(run, args?.fields as string[] | undefined, args?.where as Record<string, unknown> | undefined);
        if (typeof args?.save === "string" && args.save.trim() !== "") return stepItem(i, tool, await toolset.saveItem(env, withFormat(args.save, document && !pageTable), t));
        const numbers = document || v?.save ? undefined : numbersIn(env);
        if (!document) return { ...stepItem(i, tool, tables ? tabled(env) : env), ...(numbers !== undefined ? { numbers } : {}), ...(loose.length > 0 ? { batch_note: `${loose.join(", ")} not used here: it goes next to calls, for the whole batch` } : {}) };
        const own = (k: string): number | undefined => (typeof args?.[k] === "number" ? args[k] as number : undefined);
        return stepItem(i, tool, toolset.documentPart(env, { offset: own("offset") ?? 0, ...(own("max_chars") !== undefined ? { max_chars: own("max_chars")! } : { max_chars: share, whole: true }) }));
      };
      const whole: Array<Record<string, unknown>> = [];
      for (let at = 0; at < calls.length; at += BATCH_MAX) whole.push(...await Promise.all(calls.slice(at, at + BATCH_MAX).map((c, i) => one(c, at + i))));
      const items = v?.save || v?.offset || v?.fields?.length || Object.keys(v?.where ?? {}).length > 0 ? whole
        : fitItems(whole, Math.min(v?.max_chars || DEFAULT_MAX_CHARS, HARD_MAX_CHARS), (x, max) => toolset.itemPart(x, max));
      const ok = items.some((x) => x.ok);
      const flat = ok && /\.csv$/i.test(v?.save?.trim() ?? "") ? oneTable(items, calls) : undefined;
      if (flat !== undefined) return withMain({ ok, data: flat.rows, ...(flat.note !== undefined ? { note: flat.note } : {}) }, []);
      // The item list is the collection the view options page over, whatever its items hold.
      return withMain({
        ok,
        ...(ok ? {} : { error: "Every call failed; see data[].", cause: items.find((x) => typeof x.cause === "string")?.cause ?? "bad_request" }),
        data: items,
      }, []);
    },
  };
}

/**
 * The rows of every item under one heading, for a .csv: the list of items has each answer's rows in one cell, which is no
 * table. A row starts with the arguments that tell the items apart (region, month, symbol). Undefined when an answer
 * that worked has no rows; the items that failed are named in the note.
 */
function oneTable(items: Array<Record<string, unknown>>, calls: unknown[]): { rows: Record<string, unknown>[]; note?: string } | undefined {
  const argsOf = (c: unknown): Record<string, unknown> => (isRecord(c) && isRecord(c.args) ? { ...(isRecord(c.args.params) ? c.args.params : {}), ...c.args } : {});
  const args = calls.map(argsOf);
  const keys = [...new Set(args.flatMap((a) => Object.keys(a)))].filter((k) => !ITEM_KEYS.includes(k)
    && args.every((a) => a[k] === undefined || typeof a[k] !== "object") && new Set(args.map((a) => a[k])).size > 1);
  const rows: Record<string, unknown>[] = [];
  const failed: string[] = [];
  for (const [n, item] of items.entries()) {
    if (item.ok !== true) { failed.push(`call ${n} (${String(item.tool)}): ${String(item.error ?? "failed").slice(0, 200)}`); continue; }
    const own = rowsOf({ ok: true, data: item.data } as Envelope);
    if (own === undefined) return undefined;
    const label = Object.fromEntries(keys.filter((k) => args[n]![k] !== undefined).map((k) => [k, args[n]![k]]));
    for (const r of own) rows.push({ ...(keys.length > 0 ? label : { call: n }), ...r });
  }
  return { rows, ...(failed.length > 0 ? { note: `not in the file: ${failed.join("; ")}` } : {}) };
}

const ITEM_MIN = 2000;

/**
 * Items that do not fit together: the long ones are cut to an equal part of the room, so that every item is seen. The
 * list was cut after the first long item before, and an answer that was there read as one that was not asked for.
 */
export function fitItems(items: Array<Record<string, unknown>>, max: number, cut: (item: Record<string, unknown>, max: number) => Record<string, unknown>): Array<Record<string, unknown>> {
  const sizes = items.map((x) => JSON.stringify(x).length), room = Math.floor(max * 0.97) - 300;
  if (sizes.reduce((a, b) => a + b, 0) <= room) return items;
  // The equal part grows by what the short items (and the pages of read_url, cut already) leave.
  let long = items.map((_, i) => i).filter((i) => items[i]!.data !== undefined && !(typeof items[i]!.data === "string" && items[i]!.page !== undefined)), part = 0;
  for (;;) {
    const rest = room - sizes.reduce((a, b, i) => a + (long.includes(i) ? 0 : b), 0);
    part = Math.floor(rest / Math.max(1, long.length));
    const next = long.filter((i) => sizes[i]! > part);
    if (next.length === long.length || next.length === 0) break;
    long = next;
  }
  if (part < ITEM_MIN) return items;   // too many long ones for one answer: paged by whole items, as before
  return items.map((x, i) => {
    if (!long.includes(i) || sizes[i]! <= part) return x;
    const { page, truncated, ...rest } = cut(x, part - 200) as { page?: Record<string, unknown>; truncated?: Record<string, unknown> } & Record<string, unknown>;
    const at = typeof page?.next_offset === "number" ? ` with offset: ${page.next_offset}` : "";
    return {
      ...rest, ...(page ? { page: { list_path: page.list_path, returned: page.returned, total: page.total, ...(page.numbers !== undefined ? { numbers: page.numbers } : {}) } } : {}), ...(truncated ? { truncated: { chars_returned: truncated.chars_returned, chars_total: truncated.chars_total } } : {}),
      cut: `shortened so that every item of this batch is seen${page?.numbers !== undefined ? "; page.numbers has the sum, mean, lowest and highest of all its rows" : ""}. The rest: call ${String(x.tool)} on its own${at}, or batch with fields inside its args, or a larger max_chars`,
    };
  });
}

export function stepItem(i: number, tool: string, env: Envelope): Record<string, unknown> {
  const out: Record<string, unknown> = { i, tool, ok: env.ok };
  for (const [k, v] of Object.entries(env)) if (!DROP.has(k) && !Object.hasOwn(out, k) && v !== undefined) out[k] = v;
  if (Array.isArray(env._images) && env._images.length > 0) out.images_note = NO_IMAGES;
  // What says that more follows, or is missing, is no transport detail: without it the first part looks whole.
  const upstream = isRecord(env.upstream) ? env.upstream : {}, part = notAllIn(env);
  for (const k of ["more_follows", "rows_missing"]) if (upstream[k] !== undefined) out[k] = upstream[k];
  if (part !== undefined) out.not_all = part;
  if (env.data !== undefined) out.data = env.data;
  return out;
}
