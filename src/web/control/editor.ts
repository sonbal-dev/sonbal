// sonbal.setEditorText's page side (B2 Task 21, design 7.2): run in the page with Playwright's page.evaluate, which
// serializes the function's source, so each function here uses nothing from outside its own body (no imports, no helper
// functions, no constants of this module), like page-snapshot.ts. The child's side (engines/run-helpers.ts) runs them,
// asks the daemon to paste into an editor it does not know (run.ts, editorText), and compares the read-back with the text.

/** The editors setEditorTextInPage sets through their own API (or as a form field or an editing host). */
export type KnownEditor = "monaco" | "codemirror6" | "codemirror5" | "textarea" | "input" | "contenteditable";

/** What setEditorTextInPage did: the editor and its text read back; an element it does not know (focused or not); or why there is nothing. */
export type EditorPageResult =
  | { editor: KnownEditor; back: string }
  | { editor: "unknown"; focused: boolean }
  | { error: string };

/** The hint of a read-back that differs from the text. */
export const EDITOR_HINT = "the editor changed the text (auto-close or formatting); use the site's own API through page.evaluate";

/**
 * Sets the whole text of an editor, trying each editor's own API in order: Monaco (the editor holding the target, else
 * the focused one, else the only one: its setValue), CodeMirror 6 (the EditorView of the .cm-editor holding the target,
 * one dispatch replacing the whole document), CodeMirror 5 (.CodeMirror's setValue), then the element itself (a textarea
 * or a text input: its value with input and change events; an editing host: its contents replaced by insertText). The
 * target is `selector`'s element, else the focused element. Anything else is `unknown`, focused for typing if it can be.
 */
