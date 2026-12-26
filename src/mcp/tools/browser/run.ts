// browser_run (B2 Task 20, design 5 7.2): Playwright code on the browser session's tab, in the session's child process
// (engines/run-host.ts). The code is an async function body of (page, context, browser, args, state, sonbal, files); its
// value is the answer's data. files are read in the daemon and given as text; timeout_s bounds the call (its code is
// aborted, then its child killed 5 s later); timeout_ms is Playwright's action timeout (P24). on_dialog "code" leaves the
// dialogs to the code (P14).
//
// sonbal's daemon helpers (Task 21) are here: goto (navigateTab: the bot-check, PDF and file rules), fetchFile
// (fetch-file.ts, F7), events (the session's condensed events since the call began), dialog (the session's dialog
// policy, browser_dialog policy's rule) and screenshot (captureTab, browser_shot's options, at most RUN_IMAGES_MAX per
// call). Each runs under the call's limit (run-host.ts) and fails as the browser tools do (toolError).
import { SonbalError } from "../../../core/types.js";
import type { Core } from "../../../core/index.js";
import type { ToolSpec } from "../../toolset.js";
import { setEditorTextInTab } from "../../../web/control/editor-text.js";
import { condense } from "../../../web/control/events.js";
import { RUN_ABORT_GRACE_MS, readRunFiles, runHostOf, type RunHelper, type RunHelpers } from "../../../web/control/engines/run-host.js";
import { fetchTabFile } from "../../../web/control/fetch-file.js";
import { navigateTab } from "../../../web/control/navigate.js";
import { enterSecret, type EntryMode } from "../../../web/control/secret-input.js";
import { captureTab } from "../../../web/control/shot.js";
import { quietRefusal } from "../../../web/control/quiet.js";
import { RUN_TIMEOUT_DEFAULT_S, RUN_TIMEOUT_MAX_S } from "./limits.js";
import { runInput } from "./input.js";
import { BROWSER_COMMON_INPUT, filterRead, noSessionError, refuseCode, runBrowserCall, toolError, type BrowserCallCtx, type BrowserCallOptions } from "./common.js";
import { parsePolicy } from "./dialog.js";
import { shotOptions } from "./shot.js";
import { navigationResult } from "./tabs.js";
import { isRecord } from "../../../core/util.js";

/** The most images one call adds (sonbal.screenshot, and a bot check's screenshot from sonbal.goto). */
export const RUN_IMAGES_MAX = 5;

