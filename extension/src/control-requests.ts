// The daemon's control requests (B1): their fields checked, run on ControlOps, and answered over the link (a large
// result in chunks). `dbg.*` requests are debugger.ts's.
import {
  DIALOG_ANSWERS, isControlSessionId, SESSION_LABEL_MAX, type ControlSession, type DialogAnswer, type DialogAnswers, type WindowInfo,
} from "../../src/web/extension/wire.js";
import type { DaemonRequest } from "./connection.js";
import type { ControlOps } from "./control.js";
import { DebuggerError } from "./debugger.js";

type Link = { sendLarge(m: unknown): boolean };
type Bounds = Pick<WindowInfo, "left" | "top" | "width" | "height">;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isTabId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const bad = (message: string): DebuggerError => new DebuggerError("bad_request", message);

const isAnswer = (v: unknown): v is DialogAnswer => typeof v === "string" && (DIALOG_ANSWERS as readonly string[]).includes(v);

/** `v` as the daemon's dialog answers, or undefined when malformed. */
export function asDialogAnswers(v: unknown): DialogAnswers | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (!isAnswer(o.alert) || !isAnswer(o.confirm) || !isAnswer(o.beforeunload) || !isAnswer(o.prompt)) return undefined;
  return { alert: o.alert, confirm: o.confirm, beforeunload: o.beforeunload, prompt: o.prompt };
}

/** `v` as the session list of `control.sessions`, or a message saying what is wrong. */
export function asSessions(v: unknown): ControlSession[] | string {
  if (!Array.isArray(v)) return "control.sessions needs a sessions list";
  const out: ControlSession[] = [];
  for (const s of v as unknown[]) {
    const o = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
    if (!isControlSessionId(o.sessionId)) return "a session's id is not 12 hex";
    if (typeof o.label !== "string") return "a session has no label";
    if (!Array.isArray(o.tabs) || !o.tabs.every(isTabId)) return "a session's tabs are not tab ids";
    out.push({ sessionId: o.sessionId, label: o.label.slice(0, SESSION_LABEL_MAX), tabs: [...(o.tabs as number[])] });
  }
  return out;
}

/**
 * Runs a control request of the daemon (`tabs.*`, `windows.*`, `popups.*`, `perms.set`, `hook.sites`, `control.sessions`) and
 * answers it, a large result in chunks. The fields:
 * - `tabs.list {all?}` -> TabInfo[]; `tabs.create {url, windowId?, newWindow?, attach?}` -> TabInfo & {armed} (`attach: false`: no debugger, TabInfo only);
 * - `tabs.update {tabId, url?, active?, muted?}` -> TabInfo; `tabs.close {tabId}`, `tabs.reload {tabId}` -> {};
 * - `tab.snapshot {tabId, allowFile?}` -> {main, frames}: page-snapshot's `snapshot` in every frame of an owned tab (no CDP); file: frames only with allowFile;
 * - `windows.get {windowId}` -> WindowInfo, or null when it is gone; `windows.update {windowId, left?, top?, width?, height?, focused?, state?}` -> WindowInfo;
 * - `popups.allow {patterns}`, `popups.clear {patterns, all?}` (all: every pattern the extension set), `perms.set {origin, permissions, setting}` -> {} (default: the extension's own rule goes, the user's setting applies again), `perms.get {origin, permissions}` -> {<permission>: setting};
 * - `hook.sites {sites}` -> {}: the page hook's sites (domains or loopback/IP origins); none removes the hook;
 * - `admin.block {origins}` -> {}: the admin origins control tabs may not request (browser.block_admin); none removes the rule;
 * - `control.sessions {sessions, answers?}` -> {paused: the paused session ids};
 * - `clipboard.write {text}` -> {}: the text on the clipboard, by the offscreen document (clipboard.ts); `""` clears it;
 * - `pass.start {tabId, kind, host}` -> {passed: true} | {passed: false, why, pressed?} (Task 17; on since 17b, CONTROL_PASS_ENABLED).
 */
export async function answerControlRequest(ops: ControlOps, link: Link, req: DaemonRequest): Promise<void> {
  try {
    link.sendLarge({ id: req.id, ok: true, result: await runControl(ops, req) });
  } catch (e) {
    link.sendLarge({ id: req.id, ok: false, error: { cause: e instanceof DebuggerError ? e.cause : "upstream_error", message: messageOf(e) } });
  }
}

const strings = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || !v.every((p) => typeof p === "string" && p !== "")) throw bad(`${what} needs a list of patterns`);
  return v as string[];
};
const tabIdOf = (req: DaemonRequest): number => {
  if (!isTabId(req.tabId)) throw bad(`${req.op} needs a tabId`);
  return req.tabId;
};
const windowIdOf = (req: DaemonRequest): number => {
  if (!isInt(req.windowId)) throw bad(`${req.op} needs a windowId`);
  return req.windowId;
};
const optional = <T>(v: unknown, ok: (x: unknown) => x is T, what: string): T | undefined => {
  if (v === undefined) return undefined;
  if (!ok(v)) throw bad(`${what} has the wrong type`);
  return v;
};
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isString = (v: unknown): v is string => typeof v === "string";

