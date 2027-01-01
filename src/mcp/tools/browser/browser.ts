// browser (B2 Task 17, design 5 7.1): agent-browser command lines on the browser session's tab. One line (`cmd`) or a list
// (`cmds`, at most 50, run in order, stopping at the first failure). Every line is parsed and checked (ab-command.ts) before
// anything runs, so a bad line anywhere means nothing was sent. The daemon runs some commands itself: screenshot (the
// browser_shot capture), download (a click, then the tab's download), dialog (browser_dialog's answer), open/goto/navigate
// (navigateTab: the bot-check, PDF and file rules), eval (Runtime.evaluate, the page's own error text) and tab (Sonbal's tab
// numbers and current tab). The rest goes to the session's agent-browser (engines/agent-browser.ts). Each command is bounded
// by timeout_ms, and the call by the number of commands × timeout_ms.
import { disguised, hiddenWords, soughtIn } from "../../../web/control/sought.js";
import { isAbsolute, join } from "node:path";
import { watchChooser } from "../../../web/control/file-chooser.js";
import { KEYS_MAX, sendKeys } from "../../../web/control/input.js";
import { googleFileIn } from "../../../web/control/google-doc.js";
import { scrollUntil } from "../../../web/control/scroll-until.js";
import { watchLeaving } from "../../../web/control/leaving.js";
import { DEFAULT_MAX_CHARS, HARD_MAX_CHARS } from "../../../core/envelope.js";
import type { Core } from "../../../core/index.js";
import { SonbalError } from "../../../core/types.js";
import type { ToolSpec } from "../../toolset.js";
import { CMDS_MAX, intercept, parseCommand, type AbCommand, type Intercepted } from "../../../web/control/engines/ab-command.js";
import { agentBrowserOf, lostAnswerSteps } from "../../../web/control/engines/agent-browser.js";
import { resolveLocalPath } from "../../../web/control/local-files.js";
import { INPUT_VERBS } from "../../../web/control/autofill.js";
import { navigateTab, showsBotCheck } from "../../../web/control/navigate.js";
import { enterSecret, refuseSiteOffDevice, resolveFresh, siteWhere } from "../../../web/control/secret-input.js";
import { settled } from "../../../web/control/settled.js";
import { asMeant, chooseTarget, exactFirst, hiddenStep, parseFind, shownFrames } from "../../../web/control/find-target.js";
import { withoutOverlays, withRows } from "../../../web/control/whose.js";
import { alike, fieldsLine, missedText } from "../../../web/control/alike.js";
import { emulate, type Device } from "../../../web/control/viewport.js";
import { loadPlaywright } from "../../../web/browser/session.js";
import { captureTab } from "../../../web/control/shot.js";
import { NotCssSelector, waitInPage, type Probe } from "../../../web/control/page-wait.js";
import { untilAborted } from "../../../web/control/types.js";
import {
  BROWSER_COMMON_INPUT, COMMAND_TIMEOUT_DEFAULT_MS, filterRead, refuseCode, noSessionError, runBrowserCall, toolError,
  type BrowserCallCtx, type BrowserCallOptions, type BrowserResult,
} from "./common.js";
import { quietRefusal } from "../../../web/control/quiet.js";
import { watchPress, type After, type PressWatch } from "../../../web/control/after-press.js";
import { keepRefs, refNow } from "../../../web/control/kept-refs.js";
import { quietOpen, runQuiet } from "../../../web/control/quiet-commands.js";
import { answerDialog } from "./dialog.js";
import { closeTab, listTabs, navigationResult, newTab, quietNavigationResult, useTab } from "./tabs.js";
import { stepsOf, THEN_INPUT, wentOn } from "./then.js";
import { isRecord } from "../../../core/util.js";

/** The fields of an engine output that hold its text, in the order they are looked for (snapshot, get text, get html, eval). */
const TEXT_KEYS = ["snapshot", "text", "html", "result", "value"] as const;
/** Fields of an output beside its text that a paged answer keeps only up to this size (JSON characters). */
const DOC_REST_MAX = 2_000;
const STATUS_STEP = "browser_tabs status shows the session's line and tabs.";
/** How long a clicked button may take to ask for a file. */
const CHOOSER_MS = 1_500;
/** The tabs where `frame <sel>` chose a frame for the engine's commands. */
const chosenFrames = new WeakMap<object, Set<number>>();
function framesOf(ts: object): Set<number> {
  let s = chosenFrames.get(ts);
  if (s === undefined) chosenFrames.set(ts, s = new Set());
  return s;
}
const NEW_PAGE_VERBS: ReadonlySet<string> = new Set(["reload", "back", "forward"]);
/** The engine will not click what a page's own decoration (a ::before of a card, say) lies over, though a user's click works there. */
const COVERED_BY_STYLE = /is covered by <::(?:before|after)>/;
const COVERED_STEP = "The cover is a decoration of the page itself: click the element around it (its card or label), or get box <selector>, then mouse move <x> <y>, mouse down, mouse up.";
/** How long the page may take to name elements like one that was not found. */
const ALIKE_MS = 2_000;
/** How long after a command's deadline its abort comes. */
const BOUND_GRACE_MS = 250;

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`, next ? { next_steps: next } : {});
/** A refusal of the command check as one sentence that says nothing was sent (its own words may say so already). */
const unsent = (message: string): string => (/nothing was (?:sent|done)/.test(message) ? message : `${message}; nothing was sent`);

/** One checked line: its words and who runs it. */
interface Planned { line: string; c: AbCommand; how: Exclude<Intercepted, { kind: "refused" }> }

/** The `tab` command's argument: one of this session's tab numbers (agent-browser's own t1 ids are not Sonbal's). */
const TAB_NUMBER = /^\d+$/;

/** The lines of `cmd` or `cmds`, each parsed and checked: the first bad one is the answer (bad_request), and nothing runs. */
function plan(a: Record<string, unknown>): Planned[] {
  const one = a.cmd !== undefined;
  if (one === (a.cmds !== undefined)) throw bad("pass exactly one of cmd (one command line) or cmds (a list of command lines)");
  let lines: unknown[];
  if (one) lines = [a.cmd];
  else {
    if (!Array.isArray(a.cmds) || a.cmds.length === 0) throw bad("cmds must be a list of 1 to 50 command lines");
    if (a.cmds.length > CMDS_MAX) throw bad(`cmds takes at most ${CMDS_MAX} command lines (got ${a.cmds.length}); send the rest in another call`);
    lines = a.cmds;
  }
  return lines.map((line, i) => {
    const where = one ? "" : `line ${i + 1}: `;
    if (typeof line !== "string" || line.trim() === "") throw bad(`${where}a command line must be a non-empty string`);
    let c: AbCommand;
    try {
      c = parseCommand(line);
      if (c.verb === "find") c = { ...c, argv: asMeant(c.argv) };
    } catch (e) {
      if (e instanceof SonbalError) throw new SonbalError("bad_request", `${where}${unsent(e.message)}`, e.extra);
      throw e;
    }
    const how = intercept(c);
    if (how.kind === "refused") throw new SonbalError("bad_request", `${where}${c.verb}: ${unsent(how.why)}`);
    if (how.kind === "tab" && (how.action === "switch" || how.action === "close") && how.arg !== undefined && !TAB_NUMBER.test(how.arg)) {
      throw new SonbalError("bad_request", `${where}tab takes one of this session's tab numbers (got ${JSON.stringify(how.arg)}); nothing was sent`, {
        next_steps: ["tab list (or browser_tabs list) shows the session's tabs and their numbers."],
      });
    }
    return { line, c, how };
  });
}

/** Whether a call that starts with this command may open the session (and start the browser): only one that opens a page. */
const opensSession = (p: Planned): boolean => p.how.kind === "open" || (p.how.kind === "tab" && p.how.action === "new");

