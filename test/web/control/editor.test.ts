// sonbal.setEditorText (B2 Task 21, design 7.2): setEditorTextInPage on fixture pages in a real headless browser (P29:
// headless, skipped without Chrome or Edge), through the child-side helper (run-helpers.ts) with real playwright-core.
// The editor fixtures stand in for Monaco, CodeMirror 6 and CodeMirror 5 by the shapes the helper reaches (window.monaco,
// .cm-content's cmView, .CodeMirror's instance); each closes brackets and quotes on typed input, as the real ones do, so
// a value set through typing would come back changed while one set through the editor's API comes back as it was.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { EDITOR_HINT, readEditorTextInPage, sameEditorText } from "../../../src/web/control/editor.js";
import { makeSonbal, type SonbalHelpers } from "../../../src/web/control/engines/run-helpers.js";

const browserPath = findBrowser()?.path;

/** Text with brackets, quotes and a line break: an editor that auto-closes on typing would change it. */
const TEXT = `const f = (a) => { return ["x", 'y', \`z\`]; };\nif (a) { f("(") }`;

/** Closing pairs an auto-closing editor adds after an opening character typed. */
const AUTO_CLOSE = String.raw`
  const PAIRS = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'", [String.fromCharCode(96)]: String.fromCharCode(96) };
  const autoClose = (s) => s.split("").map((c) => c + (PAIRS[c] ?? "")).join("");
`;

const MONACO = `<!doctype html><title>monaco</title>
<div class="monaco-editor" id="m1"><textarea class="inputarea"></textarea><div class="view-lines"></div></div>
<div class="monaco-editor" id="m2"><textarea class="inputarea"></textarea><div class="view-lines"></div></div>
<textarea id="plain"></textarea>
<script>{${AUTO_CLOSE}
  const make = (id) => {
    const dom = document.getElementById(id);
    const ta = dom.querySelector("textarea");
    let value = "";
    const model = { getValue: () => value, setValue: (v) => { value = String(v); dom.querySelector(".view-lines").textContent = value; } };
    // Typed input goes through the editor's own handling, which closes pairs.
    ta.addEventListener("input", () => { model.setValue(value + autoClose(ta.value)); ta.value = ""; });
    return { getDomNode: () => dom, getModel: () => model, hasTextFocus: () => document.activeElement === ta, hasWidgetFocus: () => dom.contains(document.activeElement), setValue: (v) => model.setValue(v), getValue: () => model.getValue() };
  };
  const editors = [make("m1"), make("m2")];
  window.monaco = { editor: { getEditors: () => editors, getModels: () => editors.map((e) => e.getModel()) } };
}</script>`;

const CM6 = `<!doctype html><title>cm6</title>
<div class="cm-editor" id="c"><div class="cm-scroller"><div class="cm-content" contenteditable="true"></div></div></div>
<script>{${AUTO_CLOSE}
  const content = document.querySelector(".cm-content");
  let doc = "";
  const render = () => { content.textContent = doc; };
  const view = {
    get state() { return { doc: { length: doc.length, toString: () => doc } }; },
    dispatch(tr) { const c = tr.changes; doc = doc.slice(0, c.from) + (c.insert ?? "") + doc.slice(c.to ?? c.from); render(); },
  };
  // CodeMirror 6 keeps its DocView on the content element; the DocView holds the EditorView.
  content.cmView = { view, dom: content };
  content.addEventListener("beforeinput", (e) => { e.preventDefault(); if (e.data) view.dispatch({ changes: { from: doc.length, insert: autoClose(e.data) } }); });
}</script>`;

const CM5 = `<!doctype html><title>cm5</title>
<div class="CodeMirror" id="c"><div><textarea></textarea></div><div class="CodeMirror-code"></div></div>
<script>{${AUTO_CLOSE}
  const el = document.querySelector(".CodeMirror");
  const ta = el.querySelector("textarea");
  let value = "";
  const cm = { getValue: () => value, setValue: (v) => { value = String(v); el.querySelector(".CodeMirror-code").textContent = value; } };
  ta.addEventListener("input", () => { cm.setValue(value + autoClose(ta.value)); ta.value = ""; });
  el.CodeMirror = cm;
}</script>`;

