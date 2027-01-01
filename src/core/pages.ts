// all: true (design 6.10 "fetch everything"): follows a connector's declared paging (7.2 `paginate`) and merges the
// pages' lists into the first page's answer. Every page is its own pipeline call, so limits, cache, audit, redaction
// and effect checks apply per page; this module only decides what to ask next and when to stop. A set that was cut
// short is never shown as complete: pages.complete is false, with the reason and how to continue.
import type { PaginateDecl } from "../connectors/schema.js";
import { splitPath } from "../connectors/paths.js";
import { getPath } from "../connectors/template.js";
import { num } from "./annotate.js";
import { wildcard } from "./effects.js";
import { ofItsOwnCount, putAt } from "./envelope.js";
import { SonbalError, type CallerRequest, type Envelope, type QueryPairs } from "./types.js";
import { isRecord } from "./util.js";

/** How the note of an answer begins whose provider said that nothing matched (an errors rule with no_data). */
export const NOTHING_MATCHED = "nothing matched: ";

export const MAX_PAGES_DEFAULT = 50;
export const MAX_PAGES_LIMIT = 500;

export type Stopped =
  | "short_page" | "empty_page" | "no_cursor" | "total_reached" | "not_paged"   // complete (empty_page: unless a total says otherwise)
  | "repeated_cursor" | "repeated_page" | "max_pages" | "failed" | "aborted" | "no_list";

export interface PagesInfo {
  fetched: number;                     // pages whose rows are in data
  complete: boolean;
  stopped: Stopped;
  items: number;                       // rows in the merged list
  total?: number;                      // the answer's own total row count, when the connector declares where it is
  next?: { param: string; value: string };
  failed?: { cause: unknown; error: unknown; retry_in_s?: unknown; audit_id?: unknown };
  note?: string;
  hint?: string;
  cached_pages?: number;               // pages answered from the cache (0 when the set was fetched fresh)
  audit_ids: string[];
}

/** The steps of a declared path in this answer; "*" is the one key that stands there, whatever its name (경기데이터드림 puts the rows under the name of the service). */
function stepsIn(data: unknown, declared: string): string[] {
  if (declared === ".") return [];
  let cur = data;
  return declared.split(".").map((k) => {
    const only = k === "*" && isRecord(cur) ? Object.keys(cur) : [], key = only.length === 1 ? only[0]! : k;
    cur = (isRecord(cur) || Array.isArray(cur)) && Object.hasOwn(cur, key) ? (cur as Record<string, unknown>)[key] : undefined;
    return key;
  });
}

/**
 * The rows at a dot path: a list, or one record when an XML-born answer holds a single row as an object. "" or null
 * counts as no rows only on the list key itself or on its parent (data.go.kr answers `items: ""` for `items.item`
 * when nothing matched), never for the whole body. undefined when the path is not there.
 */