/**
 * A command's own bound: its deadline is `ms` from now, within the call's. The waits that know the deadline end there with
 * their own words (which tab, what did not come); the abort, a moment later, ends whatever does not, and fails only this
 * command.
 */
function bounded(x: BrowserCallCtx, ms: number): { cx: BrowserCallCtx; clear(): void } {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(new SonbalError("unreachable", `the command did not finish within ${ms} ms`, {
    next_steps: [STATUS_STEP, "Call again with a longer timeout_ms if the page is slow."],
  })), ms + BOUND_GRACE_MS);
  timer.unref?.();
  const now = x.ts.session.clock.now();
  return {
    cx: { ...x, deadline: Math.min(x.deadline, now + ms), running: { ...x.running, signal: AbortSignal.any([x.running.signal, c.signal]) } },
    clear: () => clearTimeout(timer),
  };
}

/** What one command answered: its output and what goes beside it in the call's answer. */
interface Ran { output: unknown; images?: BrowserResult["images"]; hints?: string[]; note?: string; next_steps?: string[] }

const fromResult = (r: BrowserResult): Ran => ({
  output: r.data,
  ...(r.images !== undefined ? { images: r.images } : {}),
  ...(r.hints !== undefined ? { hints: r.hints } : {}),
  ...(r.note !== undefined ? { note: r.note } : {}),
  ...(r.next_steps !== undefined ? { next_steps: r.next_steps } : {}),
});

/** The text of an `eval` the page threw: the exception's own description ("TypeError: ..."), never the "Uncaught" prefix. */
function exceptionText(d: Record<string, unknown>): string {
  const ex = d.exception as { description?: unknown; value?: unknown } | undefined;
  if (typeof ex?.description === "string" && ex.description !== "") return ex.description;
  if (ex?.value !== undefined) return `the expression threw ${JSON.stringify(ex.value)}`;
  return typeof d.text === "string" && d.text !== "" ? d.text : "the expression threw";
}

/**
 * The calls' commands, in order (see the file head). `tabOf()` is the tab a command acts on: the call's `tab` for the
 * first that needs one, then the session's current tab (a `tab` command changes it).
 */
class Runner {
  private pending: number | undefined;
  readonly hints: string[] = [];

  /** `atOnce`: what a find looks for was waited for already. */
  constructor(private readonly core: Core, private readonly x: BrowserCallCtx, private readonly atOnce = false) { this.pending = x.tab; }

  /** The tab a command acts on (resolveTab: the given one, else the current, else the fallback with its hint), quiet or not. */
  private resolve(): number {
    const r = this.x.ts.resolveTab(this.pending);
    this.pending = undefined;
    if (r.hint !== undefined) this.hints.push(r.hint);
    return r.tab;
  }

  /** The tab a command acts on; a quiet tab refuses it (B4 Task 7: no engine and no page script runs there; Sonbal's own subset is `quiet()`). */
  private tabOf(): number {
    const tab = this.resolve();
    if (this.x.ts.quiet.isQuiet(tab)) throw quietRefusal();
    return tab;
  }

  /** One command on a quiet tab: Sonbal's own subset (quiet-commands.ts); anything else is quiet_mode there. */
  private async quiet(cx: BrowserCallCtx, tab: number, c: AbCommand): Promise<Ran> {
    const r = await runQuiet(cx.ts, tab, c, { signal: cx.running.signal, deadline: cx.deadline, route: cx.t.session.info.route, core: this.core, running: cx.running });
    return { output: r.data ?? r.output };
  }

  /** The session has no tab a command could act on (none given, none held). */
  private noTab(): boolean {
    return this.pending === undefined && this.x.ts.current() === undefined && this.x.ts.session.ownedTabs().length === 0;
  }

  get tellsChanges(): boolean { return this.core.config.get().browser.tell_changes; }

  /** The tab the next command acts on. */
  get next(): number | undefined { return this.pending ?? this.x.ts.current(); }

  /** The lines of this call begun so far. */
  private lines = 0;