export function setEditorTextInPage(a: { text: string; selector: string | null }): EditorPageResult {
  const text = a.text;
  let target: Element | null = null;
  if (a.selector !== null) {
    try { target = document.querySelector(a.selector); } catch (e) { return { error: `${a.selector} is not a valid selector (${e instanceof Error ? e.message : String(e)})` }; }
    if (target === null) return { error: `no element matches ${a.selector}` };
  }
  const active = document.activeElement !== null && document.activeElement !== document.body && document.activeElement !== document.documentElement ? document.activeElement : null;
  const anchor = target ?? active;
  const only = (sel: string): Element | null => { const all = document.querySelectorAll(sel); return all.length === 1 ? all[0]! : null; };

  // Monaco.
  const monaco = (window as unknown as { monaco?: { editor?: { getEditors?: () => unknown[]; getModels?: () => unknown[] } } }).monaco?.editor;
  if (monaco !== undefined) {
    type Ed = { getDomNode?: () => Element | null; getModel?: () => Model | null; hasTextFocus?: () => boolean; hasWidgetFocus?: () => boolean; setValue?: (v: string) => void };
    type Model = { getValue: () => string; setValue: (v: string) => void };
    let editors: Ed[] = [];
    try { editors = typeof monaco.getEditors === "function" ? (monaco.getEditors() as Ed[]) : []; } catch { editors = []; }
    let ed: Ed | undefined;
    if (anchor !== null) ed = editors.find((e) => { try { const d = e.getDomNode?.(); return d != null && d.contains(anchor); } catch { return false; } });
    else ed = editors.find((e) => { try { return e.hasTextFocus?.() === true || e.hasWidgetFocus?.() === true; } catch { return false; } }) ?? (editors.length === 1 ? editors[0] : undefined);
    let model: Model | null | undefined = ed?.getModel?.();
    if (ed === undefined && editors.length === 0 && (anchor === null || anchor.closest(".monaco-editor") !== null)) {
      // No editor list (an older Monaco): its one model.
      const models = (typeof monaco.getModels === "function" ? monaco.getModels() : []) as Model[];
      if (models.length === 1) model = models[0];
    }
    if (model != null) {
      if (ed !== undefined && typeof ed.setValue === "function") ed.setValue(text);
      else model.setValue(text);
      return { editor: "monaco", back: model.getValue() };
    }
  }

  // CodeMirror 6: its DocView is on the content element (cmView, or cmTile in later versions), and holds the EditorView.
  const cm6 = anchor !== null ? anchor.closest(".cm-editor") : only(".cm-editor");
  if (cm6 !== null) {
    type View = { state: { doc: { length: number; toString(): string } }; dispatch(tr: unknown): void };
    const isView = (v: unknown): v is View => {
      const x = v as View | null | undefined;
      return x != null && typeof x.dispatch === "function" && x.state != null && x.state.doc != null && typeof x.state.doc.length === "number";
    };
    let view: View | undefined;
    for (const node of [cm6.querySelector(".cm-content"), cm6]) {
      if (node === null || view !== undefined) continue;
      const rec = node as unknown as Record<string, unknown>;
      const tiles = [rec.cmView, rec.cmTile, ...Object.keys(rec).map((k) => rec[k])];
      for (const t of tiles) {
        const o = t as { view?: unknown; rootView?: { view?: unknown }; root?: { view?: unknown } } | null | undefined;
        const found = [o?.view, o?.rootView?.view, o?.root?.view, o].find(isView);
        if (found !== undefined) { view = found; break; }
      }
    }
    if (view !== undefined) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      return { editor: "codemirror6", back: view.state.doc.toString() };
    }
  }

  // CodeMirror 5.
  const cm5 = anchor !== null ? anchor.closest(".CodeMirror") : only(".CodeMirror");
  const cm5i = (cm5 as unknown as { CodeMirror?: { getValue?: () => string; setValue?: (v: string) => void } } | null)?.CodeMirror;
  if (cm5i && typeof cm5i.setValue === "function" && typeof cm5i.getValue === "function") {
    cm5i.setValue(text);
    return { editor: "codemirror5", back: cm5i.getValue() };
  }

  if (anchor === null) return { error: "nothing to type into: no element is focused and no selector was given" };

  // A form field: its value through the native setter (so a framework's own setter sees the change), then the events.
  const NOT_TEXT = ["checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color", "hidden"];
  if (anchor instanceof HTMLTextAreaElement || (anchor instanceof HTMLInputElement && !NOT_TEXT.includes(anchor.type))) {
    const proto = anchor instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (set) set.call(anchor, text); else anchor.value = text;
    anchor.dispatchEvent(new Event("input", { bubbles: true }));
    anchor.dispatchEvent(new Event("change", { bubbles: true }));
    return { editor: anchor instanceof HTMLTextAreaElement ? "textarea" : "input", back: anchor.value };
  }

  // An editing host: its whole contents selected, then replaced by insertText (the editor's own input handling sees it).
  if (anchor instanceof HTMLElement && anchor.isContentEditable) {
    let host: HTMLElement = anchor;
    while (host.parentElement !== null && host.parentElement.isContentEditable) host = host.parentElement;
    host.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(host);
    sel?.removeAllRanges();
    sel?.addRange(range);
    let ok = false;
    try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
    if (!ok) {
      host.textContent = text;
      host.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
    return { editor: "contenteditable", back: host.innerText };
  }

  if (anchor instanceof HTMLElement) anchor.focus();
  const now = document.activeElement;
  return { editor: "unknown", focused: now !== null && (now === anchor || anchor.contains(now)) };
}

/** The text of the editor setEditorText typed into: `selector`'s element (else the focused one), its value or its rendered text. */
export function readEditorTextInPage(a: { selector: string | null }): string {
  const el = a.selector !== null ? document.querySelector(a.selector) : document.activeElement;
  if (el === null) return "";
  const v = (el as { value?: unknown }).value;
  if (typeof v === "string") return v;
  return el instanceof HTMLElement ? el.innerText : el.textContent ?? "";
}

/** Whether a read-back is the text: line ends as \n, and one trailing line end of rendered text left out. */
export function sameEditorText(back: string, text: string): boolean {
  const norm = (s: string): string => s.replace(/\r\n?/g, "\n");
  const b = norm(back);
  const t = norm(text);
  return b === t || (b.endsWith("\n") && !t.endsWith("\n") && b.slice(0, -1) === t);
}
