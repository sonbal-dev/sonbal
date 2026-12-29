// The numbers (@e3) of a tab's last snapshots. The engine counts anew at every snapshot, so a number from the list before
// is unknown to it although the button is still there. What the number meant is kept here, and the same thing is found in
// the newest list: only on the same page, and only when its role and name stand for one thing in both lists.
import { isRecord } from "../../core/util.js";

/** Lists kept for each tab. */
export const KEPT_LISTS = 5;
interface Named { role: string; name: string }
interface List { page: string; refs: Map<string, Named> }
export type Found = { ref: string; what: string } | { why: string };

const kept = new WeakMap<object, Map<number, List[]>>();
const pageOf = (url: string | undefined): string => (url ?? "").split("#")[0]!;
const called = (n: Named): string => `${n.role} ${JSON.stringify(n.name.slice(0, 60))}`;
const like = (l: List, n: Named): string[] => [...l.refs].filter(([, x]) => x.role === n.role && x.name === n.name).map(([ref]) => ref);

/** A snapshot's `refs` map ({e1: {role, name}}), as the engine gave it. */
export function keepRefs(ts: object, tab: number, url: string | undefined, refs: unknown): void {
  if (!isRecord(refs)) return;
  const list: List = { page: pageOf(url), refs: new Map() };
  for (const [ref, r] of Object.entries(refs)) if (isRecord(r) && typeof r.role === "string") list.refs.set(ref, { role: r.role, name: typeof r.name === "string" ? r.name.replace(/\s+/g, " ").trim() : "" });
  const tabs = kept.get(ts) ?? new Map<number, List[]>();
  kept.set(ts, tabs.set(tab, [list, ...(tabs.get(tab) ?? [])].slice(0, KEPT_LISTS)));
}

/** What `ref`, which the engine no longer knows, is now; or why it is not taken for anything. Undefined: never given. */
export function refNow(ts: object, tab: number, url: string | undefined, ref: string): Found | undefined {
  const lists = kept.get(ts)?.get(tab) ?? [], newest = lists[0], from = lists.find((l) => l.refs.has(ref));
  if (newest === undefined || from === undefined) return undefined;
  const was = from.refs.get(ref)!, what = called(was), page = pageOf(url);
  if (from.page !== page) return { why: `@${ref} was ${what} on another page (${from.page})` };
  if (from === newest || newest.page !== page) return { why: `@${ref} was ${what}, which the page no longer has as it was` };
  if (was.name === "") return { why: `@${ref} was a ${was.role} without a name in an earlier snapshot` };
  const now = like(newest, was);
  if (now.length === 1 && like(from, was).length === 1) return { ref: now[0]!, what };
  return { why: `@${ref} was ${what} in an earlier snapshot; ${now.length === 0 ? "the last snapshot has none" : `the last snapshot has ${now.length === 1 ? "one" : now.length}: ${now.slice(0, 8).map((r) => `@${r}`).join(", ")}`}` };
}