  async run(p: Planned, cx: BrowserCallCtx, ms: number): Promise<Ran> {
    this.lines++;
    const { ts } = cx;
    const s = ts.session;
    const how = p.how;
    switch (how.kind) {
      case "scroll_until": {
        const tab = this.tabOf();
        return { output: await scrollUntil(ts, tab, how.o, { signal: cx.running.signal, deadline: cx.deadline }) };
      }
      case "engine": {
        const tab = this.resolve();
        if (ts.quiet.isQuiet(tab)) return this.quiet(cx, tab, p.c);
        if (p.c.verb === "upload") return { output: await this.upload(cx, this.withAbsoluteUploads(p.c.argv), tab, ms) };
        if (p.c.verb === "keyboard" && /^(?:type|inserttext)$/i.test(p.c.argv[1] ?? "") && (await googleFileIn(ts, tab))?.kind === "sheet") {
          // A cell opens on a key: text put in without one (as the engine types) is gone when the cell is left.
          const text = p.c.argv.slice(2).join(" ");
          if (text !== "" && [...text].length <= KEYS_MAX) {
            await sendKeys(ts, tab, { text, mode: "text" }, { unreported: true, signal: cx.running.signal, deadline: Math.min(cx.deadline, s.clock.now() + ms) });
            return { output: { typed: text } };
          }
        }
        if (p.c.verb === "press" && /^(?=.*\b(?:control|ctrl)\+)(?=.*\balt\+)/i.test(p.c.argv[1] ?? "") && await googleFileIn(ts, tab) !== undefined) {
          // Google's editors take no notice of the key after a Ctrl+Alt shortcut (a heading's): a Shift is that key.
          const output = await this.engine(cx, p.c.argv, tab, ms);
          await this.engine(cx, ["press", "Shift"], tab, ms);
          return { output };
        }
        // The engine's type and keyboard type insert the text without a key event: a page that waits for keys hears nothing.
        const typed = p.c.verb === "type" && p.c.argv.length === 3 ? p.c.argv[2]! : p.c.verb === "keyboard" && p.c.argv[1] === "type" && p.c.argv.length === 3 ? p.c.argv[2]! : undefined;
        if (typed !== undefined && typed !== "" && !/[\n\r\t]/.test(typed)) {
          if (p.c.verb === "type") await this.engine(cx, ["focus", p.c.argv[1]!], tab, ms);
          await this.keys(cx, typed, tab, ms);
          return { output: { typed } };
        }
        if (POINTER_VERBS.has(p.c.verb) || (p.c.verb === "find" && !/^(?:fill|text)$/.test(p.c.argv[3] ?? ""))) await settled(ts, tab, cx.running.signal);
        const ran: Ran = p.c.verb === "find" && !this.inFrame(tab) ? await this.find(cx, p.c.argv, tab, ms)
          // A plain drag jumps from start to end: a list or drop area that follows the pointer never sees it on the way, and nothing is dropped.
          : { output: await this.engine(cx, p.c.verb === "drag" && !p.c.argv.includes("--human") ? [...p.c.argv, "--human"] : this.withAbsoluteUploads(p.c.argv), tab, ms) };
        const filled = p.c.verb === "fill" && p.c.argv.length === 3 ? p.c.argv[2]! : p.c.verb === "find" ? filledBy(p.c.argv) : undefined;
        if (filled !== undefined && filled !== "" && !this.inFrame(tab)) {
          const typable = [...filled].length <= TYPED_MAX && !/[\n\r\t]/.test(filled);
          const now = await this.afterFill(cx, filled, typable, tab, ms);
          if (now?.suggests === true) await this.keys(cx, filled, tab, ms);
          else if (now?.differs === true && isRecord(ran.output) && typeof ran.output.filled === "string") {
            // The focused field may be another one (a date field takes no focus): the filled one itself is asked.
            const held = await this.engine(cx, ["get", "value", p.c.verb === "fill" ? p.c.argv[1]! : ran.output.filled], tab, ms).catch(() => undefined);
            if (isRecord(held) && typeof held.value === "string" && held.value !== filled) return { ...ran, output: { ...ran.output, value_now: held.value.slice(0, 200) } };
          }
        }
        return ran;
      }
      case "shot": {
        const tab = this.tabOf();
        const o = how.of !== undefined ? { ...how.o, fullPage: false, clip: await this.boxOf(cx, how.of, tab, ms) } : how.o;
        const r = await captureTab(ts, tab, o, { signal: cx.running.signal });
        if (how.file !== undefined) r.notes.push(`the image is in this answer; ${how.file} was not written`);
        return {
          output: { tab, width: r.width, height: r.height, scale: r.scale, dpr: r.dpr, css_px: `CSS px = image px ÷ ${r.scale} ÷ ${r.dpr}` },
          images: [{ mime: r.mime, base64: r.base64 }],
          ...(r.notes.length > 0 ? { hints: r.notes } : {}),
        };
      }
      case "download": {
        const tab = this.tabOf();
        const since = s.clock.now();
        await this.engine(cx, ["click", how.ref], tab, ms);
        const done = await ts.downloads.waitFor(tab, { since, deadline: cx.deadline, signal: cx.running.signal });
        return {
          output: { downloaded: done },
          ...(how.save !== undefined ? { hints: [`the file keeps the name the browser gave it (${done.name}) in the file folder; download's path argument (${how.save}) is not used`] } : {}),
        };
      }
      case "dialog": {
        const tab = this.tabOf();
        const d = s.dialogs.open().find((o) => o.tab === tab);
        if (d === undefined) throw bad(`no dialog is open in tab ${tab}`);
        return fromResult(await answerDialog(cx, d.id, { accept: how.accept, ...(how.text !== undefined ? { text: how.text } : {}) }));
      }
      case "open": {
        if (this.noTab()) return fromResult(await newTab(cx, how.url));
        const tab = this.resolve();
        framesOf(ts).delete(tab);
        // A quiet tab, or an address on a quiet site: a bot check that stays is also tried without the debugger (the comparison).
        if (ts.quiet.isQuiet(tab) || ts.quiet.wouldBeQuiet(how.url)) {
          return fromResult(quietNavigationResult(tab, await quietOpen(ts, tab, how.url, { signal: cx.running.signal, deadline: cx.deadline, running: cx.running })));
        }
        return fromResult(navigationResult(tab, await navigateTab(ts, tab, how.url, { deadline: cx.deadline, running: cx.running, waitDownload: ts.waitDownload })));
      }
      case "eval": {
        const tab = this.tabOf();
        if (this.inFrame(tab)) return { output: await this.engine(cx, ["eval", how.expression], tab, ms) };
        const left = Math.max(1, cx.deadline - s.clock.now());
        const r = await untilAborted(s.command(tab, "Runtime.evaluate", { expression: how.expression, returnByValue: true, awaitPromise: true }, { timeoutMs: left }), cx.running.signal) as {
          result?: { type?: string; value?: unknown; description?: string }; exceptionDetails?: Record<string, unknown>;
        };
        if (r.exceptionDetails !== undefined) throw new SonbalError("upstream_error", exceptionText(r.exceptionDetails), { next_steps: ["The page's script threw: check the expression, then call again."] });
        const v = r.result;
        return { output: { result: v === undefined ? null : "value" in v ? v.value : v.type === "undefined" ? null : (v.description ?? null) } };
      }
      case "emulate": {
        const tab = this.tabOf();
        return emulate(ts, tab, how.e, {
          signal: cx.running.signal, timeoutMs: Math.max(1, cx.deadline - s.clock.now()),
          devices: async () => (await loadPlaywright(this.core) as unknown as { devices: Record<string, Device> }).devices,
        });
      }
      case "wait": {
        const tab = this.tabOf();
        // `frame <sel>` chose a frame, which only the engine knows: it waits there.
        if (this.inFrame(tab)) return { output: await this.engine(cx, p.c.argv, tab, ms) };
        const evaluate = async (expression: string, timeoutMs: number): Promise<Probe> => {
          const r = await untilAborted(s.command(tab, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, { timeoutMs }), cx.running.signal) as {
            result?: { value?: unknown }; exceptionDetails?: Record<string, unknown>;
          };
          return r.exceptionDetails !== undefined ? { exception: exceptionText(r.exceptionDetails) } : { value: r.result?.value };
        };
        const sleep = (ms: number, signal?: AbortSignal): Promise<void> => untilAborted(new Promise<void>((r) => { const t = setTimeout(r, ms); (t as { unref?: () => void }).unref?.(); }), signal);
        try {
          return { output: await waitInPage(how.wait, { evaluate, now: () => s.clock.now(), sleep, signal: cx.running.signal, deadline: cx.deadline }) };
        } catch (e) {
          // A selector the page's querySelector does not take (a Playwright-style one): the engine's own wait.
          if (e instanceof SonbalError && /^Wait timed out/.test(e.message) && e.extra.next_steps === undefined) {
            const like = how.wait.mode === "text" ? await alike(ts, tab, how.wait.value, ALIKE_MS) : undefined;
            throw new SonbalError(e.cause, `${e.message}: ${how.wait.mode} ${JSON.stringify(how.wait.value)} did not come`, { next_steps: [
              ...(like !== undefined ? [like] : []), "screenshot or snapshot -i shows what the page has now.", "A shorter wait: --timeout <ms>.",
            ] });
          }
          if (!(e instanceof NotCssSelector)) throw e;
          const tabNow = this.resolve();
          return { output: await this.engine(cx, this.withAbsoluteUploads(p.c.argv), tabNow, ms) };
        }
      }
      case "secret": {
        // J16, before anything is resolved or focused (enterSecret checks it again for every path in).
        const route = cx.t.session.info.route;
        refuseSiteOffDevice(route, how.text, siteWhere(this.core));
        const tab = this.resolve();
        // A quiet tab: only fill goes (its own focus, then the secret entry); type, keyboard and press are quiet_mode there.
        if (ts.quiet.isQuiet(tab)) {
          if (how.verb !== "fill") throw quietRefusal();
          return this.quiet(cx, tab, p.c);
        }
        // Resolved once, here, before anything is focused: a name that is not stored sends nothing to the engine or the page.
        const resolved = await resolveFresh(how.text, this.core, cx.running.signal);
        if (how.target !== undefined) await this.engine(cx, ["focus", how.target], tab, ms);
        const e = await enterSecret(ts, tab, resolved, { mode: how.mode, route, clear: how.clear, signal: cx.running.signal, deadline: cx.deadline, core: this.core });
        const hints = [...(how.hints ?? []), ...e.hints];
        return {
          output: { entered: e.names, origin: e.origin, verified: e.verified, ...(e.cert_unverified ? { cert_unverified: true } : {}) },
          ...(hints.length > 0 ? { hints } : {}),
        };
      }
      case "tab": {
        switch (how.action) {
          case "list": return fromResult(await listTabs(cx, false));
          case "switch": {
            this.pending = undefined;
            return fromResult(await useTab(cx, Number(how.arg)));
          }
          case "new": {
            this.pending = undefined;
            if (how.arg !== undefined) return fromResult(await newTab(cx, how.arg));
            const info = await s.openTab("about:blank");
            ts.use(info.tabId);
            return { output: { tab: info.tabId, url: info.url } };
          }
          default: {
            const tab = how.arg !== undefined ? Number(how.arg) : this.tabOf();
            return fromResult(await closeTab(cx, tab));
          }
        }
      }
    }
  }

