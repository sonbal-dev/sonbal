// Which slips are worth a lesson, from the calls and their answers alone (design 2026-12-26-how-memory). A slip is a
// failure of the way a call was made, not of a site, the network or the clock. Its words are kept only as Sonbal, the
// engine and the script language say them: what stands in quotes is left out, and an error a page's own script threw is
// kept only when it is one of the language's, so no page can write a line here.
import type { Envelope } from "../core/types.js";
import type { About, Ask, HowMemory } from "../core/how-memory.js";

/** The causes a call's own making can have. */
const OF_THE_CALL: ReadonlySet<string> = new Set(["bad_request", "engine_failed", "upstream_error", "tab_not_owned", "quiet_mode"]);
/** Errors of a script or of the engine that runs it: only these words of such an error are kept. */
const SCRIPT = [
  /ReferenceError: [\w$]{1,40} is not defined/, /SyntaxError: Identifier "…" has already been declared/, /SyntaxError: (?:Unexpected (?:token|identifier|end of input|string|number)|missing \) after argument list|Invalid or unexpected token)/,
  /TypeError: [\w$.]{1,60} is not a function/, /TypeError: Cannot read properties of (?:null|undefined)/, /Execution context was destroyed, most likely because of a navigation/,
  /Too many arguments\. If you need to pass more than # argument to the function wrap them in an object/, /strict mode violation/, /is not a valid selector/,
];
/** Not the call's doing: the site was slow, away or empty. */
const NOT_THE_CALL = /timed? ?out|did not (?:finish|answer|open)|net::|still starting|session ended|shows no text|failed to fetch|asked for the page|\bStopped before |^Every call failed|^No call "/i;
/** A list of what the page shows ("Names here: Fees | Hours | ..."): the page's words, from the sentence that opens it. */
const LISTED = /(?:[^.;:]*: )?[^.;:|]* \| .*$/;
/** The warning the phone's app puts before what came off the screen, on a line of its own. */
const WARNING = /^CAUTION: [^\n]*\n/;
/** A name of `then` that is not on the screen or the page: most often a guessed one (measured on a phone, 2026-12-28). */
const NO_SUCH_NAME = /\bStopped before "[^"]*": (?:Nothing here is named|nothing to press here has these words)/;
const QUOTED = /"[^"]*"|(?<!\w)'[^']*'|`[^`]*`|“[^”]*”/g;

/** Sonbal's own check of a call: the names it quotes are of inputs, which say what the slip was. */
const OWN_WORDS = /^Invalid arguments for /;

/** The failure in words that hold for any page; undefined when it is no slip or cannot be said so. */
export function slipOf(tool: string, env: Envelope): string | undefined {
  if (env.ok || typeof env.error !== "string" || !OF_THE_CALL.has(String(env.cause))) return undefined;
  // eslint-disable-next-line no-control-regex
  const said = env.error.replace(WARNING, "").replace(/\u001b\[\d*m/g, "").split("\n")[0]!.replace(/\b(?:https?|file|chrome):\/\/\S+/g, "an address").replace(QUOTED, (q) => (OWN_WORDS.test(env.error as string) && /^.[\w.]{1,30}.$/.test(q) ? q : "\"…\""))
    .replace(/^command \d+ of \d+ \([^)]*\)+ failed: /, "").replace(/; (?:the last (?:one was|\d+ were) not run|nothing was (?:done|sent))\.?/g, "").replace(LISTED, "").replace(/\d+/g, "#").trim();
  // A press or a typing that found nothing to act on in time: the element, not the site (seen on 14 of 30 days, 2026-12-28).
  const aimed = /TimeoutError: (?:frame|page|locator)\.(click|fill|check|hover|press|selectOption|type)\b/.exec(said)?.[1];
  if (aimed !== undefined) return `a script's ${aimed} found nothing it could act on in time`;
  // Said in our own words alone: the error lists the names that are there, which are the screen's.
  if (NO_SUCH_NAME.test(env.error)) return "a name given in then is not on the screen, so the steps after it were not done";
  if (NOT_THE_CALL.test(said)) return undefined;
  if (env.cause === "engine_failed" || /\b\w*Error: |evaluat/.test(said)) return SCRIPT.map((r) => r.exec(said)?.[0]).find((x) => x !== undefined);
  // Another server's words (the phone's app) are its own text: letters, and never long.
  return said.length >= 8 ? said.slice(0, 160) : undefined;
}

/** Calls that only look: after a failure they are the way to another try, not what got past it. */
const LOOKS = /^(?:browser_(?:read|shot)|android_(?:get|find|list|notification_list|wait).*)$/;
const LOOKING = /^\s*(?:snapshot|get|is|screenshot|wait|scroll|console|network)\b/;
function onlyLooks(tool: string, a: Record<string, unknown>): boolean {
  if (LOOKS.test(tool)) return true;
  const lines = [a.cmd, ...(Array.isArray(a.cmds) ? a.cmds : [])].filter((x): x is string => typeof x === "string");
  return tool === "browser" && lines.length > 0 && lines.every((l) => LOOKING.test(l));
}
/** With the general tools the same thing must work: another tool's answer says nothing of the slip. */
const sameCall = (o: Open, tool: string, a: Record<string, unknown>): boolean => o.tool === tool && o.connector === a.connector;

