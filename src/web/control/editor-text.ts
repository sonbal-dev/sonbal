// sonbal.setEditorText's daemon side (B4 Task 6, design 7.2): what the child cannot do itself. An editor it does not know
// gets the text by clipboard paste (focus, select-all, paste, read back). A text with a {{secret:}} placeholder never goes
// through the child or the page's evaluate: the daemon resolves it, applies J16 and the origin rule, holds the values, and
// sets the editor itself, either through the editor's own API (the value is a Runtime.callFunctionOn argument of the one
// editor function, never expression text) or by paste. The selector resolves in the tab's top frame only.
import { SonbalError } from "../../core/types.js";
import type { Core } from "../../core/index.js";
import { pasteText, platformOf } from "./clipboard.js";
import { readEditorTextInPage, sameEditorText, setEditorTextInPage, type EditorPageResult, type KnownEditor } from "./editor.js";
import { sendKeys, sendMouse } from "./input.js";
import { focusedField, judgeAndHold, refuseSiteOffDevice, resolveFresh, siteWhere } from "./secret-input.js";
import { hasPlaceholder } from "./secret-text.js";
import type { ToolSession } from "./tool-session.js";

export interface EditorTextAnswer {
  editor: KnownEditor | "paste";
  /** The text's length as read back; for a secret, the placeholder text's length (an answer never reveals a secret's length). */
  length: number;
  verified: boolean;
  /** A secret paste: the clipboard was given back its earlier text, or cleared. */
  clipboard?: "restored" | "cleared";
  hints?: string[];
}

/** `focused`: false when the page function could not focus the element (a wrapper around a hidden input: it is clicked then). */
export interface EditorTextArgs { text: string; selector: string | null; mode?: "paste"; focused?: boolean }
export interface EditorTextOptions { route: string | undefined; signal?: AbortSignal; deadline: number; core: Pick<Core, "vault" | "config" | "clock"> }