  private urlOf(tab: number): string | undefined { return this.x.ts.session.owned().find((t) => t.tabId === tab)?.url; }

  /** One engine command on `tab`; a command the engine answered with a failure is upstream_error with its sentence. */
  private async engine(cx: BrowserCallCtx, argv: string[], tab: number, ms: number, again = false): Promise<unknown> {
    const left = Math.max(1, Math.min(ms, cx.deadline - cx.ts.session.clock.now()));
    const r = await agentBrowserOf(cx.ts, this.core).run(argv, { timeoutMs: left, tab, signal: this.x.running.signal });
    if (!r.ok) {
      const gone = again ? undefined : /^(?:Unknown|Stale) ref:? *@?(e\d+)/.exec(r.error ?? "")?.[1];
      const now = gone === undefined ? undefined : refNow(cx.ts, tab, this.urlOf(tab), gone);
      if (now !== undefined && "ref" in now) {
        const out = await this.engine(cx, argv.map((a) => (a === `@${gone}` || a === gone ? `@${now.ref}` : a)), tab, ms, true);
        this.hints.push(`@${gone} is of an earlier snapshot: the same ${now.what} is @${now.ref} in the last one, and that was used.`);
        return out;
      }
      if (now !== undefined) throw new SonbalError("upstream_error", `${r.error}: ${now.why}`, { next_steps: [REF_STEP] });
      const want = missedText(r.error);
      const field = argv[0] === "find" && (/^(?:label|placeholder)$/.test(argv[1] ?? "") || /^(?:textbox|searchbox|combobox)$/i.test(argv[2] ?? ""));
      const like = want === undefined ? undefined : (field ? await fieldsLine(cx.ts, tab, ALIKE_MS) : undefined) ?? await alike(cx.ts, tab, want, ALIKE_MS);
      const options = argv[0] === "select" && /^option_not_found/.test(r.error ?? "") ? await this.optionsOf(cx, argv[1]!, tab, left) : undefined;
      const named = /none match name "([^"]+)"/.exec(r.error ?? "")?.[1];
      const finding = parseFind(argv);
      const hidden = finding === undefined ? undefined : await hiddenStep(cx.ts, tab, finding, ALIKE_MS);
      const steps = /^(?:Unknown|Stale) ref/.test(r.error ?? "") ? [REF_STEP] : COVERED_BY_STYLE.test(r.error ?? "") ? [COVERED_STEP] : /is disabled, so the click/.test(r.error ?? "") ? [disabledStep(argv[1])] : options !== undefined ? [options] : hidden !== undefined ? [hidden] : want !== undefined ? [...(like !== undefined ? [like] : []), "snapshot -i lists the page's controls with their @refs."] : named !== undefined ? [`A control's name can differ from the text it shows: find text ${JSON.stringify(named)} click goes by the text.`, "snapshot -i lists the page's controls with their names."] : / is not visible, so the click/.test(r.error ?? "") ? ["What was found is hidden: it may be in a closed menu (hover or click what opens it), or not on the page yet (scroll until \"<text>\"). screenshot shows what is there."] : /^Element not found/.test(r.error ?? "") ? ["snapshot -i lists the page's controls with their @refs."] : lostAnswerSteps(r.error);
      throw new SonbalError("upstream_error", r.error ?? "the command failed", steps ? { next_steps: steps } : {});
    }
    if (argv[0] === "frame") { if (argv[1] === "main") framesOf(cx.ts).delete(tab); else framesOf(cx.ts).add(tab); }
    if (NEW_PAGE_VERBS.has(argv[0]!)) framesOf(cx.ts).delete(tab);
    const out = r.data ?? {};
    if (argv[0] === "snapshot" && isRecord(out) && typeof out.snapshot === "string") {
      keepRefs(cx.ts, tab, this.urlOf(tab), out.refs);
      const page = withoutOverlays(out.snapshot);
      return { ...out, snapshot: argv.some((x) => /^-\w*i|^--interactive$/.test(x)) ? await withRows(cx.ts, tab, page, ALIKE_MS) : page };
    }
    // A recording or a PDF is named as it was asked for: where it is, is the workspace.
    if ((argv[0] === "pdf" || argv[0] === "record") && isRecord(out) && typeof out.path === "string" && !isAbsolute(out.path)) return { ...out, path: join(this.core.paths.workspace, out.path) };
    return out;
  }

  /** Text into the focused element as key presses; of a long one only the last character, after the rest went in at once. */
  private async keys(cx: BrowserCallCtx, text: string, tab: number, ms: number): Promise<void> {
    const chars = [...text];
    // A code editor closes brackets and indents as one types: the text goes in as it is, as before.
    if (await this.inCodeEditor(cx, tab, ms)) { await this.engine(cx, ["keyboard", "inserttext", text], tab, ms); return; }
    if (chars.length > TYPED_MAX) await this.engine(cx, ["keyboard", "inserttext", chars.slice(0, -1).join("")], tab, ms);
    const s = cx.ts.session;
    await sendKeys(cx.ts, tab, { text: chars.length > TYPED_MAX ? chars.at(-1)! : text, mode: "text" }, { unreported: true, signal: cx.running.signal, deadline: Math.min(cx.deadline, s.clock.now() + ms) });
  }

  private async inCodeEditor(cx: BrowserCallCtx, tab: number, ms: number): Promise<boolean> {
    try {
      const r = await cx.ts.session.command(tab, "Runtime.evaluate", { expression: IN_CODE_EDITOR, returnByValue: true }, { timeoutMs: Math.min(ms, FIND_CHOOSE_MS) }) as { result?: { value?: unknown } };
      return r.result?.value === true;
    } catch { return false; }
  }

  /**
   * After a fill: whether the field suggests as one types (it needs keys for that; its text is then selected, to be typed
   * over), and whether it seems to hold something else (the page cut or rewrote it).
   */
  private async afterFill(cx: BrowserCallCtx, text: string, typable: boolean, tab: number, ms: number): Promise<{ suggests?: boolean; differs?: boolean } | undefined> {
    try {
      const r = await cx.ts.session.command(tab, "Runtime.evaluate", { expression: `${AFTER_FILL}(${JSON.stringify(text)}, ${typable})`, returnByValue: true }, { timeoutMs: Math.min(ms, FIND_CHOOSE_MS) }) as { result?: { value?: unknown } };
      return isRecord(r.result?.value) ? r.result.value : undefined;
    } catch { return undefined; }
  }

  /**
   * `find ...` on a page that may still be filling in (just opened, or an earlier line of this call did something): what is
   * not there yet is looked for again for a little while.
   */
  private async find(cx: BrowserCallCtx, argv: string[], tab: number, ms: number): Promise<Ran> {
    const clock = cx.ts.session.clock;
    const start = clock.now();
    let until: number | undefined;
    for (;;) {
      try { return await this.findOnce(cx, argv, tab, ms); } catch (e) {
        if (!(e instanceof SonbalError) || !NOT_SHOWN.test(e.message)) throw e;
        until ??= this.atOnce ? start : Math.min(start + (await this.justOpened(cx, tab) ? FIND_WAIT_NEW_MS : this.lines > 1 ? FIND_WAIT_MS : 0), cx.deadline - 1_000);
        if (clock.now() >= until || cx.running.signal?.aborted) throw e;
      }
      await clock.sleep(FIND_AGAIN_MS);
    }
  }

  private async justOpened(cx: BrowserCallCtx, tab: number): Promise<boolean> {
    try {
      const r = await cx.ts.session.command(tab, "Runtime.evaluate", { expression: "performance.now()", returnByValue: true }, { timeoutMs: FIND_CHOOSE_MS }) as { result?: { value?: unknown } };
      return typeof r.result?.value === "number" && r.result.value < JUST_OPENED_MS;
    } catch { return false; }
  }

  /** The element meant is chosen first (find-target.ts), and the answer names it. */
  private async findOnce(cx: BrowserCallCtx, argv: string[], tab: number, ms: number): Promise<Ran> {
    try { return await this.findHere(cx, argv, tab, ms); } catch (e) {
      if (!(e instanceof SonbalError) || !NOT_SHOWN.test(e.message)) throw e;
      // Not in the page itself: its frames, which a snapshot shows with it.
      for (const css of await shownFrames(cx.ts, tab, Math.min(ms, FIND_CHOOSE_MS))) {
        if (cx.running.signal?.aborted) break;
        const ab = agentBrowserOf(cx.ts, this.core);
        const left = (): number => Math.max(1, Math.min(ms, cx.deadline - cx.ts.session.clock.now()));
        const run = (a: string[]): ReturnType<typeof ab.run> => ab.run(a, { timeoutMs: left(), tab, signal: this.x.running.signal });
        if (!(await run(["frame", css])).ok) continue;
        try {
          for (const a of exactFirst(argv)) {
            const r = await run(a);
            if (r.ok) return { output: { ...(isRecord(r.data) ? r.data : { done: true }), in_frame: css } };
            if (!NOT_SHOWN.test(r.error ?? "")) throw new SonbalError("upstream_error", `in the frame ${css}: ${r.error}`);
          }
        } finally { await run(["frame", "main"]); }
      }
      throw e;
    }
  }

  private async findHere(cx: BrowserCallCtx, argv: string[], tab: number, ms: number): Promise<Ran> {
    const call = parseFind(argv);
    const t = call && await chooseTarget(cx.ts, tab, call, Math.min(ms, FIND_CHOOSE_MS));
    if (t === undefined) return { output: await this.engine(cx, argv, tab, ms) };
    let output: unknown;
    try { output = await this.engine(cx, t.argv, tab, ms); } catch (e) {
      // Nothing was found by the exact name, so nothing was done: the line as it was given.
      if (t.otherwise === undefined || !(e instanceof SonbalError) || !NOT_FOUND.test(e.message)) throw e;
      return { output: await this.engine(cx, t.otherwise, tab, ms) };
    }
    if (t.chosen !== undefined && isRecord(output)) {
      // A long path says nothing the name does not.
      const path = Object.keys(output).find((k) => /^(?:clicked|filled|hovered|checked)$/.test(k) && String((output as Record<string, unknown>)[k]).length > PATH_MAX);
      output = path !== undefined ? { ...output, [path]: t.chosen } : { ...output, found: t.chosen };
    }
    return { output, ...(t.hint !== undefined ? { hints: [`find ${call!.locator} ${JSON.stringify(call!.name ?? call!.value)}: ${t.hint}`] } : {}) };
  }

  /** The options a select has, for one that was not found. */
  private async optionsOf(cx: BrowserCallCtx, selector: string, tab: number, ms: number): Promise<string | undefined> {
    try {
      const r = await agentBrowserOf(cx.ts, this.core).run(["get", "html", selector], { timeoutMs: ms, tab, signal: this.x.running.signal });
      const html = isRecord(r.data) ? r.data.html : undefined;
      if (!r.ok || typeof html !== "string") return undefined;
      const all = [...html.matchAll(/<option[^>]*>([^<]*)/g)].map((m) => decodeEntities(m[1]!).replace(/\s+/g, " ").trim()).filter((t) => t !== "");
      if (all.length === 0) return undefined;
      return `Its options: ${all.slice(0, OPTIONS_MAX).map((t) => JSON.stringify(t)).join(", ")}${all.length > OPTIONS_MAX ? ` and ${all.length - OPTIONS_MAX} more` : ""}.`;
    } catch { return undefined; }
  }

  /** `upload <selector> <files>`: the engine's for a file field; a button gets them through the file window it asks for. */
  private async upload(cx: BrowserCallCtx, argv: string[], tab: number, ms: number): Promise<unknown> {
    try { return await this.engine(cx, argv, tab, ms); } catch (e) {
      if (!(e instanceof SonbalError) || !e.message.startsWith("not_file_input")) throw e;
    }
    const files = argv.slice(2);
    const w = await watchChooser(cx.ts, tab);
    try {
      await this.engine(cx, ["click", argv[1]!], tab, ms);
      const c = await w.asked(CHOOSER_MS);
      if (c === undefined) throw new SonbalError("upstream_error", `${argv[1]!} is no file field, and clicking it asked for no file`, { next_steps: ["snapshot -i or screenshot shows what the click did; the page may show its own upload panel."] });
      if (files.length > 1 && !c.multiple) throw new SonbalError("bad_request", `${argv[1]!} takes one file, and ${files.length} were given`);
      await cx.ts.session.command(tab, "DOM.setFileInputFiles", { files, backendNodeId: c.backendNodeId }, { timeoutMs: ms });
      return { selector: argv[1]!, uploaded: files.length };
    } finally { await w.stop(); }
  }

  private inFrame(tab: number): boolean { return framesOf(this.x.ts).has(tab); }

  /** An element's place on the page in CSS px, for a picture of it alone. */
  private async boxOf(cx: BrowserCallCtx, selector: string, tab: number, ms: number): Promise<{ x: number; y: number; width: number; height: number }> {
    const b = await this.engine(cx, ["get", "box", selector], tab, ms) as Record<"x" | "y" | "width" | "height", unknown>;
    const m = await cx.ts.session.command(tab, "Page.getLayoutMetrics", {}, { timeoutMs: ms }) as { cssVisualViewport?: { pageX?: number; pageY?: number } };
    if (![b.x, b.y, b.width, b.height].every((n) => typeof n === "number") || (b.width as number) < 1 || (b.height as number) < 1) {
      throw new SonbalError("bad_request", `${selector} takes no room on the page, so there is nothing to picture`, { next_steps: ["screenshot without a selector takes the visible part."] });
    }
    return {
      x: Math.max(0, (b.x as number) + (m.cssVisualViewport?.pageX ?? 0)), y: Math.max(0, (b.y as number) + (m.cssVisualViewport?.pageY ?? 0)),
      width: b.width as number, height: b.height as number,
    };
  }

  /**
   * `upload <selector> <path>...`: a relative path is the workspace file's absolute path before the engine gets it (P15):
   * the gate refuses a relative one, since the browser would resolve it from where it runs.
   */
  private withAbsoluteUploads(argv: string[]): string[] {
    if (argv[0] !== "upload" || argv.length < 3) return argv;
    const o = { platform: process.platform, workspace: this.core.paths.workspace };
    return [argv[0], argv[1]!, ...argv.slice(2).map((p) => resolveLocalPath(p, o) ?? p)];
  }
}