function rowsAt(data: unknown, path: string[]): unknown[] | undefined {
  if (path.length === 0) return Array.isArray(data) ? data : undefined;
  let cur = data;
  for (let i = 0; i < path.length; i++) {
    const k = path[i]!;
    // A number in the path is a place in a list (SttsApiTblData.1.row).
    if (!(isRecord(cur) || Array.isArray(cur)) || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
    if (cur === "" || cur === null) return i >= path.length - 2 ? [] : undefined;
  }
  if (Array.isArray(cur)) return cur;
  if (isRecord(cur)) return [cur];
  return undefined;
}

/** A cheap fingerprint of a page: its length and its first and last rows (a page the API repeats matches it). */
function fingerprint(rows: unknown[]): string | undefined {
  return rows.length > 0 ? `${rows.length}:${JSON.stringify(rows[0])}:${JSON.stringify(rows[rows.length - 1])}` : undefined;
}

const lastValue = (pairs: QueryPairs, name: string): string | undefined => pairs.filter(([k]) => k === name).at(-1)?.[1];

/** The caller's pairs with `set` replacing every pair of the same names; repeated names stay repeated. */
function withValues(pairs: QueryPairs, set: Record<string, string>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of pairs) {
    if (Object.hasOwn(set, k)) { out[k] = set[k]!; continue; }   // in its place: the first page is then the request already answered
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return { ...out, ...set };
}

/** Whether `path` is one the connector pages (every path when paginate.paths is not set). */
export function pagedPath(pg: PaginateDecl, path: string): boolean {
  return pg.paths === undefined || pg.paths.some((p) => wildcard(p).test(path));
}

interface Stop { stopped: Stopped; complete: boolean; next?: string; failed?: PagesInfo["failed"]; note?: string }

/**
 * Fetches pages through `call` until the set ends or a limit is reached. A failure of the first page is returned as
 * it is; a later failure keeps the pages before it. `aborted` is checked before each new page. When the first page
 * was fetched fresh, every later page is asked with `fresh` (skip the cache), so the set never mixes a fresh page
 * with an older cached copy of the next one.
 */
export async function fetchAll(
  req: CallerRequest, pg: PaginateDecl, max: number, call: (r: CallerRequest, fresh: boolean) => Promise<Envelope>, aborted: () => boolean, atLeast?: number,
): Promise<Envelope> {
  const split = splitPath(req.path, req.params);
  if (!pagedPath(pg, split.path)) {
    // A path the connector does not page answers whole: one plain call, as the caller gave it.
    const env = await call(req, false);
    if (!env.ok) return env;
    // Not declared as paged is no proof that it is whole: the answer may count more rows than it holds.
    const rows = rowsAt(env.data, stepsIn(env.data, pg.items)), more = rows === undefined ? undefined : ofItsOwnCount(env.data, rows);
    const info: PagesInfo = {
      fetched: 1, complete: more === undefined, stopped: "not_paged", items: rows?.length ?? 0, ...(more?.total !== undefined ? { total: more.total } : {}),
      cached_pages: env.cached === true ? 1 : 0, audit_ids: typeof env.audit_id === "string" ? [env.audit_id] : [],
    };
    return { ...env, pages: info, pages_note: more === undefined ? "this path does not page; the answer is whole as sent" : `all: true does not follow the pages of this path: this is one page, ${more.here} of ${more.total} rows. Ask for the next with the API's own page arguments` };
  }
  const given = (name: string): string | undefined => lastValue(split.params, name);
  const asked = pg.size_param !== undefined ? given(pg.size_param) : undefined, few = asked !== undefined && atLeast !== undefined && Number(asked) < atLeast;
  const sizeGiven = few ? undefined : asked;
  const size = few ? atLeast : sizeGiven !== undefined ? num(sizeGiven) ?? undefined : pg.size;
  const sizeKnown = size !== undefined && Number.isInteger(size) && size > 0;
  // Declared defaults (e.g. a stable sort) and the declared size are sent only when the caller chose none.
  const fixed: Record<string, string> = {};
  for (const [k, v] of Object.entries(pg.defaults ?? {})) if (given(k) === undefined) fixed[k] = v;
  if (pg.size_param !== undefined && sizeGiven === undefined && size !== undefined) fixed[pg.size_param] = String(size);
  const sizeShown = pg.size_param !== undefined && sizeKnown ? `${pg.size_param}=${size}` : undefined;

  const first = given(pg.param);
  let cur: string | undefined = first;
  if (pg.type !== "cursor") {
    const n = first !== undefined ? Number(first) : pg.start ?? (pg.type === "page" ? 1 : 0);
    if (!Number.isInteger(n) || n < 0) {
      throw new SonbalError("bad_request", `${pg.param}=${first} is not a whole number, so all: true cannot count pages from it.`, {
        next_steps: [`Give ${pg.param} as a whole number, or leave it out to start at the first ${pg.type === "page" ? "page" : "row"}.`],
      });
    }
    cur = String(n);
  }
  // Rows before the caller's starting point, so a total count still ends a set that did not start at the beginning.
  // For pages it is counted with the rows the server really put on the first page (it may cap the size asked for).
  let before = pg.type === "offset" ? Number(cur) : 0;
  const pagesBefore = pg.type === "page" ? Math.max(0, Number(cur) - (pg.start ?? 1)) : 0;
  const seen = new Set<string>(cur !== undefined && pg.type === "cursor" ? [cur] : []);
  let path: string[] = [];
  const merged: unknown[] = [];
  const envs: Envelope[] = [];
  let total: number | undefined;
  let prevKey: string | undefined;
  let stop: Stop;

  for (let k = 1; ; k++) {
    if (k > 1 && aborted()) { stop = { stopped: "aborted", complete: false, ...(cur !== undefined ? { next: cur } : {}) }; break; }
    const page = { ...fixed, ...(cur !== undefined ? { [pg.param]: cur } : {}) };
    const fresh = k > 1 && envs[0]?.cached !== true;
    const env = await call({ ...req, path: split.path, params: withValues(split.params, page) }, fresh);
    if (!env.ok) {
      if (k === 1) return env;
      stop = {
        stopped: "failed", complete: false, ...(cur !== undefined ? { next: cur } : {}),
        failed: { cause: env.cause, error: env.error, ...(env.retry_in_s !== undefined ? { retry_in_s: env.retry_in_s } : {}), audit_id: env.audit_id },
      };
      break;
    }
    if (k === 1) path = stepsIn(env.data, pg.items);
    const none = typeof env.note === "string" && env.note.includes(NOTHING_MATCHED);
    const rows = rowsAt(env.data, path) ?? (none && k > 1 ? [] : undefined);
    if (rows === undefined) {
      // The provider said that nothing matched, or counts none: that is all of it, not a set cut short.
      if (k === 1 && (none || (pg.total !== undefined && num(getPath(env.data, stepsIn(env.data, pg.total).join("."))) === 0))) {
        return { ...env, pages: { fetched: 1, complete: true, stopped: "empty_page", items: 0, cached_pages: env.cached === true ? 1 : 0, audit_ids: typeof env.audit_id === "string" ? [env.audit_id] : [] } satisfies PagesInfo };
      }
      if (k === 1) {
        const info: PagesInfo = {
          fetched: 1, complete: false, stopped: "no_list", items: 0, cached_pages: env.cached === true ? 1 : 0,
          audit_ids: typeof env.audit_id === "string" ? [env.audit_id] : [],
          hint: `No list at "${pg.items}" in the answer, so all: true could not follow its pages; data is the first page as the API sent it. `
            + `If this path is paged, page it with ${pg.param} yourself.`,
        };
        return { ...env, pages: info };
      }
      stop = {
        stopped: "failed", complete: false, ...(cur !== undefined ? { next: cur } : {}),
        failed: { cause: "upstream_error", error: `Page ${k} has no list at "${pg.items}".`, audit_id: env.audit_id },
      };
      break;
    }
    const key = fingerprint(rows);
    if (k > 1 && key !== undefined && key === prevKey) {
      stop = { stopped: "repeated_page", complete: false, note: `Page ${k} repeated page ${k - 1} (the API may ignore ${pg.param} on this path), so paging stopped.` };
      break;
    }
    if (k === 1 && pagesBefore > 0) before = pagesBefore * (rows.length > 0 ? rows.length : sizeKnown ? size! : 0);
    prevKey = key;
    envs.push(env);
    for (const r of rows) merged.push(r);   // a page may hold 100,000 rows, more than one call takes as arguments
    if (pg.total !== undefined) total = num(getPath(env.data, stepsIn(env.data, pg.total).join("."))) ?? total;
    const got = before + merged.length;

    let next: string | undefined;
    if (pg.type === "page") next = String(Number(cur) + 1);
    else if (pg.type === "offset") next = String(Number(cur) + rows.length);
    else {
      const v = getPath(env.data, pg.next!);
      next = v === undefined || v === null || v === "" || typeof v === "object" ? undefined : String(v);
    }

    let s: Stop | undefined;
    if (total !== undefined && got >= total) s = { stopped: "total_reached", complete: true };
    else if (rows.length === 0) {
      if (total !== undefined) {
        s = { stopped: "empty_page", complete: false, note: `The answer gives total ${total}, got ${got}: an empty page came before the total was reached.` };
      } else if (pg.type === "cursor" && next !== undefined && !seen.has(next)) {
        // A cursor API that still hands out a new cursor may have more.
        s = { stopped: "empty_page", complete: false, next, note: "An empty page came with a new cursor." };
      } else s = { stopped: "empty_page", complete: true };
    } else if (pg.type !== "cursor" && sizeKnown && rows.length < size! && total === undefined) {
      // With a total not yet reached, a short page is a server cap, not the end: go on.
      s = { stopped: "short_page", complete: true };
    } else if (pg.type === "cursor" && next === undefined) s = { stopped: "no_cursor", complete: true };
    else if (pg.type === "cursor" && seen.has(next!)) {
      s = { stopped: "repeated_cursor", complete: false, note: `The API returned a cursor already used (${next}), so paging stopped to avoid a loop.` };
    } else if (k >= max) s = { stopped: "max_pages", complete: false, ...(next !== undefined ? { next } : {}) };
    if (s) { stop = s; break; }
    if (next !== undefined) seen.add(next);
    cur = next;
  }

  const info: PagesInfo = {
    fetched: envs.length, complete: stop.complete, stopped: stop.stopped, items: merged.length,
    ...(total !== undefined ? { total } : {}),
    ...(stop.next !== undefined ? { next: { param: pg.param, value: stop.next } } : {}),
    ...(stop.failed ? { failed: stop.failed } : {}),
    cached_pages: envs.filter((e) => e.cached === true).length,
    audit_ids: envs.map((e) => e.audit_id).filter((id): id is string => typeof id === "string"),
  };
  if (!stop.complete) info.hint = hintOf(stop, pg, envs.length, max, sizeShown);

  const base = envs[0]!;
  const last = envs[envs.length - 1]!;
  const out: Envelope = { ...base, data: putAt(base.data, path, merged) };
  const elapsed = envs.reduce((sum, e) => sum + (typeof e.elapsed_ms === "number" ? e.elapsed_ms : 0), 0);
  if (base.elapsed_ms !== undefined) out.elapsed_ms = elapsed;
  out.cached = envs.every((e) => e.cached === true);
  if (last.upstream !== undefined) out.upstream = last.upstream;
  out.pages = info;
  return out;
}

function hintOf(stop: Stop, pg: PaginateDecl, fetched: number, max: number, sizeShown: string | undefined): string {
  const parts: string[] = [];
  if (stop.failed) parts.push(`Page ${fetched + 1} failed (${String(stop.failed.cause)}): ${String(stop.failed.error)}`);
  else if (stop.stopped === "max_pages") parts.push(`Stopped at max_pages (${max}) with more pages likely.`);
  else if (stop.stopped === "aborted") parts.push("The caller stopped waiting, so no further page was asked for.");
  if (stop.note) parts.push(stop.note);
  parts.push(`data holds the ${fetched} page${fetched === 1 ? "" : "s"} fetched; it is not the whole set.`);
  if (stop.next !== undefined) {
    const retry = stop.failed?.retry_in_s !== undefined ? ` after ${String(stop.failed.retry_in_s)} s` : "";
    const also = sizeShown !== undefined ? ` and ${sizeShown}` : "";
    const raise = stop.stopped === "max_pages" ? `, or raise max_pages (up to ${MAX_PAGES_LIMIT})` : "";
    parts.push(`To continue, call again${retry} with ${pg.param}=${stop.next}${also} and all: true${raise}; keep the other parameters the same.`);
  }
  return parts.join(" ");
}