const bad = (message: string): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`);
const EDITOR_FN = `function (a) { return (${setEditorTextInPage.toString()})(a); }`;
const READ_FN = `(${readEditorTextInPage.toString()})`;

export async function setEditorTextInTab(ts: ToolSession, tab: number, a: EditorTextArgs, o: EditorTextOptions): Promise<EditorTextAnswer> {
  const { core } = o;
  const s = ts.session;
  const secret = hasPlaceholder(a.text);
  if (!secret && a.mode !== "paste") throw bad("editorText takes a secret text, or mode paste");
  const left = (): number => {
    o.signal?.throwIfAborted();
    const ms = o.deadline - core.clock.now();
    if (ms <= 0) throw new SonbalError("unreachable", "the editor was not set: the call's time ran out");
    return ms;
  };
  const cmd = (method: string, params: Record<string, unknown>): Promise<unknown> => s.command(tab, method, params, { timeoutMs: left() });
  const hints: string[] = [];

  // The node of the selector in the top frame (or the document, without one).
  const nodeOf = async (): Promise<number> => {
    const doc = (await cmd("DOM.getDocument", { depth: 0 })) as { root?: { nodeId?: number } };
    const root = doc.root?.nodeId ?? 1;
    if (a.selector === null) return root;
    let q: { nodeId?: number };
    try {
      q = (await cmd("DOM.querySelector", { nodeId: root, selector: a.selector })) as { nodeId?: number };
    } catch (e) {
      if (e instanceof SonbalError && e.cause === "unreachable") throw e;
      o.signal?.throwIfAborted();
      throw bad(`${a.selector} is not a valid selector`);
    }
    if (!q.nodeId) throw bad(`no element matches ${a.selector} (a selector matches in the tab's top frame only)`);
    return q.nodeId;
  };
  const top = async (): Promise<{ id: string | undefined; origin: string; loader: string }> => {
    const f = ((await cmd("Page.getFrameTree", {}).catch(() => undefined)) as { frameTree?: { frame?: { id?: unknown; loaderId?: unknown; securityOrigin?: unknown; url?: unknown } } } | undefined)?.frameTree?.frame;
    const own = s.ownedTabs().find((t) => t.tabId === tab);
    const raw = typeof f?.securityOrigin === "string" && f.securityOrigin !== "" ? f.securityOrigin : typeof f?.url === "string" ? f.url : "";
    let origin = "null";
    try { if (raw !== "") origin = new URL(raw).origin; } catch { /* opaque */ }
    return { id: typeof f?.id === "string" ? f.id : own?.targetId, origin, loader: typeof f?.loaderId === "string" ? f.loaderId : "" };
  };
  const mac = platformOf(s.backend) === "mac";
  const keyOpts = (): { signal?: AbortSignal; deadline: number } => ({ ...(o.signal ? { signal: o.signal } : {}), deadline: o.deadline });
  // macOS selects all with Cmd+A; the synthesized key needs the editing command as well (as the paste does).
  const selectAll = (): Promise<unknown> => sendKeys(ts, tab, { combo: mac ? "Meta+A" : "Ctrl+A", mode: "physical", ...(mac ? { commands: ["selectAll"] } : {}) }, keyOpts());
  // DOM.focus; an element that cannot take it (an editor's wrapper around its hidden input) is clicked at its centre as the user would.
  const takeFocus = async (click: boolean): Promise<void> => {
    const nodeId = await nodeOf();
    await cmd("DOM.focus", { nodeId });
    if (!click) return;
    await cmd("DOM.scrollIntoViewIfNeeded", { nodeId }).catch(() => undefined);
    const quad = ((await cmd("DOM.getBoxModel", { nodeId }).catch(() => undefined)) as { model?: { content?: number[] } } | undefined)?.model?.content;
    if (!quad || quad.length < 8) throw bad("the element could not be clicked to take the focus (it has no box on the page)");
    await sendMouse(ts, tab, { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4, action: "click" }, keyOpts());
  };
  const readBack = async (): Promise<string> => {
    const r = (await cmd("Runtime.evaluate", { expression: `${READ_FN}(${JSON.stringify({ selector: a.selector })})`, returnByValue: true })) as { result?: { value?: unknown } };
    return typeof r.result?.value === "string" ? r.result.value : "";
  };
  const requireTopFocus = async (): Promise<void> => {
    const f = await focusedField(ts, tab, { ...(o.signal ? { signal: o.signal } : {}), timeoutMs: left() });
    if (f.child !== undefined || f.frameId !== (await top()).id) throw bad("the element did not take the focus in the tab's top frame");
    // The focus is on the selector's node, or inside it (an editor's hidden input), not on another element of the frame.
    const node = ((await cmd("DOM.resolveNode", { nodeId: await nodeOf() })) as { object?: { objectId?: string } }).object?.objectId;
    if (node === undefined) throw bad("the element could not be reached");
    try {
      const res = (await cmd("Runtime.callFunctionOn", { objectId: node, functionDeclaration: "function () { return this === document.activeElement || this.contains(document.activeElement); }", returnByValue: true })) as { result?: { value?: unknown } };
      if (res.result?.value !== true) throw bad("the focus is not on the element (something else holds it)");
    } finally {
      await s.command(tab, "Runtime.releaseObject", { objectId: node }, { timeoutMs: 5_000 }).catch(() => undefined);
    }
  };
  const pasteInto = async (text: string): Promise<{ clipboard?: "restored" | "cleared" }> => {
    await selectAll();
    if (text === "") { await sendKeys(ts, tab, { combo: "Backspace", mode: "physical" }, keyOpts()); return {}; }
    const p = await pasteText(ts, tab, text, { route: o.route, core, ...keyOpts() });
    for (const h of p.hints) if (!hints.includes(h)) hints.push(h);
    return p.clipboard !== undefined ? { clipboard: p.clipboard } : {};
  };
  const answer = (editor: EditorTextAnswer["editor"], back: string, text: string | string[], extra: { clipboard?: "restored" | "cleared" } = {}): EditorTextAnswer =>
    ({ editor, length: secret ? a.text.length : back.length, verified: [text].flat().some((t) => sameEditorText(back, t)), ...extra, ...(hints.length > 0 ? { hints } : {}) });

  if (!secret) {
    if (a.selector !== null) await takeFocus(a.focused === false);
    const extra = await pasteInto(a.text);
    return answer("paste", await readBack(), a.text, extra);
  }

  // A secret: J16 first, every name resolved once, the node resolved, then the origin judged against the top frame, which is
  // where callFunctionOn runs the editor function (never against another frame's focus), and the values held.
  refuseSiteOffDevice(o.route, a.text, siteWhere(core));
  const resolved = await resolveFresh(a.text, core, o.signal);
  const value = resolved.text();
  const objectId = ((await cmd("DOM.resolveNode", { nodeId: await nodeOf() })) as { object?: { objectId?: string } }).object?.objectId;
  if (objectId === undefined) throw bad("the element could not be reached");
  const frame = await top();
  if (a.selector === null) {
    // Without a selector the editor is the focused one of the top document: the focus must be there.
    const f = await focusedField(ts, tab, { ...(o.signal ? { signal: o.signal } : {}), timeoutMs: left() });
    if (f.child !== undefined || f.frameId !== frame.id) throw bad("the focus is not in the tab's top frame; give a selector, or focus the editor in the top frame first");
  }
  judgeAndHold(ts, resolved, frame.origin, core, hints);
  // A navigation since the node was resolved: the value would reach another document.
  const again = await top();
  if (again.loader !== frame.loader || again.origin !== frame.origin) throw bad("the page navigated while the secret was prepared");
  let r: EditorPageResult;
  try {
    const res = (await cmd("Runtime.callFunctionOn", { objectId, functionDeclaration: EDITOR_FN, arguments: [{ value: { text: value, selector: a.selector } }], returnByValue: true })) as
      { result?: { value?: unknown }; exceptionDetails?: unknown };
    if (res.exceptionDetails !== undefined || typeof res.result?.value !== "object" || res.result.value === null) throw bad("the editor could not be set");
    r = res.result.value as EditorPageResult;
  } finally {
    await s.command(tab, "Runtime.releaseObject", { objectId }, { timeoutMs: 5_000 }).catch(() => undefined);
  }
  if ("error" in r) throw bad(r.error);
  if (r.editor !== "unknown") return answer(r.editor, r.back, [value]);
  // An editor of its own: the node is focused (clicked when the page function could not focus it); then select-all and paste.
  if (a.selector !== null) await takeFocus(!r.focused);
  if (a.selector !== null) await requireTopFocus();
  const extra = await pasteInto(a.text);
  // pasteText resolves the placeholders itself: a TOTP code may have rolled over, so the read-back may match either.
  const next = (await resolveFresh(a.text, core, o.signal)).text();
  return answer("paste", await readBack(), [value, next], extra);
}