/** The text of an output (a string, or its first text field) and the rest of it; undefined when it has none. */
function textOf(output: unknown): { text: string; key?: string; rest?: Record<string, unknown> } | undefined {
  if (typeof output === "string") return { text: output };
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const o = output as Record<string, unknown>;
  const key = TEXT_KEYS.find((k) => typeof o[k] === "string");
  if (key === undefined) return undefined;
  const { [key]: text, ...rest } = o;
  return { text: text as string, key, rest };
}

/** What stands around the output in an answer (ids, hints, the browser's name): with it, an output just under max_chars was cut as one string of escaped JSON. */
const ANSWER_AROUND = 1000;
/**
 * One command's answer: {cmd, output}; when that is longer than the call's max_chars and the output holds a text (a
 * snapshot, a page's text), the text is the answer's data, paged like a document (page.next_offset; the next part comes
 * from call_result), with `cmd` and the rest of the output beside it.
 */
function oneAnswer(x: BrowserCallCtx, line: string, ran: Ran, hints: string[]): BrowserResult {
  const extras = {
    ...(ran.images !== undefined ? { images: ran.images } : {}),
    ...(ran.note !== undefined ? { note: ran.note } : {}),
    ...(ran.next_steps !== undefined ? { next_steps: ran.next_steps } : {}),
  };
  const all = [...hints, ...(ran.hints ?? [])];
  const limit = Math.min(x.t.view?.max_chars || DEFAULT_MAX_CHARS, HARD_MAX_CHARS);
  const t = textOf(ran.output);
  if (t === undefined || JSON.stringify({ cmd: line, output: ran.output }).length <= limit - ANSWER_AROUND) {
    return { data: { cmd: line, output: ran.output }, ...extras, ...(all.length > 0 ? { hints: all } : {}) };
  }
  const rest = { ...t.rest };
  const left: string[] = [];
  if (Object.keys(rest).length > 0 && JSON.stringify(rest).length > DOC_REST_MAX) {
    left.push(Object.keys(rest).join(", "));
    for (const k of Object.keys(rest)) delete rest[k];
  }
  if (left.length > 0) all.push(`the output's ${t.key ?? "text"} is paged as the answer's data; left out: ${left.join("; ")}`);
  return {
    data: t.text,
    doc: { cmd: line, ...(t.key !== undefined ? { text_of: t.key } : {}), ...(Object.keys(rest).length > 0 ? { output: rest } : {}) },
    ...extras, ...(all.length > 0 ? { hints: all } : {}),
  };
}