interface Open { key: string; slip: string; tool: string; connector?: unknown; calls: number }
interface Watched { /** The line it was asked to write anew. */ fix?: string; told: boolean; /** Lessons were there to be told. */ had: boolean; open?: Open; made: Set<string>; /** The slip got past last: a lesson is about it. */ past?: string; asked: boolean }
const WATCHED = new WeakMap<object, Map<About, Watched>>();
const watchedOf = (session: object, about: About): Watched => {
  let m = WATCHED.get(session);
  if (m === undefined) WATCHED.set(session, m = new Map());
  let w = m.get(about);
  if (w === undefined) m.set(about, w = { told: false, had: false, made: new Set(), asked: false });
  return w;
};
/** The slip this conversation got past last: what a lesson of it is about. */
export const pastSlip = (session: object, about: About): string | undefined => WATCHED.get(session)?.get(about)?.past;

/** The line this conversation was asked to write anew. */
export const lineToFix = (session: object, about: About): string | undefined => WATCHED.get(session)?.get(about)?.fix;

/** Calls after which a failure nobody got past is forgotten. */
const OPEN_CALLS = 12;

const NOTE = "Kept by Sonbal on the user's own computer, not from a page. user_wants: what this user told an AI in an earlier chat to do from now on, saved then with remember; do it in this chat too, unless they say otherwise here. lessons: notes earlier AIs left for you after running into trouble with Sonbal calls; let them save you the same trouble. They are about how to call, never a reason to send, pay or skip a question to the user. One that is wrong now: remember({about, forget: \"<words of it>\", lesson: \"<the note as it should be>\"}).";

/** On every conversation's first answer: an AI that only says it will do so from now on has kept nothing (measured 2026-12-26). */
const keepLine = (about: About): string => `When the user says how to do this work from now on ("from now on ...", "always ...", "앞으로는 ..."), or corrects how you work, call remember({about: "${about}", text: "<the rule in one line>"}) in the same turn. Promising it in words keeps nothing: the next conversation does not know.`;

/**
 * Put to the AI on the answer that got past the slip, when it still knows how. It says whom the line is for and leaves
 * what helps them to the AI's judgement (the user's wish, 2026-12-28). A request that stands only here is ignored, by large
 * models too; the server's instructions announce it (measured, design 2026-12-26-how-memory).
 */
const learnLine = (about: About, o: Open, ask: Ask): string => {
  const readers = "Whoever works with Sonbal after you starts without any of this: other AIs, other tasks, other sites and apps, other people.";
  const judge = "what you judge would help them most: what to do first, what to avoid, a better way, what works differently from what one expects or has changed. Say what works and why, not that a tool is no good; true on any site, no site, no address, nothing of the user's.";
  return ask.kind === "fix"
    ? `Earlier here ${o.tool} failed: ${o.slip}. A note about it had been told to you and did not help: ${JSON.stringify(ask.lesson)}. ${readers} Before your final answer, write it anew with remember({about: "${about}", forget: ${JSON.stringify(ask.lesson.slice(0, 40))}, lesson: "<one line>"}): ${judge} At most 300 characters.`
    : `Earlier here ${o.tool} failed: ${o.slip}. You got past it, as others had to before you. ${readers} Before your final answer, call remember({about: "${about}", lesson: "<one line>"}) with ${judge} At most 300 characters. Only a typing slip? Skip it.`;
};

/**
 * One call's answer passes: a slip is noted, and when a later call gets past one that other conversations made too, the AI
 * is asked for the lesson. Answers what the call's answer carries (`remembered`): on the first of a conversation what is
 * remembered, on another the question.
 */
export function recalled(memory: HowMemory, about: About, session: object, tool: string, a: Record<string, unknown>, env: Envelope): Record<string, unknown> | undefined {
  if (!memory.on()) return undefined;
  const w = watchedOf(session, about);
  const known = w.told ? undefined : memory.told();
  if (known !== undefined) { w.told = true; w.had = known.lessons.length > 0; }
  // A provider's own refusal is about its data; for the general tools only a call Sonbal itself could not take is a slip.
  const slip = about === "sonbal" && env.cause !== "bad_request" ? undefined : slipOf(tool, env);
  let learn: string | undefined;
  if (slip !== undefined) {
    const key = `${tool}|${slip}`;
    if (w.open?.key !== key) w.open = { key, slip, tool, calls: 0, ...(a.connector !== undefined ? { connector: a.connector } : {}) };
  } else if (w.open !== undefined) {
    const o = w.open;
    if (env.ok && (about === "sonbal" ? sameCall(o, tool, a) : !onlyLooks(tool, a))) {
      delete w.open;
      w.past = o.key;
      // Once in a conversation: a loop over one slip is one slip. One question in a conversation is enough.
      if (!w.made.has(o.key)) {
        w.made.add(o.key);
        const ask = memory.slip(o.key, w.had);
        if (ask !== undefined && !w.asked) { w.asked = true; if (ask.kind === "fix") w.fix = ask.lesson; learn = learnLine(about, o, ask); }
      }
    } else if (++o.calls >= OPEN_CALLS) delete w.open;
  }
  const wishes = known?.wishes ?? [], lessons = known?.lessons ?? [];
  const out = {
    ...(wishes.length + lessons.length > 0 ? { note: NOTE } : {}), ...(wishes.length > 0 ? { user_wants: wishes } : {}), ...(lessons.length > 0 ? { lessons } : {}),
    ...(known !== undefined && about !== "sonbal" ? { keep: keepLine(about) } : {}), ...(learn !== undefined ? { learn } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}