const bad = (message: string): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`);

/** The daemon's sonbal helpers of one call on tab `tab` (see the file head); `startSeq` is the session's last event when the call began. */
export function sessionHelpers(core: Core, x: BrowserCallCtx, tab: number, startSeq: number): RunHelpers {
  const { ts } = x;
  const helper = (fn: (a: Record<string, unknown>, cx: Parameters<RunHelper>[1]) => Promise<unknown> | unknown): RunHelper => async (args, cx) => {
    try {
      return await fn(isRecord(args) ? args : {}, cx);
    } catch (e) {
      throw toolError(e, ts, tab);
    }
  };
  const url = (a: Record<string, unknown>, name: string): string => {
    if (typeof a.url !== "string" || a.url === "") throw bad(`sonbal.${name} needs an address`);
    return a.url;
  };
  // The tab of a page's target id: one this session owns (the current tab or a pop-up).
  const ownedTab = (targetId: unknown, name: string): number => {
    if (typeof targetId !== "string" || targetId === "") throw bad(`sonbal.${name} needs the page's target id`);
    const owned = ts.session.ownedTabs().find((t) => t.targetId === targetId);
    if (owned === undefined) throw new SonbalError("tab_not_owned", "that page is not a tab of this browser session", { next_steps: ["browser_tabs list shows the session's tabs"] });
    return owned.tabId;
  };
  return {
    // The child sent the text with its placeholders and the page's target id (never a value): the tab is one this session
    // owns (the current tab or a pop-up), and the gate types into its focused field.
    fill: helper(async (a, cx) => {
      if (typeof a.text !== "string" || a.text === "") throw bad("sonbal.fill needs the text with its {{secret:<name>}} placeholders");
      const tabId = ownedTab(a.targetId, "fill");
      if (a.mode !== undefined && a.mode !== "insert" && a.mode !== "keys") throw bad('sonbal.fill\'s mode is "insert" or "keys"');
      const e = await enterSecret(ts, tabId, a.text, { mode: (a.mode as EntryMode | undefined) ?? "insert", route: x.t.session.info.route, signal: cx.signal, deadline: cx.deadline, core });
      return { entered: e.names, origin: e.origin, verified: e.verified, ...(e.hints.length > 0 ? { hints: e.hints } : {}), ...(e.cert_unverified ? { cert_unverified: true } : {}) };
    }),
    // browser_input's send for the page's tab: the same answer (its data), the hints beside it. A key text may hold placeholders.
    input: helper(async (a, cx) => {
      const r = await runInput(core, x, ownedTab(a.tab, "keys/paste/holdClick"), { mouse: a.mouse, keys: a.keys, paste: a.paste }, { signal: cx.signal, deadline: cx.deadline });
      return { ...(r.data as Record<string, unknown>), ...(r.hints !== undefined ? { hints: r.hints } : {}), ...(r.note !== undefined ? { notes: [r.note] } : {}) };
    }),
    // A secret text, or an editor the page cannot set itself (mode "paste"): see editor-text.ts. The selector is for the top frame.
    editorText: helper(async (a, cx) => {
      if (typeof a.text !== "string") throw bad("sonbal.setEditorText needs the text as a string");
      if (a.selector !== null && a.selector !== undefined && typeof a.selector !== "string") throw bad("sonbal.setEditorText's selector is a string");
      if (a.mode !== undefined && a.mode !== "paste") throw bad("editorText's mode is \"paste\"");
      const tabId = ownedTab(a.targetId, "setEditorText");
      return await setEditorTextInTab(ts, tabId, { text: a.text, selector: (a.selector as string | null | undefined) ?? null, ...(a.mode === "paste" ? { mode: "paste" as const } : {}), ...(typeof a.focused === "boolean" ? { focused: a.focused } : {}) },
        { route: x.t.session.info.route, signal: cx.signal, deadline: cx.deadline, core });
    }),
    goto: helper(async (a, cx) => {
      // Quiet mode: entering a quiet site stops the engine running this very call, so it is refused here, before anything moves.
      if (ts.quiet.wouldBeQuiet(url(a, "goto"))) throw quietRefusal();
      const r = navigationResult(tab, await navigateTab(ts, tab, url(a, "goto"), {
        deadline: cx.deadline, running: { id: x.running.id, tab, signal: cx.signal, step: (s) => x.running.step(s) }, waitDownload: ts.waitDownload,
        ...(a.waitForChallenge === false ? { waitForChallenge: false } : {}),
      }));
      // A bot check's screenshot joins the call's images while there is room.
      for (const img of r.images ?? []) if (cx.images.length < RUN_IMAGES_MAX) cx.images.push(img);
      const notes = [...(r.hints ?? []), ...(r.note !== undefined ? [r.note] : [])];
      return { ...(r.data as Record<string, unknown>), ...(notes.length > 0 ? { notes } : {}), ...(r.next_steps !== undefined ? { next_steps: r.next_steps } : {}) };
    }),
    fetchFile: helper((a, cx) => fetchTabFile(ts, tab, url(a, "fetchFile"), core.config.get().web.max_bytes, { core, signal: cx.signal, deadline: cx.deadline })),
    events: helper(() => condense(ts.session.events.since(startSeq))),
    dialog: helper((a) => {
      ts.session.dialogs.setSessionPolicy(parsePolicy(a.policy));
      return { policy: a.policy };
    }),
    screenshot: helper(async (a, cx) => {
      if (cx.images.length >= RUN_IMAGES_MAX) throw bad(`one browser_run call takes at most ${RUN_IMAGES_MAX} screenshots`);
      const opts = shotOptions({ full_page: a.fullPage ?? a.full_page, clip: a.clip, format: a.format, scale: a.scale });
      const shot = await captureTab(ts, tab, opts, { signal: cx.signal });
      cx.images.push({ mime: shot.mime, base64: shot.base64 });
      return { width: shot.width, height: shot.height, ...(shot.notes.length > 0 ? { notes: shot.notes } : {}) };
    }),
  };
}

