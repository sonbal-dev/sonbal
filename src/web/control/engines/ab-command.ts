// agent-browser command lines (B2 Task 16, pure): POSIX-shell word rules, the global flags Sonbal owns, and the commands
// the daemon takes before the engine does (screenshot, download, dialog, open, eval, tab, and fill, type, keyboard and
// press with a secret placeholder, which the gate types) or refuses (session, batch, close, the commands that act outside
// the session, a placeholder anywhere else). Nothing here touches a browser.
import { scrollUntilOf, type ScrollUntil } from "../scroll-until.js";
import { emulationOf, type Emulation } from "../viewport.js";
import { SonbalError } from "../../../core/types.js";
import { hasPlaceholder } from "../secret-text.js";
import type { EntryMode } from "../secret-input.js";
import type { ShotOptions } from "../shot.js";

/** The most commands one browser call takes (cmds). */
export const CMDS_MAX = 50;

/**
 * Global options of agent-browser 0.45.1 (its help: 55 under "Options", 10 under "Authentication"), plus the short forms.
 * Sonbal sets the session, the tab pin, the connection and the profile itself, so none may come from a command line.
 * The snapshot options (-i -c -d -s) are command options and stay allowed. The `--flag=value` forms are matched in
 * `globalFlag`, not listed.
 */
export const AB_GLOBAL_FLAGS: readonly string[] = [
  "--session", "--namespace", "--executable-path", "--extension", "--init-script", "--enable", "--args", "--user-agent",
  "--proxy", "--proxy-bypass", "--ignore-https-errors", "--ca-cert", "--no-ca-cert", "--use-system-ca", "--allow-file-access",
  "--hide-scrollbars", "--provider", "--device", "--json", "--annotate", "--screenshot-dir", "--screenshot-quality",
  "--screenshot-format", "--input-mode", "--headed", "--webgpu", "--no-webmcp", "--no-auto-connect", "--cdp", "--cdp-headers",
  "--pin-tab", "--no-pin-tab", "--color-scheme", "--download-path", "--content-boundaries", "--max-output", "--allowed-domains",
  "--capture", "--action-policy", "--confirm-actions", "--confirm-interactive", "--idle-timeout", "--engine", "--no-auto-dialog",
  "--relaunch", "--model", "--verbose", "--quiet", "--config", "--debug", "--version",
  // New in 0.45.1
  "--capabilities", "--max-sessions", "--observe", "--smooth-scrolling",
  // Authentication
  "--profile", "--restore", "--restore-save", "--restore-check-url", "--restore-check-text", "--restore-check-fn",
  "--session-name", "--state", "--auto-connect", "--headers",
  // Short forms
  "-p", "-v", "-q", "-V",
];

const GLOBAL_SET = new Set(AB_GLOBAL_FLAGS);

export interface AbCommand {
  line: string;
  argv: string[];
  verb: string;
}

const bad = (message: string): SonbalError => new SonbalError("bad_request", message);

const inSelector = (word: string): boolean => /\[[\w:-]+[~|^$*]?=$|:[a-z-]+\($/.test(word);
/** Where the quote at `at` closes (with a flag after it), when what follows it closes the selector's bracket too. */
function selectorQuote(line: string, at: number): number | undefined {
  const close = line.indexOf(line[at]!, at + 1);
  const after = close > 0 ? /^(\s+[is])?\]|^\)/.exec(line.slice(close + 1)) : null;
  return after === null || line.slice(at, close).includes("\\") ? undefined : close + (after[1]?.length ?? 0);
}