async function runControl(ops: ControlOps, req: DaemonRequest): Promise<unknown> {
  switch (req.op) {
    case "tabs.list":
      return ops.tabsList({ all: req.all === true });
    case "tabs.create": {
      if (typeof req.url !== "string") throw bad("tabs.create needs a url");
      const windowId = optional(req.windowId, isInt, "windowId");
      const at = { url: req.url, ...(windowId !== undefined ? { windowId } : {}), ...(req.newWindow !== undefined ? { newWindow: { focused: false as const } } : {}) };
      return ops.tabsCreateFor(req.id, { ...at, ...(req.attach === false ? { attach: false as const } : {}) });
    }
    case "tabs.update": {
      const url = optional(req.url, isString, "url"), active = optional(req.active, isBool, "active"), muted = optional(req.muted, isBool, "muted");
      return ops.tabsUpdate(tabIdOf(req), { ...(url !== undefined ? { url } : {}), ...(active !== undefined ? { active } : {}), ...(muted !== undefined ? { muted } : {}) });
    }
    case "tabs.close": await ops.tabsClose(tabIdOf(req)); return {};
    case "tabs.reload": await ops.tabsReload(tabIdOf(req)); return {};
    case "tab.snapshot": return ops.tabSnapshot(tabIdOf(req), req.allowFile === true);
    case "windows.get": return (await ops.windowsGet(windowIdOf(req))) ?? null;
    case "windows.update": {
      const o: Partial<Bounds> & { focused?: boolean; attention?: boolean; state?: "normal" } = {};
      for (const k of ["left", "top", "width", "height"] as const) { const v = optional(req[k], isInt, k); if (v !== undefined) o[k] = v; }
      const focused = optional(req.focused, isBool, "focused");
      if (focused !== undefined) o.focused = focused;
      if (optional(req.attention, isBool, "attention") === true) o.attention = true;
      if (req.state !== undefined) { if (req.state !== "normal") throw bad("a window's state can only be set to normal"); o.state = "normal"; }
      return ops.windowsUpdate(windowIdOf(req), o);
    }
    case "popups.allow": await ops.popupsAllow(strings(req.patterns, req.op)); return {};
    case "popups.clear": await ops.popupsClear(strings(req.patterns, req.op), req.all === true ? { all: true } : {}); return {};
    case "perms.set": {
      if (typeof req.origin !== "string") throw bad("perms.set needs an origin");
      if (!Array.isArray(req.permissions) || !req.permissions.every(isString)) throw bad("perms.set needs a list of permissions");
      if (req.setting !== "allow" && req.setting !== "block" && req.setting !== "ask" && req.setting !== "default") throw bad("perms.set needs a setting: allow, block, ask or default");
      await ops.permsSet(req.origin, req.permissions, req.setting);
      return {};
    }
    case "perms.get": {
      if (typeof req.origin !== "string") throw bad("perms.get needs an origin");
      if (!Array.isArray(req.permissions) || !req.permissions.every(isString)) throw bad("perms.get needs a list of permissions");
      return ops.permsGet(req.origin, req.permissions);
    }
    case "hook.sites": await ops.hookSites(strings(req.sites, req.op)); return {};
    case "admin.block": ops.adminBlock(strings(req.origins, req.op)); return {};
    case "control.sessions": {
      const list = asSessions(req.sessions);
      if (typeof list === "string") throw bad(list);
      let answers: DialogAnswers | undefined;
      if (req.answers !== undefined) {
        answers = asDialogAnswers(req.answers);
        if (!answers) throw bad("control.sessions answers need alert, confirm, beforeunload and prompt, each accept, dismiss or default");
      }
      ops.sessions(list, answers);
      return { paused: ops.pausedSessions() };
    }
    case "pass.start": {
      const tabId = tabIdOf(req);
      if (req.kind !== "https_first" && req.kind !== "certificate") throw bad("pass.start needs a kind: https_first or certificate");
      if (typeof req.host !== "string" || req.host === "") throw bad("pass.start needs a host");
      return ops.passStart(req.id, tabId, req.kind, req.host);
    }
    case "clipboard.write": {
      if (typeof req.text !== "string") throw bad("clipboard.write needs a text");
      await ops.clipboardWrite(req.text);
      return {};
    }
    default:
      throw bad(`the extension does not know the request ${req.op}`);
  }
}

/** The control ops this module answers (the rest of CONTROL_OPS: `dbg.*` in debugger.ts). */
export const CONTROL_REQUESTS: ReadonlySet<string> = new Set(["tabs.list", "tabs.create", "tabs.update", "tabs.close", "tabs.reload", "tab.snapshot", "windows.get", "windows.update", "popups.allow", "popups.clear", "perms.set", "perms.get", "hook.sites", "admin.block", "control.sessions", "pass.start", "clipboard.write"]);