const FIELDS = `<!doctype html><title>fields</title>
<textarea id="ta"></textarea><input id="in" type="text"><div id="ce" contenteditable="true">old</div><pre id="log"></pre>
<script>{
  const log = (e) => { document.getElementById("log").textContent += e.type + ":" + e.target.id + " "; };
  for (const id of ["ta", "in"]) { const el = document.getElementById(id); el.addEventListener("input", log); el.addEventListener("change", log); }
}</script>`;

/** Editors the helper does not know: a hidden input catcher behind a display (as Ace or a custom editor), one that keeps the text and one that closes pairs. */
const UNKNOWN = `<!doctype html><title>unknown</title>
<div class="odd" id="faithful"><textarea style="position:absolute;opacity:0;width:1px;height:1px"></textarea><div class="shown" style="white-space:pre"></div></div>
<div class="odd" id="closing"><textarea style="position:absolute;opacity:0;width:1px;height:1px"></textarea><div class="shown" style="white-space:pre"></div></div>
<script>{${AUTO_CLOSE}
  for (const id of ["faithful", "closing"]) {
    const box = document.getElementById(id);
    const ta = box.querySelector("textarea");
    const shown = box.querySelector(".shown");
    let value = "old text";
    shown.textContent = value;
    box.addEventListener("click", () => ta.focus());
    // A select-all in the catcher selects the whole text of the editor, as such editors do.
    ta.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { value = ""; e.preventDefault(); } });
    ta.addEventListener("input", () => { value += id === "closing" ? autoClose(ta.value) : ta.value; ta.value = ""; shown.textContent = value; });
  }
}</script>`;