/** Splits a command line into words by POSIX-shell rules (see the Task 16 spec), then refuses global flags. */
export function parseCommand(line: string): AbCommand {
  const argv: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      // Outside quotes a backslash makes the next character literal; a lone trailing one stays.
      if (i + 1 < line.length) word += line[i + 1]!;
      else word += "\\";
      inWord = true;
      i += 2;
    } else if ((ch === '"' || ch === "'") && inSelector(word) && selectorQuote(line, i) !== undefined) {
      // iframe[title='Sandpack Preview'], :has-text("Sign in"): the quotes are the selector's own, whose words need them.
      const end = selectorQuote(line, i)!;
      word += line.slice(i, end + 1);
      i = end + 1;
    } else if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < line.length) {
        const c = line[i]!;
        if (c === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) {
          word += line[i + 1]!;
          i += 2;
        } else if (c === '"') {
          closed = true;
          i++;
          break;
        } else {
          word += c;
          i++;
        }
      }
      if (!closed) throw bad(`unclosed quote at column ${start + 1}; nothing was sent`);
      inWord = true;
    } else if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw bad(`unclosed quote at column ${i + 1}; nothing was sent`);
      word += line.slice(i + 1, end);
      i = end + 1;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) argv.push(word);
      word = "";
      inWord = false;
      i++;
    } else {
      word += ch;
      inWord = true;
      i++;
    }
  }
  if (inWord) argv.push(word);
  if (argv.length === 0) throw bad("the command is empty; nothing was sent");
  for (const [i, w] of argv.entries()) {
    // A selector wait's --state (visible, hidden, attached, detached) is the wait's own, not the global auth state file.
    if (w === "--state" && argv[0] === "wait" && i > 1 && WAIT_STATES.has(argv[i + 1] ?? "")) continue;
    const flag = globalFlag(w);
    if (flag) {
      throw bad(
        `${flag} is set by Sonbal; nothing was sent. The engine takes any word that starts with -- as a flag, quoted or not; text like that can be typed with browser_run`,
      );
    }
  }
  return { line, argv, verb: argv[0]! };
}

function globalFlag(w: string): string | undefined {
  if (!w.startsWith("-")) return undefined;
  if (GLOBAL_SET.has(w)) return w;
  const eq = w.indexOf("=");
  if (eq > 0 && GLOBAL_SET.has(w.slice(0, eq))) return w.slice(0, eq);
  return undefined;
}

export type Intercepted =
  | { kind: "engine" }
  | { kind: "scroll_until"; o: ScrollUntil }
  | { kind: "shot"; o: ShotOptions; of?: string; file?: string }
  | { kind: "download"; ref: string; save?: string }
  | { kind: "dialog"; accept: boolean; text?: string }
  | { kind: "open"; url: string }
  | { kind: "eval"; expression: string }
  | { kind: "tab"; action: string; arg?: string }
  | { kind: "emulate"; e: Emulation }
  /** A wait Sonbal polls itself (FC-08): the engine would hold its daemon for the whole wait. */
  | { kind: "wait"; wait: PageWait }
  /** A secret placeholder in the text of fill, type, keyboard or press: the gate resolves and types it, the engine only focuses `target`. */
  | { kind: "secret"; verb: "fill" | "type" | "keyboard" | "press"; target?: string; text: string; clear: boolean; mode: EntryMode; hints?: string[] }
  | { kind: "refused"; why: string };

const refused = (why: string): Intercepted => ({ kind: "refused", why });

/** What a page wait waits for: text in the page, a truthy expression, an address, or a CSS selector in a state. */
export type PageWait =
  | { mode: "text"; value: string; timeoutMs?: number }
  | { mode: "fn"; value: string; timeoutMs?: number }
  | { mode: "url"; value: string; timeoutMs?: number }
  | { mode: "selector"; value: string; state: "visible" | "hidden" | "attached" | "detached"; timeoutMs?: number };

const WAIT_STATES = new Set(["visible", "hidden", "attached", "detached"]);