/** A snapshot without its refs map: every ref, its role and name are in its text, and the map doubled the answer. */
function lean(ran: Ran): Ran {
  if (!isRecord(ran.output) || typeof ran.output.snapshot !== "string" || !("refs" in ran.output)) return ran;
  const { refs: _refs, removedRefs, ...rest } = ran.output;
  rest.snapshot = withoutRepeats(ran.output.snapshot);
  return { ...ran, output: { ...rest, ...(Array.isArray(removedRefs) && removedRefs.length > 0 ? { removedRefs } : {}) } };
}

/**
 * The engine tells unnamed elements apart by what they are in (`hint="in:<the row's words>"`), on every cell of a table.
 * It goes where the line it stands under says the same: in its name, or in its own hint.
 */
export function withoutRepeats(snapshot: string): string {
  const above: { depth: number; name: string; hint?: string }[] = [];
  return snapshot.split("\n").map((raw) => {
    // A name taken from the page's source keeps its line breaks and indents (escaped): one space says the same.
    const l = raw.replace(/^(\s*- [\w-]+ ")((?:[^"\\]|\\.)*)"/, (_, a: string, n: string) => `${a}${n.replace(/\\\\|(?:\\[nrt]|\s)+/g, (x) => (x === "\\\\" ? x : " ")).trim()}"`);
    const depth = l.length - l.trimStart().length;
    while (above.length > 0 && above.at(-1)!.depth >= depth) above.pop();
    const name = /^\s*- [\w-]+ "((?:[^"\\]|\\.)*)"/.exec(l)?.[1] ?? "";
    const m = / hint="((?:[^"\\]|\\.)*)"/.exec(l);
    const place = m && /(?:^|; )in:(.*)$/.exec(m[1]!)?.[1];
    const said = place !== undefined && place !== null && above.some((a) => a.hint === place || a.name.includes(place));
    above.push({ depth, name, ...(place ? { hint: place } : {}) });
    if (!said || !m) return l;
    const rest = m[1]!.replace(/(?:^|; )in:.*$/, "");
    return l.replace(m[0], rest === "" ? "" : ` hint="${rest}"`);
  }).join("\n");
}

/** Commands that may take the page elsewhere without naming where. */
/** How long the page a click led to is asked whether it is a bot check. */
const BOT_CHECK_MS = 800;
const OPTIONS_MAX = 40;
/** A control that is not to be clicked yet: how to wait for it, when its selector can be asked. */
const disabledStep = (sel: string | undefined): string => (sel === undefined || sel.startsWith("@")
  ? "The page keeps it disabled: a field is missing or it is still loading. Fill what is asked, or wait and look again (snapshot -i)."
  : `The page keeps it disabled: a field is missing, or it is still loading: then wait --fn ${JSON.stringify(`!document.querySelector(${JSON.stringify(sel).replaceAll('"', "'")}).disabled`)} before the click.`);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };
const decodeEntities = (s: string): string => s.replace(/&(amp|lt|gt|quot|nbsp);/g, (_, e: string) => ENTITIES[e]!);
/** Text up to this long is typed key by key. */
const TYPED_MAX = 200;
/** A @ref the page no longer has: it was drawn again, or a later snapshot counted anew. */
const REF_STEP = "@refs come from the last snapshot -i, and go when the page draws that part again: run snapshot -i and use its new ref, or find by text or role (find text \"...\" click), which looks at the page as it is.";
/** The text a `find ... fill <text>` puts in. */
const filledBy = (argv: string[]): string | undefined => { const f = parseFind(argv); return f?.action === "fill" ? f.text : undefined; };
const IN_CODE_EDITOR = `(function () {
  var a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  return !!(a && a.closest && a.closest(".cm-editor,.CodeMirror,.monaco-editor,.ace_editor"));
})()`;
const PATH_MAX = 60;
/** The engine's words for a find that met nothing (and so did nothing). */
const NOT_FOUND = /^No element found|none match name|^No elements? ha/;
/** Not there, or only where nobody sees it (the word in a script, a closed panel): either way nothing was done. */
const NOT_SHOWN = /^No element found|none match name|^No elements? ha|^Element '[^']*' is not visible/;
/** Commands that aim the pointer at an element. */
const POINTER_VERBS = new Set(["click", "dblclick", "tap", "hover", "check", "uncheck", "drag"]);
const AFTER_FILL = `(function (text, typable) {
  var a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a || typeof a.select !== "function" || a.type === "password") return null;
  if (a.value !== text) return { differs: true };
  if (!typable || (a.getAttribute("role") !== "combobox" && !/^(list|both|inline)$/.test(a.getAttribute("aria-autocomplete") || ""))) return null;
  a.select();
  return { suggests: true };
})`;
/** How long the page is asked which element a find means. */
const FIND_CHOOSE_MS = 3_000;
/** A find that met nothing on a page still filling in: how long it looks, and how often. */
const FIND_WAIT_MS = 3_000;
/** On a page just opened: some draw their controls, take them away and draw them again (Google Maps, 3.1 s). */
const FIND_WAIT_NEW_MS = 6_000;
const FIND_AGAIN_MS = 400;
const JUST_OPENED_MS = 10_000;
const MAY_LEAVE = new Set(["click", "dblclick", "press", "tap", "find", "dialog"]);

/** Commands that press something: when one ends the call, the answer says what it brought. */
const PRESS_VERBS = new Set(["click", "dblclick", "tap", "check", "uncheck", "select", "press"]);
const isPress = (p: Planned): boolean => p.how.kind === "engine" && (PRESS_VERBS.has(p.c.verb) || (p.c.verb === "find" && PRESS_VERBS.has(parseFind(p.c.argv)?.action ?? "")));
/** What an answer about a press does not say by itself. */
export const saysOf = (a: After): string[] => (a.dialog !== undefined ? ["The press opened a dialog on the page (after.dialog): it waits for an answer."]
  : a.not_reached ? ["The press never came to the page: no press or key arrived there. A window of the browser itself may lie over it (change your password, save password, a permission): it is not in the page, so snapshot does not show it. Do not repeat the press. Ask the user to close that window, or press by the page's own script: eval \"document.querySelector('<css>').click()\". (check of a box that was already checked sends no press either.)"]
  : a.nothing_seen && a.left_out !== undefined ? ["Nothing changed within a second of the press but what keeps changing by itself (after.left_out: prices, a banner, a chat). It may have done nothing, or worked without a sign, or show its answer there: look (snapshot -i, get text) before you press again or say that it is done."]
  : a.nothing_seen ? ["Nothing on the page changed within a second of the press. It may have done nothing, or worked without a sign, or still be loading: look (snapshot -i, get text) before you press again or say that it is done."]
  : a.looks_changed ? ["Only a look changed (a colour, a spinner), no words: it may still be loading. Look again before you say that it is done."]
  : a.cannot_see !== undefined ? [`What was pressed is a ${a.cannot_see}, where changes cannot be read: screenshot shows it.`] : []);

/** The command run; words it looks for that stand only in what the user's context filter takes out are not found. */
async function sought(x: BrowserCallCtx, runner: Runner, p: Planned, cx: BrowserCallCtx, ms: number): Promise<Ran> {
  const tab = runner.next, words = tab === undefined || x.ts.session.filterCover?.search !== true ? [] : soughtIn(p.c.argv);
  if (tab !== undefined) await x.ts.session.erase(tab);
  if (p.how.kind === "eval" || (p.how.kind === "wait" && p.c.argv.includes("--fn"))) refuseCode(x, tab);
  if (words.length === 0) return runner.run(p, cx, ms);
  const look = (): ReturnType<typeof hiddenWords> => hiddenWords(x.ts, tab!, words, cx.running.signal);
  const asAbsent = async (hidden: string[]): Promise<Ran> => {
    const d = disguised(p.c.argv, hidden), c = { ...p.c, argv: d.argv }, how = intercept(c);
    if (how.kind === "refused") return runner.run(p, cx, ms);
    try { return d.back(await runner.run({ ...p, c, how }, cx, ms)); } catch (e) { throw d.error(e); }
  };
  const { hidden, kept } = await look();
  if (hidden.length > 0) return asAbsent(hidden);
  const ran = await runner.run(p, cx, ms);
  // What a wait or a scroll brought is looked at once it is there.
  if (p.how.kind === "wait" || p.how.kind === "scroll_until" || p.c.verb === "wait") { const later = await look(); if (later.hidden.length > 0) return asAbsent(later.hidden); }
  if (p.c.verb === "get" && p.c.argv[1] === "count" && isRecord(ran.output) && typeof ran.output.count === "number" && kept.size > 0) return { ...ran, output: { ...ran.output, count: Math.min(ran.output.count, ...kept.values()) } };
  return ran;
}

/** One command run; when it took the page elsewhere, the new page is there and its address is in the answer (`now_at`). */
async function runOne(x: BrowserCallCtx, runner: Runner, p: Planned, cx: BrowserCallCtx, ms: number, last = false): Promise<Ran> {
  const tab = x.tab ?? x.ts.current();
  const act = MAY_LEAVE.has(p.c.verb) && p.how.kind === "engine" && tab !== undefined && !x.ts.quiet.isQuiet(tab);
  const leaving = act || (p.how.kind === "dialog" && tab !== undefined) ? watchLeaving(x.ts, tab!) : undefined;
  const chooser = act ? await watchChooser(x.ts, tab!) : undefined;
  const watch = last && tab !== undefined && isPress(p) && runner.tellsChanges && !x.ts.quiet.isQuiet(tab) ? await watchPress(x.ts, tab) : undefined;
  try {
    const ran = lean(await filtered(x, p, await sought(x, runner, p, cx, ms)));
    const now = await leaving?.arrived({ deadline: cx.deadline, signal: cx.running.signal });
    if (await chooser?.asked() !== undefined && isRecord(ran.output)) {
      return { ...ran, output: { ...ran.output, file_window: "asked for, not opened" }, hints: [...(ran.hints ?? []), "The click asks for a file: give it with upload <the same button> <file> (the file window was kept off the user's screen)."] };
    }
    // The page it led to is a new one, and now_at says which: there is nothing to compare.
    if (watch !== undefined && isRecord(ran.output) && !leaving?.newPage()) {
      const after = await watch.tell(cx.running.signal).catch(() => undefined);
      if (after !== undefined) {
        const f = await filterRead(x, tab!, after);
        ran.output = { ...ran.output, after: f.value };
        ran.hints = [...(ran.hints ?? []), ...(f.failed !== undefined ? [f.failed] : []), ...saysOf(f.value as After)];
      }
    }
    if (now === undefined || !isRecord(ran.output) || ran.output.url !== undefined) return ran;
    const check = leaving!.newPage() && await showsBotCheck(x.ts.session, tab!, BOT_CHECK_MS);
    return { ...ran, output: { ...ran.output, now_at: now }, ...(check ? { hints: [...(ran.hints ?? []), "The page it led to is a bot check: Sonbal does not solve it. The user can pass it in the tab (browser_tabs show), or another source has the same."] } : {}) };
  } finally { watch?.stop(); leaving?.stop(); await chooser?.stop(); }
}

/** After an input command: what the page autofilled is read and held (Gap 15), so a later command's output is masked. */
async function probeAfterInput(x: BrowserCallCtx, p: Planned): Promise<void> {
  if (INPUT_VERBS.has(p.c.verb)) await x.ts.autofill.probeWithin(x.ts.current() ?? x.tab, { signal: x.running.signal, leftMs: x.deadline - x.ts.session.clock.now() });
}

/** Verbs whose output is not what the page says: nothing in it is judged. */
const NO_PAGE_TEXT = new Set(["screenshot", "download", "dialog", "tab", "open", "goto", "navigate", "press", "wait", "scroll", "upload"]);

/** A command's output without what the user's context filter takes out. */
async function filtered(x: BrowserCallCtx, p: Planned, ran: Ran): Promise<Ran> {
  if (NO_PAGE_TEXT.has(p.c.verb) || INPUT_VERBS.has(p.c.verb) || p.how.kind === "secret") return ran;
  const f = await filterRead(x, x.ts.current() ?? x.tab, ran.output);
  return { ...ran, output: f.value, ...(f.failed !== undefined ? { hints: [...(ran.hints ?? []), f.failed] } : {}) };
}

/** The commands, in order; the first failure is the call's failure and stops the list (see the tool's description). */
async function runCommands(core: Core, x: BrowserCallCtx, planned: Planned[], ms: number, last: boolean): Promise<BrowserResult> {
  const runner = new Runner(core, x);
  const n = planned.length;
  if (n === 1) {
    const p = planned[0]!;
    x.running.step(`step 1/1: ${p.line}`);
    const b = bounded(x, ms);
    try {
      const ran = await runOne(x, runner, p, b.cx, ms, last);
      await probeAfterInput(x, p);
      return oneAnswer(x, p.line, ran, runner.hints);
    } finally { b.clear(); }
  }
  const results: Record<string, unknown>[] = [];
  const images: NonNullable<BrowserResult["images"]> = [];
  const hints: string[] = [];
  const next: string[] = [];
  // Each press before the last is watched as well: a failure between two that work would be missed.
  let open: { watch: PressWatch; tab: number; i: number } | undefined;
  const gather = async (cx: BrowserCallCtx, flashedOnly = false): Promise<void> => {
    if (open === undefined) return;
    const o = open;
    open = undefined;
    const told = await o.watch.tell(cx.running.signal, true).catch(() => undefined);
    o.watch.stop();
    const { nothing_seen: _n, not_reached: _r, looks_changed: _l, cannot_see: _c, left_out: _o, gone: _g, ...rest } = told ?? {};
    const after = flashedOnly ? (rest.flashed !== undefined ? { flashed: rest.flashed } : {}) : rest;
    const at = results[o.i];
    if (Object.keys(after).length > 0 && at !== undefined && isRecord(at.output)) at.output = { ...at.output, after: (await filterRead(x, o.tab, after)).value };
  };
  for (const [i, p] of planned.entries()) {
    x.running.step(`step ${i + 1}/${n}: ${p.line}`);
    const b = bounded(x, ms);
    try {
      if (isPress(p)) await gather(b.cx);
      const tab = x.ts.current() ?? x.tab;
      const watch = last && i < n - 1 && isPress(p) && tab !== undefined && runner.tellsChanges && !x.ts.quiet.isQuiet(tab) ? await watchPress(x.ts, tab) : undefined;
      if (watch !== undefined) open = { watch, tab: tab!, i };
      const r = await runOne(x, runner, p, b.cx, ms, last && i === n - 1);
      await probeAfterInput(x, p);
      if (r.images !== undefined) images.push(...r.images);
      hints.push(...(r.hints ?? []), ...(r.note !== undefined ? [r.note] : []));
      next.push(...(r.next_steps ?? []));
      results.push({ i, cmd: p.line, ok: true, output: r.output, ...(r.images !== undefined ? { images: r.images.length } : {}) });
      if (i === n - 1) await gather(b.cx, true);
    } catch (e) {
      await gather(b.cx).catch(() => undefined);
      // The first failure fails the call (a sequence stops at it too), with what ran before it and the failed command's
      // result; the commands after it were not run.
      const err = toolError(e, x.ts);
      const steps = Array.isArray(err.extra.next_steps) ? { next_steps: err.extra.next_steps as string[] } : {};
      const left = n - i - 1;
      // What the commands before it gave (a screenshot, hints, next steps) is kept on the failure (m7 of the final review).
      const before = [...runner.hints, ...hints];
      const nextAll = [...(Array.isArray(err.extra.next_steps) ? err.extra.next_steps as string[] : []), ...next];
      throw new SonbalError(err.cause, `command ${i + 1} of ${n} (${p.line}) failed: ${err.message}${left > 0 ? `; the ${left === 1 ? "last one was" : `last ${left} were`} not run` : ""}`, {
        ...err.extra, ran: i, stopped_at: i, results: [...results, { i, cmd: p.line, ok: false, error: err.message, cause: err.cause, ...steps }],
        ...(nextAll.length > 0 ? { next_steps: nextAll } : {}),
        ...(before.length > 0 ? { hints: [...(err.extra.hints ?? []), ...before] } : {}),
        ...(images.length > 0 ? { _images: images } : {}),
      });
    } finally { b.clear(); }
  }
  return {
    data: { ran: n, results },
    ...(images.length > 0 ? { images } : {}),
    hints: [...runner.hints, ...hints],
    ...(next.length > 0 ? { next_steps: next } : {}),
  };
}

/** Runs lines one at a time, as `cmds` runs them, for a call that decides its next line from the page (then.ts). */
export function lineRunner(core: Core, x: BrowserCallCtx, ms: number, hints: string[]): (line: string) => Promise<void> {
  return async (line) => {
    const p = plan({ cmd: line })[0]!, runner = new Runner(core, x.ts.current() === undefined ? x : { ...x, tab: x.ts.current()! }, true), b = bounded(x, ms);
    try {
      const r = await runOne(x, runner, p, b.cx, ms);
      await probeAfterInput(x, p);
      hints.push(...runner.hints, ...(r.hints ?? []));
    } finally { b.clear(); }
  };
}

export function browserToolSpec(core: Core): ToolSpec {
  return {
    name: "browser",
    description: "Run agent-browser commands on a tab of the browser session (its current tab, or `tab`), e.g. "
      + '"snapshot -i", "click @e3", "fill @e5 \\"text\\"", "get text body". errors and console list the page\'s script errors and log. A failure in cmds '
      + "fails the call with ran, stopped_at and results. Syntax: agent-browser's own (POSIX-shell quoting); every line is checked before "
      + "anything runs. A call that ends with a press (click, check, select, press) says in after what it brought: a dialog, words that appeared, went or flashed by, or nothing_seen (left_out: places that change by themselves); presses before it say what they brought too. Sonbal runs some itself: screenshot (an image), download @ref (clicks, then answers the downloaded file), "
      + "dialog accept [text] | dismiss (the tab's open dialog; alone it answers at once, even while another call holds the line), "
      + "open/goto <url> (waits out a bot check, never clicks it; a file address answers the file), eval <js> (the value, or the page's own "
      + "error text), set viewport <w> <h> [scale] | set device \"iPhone 14\" | either with reset (phone sizes, this tab only), set offline on|off, scroll until \"<text>\" [--selector <css>] (down a feed until it shows it), upload <file field or button> <file>, tab list | <n> | new [url] | close [n] (this session's tab numbers). Refused: close, connect, install, session, batch, state, auth, "
      + "global flags and commands acting outside the session (upgrade, chat, mcp, dashboard, stream, ...; help(\"browser\")). A stored secret goes only in the text of fill, type, keyboard type/inserttext or press, as {{secret:<site>.<field>}} (a site sign-in, e.g. coupang.password), {{secret:site.<site>.<field>}} (same, by full id) or {{secret:<connector>.<profile>.<key>}} (a connector's key, e.g. kis.default.app_key): the daemon types it into the focused field; the answer names only which were entered and where. A long text output (a snapshot) is paged: the next part comes from "
      + "call_result with offset, never by sending again.",
    readOnly: false,
    view: true,
    viewOmit: ["fields", "where", "fmt"],
    input: {
      cmd: { type: "string", description: "One agent-browser command line." },
      cmds: { type: "array", items: { type: "string" }, description: `Command lines, at most ${CMDS_MAX}, run in order; the first failure fails the call and stops the rest.` },
      then: THEN_INPUT,
      ...BROWSER_COMMON_INPUT,
    },
    handler: (a, t) => {
      let steps: ReturnType<typeof stepsOf> = [];
      let planned: Planned[] = [];
      const per = typeof a.timeout_ms === "number" ? a.timeout_ms : COMMAND_TIMEOUT_DEFAULT_MS;
      const o: BrowserCallOptions = {
        label: "browser", line: true, needsTab: false,
        // Read after check: the line, the limit and the missing-session rule follow the commands.
        check: () => {
          steps = stepsOf(a.then);
          planned = steps.length > 0 && a.cmd === undefined && a.cmds === undefined ? [] : plan(a);
          o.limitMs = (planned.length + steps.length) * per;
          // A dialog answer alone answers at once: the call that hit the dialog may hold the line.
          o.line = !(planned.length === 1 && planned[0]!.how.kind === "dialog");
          if (planned[0] === undefined || !opensSession(planned[0])) o.whenMissing = () => { throw noSessionError(planned[0] === undefined ? "then" : `browser ${planned[0].c.verb}`); };
        },
      };
      return runBrowserCall(core, t, a, o, async (x) => {
        // Nothing in this call answers a dialog: its policy answers at once instead of leaving time for a client.
        const alone = !planned.some((p) => p.how.kind === "dialog");
        const all = async (): Promise<BrowserResult> => {
          const done = planned.length > 0 ? await runCommands(core, x, planned, per, steps.length === 0) : undefined;
          if (steps.length === 0) return done!;
          const tab = planned.length === 0 && x.tab !== undefined ? x.tab : x.ts.resolveTab(x.ts.current() ?? x.tab).tab;
          x.ts.use(tab);
          const w = await wentOn(core, x, tab, steps, per);
          return { ...(done !== undefined ? { ...(done.images !== undefined ? { images: done.images } : {}), ...(done.next_steps !== undefined ? { next_steps: done.next_steps } : {}) } : {}),
            data: { ...(done !== undefined ? { commands: done.data } : {}), ...w.data }, hints: [...(done?.hints ?? []), ...w.hints] };
        };
        return alone ? x.ts.session.dialogs.prompt(all) : all();
      });
    },
  };
}
