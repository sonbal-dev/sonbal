// Which slips are worth remembering, from the calls and their answers alone (design 2026-12-26-how-memory). A slip is a
// failure of the way a call was made, not of a site, the network or the clock. Its words are kept only as Sonbal, the
// engine and the script language say them: what stands in quotes is left out, and an error a page's own script threw is
// kept only when it is one of the language's, so no page can write a line here.
import type { Envelope } from "../core/types.js";
import type { About, HowMemory } from "../core/how-memory.js";

/** The causes a call's own making can have. */
const OF_THE_CALL: ReadonlySet<string> = new Set(["bad_request", "engine_failed", "upstream_error", "tab_not_owned", "quiet_mode"]);
/** Errors of a script or of the engine that runs it: only these words of such an error are kept. */
const SCRIPT = [
  /ReferenceError: [\w$]{1,40} is not defined/, /SyntaxError: Identifier "…" has already been declared/, /SyntaxError: (?:Unexpected (?:token|identifier|end of input|string|number)|missing \) after argument list|Invalid or unexpected token)/,
  /TypeError: [\w$.]{1,60} is not a function/, /TypeError: Cannot read properties of (?:null|undefined)/, /Execution context was destroyed, most likely because of a navigation/,
  /Too many arguments\. If you need to pass more than # argument to the function wrap them in an object/, /strict mode violation/, /is not a valid selector/,
];
/** Not the call's doing: the site was slow, away or empty. */
const NOT_THE_CALL = /timed? ?out|did not (?:finish|answer|open)|net::|still starting|session ended|shows no text|failed to fetch|asked for the page|^(?:Done: .*)?Stopped before /i;
/** A list of what the page shows ("Names here: Fees | Hours | ..."): the page's words, from the sentence that opens it. */
const LISTED = /(?:[^.;:]*: )?[^.;:|]* \| .*$/;
const QUOTED = /"[^"]*"|(?<!\w)'[^']*'|`[^`]*`|“[^”]*”/g;

/** The failure in words that hold for any page; undefined when it is no slip or cannot be said so. */
export function slipOf(tool: string, env: Envelope): string | undefined {
  if (env.ok || typeof env.error !== "string" || !OF_THE_CALL.has(String(env.cause))) return undefined;
  // eslint-disable-next-line no-control-regex
  const said = env.error.replace(/\u001b\[\d*m/g, "").split("\n")[0]!.replace(/\b(?:https?|file|chrome):\/\/\S+/g, "an address").replace(QUOTED, "\"…\"")
    .replace(/^command \d+ of \d+ \([^)]*\)+ failed: /, "").replace(/; (?:the last (?:one was|\d+ were) not run|nothing was (?:done|sent))\.?/g, "").replace(LISTED, "").replace(/\d+/g, "#").trim();
  if (NOT_THE_CALL.test(said)) return undefined;
  if (env.cause === "engine_failed" || /\b\w*Error: |evaluat/.test(said)) return SCRIPT.map((r) => r.exec(said)?.[0]).find((x) => x !== undefined);
  // Another server's words (the phone's app) are its own text: letters, and never long.
  return said.length >= 8 ? said.slice(0, 160) : undefined;
}

const clean = (s: string): string => s.replace(/\b(?:https?|file|chrome):\/\/\S+/g, "<address>").replace(QUOTED, "\"…\"").replace(/@e\d+/g, "@ref").replace(/\d+/g, "#");
/** A call that worked, as a pattern: its commands or what its code used, never its words. */
export function shapeOf(tool: string, a: Record<string, unknown>): string {
  const lines = [a.cmd, ...(Array.isArray(a.cmds) ? a.cmds : [])].filter((x): x is string => typeof x === "string");
  if (lines.length > 0) return `${tool} ${lines.slice(0, 3).map((l) => { const c = clean(l); return c.startsWith("eval") ? "eval <code>" : c.slice(0, 50); }).join(" ; ")}`;
  if (typeof a.code === "string") return `${tool} with ${[...new Set([...a.code.matchAll(/\b(page\.\w+|\.(?:evaluate|locator|getByRole|getByText|waitFor\w*))\(/g)].map((m) => m[1]!.replace(/^\./, "")))].slice(0, 4).join(", ") || "other code"}`;
  return typeof a.action === "string" ? `${tool} ${clean(a.action)}` : tool;
}

interface Watched { told: boolean; open?: { key: string; slip: string; tool: string; step?: string }; made: Set<string> }
const WATCHED = new WeakMap<object, Map<About, Watched>>();
const watchedOf = (session: object, about: About): Watched => {
  let m = WATCHED.get(session);
  if (m === undefined) WATCHED.set(session, m = new Map());
  let w = m.get(about);
  if (w === undefined) m.set(about, w = { told: false, made: new Set() });
  return w;
};

const NOTE = "Kept by Sonbal on the user's own computer, not from a page. user_wants: what this user told an AI in an earlier chat to do from now on, saved then with remember; do it in this chat too, unless they say otherwise here. slips: mistakes in Sonbal calls that came back, and what worked. remember({about}) lists them, forget takes one out.";

/** On every conversation's first answer: an AI that only says it will do so from now on has kept nothing (measured 2026-12-26). */
const keepLine = (about: About): string => `When the user says how to do this work from now on ("from now on ...", "always ...", "앞으로는 ..."), or corrects how you work, call remember({about: "${about}", text: "<the rule in one line>"}) in the same turn. Promising it in words keeps nothing: the next conversation does not know.`;

/**
 * One call's answer passes: a slip is noted, the call that worked after it says what to do instead. Answers what is
 * remembered, for the first answer of a conversation to carry (`remembered`).
 */
export function recalled(memory: HowMemory, about: About, session: object, tool: string, a: Record<string, unknown>, env: Envelope): Record<string, unknown> | undefined {
  if (!memory.on()) return undefined;
  const w = watchedOf(session, about);
  // What earlier conversations left, before this call adds to it.
  const known = w.told ? undefined : memory.told();
  w.told = true;
  const slip = slipOf(tool, env);
  if (slip !== undefined) {
    const step = Array.isArray(env.next_steps) ? env.next_steps.find((s): s is string => typeof s === "string") : undefined;
    w.open = { key: `${tool}|${slip}`, slip, tool, ...(step !== undefined ? { step: clean(step).slice(0, 200) } : {}) };
  } else if (env.ok && w.open !== undefined) {
    const o = w.open;
    delete w.open;
    // Once in a conversation: a loop over one slip is one slip.
    if (!w.made.has(o.key)) { w.made.add(o.key); memory.slip(o.key, `${o.tool} failed: ${o.slip}. ${o.step !== undefined ? `Do: ${o.step}` : `What worked next: ${shapeOf(tool, a)}`}`); }
  }
  if (known === undefined) return undefined;
  return { ...(known.wishes.length + known.slips.length > 0 ? { note: NOTE } : {}), ...(known.wishes.length > 0 ? { user_wants: known.wishes } : {}), ...(known.slips.length > 0 ? { slips: known.slips } : {}), keep: keepLine(about) };
}
