// Layered diagnosis of a browser session and the gate's status (B1, design 5 6.7 and 6.8): why a session's work stopped,
// said layer by layer (the extension's link, each tab, the engine processes) with what to do next for each. A restart of
// the relay or the extension is offered only where it can help: a dialog that stood open before the attach is not cleared
// by one. Nothing here sends a secret out: the answers carry labels, counts and addresses the user's tabs are on.
import { BRAND } from "../../brand.js";
import type { Core } from "../../core/index.js";
import { FILE_ACCESS_NOTE, NoAnswerError, PASS_LINE } from "../extension/hub.js";
import { LOOP_COUNT, LOOP_WINDOW_MS } from "./dialogs.js";
import type { Control, CdpGate } from "./gate.js";
import { LINK_DOWN, type ControlSession } from "./session.js";
import type { ControlSessions } from "./sessions.js";
import { errorText } from "../../core/util.js";

export type TabState =
  | "ok" | "blocked_by_dialog" | "dialog_loop" | "interstitial" | "hidden" | "unresponsive"
  | "local_file_blocked" | "admin_blocked" | "unattachable" | "paused_by_user";

/** The guard failures that are a state of their own (a down link stays `unresponsive`). */
const GUARD_STATES: Readonly<Record<string, TabState>> = {
  interstitial: "interstitial", local_file_blocked: "local_file_blocked", blocked_by_policy: "admin_blocked", unattachable: "unattachable", paused_by_user: "paused_by_user",
};

export interface EngineStatus { name: string; alive: boolean; last_answer?: number }

export interface Diagnosis {
  extension?: { connected: boolean; browser: string; last_signal: number };
  tabs: { tab: number; url: string; state: TabState; cause?: string }[];
  engines: EngineStatus[];
  next_steps: string[];
}

/** What B2's engines register: the status of the engine processes of a session (agent-browser's daemon, `browser_run` children). */
export type EngineStatusFn = (s: ControlSession) => EngineStatus[];

/** A probe that gets no answer from a tab within this long makes the tab unresponsive. */
export const PROBE_MS = 1000;
const VISIBILITY = "document.visibilityState";

const secs = (ms: number): string => `${Math.round(ms / 100) / 10} s`.replace(/\.0 s$/, " s");

/** The control of a PC's daemon: the gate and sessions, what status needs of the core, and the engine layer's registry. */
export function makeControl(core: Pick<Core, "queue" | "extension">, gate: CdpGate, sessions: ControlSessions): Control {
  const engines = new Set<EngineStatusFn>();
  return {
    gate, sessions, core,
    registerEngineStatus(fn) { engines.add(fn); return () => { engines.delete(fn); }; },
    engineStatus(s) {
      const out: EngineStatus[] = [];
      for (const fn of engines) {
        try { out.push(...fn(s)); } catch (e) { out.push({ name: `engine status (${errorText(e)})`, alive: false }); }
      }
      return out;
    },
  };
}

interface TabVerdict { state: TabState; cause?: string; steps: string[] }

