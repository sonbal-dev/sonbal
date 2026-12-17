import type { Budget } from "../../core/calls.js";
import type { Config } from "../../core/config.js";
import type { SessionInfo } from "../../core/types.js";

/**
 * The time budget for one session's calls. The client name is lower-cased and cut at " via " (an attached session is
 * named "<client> via <pc>"); the longest configured key that is a prefix of it wins, otherwise `default`.
 */
export function budgetFor(info: Pick<SessionInfo, "client" | "route">, config: Config): Budget {
  const table = config.calls.budget;
  // A remote (hub, OAuth) session is named by what the client chose to call itself, which says nothing about its
  // timeouts: it always gets the default budget, never a named client's.
  const name = info.route === "remote" ? "" : (info.client.split(" via ")[0] ?? "").trim().toLowerCase();
  let best: string | undefined;
  for (const key of Object.keys(table)) {
    const k = key.toLowerCase();
    if (k === "default" || !name.startsWith(k)) continue;
    if (best === undefined || k.length > best.length) best = key;
  }
  const entry = table[best ?? "default"] ?? DEFAULT_ENTRY;
  return { waitMs: entry.wait_s * 1000, answerMs: entry.answer_s * 1000 };
}

// Only reached when a user config removed `default` (the merge keeps it, so this is a guard).
const DEFAULT_ENTRY = { wait_s: 20, answer_s: 50 };