/** `wait text Saved`, `wait url /done` and `wait 저장됨` as they are meant: no page has a <text> or a <저장됨> element. */
function plainWait(args: readonly string[]): string[] {
  const flag = args.findIndex((a) => a.startsWith("--"));
  const words = flag < 0 ? args : args.slice(0, flag), rest = flag < 0 ? [] : args.slice(flag);
  if (words.length > 1 && /^(text|url|fn)$/.test(words[0]!)) return [`--${words[0]!}`, words.slice(1).join(" "), ...rest];
  if (words.length > 0 && /^[^\x00-\x7f]/.test(words[0]!)) return ["--text", words.join(" "), ...rest];
  return [...args];
}

/**
 * A wait Sonbal can poll itself, or undefined for the engine's own (milliseconds, which the engine class waits itself;
 * an @ref, which only the engine knows; --load, --download, and anything it does not recognize). agent-browser 0.44 keeps
 * a page's events in a 4,096-event buffer while a command runs and loses the command's answer when it overflows: a page
 * loading at hundreds of network events a second fills it within a long wait.
 */
export function pageWait(given: readonly string[]): PageWait | undefined {
  const args = plainWait(given);
  let mode: PageWait["mode"] | undefined;
  let value: string | undefined;
  let state: string | undefined;
  let timeoutMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = args[i + 1];
    if (a === "--text" || a === "--fn" || a === "--url") {
      if (mode !== undefined || next === undefined) return undefined;
      mode = a.slice(2) as PageWait["mode"]; value = next; i++;
    } else if (a === "--state") {
      if (next === undefined || !WAIT_STATES.has(next)) return undefined;
      state = next; i++;
    } else if (a === "--timeout") {
      if (next === undefined || !/^\d{1,9}$/.test(next)) return undefined;
      timeoutMs = Number(next); i++;
    } else if (a.startsWith("-")) {
      return undefined;
    } else {
      if (mode !== undefined || a.startsWith("@") || /^\d+$/.test(a) || /^(xpath|text|css|id|role)=|^\/\//.test(a)) return undefined;
      mode = "selector"; value = a;
    }
  }
  if (mode === undefined || value === undefined || value === "") return undefined;
  const t = timeoutMs !== undefined ? { timeoutMs } : {};
  if (mode === "selector") return { mode, value, state: (state ?? "visible") as "visible", ...t };
  if (state !== undefined) return undefined;
  return { mode, value, ...t };
}

/**
 * Commands of the pinned agent-browser that do not act on the session's tab through the gate: they change the install,
 * start servers Sonbal does not track, read the machine's own browser profiles, open windows on the user's screen, or
 * send page content to an outside service. Each is refused with its reason and what to use instead. When the pin moves,
 * scripts/agent-browser-help.mjs regenerates the command list: look at every new verb against this group.
 */
const OUTSIDE_SESSION: Record<string, string> = {
  upgrade: "upgrade changes the engine install, which Sonbal keeps pinned (engines.json); nothing was sent. A new version comes with a Sonbal update",
  chat: "chat drives the browser through an outside AI service, which would get the page's content; nothing was sent. Give the commands yourself (snapshot -i, click @ref, fill @ref)",
  mcp: "mcp starts agent-browser's own MCP server, outside Sonbal's checks and audit; nothing was sent. Use the browser tools of this server",
  dashboard: "dashboard starts a local server that Sonbal does not track or close; nothing was sent. browser_tabs status shows the session",
  stream: "stream starts a local server that Sonbal does not track or close; nothing was sent. Take a screenshot to see the tab",
  plugin: "plugin changes agent-browser's plugins, which Sonbal keeps out of the engine; nothing was sent",
  doctor: "doctor checks and repairs the engine install, which Sonbal owns; nothing was sent. browser_tabs status and the CLI's browser status check it",
  device: "device manages iOS simulators on this machine, not the session's tab; nothing was sent",
  skills: "skills manages agent-browser's own skills files, not the session's tab; nothing was sent. help(\"browser\") lists the commands",
  profiles: "profiles reads the machine's Chrome profiles, outside the session; nothing was sent. The session already works in the user's browser",
  window: "window opens a separate browser profile, which the user's own browser does not give; nothing was sent. browser_tabs new <url> opens a tab",
  inspect: "inspect opens DevTools on the user's screen; nothing was sent. browser_tabs show <tab> brings the tab to the front",
};