/** The layers a tab's commands pass, outermost first; the first that stops them is the cause. */
async function tabVerdict(s: ControlSession, tab: number, o: { connected: boolean; probeMs: number }): Promise<TabVerdict> {
  if (!o.connected) return { state: "unresponsive", cause: `tab ${tab} cannot be reached: ${LINK_DOWN}`, steps: [] };
  // The tab's dialog: its own, or one of a tab on the same site (one renderer for both).
  const b = s.dialogs.blockFor(tab);
  if (b) {
    const head = b.tab === tab ? `tab ${tab} is blocked` : `tab ${tab} is blocked through tab ${b.tab} (the same site, so one renderer for both)`;
    if (b.kind === "dialog_loop") {
      return {
        state: "dialog_loop",
        cause: `${head}: ${LOOP_COUNT} dialogs opened within ${LOOP_WINDOW_MS / 1000} s (a dialog loop), so they are not answered automatically any more`,
        steps: [`browser_tabs reload ${b.tab} ends the loop (the page's state is lost), or close the tab.`],
      };
    }
    if (b.unanswered) {
      return {
        state: "unresponsive",
        cause: `${head}: its page did not answer while it was being attached; it is slow (a busy computer or site), or a dialog no one saw stands open in it`,
        steps: [`Try again shortly: the tab is checked again on its own. If it stays silent, browser_tabs show ${b.tab} brings it up for the user, or browser_tabs reload ${b.tab} (the page's state is lost).`],
      };
    }
    const how = s.dialogs.blockSource(b.tab) === "pre-attach" ? "a dialog that opened before the attach" : "a JavaScript dialog the debugger cannot answer";
    return {
      state: "blocked_by_dialog",
      cause: `${head} by ${how}; a restart does not clear it; the user closes it, or browser_tabs reload`,
      steps: [`The user closes the dialog in the browser (browser_tabs show ${b.tab} brings the tab up), or browser_tabs reload ${b.tab} (the page's state is lost). A restart does not clear it.`],
    };
  }
  // A warning page, a blocked file, an unattachable page or the user's pause (the guards).
  const g = s.guardError(tab);
  if (g) {
    const steps = g.extra.next_steps ?? [];
    const steps2 = g.cause === "paused_by_user" && steps.length === 0 ? ["The user resumes the session in the extension's popup; calls fail until they do."] : steps;
    return { state: GUARD_STATES[g.cause] ?? "unresponsive", cause: g.message, steps: steps2 };
  }
  // Nothing known stops it: ask the page itself, with a short limit.
  const gave = await probeVisibility(s, tab, o.probeMs);
  if ("late" in gave) {
    return {
      state: "unresponsive", cause: s.unresponsiveCause(tab) ?? `tab ${tab} did not answer a probe within ${secs(o.probeMs)}; its page may be busy or its renderer stopped`,
      steps: [`browser_tabs reload ${tab}, or close the tab; the connection to the browser is up and the other tabs are not affected.`],
    };
  }
  if ("error" in gave) {
    return { state: "unresponsive", cause: s.unresponsiveCause(tab) ?? errorText(gave.error), steps: [`browser_tabs reload ${tab}, or close the tab.`] };
  }
  if (gave.state === "hidden") {
    return {
      state: "hidden", cause: "visibilityState: hidden (the window is covered or minimized)",
      steps: [`Send the call again first: a hidden tab paints no frames, so a screenshot or a wait may stall once. Only if it stalls again: browser_tabs show ${tab} brings the tab to the front of what the user is doing.`],
    };
  }
  return { state: "ok", steps: [] };
}

/** What a visibility probe found: the page's `document.visibilityState`, no answer within the limit, or the failure. */
export type VisibilityProbe = { state: string | undefined } | { late: true } | { error: unknown };

/**
 * Asks the tab's page for `document.visibilityState`, waiting at most `ms` (P4: diagnosis and the browser tools'
 * engine_failed detail probe the same way). A no-answer that comes after the limit still marks the tab unresponsive
 * (until its next answer); an answer clears the mark. Sent to the backend directly: the caller checks the dialogs and
 * guards first.
 */
export async function probeVisibility(s: ControlSession, tab: number, ms: number): Promise<VisibilityProbe> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const probe = s.backend.send(tab, undefined, "Runtime.evaluate", { expression: VISIBILITY, returnByValue: true });
    probe.catch((e: unknown) => { if (e instanceof NoAnswerError) s.markUnresponsive(tab, e.message); });
    const gave = await Promise.race([
      probe.then((value) => ({ value }), (error: unknown) => ({ error })),
      new Promise<{ late: true }>((resolve) => { timer = setTimeout(() => resolve({ late: true }), ms); timer.unref(); }),
    ]);
    if (!("value" in gave)) return gave;
    s.answered(tab);
    const v = (gave.value as { result?: { value?: unknown } } | undefined)?.result?.value;
    return { state: typeof v === "string" ? v : undefined };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The layers of a session's browser work, each with its state and, where it stops the work, the cause and what to do. The
 * tabs are probed together (each with `probeMs`), so the whole takes about one probe limit.
 */
export async function diagnose(s: ControlSession, o: { engines?: EngineStatusFn; probeMs?: number } = {}): Promise<Diagnosis> {
  const probeMs = o.probeMs ?? PROBE_MS;
  const link = s.backend.linkInfo?.();
  const connected = link?.connected ?? s.backend.connected();
  const steps: string[] = [];
  const add = (list: readonly string[]): void => { for (const x of list) if (!steps.includes(x)) steps.push(x); };
  if (!connected) {
    add([
      `The browser extension is not connected: \`${BRAND.cli} browser status\` shows whether it is paired and connected. Open the browser, or reload the extension with \`${BRAND.cli} browser restart --extension\`; the session's tabs are checked again when it connects.`,
    ]);
  }
  const paused = s.pausedError();
  if (paused) add(paused.extra.next_steps ?? []);
  const tabs = await Promise.all(s.owned().map(async (t) => {
    const v = await tabVerdict(s, t.tabId, { connected, probeMs });
    add(v.steps);
    return { tab: t.tabId, url: t.url, state: v.state, ...(v.cause !== undefined ? { cause: v.cause } : {}) };
  }));
  const engines = o.engines?.(s) ?? [];
  for (const e of engines) {
    if (!e.alive) add([`The engine ${e.name} is not running; it starts again at the next call (browser_tabs reset restarts it at once).`]);
  }
  return {
    ...(link ? { extension: { connected: link.connected, browser: link.browser, last_signal: link.lastSignal } } : {}),
    tabs, engines, next_steps: steps,
  };
}

