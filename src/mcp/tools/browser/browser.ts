// browser (B2 Task 17, design 5 7.1): agent-browser command lines on the browser session's tab. One line (`cmd`) or a list
// (`cmds`, at most 50, run in order, stopping at the first failure). Every line is parsed and checked (ab-command.ts) before
// anything runs, so a bad line anywhere means nothing was sent. The daemon runs some commands itself: screenshot (the
// browser_shot capture), download (a click, then the tab's download), dialog (browser_dialog's answer), open/goto/navigate
// (navigateTab: the bot-check, PDF and file rules), eval (Runtime.evaluate, the page's own error text) and tab (Sonbal's tab
// numbers and current tab). The rest goes to the session's agent-browser (engines/agent-browser.ts). Each command is bounded
// by timeout_ms, and the call by the number of commands × timeout_ms.
import { DEFAULT_MAX_CHARS, HARD_MAX_CHARS } from "../../../core/envelope.js";
import type { Core } from "../../../core/index.js";
import { SonbalError } from "../../../core/types.js";
import type { ToolSpec } from "../../toolset.js";
import { CMDS_MAX, intercept, parseCommand, type AbCommand, type Intercepted } from "../../../web/control/engines/ab-command.js";
import { agentBrowserOf, lostAnswerSteps } from "../../../web/control/engines/agent-browser.js";
import { resolveLocalPath } from "../../../web/control/local-files.js";
import { INPUT_VERBS } from "../../../web/control/autofill.js";
import { navigateTab } from "../../../web/control/navigate.js";
import { enterSecret, refuseSiteOffDevice, resolveFresh, siteWhere } from "../../../web/control/secret-input.js";
import { captureTab } from "../../../web/control/shot.js";
import { NotCssSelector, waitInPage, type Probe } from "../../../web/control/page-wait.js";
import { untilAborted } from "../../../web/control/types.js";
import {
  BROWSER_COMMON_INPUT, COMMAND_TIMEOUT_DEFAULT_MS, noSessionError, runBrowserCall, toolError,
  type BrowserCallCtx, type BrowserCallOptions, type BrowserResult,
} from "./common.js";
import { quietRefusal } from "../../../web/control/quiet.js";
import { quietOpen, runQuiet } from "../../../web/control/quiet-commands.js";
import { answerDialog } from "./dialog.js";
import { closeTab, listTabs, navigationResult, newTab, quietNavigationResult, useTab } from "./tabs.js";