/** Code that opens a page: it needs no tab before it. */
const OPENS_PAGE = /\b(?:page|sonbal)\s*\.\s*goto\s*\(/;

export function runSpec(core: Core): ToolSpec {
  return {
    name: "browser_run",
    description: "Run Playwright code on a tab of the browser session (its current tab, or `tab`). code: the body of an async "
      + "function of page, context, browser, args, state (kept for the session), sonbal (helpers) and files; its return value is the data (JSON). "
      + "At timeout_s the code is aborted, and its process stopped 5 s later if it does not stop (state is lost). timeout_ms: "
      + "Playwright's action timeout. A timeout_s past the app's answer budget answers still_running: the result comes later "
      + "(late_results, call_result), never by sending again. on_dialog \"code\": the code answers dialogs itself. Runs as a "
      + "Node process of this computer's user (browser.run.permissions: sandbox, set by the user, limits its files and processes, not the network). "
      + "sonbal: fill(locator, \"{{secret:<site>.<field>}}\", {mode?}) types a stored secret into the field (the daemon types it; the code never sees it; "
      + "page.fill, type, press and keyboard refuse a placeholder); setEditorText(text, {selector?}) sets a code editor's whole text via its own API (Monaco, CodeMirror, a field; "
      + "verified says whether it took; an unknown editor gets a clipboard paste; the daemon sets a {{secret:...}} in the text); "
      + "keys({text|combo, mode}), paste(text), holdClick(x, y, ms?): browser_input's real input, same answer; collectScroll(selector, {key, max?, step?}) scrolls a list from the top collecting its "
      + "items (virtual lists too); goto(url, {waitForChallenge?}) opens an address as browser_tabs does (bot check, PDF, file); "
      + "fetchFile(url) saves a file the tab's page could fetch (its site's cookies) into the file folder; events(); "
      + "dialog({alert, confirm, prompt, beforeunload}); screenshot({fullPage?, clip?, format?, scale?}) (at most 5 per call, as images).",
    readOnly: false,
    view: true,
    viewOmit: ["fields", "where", "fmt"],
    input: {
      code: { type: "string", required: true, description: "The body of an async function: `return await page.title()`. It runs in Node, not in the page: document and window are only inside page.evaluate(() => document.title), which sees only what it is given: page.evaluate((a) => ..., a), one value." },
      args: { type: ["object", "array", "string", "number", "boolean"], description: "A JSON value the code gets as args." },
      files: { type: "object", description: '{"name": "path"}: text files (UTF-8, 5 MB each, 10 MB in all) the code gets as files.name; a relative path is the workspace\'s.' },
      timeout_s: { type: "integer", description: `The call's limit in seconds, 1-${RUN_TIMEOUT_MAX_S} (default ${RUN_TIMEOUT_DEFAULT_S}).` },
      ...BROWSER_COMMON_INPUT,
    },
    handler: (a, t) => {
      let files: Record<string, string> = {};
      let timeoutS = RUN_TIMEOUT_DEFAULT_S;
      const o: BrowserCallOptions = {
        label: "browser_run", line: true, needsTab: true, dialogCode: true,
        check: () => {
          if (typeof a.code !== "string" || a.code.trim() === "") throw bad("code must be the body of an async function (a non-empty string)");
          if (a.timeout_s !== undefined) {
            const s = a.timeout_s;
            if (typeof s !== "number" || !Number.isInteger(s) || s < 1) throw bad(`timeout_s must be a whole number of seconds from 1 to ${RUN_TIMEOUT_MAX_S} (got ${JSON.stringify(s)})`);
            timeoutS = Math.min(s, RUN_TIMEOUT_MAX_S);
          }
          // P24: the line's limit covers the abort's grace, so the line ends the call only after the host did.
          o.limitMs = timeoutS * 1000 + RUN_ABORT_GRACE_MS;
          // Read before anything is opened: a refused or too large file means nothing was started.
          files = readRunFiles(core, a.files);
        },
        opensPage: () => typeof a.code === "string" && OPENS_PAGE.test(a.code),
        whenMissing: () => { throw noSessionError("browser_run"); },
      };
      return runBrowserCall(core, t, a, o, async (x) => {
        const startSeq = x.ts.session.events.last;
        const tab = x.tab!;
        refuseCode(x, tab);
        // Quiet mode (B4): the child would enable Runtime on the tab: it is not started.
        if (x.ts.quiet.isQuiet(tab)) throw quietRefusal();
        const targetId = x.ts.session.ownedTabs().find((o2) => o2.tabId === tab)?.targetId;
        if (targetId === undefined) throw new SonbalError("tab_not_owned", `tab ${tab} is not held by this browser session`);
        const r = await runHostOf(x.ts, core).run({
          code: a.code as string, args: a.args ?? null, files, timeoutMs: timeoutS * 1000,
          ...(typeof a.timeout_ms === "number" ? { actionTimeoutMs: a.timeout_ms } : {}),
          onDialogCode: x.onDialogCode === true, targetId, running: x.running, helpers: sessionHelpers(core, x, tab, startSeq),
        });
        // What the script read is the page's text too: the user's context filter holds for it.
        const raw = JSON.parse(r.value) as unknown;
        refuseCode(x, x.ts.current() ?? tab);   // the code may have gone to a page it may not run on
        const f = await filterRead(x, x.ts.current() ?? tab, raw);
        return {
          data: f.value,
          ...(r.images.length > 0 ? { images: r.images } : {}),
          ...(f.failed === undefined && typeof a.timeout_s === "number" && a.timeout_s > timeoutS ? { hints: [`timeout_s ${a.timeout_s} was taken as ${timeoutS}, the most a call gets`] } : {}),
          ...(r.notes.length > 0 ? { note: r.notes.join(" ") } : {}),
          ...(f.failed !== undefined ? { hints: [f.failed] } : {}),
          audit: { received: (f.value === raw ? r.value : JSON.stringify(f.value)).slice(0, 300) },
        };
      });
    },
  };
}