/** One session as the gate's status lists it. */
export interface SessionSummary {
  id: string;
  name: string;
  client: string;
  backend: string;
  tabs: number;
  running?: { label?: string; since: number };
  paused?: true;
  unemulated: Record<string, number>;
  /** The page-session methods the relay refused, by name. */
  refused: Record<string, number>;
}

export interface GateStatus {
  /** The gate's loopback port (never its secrets); undefined while it does not listen. */
  port?: number;
  /** The browsers the sessions work in, by label. */
  backend: string;
  sessions: SessionSummary[];
  /** The sessions' call lines in core.queue (`control|<id>`): who runs and how many wait. Labels only. */
  lines: { session: string; running?: { label?: string; since: number }; waiting: number }[];
  /** The warning-pass line: the host being passed and the hosts waiting. Labels only. */
  passes: { running?: string; waiting: string[] };
  /** The browser-level methods no emulation answered (-32601), by name, over every session. */
  unemulated: Record<string, number>;
  /** The page-session methods the relay refused (blocked_by_policy), by name, over every session. */
  refused: Record<string, number>;
  /** The sites Sonbal allowed pop-ups on, per browser id. */
  popups: Record<string, string[]>;
  /** What the user should act on (none yet: the file-URL line is a note now, F5). */
  warnings: string[];
  /** What the user should know about the extension: Chrome lets it into file: pages (an unpacked extension's default). */
  notes: string[];
}

const LINE_PREFIX = "control|";

/** The gate's state in one answer: its port, the sessions and their calls, the lines, the unemulated methods, the pop-up list. */
export function gateStatus(c: Control): GateStatus {
  const live = c.sessions.list();
  const labels = [...new Set(live.map((s) => s.backend.label))];
  const unemulated: Record<string, number> = {};
  const refused: Record<string, number> = {};
  const summaries = live.map((s): SessionSummary => {
    const running = c.core.queue.pending(`${LINE_PREFIX}${s.id}`).running;
    const own = Object.fromEntries(s.unemulated);
    for (const [m, n] of s.unemulated) unemulated[m] = (unemulated[m] ?? 0) + n;
    for (const [m, n] of s.refused) refused[m] = (refused[m] ?? 0) + n;
    return {
      id: s.id, name: s.key.name, client: s.key.client, backend: s.backend.label, tabs: s.ownedTabs().length,
      ...(running ? { running: { ...(running.label !== undefined ? { label: running.label } : {}), since: running.since } } : {}),
      ...(s.paused ? { paused: true as const } : {}),
      unemulated: own,
      refused: Object.fromEntries(s.refused),
    };
  });
  const pass = c.core.queue.pending(PASS_LINE);
  const warned = new Set<string>();
  const warnings: string[] = [];
  const notes: string[] = [];
  for (const conn of c.core.extension.connected()) {
    if (conn.fileAccess !== true || warned.has(conn.pairing.id)) continue;
    warned.add(conn.pairing.id);
    notes.push(FILE_ACCESS_NOTE(conn.pairing.name));
  }
  return {
    ...(c.gate.port !== undefined ? { port: c.gate.port } : {}),
    backend: labels.length > 0 ? labels.join(", ") : "none",
    sessions: summaries,
    lines: c.core.queue.busy(LINE_PREFIX).map((l) => ({
      session: l.key.slice(LINE_PREFIX.length),
      ...(l.running && Object.keys(l.running).length > 0 ? { running: { ...(l.running.label !== undefined ? { label: l.running.label } : {}), since: l.running.since } } : {}),
      waiting: l.waiting,
    })),
    passes: {
      ...(pass.running && Object.keys(pass.running).length > 0 && pass.running.label !== undefined ? { running: pass.running.label } : {}),
      waiting: pass.waiters.map((w) => w.label ?? ""),
    },
    unemulated,
    refused,
    popups: c.sessions.popupSites(),
    warnings,
    notes,
  };
}

/** The answer of `browser status --cdp`: the gate's status and the diagnosis of each session. `at` is when it was made. */
export interface CdpStatus {
  at: number;
  gate: GateStatus;
  sessions: { id: string; name: string; client: string; diagnosis: Diagnosis }[];
}

export async function cdpStatus(c: Control, at: number, o: { probeMs?: number } = {}): Promise<CdpStatus> {
  const gate = gateStatus(c);
  const sessions = await Promise.all(c.sessions.list().map(async (s) => ({
    id: s.id, name: s.key.name, client: s.key.client,
    diagnosis: await diagnose(s, { engines: (x) => c.engineStatus(x), ...(o.probeMs !== undefined ? { probeMs: o.probeMs } : {}) }),
  })));
  return { at, gate, sessions };
}