describe.skipIf(!browserPath)("setEditorText in a real browser (headless)", () => {
  let browser: any;
  let page: any;
  let sonbal: SonbalHelpers;

  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    page = await browser.newPage();
    sonbal = makeSonbal({
      page,
      // The daemon's paste (run.ts editorText), stood in for by the browser's own keys: select all, then the text at once.
      ask: async (name, a) => {
        const { text, selector, focused } = a as { text: string; selector: string | null; focused: boolean };
        if (name !== "editorText") throw new Error("no daemon in this test");
        if (!focused && selector !== null) await page.click(selector);
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText(text);
        const back = (await page.evaluate(readEditorTextInPage, { selector })) as string;
        return { editor: "paste", length: back.length, verified: sameEditorText(back, text) };
      },
      targetOf: async () => "T1",
      fail: (cause, message) => Object.assign(new Error(message), { name: cause, sonbalCause: cause }),
    });
  }, 60_000);
  afterAll(async () => { await browser?.close(); }, 60_000);   // closing Chrome can take a while on a busy PC

  const text = (sel: string): Promise<string> => page.evaluate((s: string) => document.querySelector(s)!.textContent, sel);

  it("Monaco: the selected editor's model takes the text whole (no auto-close), the other editor is left alone", async () => {
    await page.setContent(MONACO);
    const r = await sonbal.setEditorText(TEXT, { selector: "#m2" });
    expect(r).toEqual({ editor: "monaco", length: TEXT.length, verified: true });
    expect(await page.evaluate(() => (window as any).monaco.editor.getEditors().map((e: any) => e.getValue()))).toEqual(["", TEXT]);
    // Without a selector: the focused editor.
    await page.focus("#m1 textarea");
    expect(await sonbal.setEditorText("one(")).toMatchObject({ editor: "monaco", verified: true });
    expect(await page.evaluate(() => (window as any).monaco.editor.getEditors()[0].getValue())).toBe("one(");
    // A selector outside every Monaco editor is that element, not an editor.
    expect(await sonbal.setEditorText("plain [", { selector: "#plain" })).toMatchObject({ editor: "textarea", verified: true });
  });

  it("CodeMirror 6: one dispatch replaces the whole document through the EditorView", async () => {
    await page.setContent(CM6);
    await page.evaluate(() => { (document.querySelector(".cm-content") as any).cmView.view.dispatch({ changes: { from: 0, insert: "old doc" } }); });
    const r = await sonbal.setEditorText(TEXT, { selector: ".cm-editor" });
    expect(r).toEqual({ editor: "codemirror6", length: TEXT.length, verified: true });
    expect(await page.evaluate(() => (document.querySelector(".cm-content") as any).cmView.view.state.doc.toString())).toBe(TEXT);
    // The focused content element finds the same editor.
    await page.focus(".cm-content");
    expect(await sonbal.setEditorText("x{")).toMatchObject({ editor: "codemirror6", verified: true });
  });

  it("CodeMirror 5: the instance's setValue", async () => {
    await page.setContent(CM5);
    expect(await sonbal.setEditorText(TEXT, { selector: "#c" })).toEqual({ editor: "codemirror5", length: TEXT.length, verified: true });
    expect(await page.evaluate(() => (document.querySelector(".CodeMirror") as any).CodeMirror.getValue())).toBe(TEXT);
    // Its hidden textarea, focused, belongs to the editor.
    await page.focus(".CodeMirror textarea");
    expect(await sonbal.setEditorText("y[")).toMatchObject({ editor: "codemirror5", verified: true });
  });

  it("a textarea and an input get their value with input and change events; a contenteditable gets the text", async () => {
    await page.setContent(FIELDS);
    expect(await sonbal.setEditorText(TEXT, { selector: "#ta" })).toEqual({ editor: "textarea", length: TEXT.length, verified: true });
    expect(await page.inputValue("#ta")).toBe(TEXT);
    const line = `say "hi" (now) [ok] {x}`;
    expect(await sonbal.setEditorText(line, { selector: "#in" })).toEqual({ editor: "input", length: line.length, verified: true });
    expect(await page.inputValue("#in")).toBe(line);
    expect(await text("#log")).toBe("input:ta change:ta input:in change:in ");
    expect(await sonbal.setEditorText(TEXT, { selector: "#ce" })).toEqual({ editor: "contenteditable", length: TEXT.length, verified: true });
    expect(await page.evaluate(() => (document.getElementById("ce") as HTMLElement).innerText)).toBe(TEXT);
  });

  it("an editor it does not know: the daemon pastes (select-all, the text at once), then a read-back; verified says whether the text came through", async () => {
    await page.setContent(UNKNOWN);
    const kept = await sonbal.setEditorText(TEXT, { selector: "#faithful" });
    expect(kept).toEqual({ editor: "paste", length: TEXT.length, verified: true });
    expect(await text("#faithful .shown")).toBe(TEXT);
    const changed = await sonbal.setEditorText("f(x)", { selector: "#closing" });
    expect(changed).toEqual({ editor: "paste", length: "f()x)".length, verified: false, hint: EDITOR_HINT });
    expect(await text("#closing .shown")).toBe("f()x)");
  });

  it("a selector that matches nothing, or nothing to type into, is bad_request; text must be a string", async () => {
    await page.setContent(FIELDS);
    await expect(sonbal.setEditorText("x", { selector: "#none" })).rejects.toMatchObject({ sonbalCause: "bad_request", message: expect.stringContaining("#none") });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(sonbal.setEditorText("x")).rejects.toMatchObject({ sonbalCause: "bad_request" });
    await expect(sonbal.setEditorText(5 as unknown as string)).rejects.toMatchObject({ sonbalCause: "bad_request" });
  });
});

describe("EDITOR_HINT", () => {
  it("names the site's own API through page.evaluate, and no later task", () => {
    expect(EDITOR_HINT).toBe("the editor changed the text (auto-close or formatting); use the site's own API through page.evaluate");
    expect(EDITOR_HINT).not.toMatch(/B4|clipboard/);
  });
});