/** The verbs refused because they act outside the session (help leaves them out of its list). */
export const OUTSIDE_SESSION_VERBS: readonly string[] = Object.keys(OUTSIDE_SESSION);

/** The verbs refused whatever follows them: Sonbal owns them, or they act outside the session. */
const REFUSED_VERBS = new Set(["close", "connect", "install", "session", "batch", "state", "auth", ...OUTSIDE_SESSION_VERBS]);

/** Whether a verb is always refused (help leaves these out of the command list). */
export function refusedVerb(verb: string): boolean {
  return REFUSED_VERBS.has(verb);
}

const PLACEHOLDER_ELSEWHERE = "a secret placeholder goes only in the text of fill, type, keyboard type/inserttext or press; nothing was sent";

/**
 * A line with a placeholder somewhere: it is a secret entry only when the placeholder is in the text word of fill, type,
 * keyboard type/inserttext or press (and in no other word); anything else is refused, so a secret never reaches the engine
 * or a URL, a selector or a script.
 */
function secretEntry(c: AbCommand): Intercepted {
  const args = c.argv.slice(1);
  const only = (text: string | undefined, others: string[]): boolean => text !== undefined && hasPlaceholder(text) && !others.some(hasPlaceholder);
  switch (c.verb) {
    case "fill": {
      const [target, ...rest] = args;
      const text = rest[0] === "--" ? rest[1] : rest[0];
      if (target === undefined || rest.length !== (rest[0] === "--" ? 2 : 1) || !only(text, [target])) return refused(PLACEHOLDER_ELSEWHERE);
      return { kind: "secret", verb: "fill", target, text: text!, clear: true, mode: "insert" };
    }
    case "type": {
      let clear = false;
      const hints: string[] = [];
      const words: string[] = [];
      let literal = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (!literal && a === "--") literal = true;
        else if (!literal && a === "--clear") clear = true;
        else if (!literal && a === "--delay") {
          if (args[i + 1] === undefined || hasPlaceholder(args[i + 1]!)) return refused(PLACEHOLDER_ELSEWHERE);
          i++;
          hints.push("--delay is ignored: the gate types the secret key by key at its own pace");
        } else words.push(a);
      }
      if (words.length !== 2 || !only(words[1], [words[0]!])) return refused(PLACEHOLDER_ELSEWHERE);
      return { kind: "secret", verb: "type", target: words[0]!, text: words[1]!, clear, mode: "keys", ...(hints.length > 0 ? { hints } : {}) };
    }
    case "keyboard": {
      const mode = args[0] === "type" ? "keys" : args[0] === "inserttext" ? "insert" : undefined;
      if (mode === undefined || args.length !== 2 || !only(args[1], [])) return refused(PLACEHOLDER_ELSEWHERE);
      return { kind: "secret", verb: "keyboard", text: args[1]!, clear: false, mode };
    }
    case "press":
      if (args.length !== 1 || !only(args[0], [])) return refused(PLACEHOLDER_ELSEWHERE);
      return { kind: "secret", verb: "press", text: args[0]!, clear: false, mode: "keys" };
    default:
      return refused(PLACEHOLDER_ELSEWHERE);
  }
}

/** Decides who runs a parsed command: the engine, the daemon itself, or nobody. */
/**
 * The expression of `eval`: an expression wholly in one pair of quotes loses those quotes (they are the command line's);
 * any other is taken as written after the verb, so the quotes inside it (a selector in a string) stay. Word splitting
 * would drop them: `querySelector('#a')` became `querySelector(#a)`, a SyntaxError.
 */
function evalExpression(line: string, args: readonly string[]): string {
  const head = /^\s*\S+\s+/.exec(line);
  const rest = head ? line.slice(head[0].length).trimEnd() : "";
  if (rest === "" || (args.length === 1 && wholeQuoted(rest))) return args.join(" ");
  return rest;
}