/** The fields of an engine output that hold its text, in the order they are looked for (snapshot, get text, get html, eval). */
const TEXT_KEYS = ["snapshot", "text", "html", "result", "value"] as const;
/** Fields of an output beside its text that a paged answer keeps only up to this size (JSON characters). */
const DOC_REST_MAX = 2_000;
const STATUS_STEP = "browser_tabs status shows the session's line and tabs.";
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

  constructor(private readonly core: Core, private readonly x: BrowserCallCtx) { this.pending = x.tab; }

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

  async run(p: Planned, cx: BrowserCallCtx, ms: number): Promise<Ran> {
    const { ts } = cx;
    const s = ts.session;
    const how = p.how;
    switch (how.kind) {
      case "engine": {
        const tab = this.resolve();
        if (ts.quiet.isQuiet(tab)) return this.quiet(cx, tab, p.c);
        return { output: await this.engine(cx, this.withAbsoluteUploads(p.c.argv), tab, ms) };
      }
      case "shot": {
        const tab = this.tabOf();
        const r = await captureTab(ts, tab, how.o, { signal: cx.running.signal });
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
        // A quiet tab, or an address on a quiet site: a bot check that stays is also tried without the debugger (the comparison).
        if (ts.quiet.isQuiet(tab) || ts.quiet.wouldBeQuiet(how.url)) {
          return fromResult(quietNavigationResult(tab, await quietOpen(ts, tab, how.url, { signal: cx.running.signal, deadline: cx.deadline, running: cx.running })));
        }
        return fromResult(navigationResult(tab, await navigateTab(ts, tab, how.url, { deadline: cx.deadline, running: cx.running, waitDownload: ts.waitDownload })));
      }
      case "eval": {
        const tab = this.tabOf();
        const left = Math.max(1, cx.deadline - s.clock.now());
        const r = await untilAborted(s.command(tab, "Runtime.evaluate", { expression: how.expression, returnByValue: true, awaitPromise: true }, { timeoutMs: left }), cx.running.signal) as {
          result?: { type?: string; value?: unknown; description?: string }; exceptionDetails?: Record<string, unknown>;
        };
        if (r.exceptionDetails !== undefined) throw new SonbalError("upstream_error", exceptionText(r.exceptionDetails), { next_steps: ["The page's script threw: check the expression, then call again."] });
        const v = r.result;
        return { output: { result: v === undefined ? null : "value" in v ? v.value : v.type === "undefined" ? null : (v.description ?? null) } };
      }
      case "wait": {
        const tab = this.tabOf();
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
            return fromResult(useTab(cx, Number(how.arg)));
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

  /** One engine command on `tab`; a command the engine answered with a failure is upstream_error with its sentence. */
  private async engine(cx: BrowserCallCtx, argv: string[], tab: number, ms: number): Promise<unknown> {
    const left = Math.max(1, Math.min(ms, cx.deadline - cx.ts.session.clock.now()));
    const r = await agentBrowserOf(cx.ts, this.core).run(argv, { timeoutMs: left, tab, signal: this.x.running.signal });
    if (!r.ok) {
      const steps = lostAnswerSteps(r.error);
      throw new SonbalError("upstream_error", r.error ?? "the command failed", steps ? { next_steps: steps } : {});
    }
    return r.data ?? {};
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

/**
 * One command's answer: {cmd, output}; when that is longer than the call's max_chars and the output holds a text (a
 * snapshot, a page's text), the text is the answer's data, paged like a document (page.next_offset; the next part comes
 * from call_result), with `cmd` and the rest of the output beside it. A snapshot's refs map is left out then: every ref is
 * in its text.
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
  if (t === undefined || JSON.stringify({ cmd: line, output: ran.output }).length <= limit) {
    return { data: { cmd: line, output: ran.output }, ...extras, ...(all.length > 0 ? { hints: all } : {}) };
  }
  const rest = { ...t.rest };
  const left: string[] = [];
  if ("refs" in rest) { delete rest.refs; left.push("refs (every ref is in the text as [ref=eN])"); }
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

/** After an input command: what the page autofilled is read and held (Gap 15), so a later command's output is masked. */
async function probeAfterInput(x: BrowserCallCtx, p: Planned): Promise<void> {
  if (INPUT_VERBS.has(p.c.verb)) await x.ts.autofill.probeWithin(x.ts.current() ?? x.tab, { signal: x.running.signal, leftMs: x.deadline - x.ts.session.clock.now() });
}

/** The commands, in order; the first failure is the call's failure and stops the list (see the tool's description). */
async function runCommands(core: Core, x: BrowserCallCtx, planned: Planned[], ms: number): Promise<BrowserResult> {
  const runner = new Runner(core, x);
  const n = planned.length;
  if (n === 1) {
    const p = planned[0]!;
    x.running.step(`step 1/1: ${p.line}`);
    const b = bounded(x, ms);
    try {
      const ran = await runner.run(p, b.cx, ms);
      await probeAfterInput(x, p);
      return oneAnswer(x, p.line, ran, runner.hints);
    } finally { b.clear(); }
  }
  const results: Record<string, unknown>[] = [];
  const images: NonNullable<BrowserResult["images"]> = [];
  const hints: string[] = [];
  const next: string[] = [];
  for (const [i, p] of planned.entries()) {
    x.running.step(`step ${i + 1}/${n}: ${p.line}`);
    const b = bounded(x, ms);
    try {
      const r = await runner.run(p, b.cx, ms);
      await probeAfterInput(x, p);
      if (r.images !== undefined) images.push(...r.images);
      hints.push(...(r.hints ?? []), ...(r.note !== undefined ? [r.note] : []));
      next.push(...(r.next_steps ?? []));
      results.push({ i, cmd: p.line, ok: true, output: r.output, ...(r.images !== undefined ? { images: r.images.length } : {}) });
    } catch (e) {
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

export function browserToolSpec(core: Core): ToolSpec {
  return {
    name: "browser",
    description: "Run agent-browser commands on a tab of the browser session (the session's current tab, or `tab`). cmd: one command line, e.g. "
      + '"snapshot -i", "click @e3", "fill @e5 \\"text\\"", "get text body"; cmds: a list of up to 50, run in order; the first failure '
      + "fails the call, with ran, stopped_at and results (the commands after it are not run). The syntax is agent-browser's own (POSIX-shell quoting); every line is checked before "
      + "anything runs. Sonbal runs some commands itself: screenshot (an image), download @ref (clicks, then answers the downloaded file), "
      + "dialog accept [text] | dismiss (the tab's open dialog; alone it answers at once, even while another call holds the line), "
      + "open/goto <url> (waits out a bot check, never clicks it; a file address answers the file), eval <js> (the value, or the page's own "
      + "error text), tab list | <n> | new [url] | close [n] (this session's tab numbers). close, connect, install, session, batch, state, auth, "
      + "global flags and the commands that act outside the session (upgrade, chat, mcp, dashboard, stream, ...; help(\"browser\")) are refused. A stored secret goes in the text of fill, type, keyboard type/inserttext or press (nowhere else) as {{secret:<site>.<field>}} (a site sign-in, e.g. coupang.password), {{secret:site.<site>.<field>}} (the same by its full id) or {{secret:<connector>.<profile>.<key>}} (a connector's key, e.g. kis.default.app_key): the daemon types it into the focused field and the answer says only which names were entered and where. timeout_ms bounds each command. A long text output (a snapshot) is paged: the next part comes from "
      + "call_result with offset, never by sending again.",
    readOnly: false,
    view: true,
    viewOmit: ["fields", "where", "fmt"],
    input: {
      cmd: { type: "string", description: "One agent-browser command line." },
      cmds: { type: "array", items: { type: "string" }, description: `Command lines, at most ${CMDS_MAX}, run in order; the first failure fails the call and stops the rest.` },
      ...BROWSER_COMMON_INPUT,
    },
    handler: (a, t) => {
      let planned: Planned[] = [];
      const per = typeof a.timeout_ms === "number" ? a.timeout_ms : COMMAND_TIMEOUT_DEFAULT_MS;
      const o: BrowserCallOptions = {
        label: "browser", line: true, needsTab: false,
        // Read after check: the line, the limit and the missing-session rule follow the commands.
        check: () => {
          planned = plan(a);
          o.limitMs = planned.length * per;
          // A dialog answer alone answers at once: the call that hit the dialog may hold the line.
          o.line = !(planned.length === 1 && planned[0]!.how.kind === "dialog");
          if (!opensSession(planned[0]!)) o.whenMissing = () => { throw noSessionError(`browser ${planned[0]!.c.verb}`); };
        },
      };
      return runBrowserCall(core, t, a, o, (x) => runCommands(core, x, planned, per));
    },
  };
}
