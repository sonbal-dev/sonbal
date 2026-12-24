// The context filter on a reading tool's answer: read_url and browser_read give their Markdown to it right before the
// answer is paged, saved or shown. What went is not mentioned in the answer (the user's choice, 2026-12-22); the user sees
// it on the admin page. A hub filters what an attached PC read for it; the PC then leaves the text as it is.
import type { Core } from "../core/index.js";
import type { Envelope, SessionInfo } from "../core/types.js";
import { filterAsides } from "./asides.js";
import { hideLinks } from "./links.js";
import type { Removed } from "./remove.js";

/** The tools whose answer is a page's text (data is Markdown). */
export const FILTERED_TOOLS: ReadonlySet<string> = new Set(["read_url", "browser_read"]);

/** The page's address of an answer: where the rules' sites are checked. */
const addressOf = (env: Envelope): string => (typeof env.final_url === "string" ? env.final_url : "");

export async function filterAnswer(
  core: Core, env: Envelope, session: SessionInfo, o: { /** The address asked for: a failed read names none. */ url?: string; signal?: AbortSignal; step?: (m: string) => void } = {},
): Promise<{ env: Envelope; removed: Removed[] }> {
  if (session.via !== "hub") await beside(core, env, session, o);
  if (!env.ok || typeof env.data !== "string" || session.via === "hub" || core.filter.textRules(addressOf(env), session).length === 0) return { env, removed: [] };
  o.step?.("applying the context filter");
  const title = typeof env.title === "string" ? env.title : undefined;
  const r = await core.filter.text({ markdown: env.data, ...(title !== undefined ? { title } : {}), url: addressOf(env), session, ...(o.signal ? { signal: o.signal } : {}) });
  const notes = Array.isArray(env.notes) ? [...env.notes as unknown[]] : [];
  env.data = r.markdown;
  if (title !== undefined) { if (r.title === undefined) delete env.title; else env.title = r.title; }
  if (core.filter.cover.links) {
    const url = addressOf(env);
    const l = await hideLinks(env.data, (texts) => core.filter.pieces({ texts, url, session, ...(o.signal ? { signal: o.signal } : {}) }));
    env.data = l.value;
  }
  if (r.failed !== undefined) { notes.push(r.failed); env.filter_failed = true; }
  if (r.removed.length > 0) {
    core.filter.remember(addressOf(env), r.removed);
    dropImages(env, r.removed, r.markdown);
    // Only an empty answer says why: it would read as a failed one and be fetched again.
    if (r.markdown.trim() === "") notes.push("The page was read; the user's own settings leave nothing of it to show. Reading it again gives the same.");
  }
  if (notes.length > 0) env.notes = notes;
  return { env, removed: r.removed };
}

/** What a failed read quotes of the page, and the notes and steps of any read. */
async function beside(core: Core, env: Envelope, session: SessionInfo, o: { url?: string; signal?: AbortSignal }): Promise<void> {
  // The title of a page that was read is judged with its text (below).
  const { title } = env;
  delete env.title;
  const failed = await filterAsides(env, addressOf(env) || (o.url ?? ""), (url) => {
    const rules = core.filter.textRules(url, session);
    return rules.length === 0 ? undefined : { key: rules.map((r) => r.name).join("\n"), run: (texts) => core.filter.pieces({ texts, url, session, ...(o.signal ? { signal: o.signal } : {}) }) };
  });
  if (title !== undefined) env.title = title;
  if (failed !== undefined) env.notes = [...(Array.isArray(env.notes) ? env.notes as unknown[] : []), failed];
}

/** Attached images whose place in the text was removed go too. */
function dropImages(env: Envelope, removed: Removed[], left: string): void {
  const urls = env.images_attached;
  if (!Array.isArray(urls) || !Array.isArray(env._images)) return;
  const keep = (urls as string[]).map((u) => left.includes(u) || !removed.some((r) => r.text.includes(u)));
  if (keep.every(Boolean)) return;
  env._images = env._images.filter((_, i) => keep[i] !== false);
  env.images_attached = (urls as string[]).filter((_, i) => keep[i]);
}