/** Whether `t` is one quoted string and nothing else: its closing quote (the parser's rules) is its last character. */
function wholeQuoted(t: string): boolean {
  const q = t[0];
  if (q === "'") return t.indexOf("'", 1) === t.length - 1;
  if (q !== '"') return false;
  for (let i = 1; i < t.length; i++) {
    if (t[i] === "\\" && (t[i + 1] === '"' || t[i + 1] === "\\")) { i++; continue; }
    if (t[i] === '"') return i === t.length - 1;
  }
  return false;
}

export function intercept(c: AbCommand): Intercepted {
  if (c.argv.some(hasPlaceholder)) return secretEntry(c);
  const args = c.argv.slice(1);
  switch (c.verb) {
    case "screenshot":
      {
        // agent-browser's own form: screenshot [selector] [path].
        const words = args.filter((a) => !a.startsWith("--"));
        const file = words.find((a) => /\.(?:png|jpe?g|webp)$/i.test(a));
        const of = words.find((a) => a !== file);
        return { kind: "shot", o: args.includes("--full") ? { fullPage: true } : {}, ...(of !== undefined ? { of } : {}), ...(file !== undefined ? { file } : {}) };
      }
    case "download": {
      if (args.length === 0) return { kind: "engine" };
      return args.length > 1 ? { kind: "download", ref: args[0]!, save: args[1]! } : { kind: "download", ref: args[0]! };
    }
    case "dialog":
      if (args[0] === "accept") return args[1] !== undefined ? { kind: "dialog", accept: true, text: args[1] } : { kind: "dialog", accept: true };
      if (args[0] === "dismiss") return { kind: "dialog", accept: false };
      return { kind: "engine" };
    case "open":
    case "goto":
    case "navigate":
      return args.length === 0 ? { kind: "engine" } : { kind: "open", url: args[0]! };
    case "eval":
      return args.length === 0 ? { kind: "engine" } : { kind: "eval", expression: evalExpression(c.line, args) };
    case "scroll": {
      const u = scrollUntilOf(args);
      return typeof u === "string" ? refused(u) : u !== undefined ? { kind: "scroll_until", o: u } : { kind: "engine" };
    }
    case "wait": {
      const w = pageWait(args);
      return w ? { kind: "wait", wait: w } : { kind: "engine" };
    }
    case "set": {
      const e = emulationOf(args);
      return typeof e === "string" ? refused(e) : e !== undefined ? { kind: "emulate", e } : { kind: "engine" };
    }
    case "tab": {
      const a = args[0];
      if (a === undefined || a === "list") return { kind: "tab", action: "list" };
      if (a === "keep") return { kind: "engine" };
      if (a === "new" || a === "close") return args[1] !== undefined ? { kind: "tab", action: a, arg: args[1] } : { kind: "tab", action: a };
      return { kind: "tab", action: "switch", arg: a };
    }
    case "close":
      return refused("use browser_tabs end / close; the session's browser is Sonbal's");
    case "connect":
    case "install":
    case "session":
      return refused(`${c.verb} is set by Sonbal; nothing was sent`);
    case "batch":
      return refused("use cmds (a list of commands) instead; batch would run commands past Sonbal's checks");
    // Ruling (Task 17): these keep the session's login outside Sonbal's vault and audit, in files of the engine's own.
    case "state":
      return refused("state writes or loads the browser's cookies and storage as a file; the session already works in the user's own browser and its logins, so nothing needs saving; nothing was sent");
    case "auth":
      return refused("auth keeps a password in agent-browser's own store, outside Sonbal's vault; nothing was sent. Use browser_login, or fill with {{secret:<site>.password}}");
    default: {
      const why = Object.hasOwn(OUTSIDE_SESSION, c.verb) ? OUTSIDE_SESSION[c.verb] : undefined;
      return why !== undefined ? refused(why) : { kind: "engine" };
    }
  }
}
