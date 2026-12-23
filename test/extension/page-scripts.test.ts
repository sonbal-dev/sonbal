import { build } from "esbuild";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerDialogs, answerIfMarked, DIALOG_KEY, DIALOG_TOKEN, dialogsSeen, HIDDEN_ATTR, idleProbe, readMarked, snapshot } from "../../extension/src/page-scripts.js";
import { DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT } from "../../src/web/extension/wire.js";
import { tmpDir } from "../helpers/tmp-dir.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("page scripts", () => {
  it("answerDialogs: confirm OK, prompt its default, alert at once; each kept for dialogsSeen, at most 50", () => {
    const w: Record<string, any> = {};   // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.stubGlobal("window", w);
    answerDialogs("__k");
    expect(w.confirm("성인 인증이 필요합니다. 계속할까요?")).toBe(true);
    expect(w.prompt("Name?", "기본값")).toBe("기본값");
    expect(w.prompt("Name?")).toBe("");
    expect(w.alert(42)).toBeUndefined();
    expect(dialogsSeen("__k")).toEqual([
      { type: "confirm", message: "성인 인증이 필요합니다. 계속할까요?" }, { type: "prompt", message: "Name?" },
      { type: "prompt", message: "Name?" }, { type: "alert", message: "42" },
    ]);
    const confirm = w.confirm;
    answerDialogs("__k");   // a second injection (the same document) changes nothing
    expect(w.confirm).toBe(confirm);
    for (let i = 0; i < 100; i++) w.alert(`loop ${i}`);
    expect(dialogsSeen("__k")).toHaveLength(50);
    expect(Object.keys(w)).not.toContain("__k");   // not enumerable: a page listing window's keys does not see it
    expect(dialogsSeen("__other")).toEqual([]);
  });

  it("answerDialogs: a page that patches Array.prototype (map, push, slice) cannot change or see what the list keeps", () => {
    const w: Record<string, any> = {};   // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.stubGlobal("window", w);
    const proto = Array.prototype as any;   // eslint-disable-line @typescript-eslint/no-explicit-any
    const { map, push, slice } = proto;
    let tampered = 0, used = -1;
    let seen: unknown[] = [];
    try {
      answerDialogs("_p");
      proto.map = function () { tampered++; return []; };
      proto.push = function () { tampered++; return 0; };
      proto.slice = function () { tampered++; return []; };
      w.confirm("one");
      w.alert("two");
      seen = dialogsSeen("_p");
      used = tampered;   // read before restoring: the assertions below would call the patched methods too
    } finally { Object.assign(proto, { map, push, slice }); }
    expect(used).toBe(0);
    expect(seen).toEqual([{ type: "confirm", message: "one" }, { type: "alert", message: "two" }]);
  });

  it("answerDialogs: the page cannot add to the list, replace it or see the list itself", () => {
    const w: Record<string, any> = {};   // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.stubGlobal("window", w);
    answerDialogs("_k");
    w.confirm("real");
    const copy = w._k();
    copy.push({ type: "alert", message: "made up" });
    copy[0].message = "changed";
    expect(() => { w._k = () => [{ type: "alert", message: "made up" }]; }).toThrow();
    expect(() => Object.defineProperty(w, "_k", { value: [] })).toThrow();
    expect(dialogsSeen("_k")).toEqual([{ type: "confirm", message: "real" }]);
  });

  it("answerIfMarked: only a response that carried this install's token; the old fixed name, another token or the unfilled slot answer nothing", () => {
    const token = "0123456789abcdef01234567";
    const nav = (names: string[]): unknown => ({ getEntriesByType: (t: string) => (t === "navigation" ? [{ serverTiming: names.map((name) => ({ name })) }] : []) });
    for (const sent of [["sonbal-read"], ["fedcba9876543210fedcba98"], [`${token}0`], ["cache"], []]) {
      const w: Record<string, unknown> = {};
      vi.stubGlobal("window", w);
      vi.stubGlobal("performance", nav(sent));
      expect(answerIfMarked(token, "_k")).toBe(false);
      expect(w.confirm).toBeUndefined();   // the page's own confirm is left as it is
    }
    // The built slot is no token, even when a page sends the slot's text itself.
    vi.stubGlobal("window", {});
    vi.stubGlobal("performance", nav([DIALOG_TOKEN_SLOT]));
    expect(answerIfMarked(DIALOG_TOKEN_SLOT, "_k")).toBe(false);
    expect(DIALOG_TOKEN).toBe(DIALOG_TOKEN_SLOT);   // filled in only when the daemon installs the files
    const w: Record<string, any> = {};   // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.stubGlobal("window", w);
    vi.stubGlobal("performance", nav(["cache", token]));
    expect(answerIfMarked(token, "_k")).toBe(true);
    expect(w.confirm("go on?")).toBe(true);
    // The key carries no product name.
    expect(DIALOG_KEY).toBe(DIALOG_KEY_SLOT);   // a slot of its own, filled in with the token's key when the daemon installs the files
    expect(DIALOG_KEY.toLowerCase()).not.toContain("sonbal");
  });

  it("readMarked: only a navigation whose own response carried the mark; no navigation entry or no performance is no mark", () => {
    const mark = "0123456789abcdef01234567";
    const nav = (names: string[] | undefined): unknown => ({ getEntriesByType: (t: string) => (t === "navigation" ? [{ serverTiming: names?.map((name) => ({ name })) }] : []) });
    vi.stubGlobal("performance", nav(["cache", mark]));
    expect(readMarked(mark)).toBe(true);
    vi.stubGlobal("performance", nav(["cache", `${mark}x`]));
    expect(readMarked(mark)).toBe(false);
    vi.stubGlobal("performance", nav(undefined));
    expect(readMarked(mark)).toBe(false);
    vi.stubGlobal("performance", { getEntriesByType: () => [] });
    expect(readMarked(mark)).toBe(false);
    vi.stubGlobal("performance", { getEntriesByType: () => { throw new Error("no"); } });
    expect(readMarked(mark)).toBe(false);
  });

  it("snapshot: address, HTML, title, type, visible text and the navigation's status", () => {
    const { document } = parseHTML("<html><head><title>T</title><style>x{}</style></head><body><p>Hello   <b>there</b></p><script>var a=1</script><noscript>no</noscript></body></html>");
    vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
    vi.stubGlobal("location", { href: "https://news.example.com/a" });
    vi.stubGlobal("performance", { getEntriesByType: (t: string) => (t === "navigation" ? [{ responseStatus: 403 }] : []) });
    const s = snapshot();
    expect(s).toMatchObject({ url: "https://news.example.com/a", title: "T", contentType: "text/html", text: "Hello there", status: 403 });
    expect(s.html).toContain("<p>Hello");
  });

  it("snapshot: says a page is loading by its words when they are drawn, or by its main part showing its title alone", () => {
    const loading = (body: string, drawn = 1): boolean | undefined => {
      const { document } = parseHTML(`<html><body>${body}</body></html>`);
      for (const e of Array.from(document.querySelectorAll("*")) as unknown as { getClientRects: () => unknown[] }[]) e.getClientRects = () => Array(drawn);
      vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
      vi.stubGlobal("location", { href: "https://news.example.com/l" });
      vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible", display: "block", getPropertyValue: () => "" }));
      return snapshot().loading;
    };
    expect(loading("<p>Some text</p><div>Loading..</div>")).toBe(true);
    expect(loading("<p>Some text</p><div>Loading..</div>", 0)).toBe(false);
    expect(loading("<p>Loading... is what a page says while it waits for its data.</p>")).toBe(false);
    // The ECB's list: its title alone is seen while the rest is put together in hidden boxes.
    const main = (seen: string): string => `<main><h1>All news</h1><div>hidden parts</div></main><script></script><!--${seen}-->`;
    const at = (seen: string): boolean | undefined => {
      const { document } = parseHTML(`<html><body>${main(seen)}</body></html>`);
      for (const [e, value] of [[document.querySelector("main"), seen], [document.querySelector("h1"), "All news"]] as const) Object.defineProperty(e, "innerText", { value });
      Object.defineProperty(document, "scripts", { value: [1], configurable: true });
      vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
      return snapshot().loading;
    };
    expect(at("All news\n")).toBe(true);
    expect(at("All news\n1. A press release")).toBe(false);
  });

  it("snapshot: a page nested far deeper than the call stack allows is still read, in document order", () => {
    const { document } = parseHTML("<html><head><title>Deep</title></head><body><p>first</p></body></html>");
    let at = document.body as unknown as { appendChild(n: unknown): unknown };
    for (let i = 0; i < 20_000; i++) { const d = document.createElement("div"); at.appendChild(d); at = d as unknown as typeof at; }
    at.appendChild(document.createTextNode("bottom"));
    document.body.appendChild(document.createTextNode(" last"));
    vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
    vi.stubGlobal("location", { href: "https://news.example.com/deep" });
    vi.stubGlobal("performance", { getEntriesByType: () => [] });
    expect(snapshot().text).toBe("firstbottom last");
  });

  describe("snapshot: open shadow roots (W6 task 18)", () => {
    const setup = (): { document: any } => {   // eslint-disable-line @typescript-eslint/no-explicit-any
      const { document } = parseHTML('<html lang="en"><head><title>T</title></head><body><p>Light text</p><div id="host"></div><div id="closed"></div></body></html>');
      const root = (document.getElementById("host") as any).attachShadow({ mode: "open" });   // eslint-disable-line @typescript-eslint/no-explicit-any
      root.innerHTML = "<p>Shadow words <b>inside</b></p><span id=nested></span><script>var hidden=1</script>";
      const inner = (root.childNodes as any[]).find((n) => n.id === "nested").attachShadow({ mode: "open" });   // eslint-disable-line @typescript-eslint/no-explicit-any
      inner.innerHTML = "<i>Deeper words</i>";
      (document.getElementById("closed") as any).attachShadow({ mode: "closed" }).innerHTML = "<p>Closed words</p>";   // eslint-disable-line @typescript-eslint/no-explicit-any
      vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
      vi.stubGlobal("location", { href: "https://news.example.com/a" });
      vi.stubGlobal("performance", { getEntriesByType: () => [] });
      return { document };
    };

    it("text inside an open shadow root (nested ones too) is read; a closed root, scripts and styles are not", () => {
      setup();
      const s = snapshot();
      expect(s.text).toContain("Light text");
      expect(s.text).toContain("Shadow words inside");
      expect(s.text).toContain("Deeper words");
      expect(s.text).not.toContain("Closed words");
      expect(s.text).not.toContain("hidden");
    });

    it("the HTML is serialized with getHTML over the open roots where supported, shadow content in place of its template", () => {
      const { document } = setup();
      const seen: unknown[] = [];
      document.documentElement.getHTML = (o: unknown): string => {
        seen.push(o);
        return '<head><title>T</title></head><body><p>Light text</p><div id="host"><template shadowrootmode="open"><p>Shadow words inside</p></template></div></body>';
      };
      vi.stubGlobal("DOMParser", class { parseFromString(h: string): unknown { return parseHTML(h).document; } });
      const s = snapshot();
      expect(seen).toEqual([{ serializableShadowRoots: true, shadowRoots: [expect.anything(), expect.anything()] }]);
      expect(s.html).toContain("Shadow words inside");
      expect(s.html).toContain("data-shadow-root");
      expect(s.html).not.toContain("<template");
      expect(s.html).toContain('lang="en"');
    });

    it("more than a thousand roots, and roots nested several levels deep, are all unwrapped", () => {
      const { document } = setup();
      vi.stubGlobal("DOMParser", class { parseFromString(h: string): unknown { return parseHTML(h).document; } });
      const many = Array.from({ length: 1500 }, (_, i) => `<div><template shadowrootmode="open"><p>R${i}</p></template></div>`).join("");
      document.documentElement.getHTML = (): string => `<head></head><body>${many}</body>`;
      const flat = snapshot().html;
      expect(flat).not.toContain("<template");
      expect(flat).toContain("R0<");
      expect(flat).toContain("R1499<");
      document.documentElement.getHTML = (): string =>
        '<head></head><body><template shadowrootmode="open"><p>L1</p><template shadowrootmode="open"><p>L2</p><template shadowrootmode="open"><p>L3</p></template></template></template></body>';
      const nested = snapshot().html;
      expect(nested).not.toContain("<template");
      for (const w of ["L1", "L2", "L3"]) expect(nested).toContain(w);
    });

    it("without getHTML, or without open roots, the HTML is outerHTML as before", () => {
      const { document } = setup();
      expect(snapshot().html).toBe(document.documentElement.outerHTML);
      const plain = parseHTML("<html><body><p>x</p></body></html>").document;
      plain.documentElement.getHTML = (): string => { throw new Error("not called without open roots"); };
      vi.stubGlobal("document", Object.assign(plain, { contentType: "text/html" }));
      expect(snapshot().html).toBe(plain.documentElement.outerHTML);
    });
  });

  describe("snapshot: elements the browser does not render are marked in the HTML (field fix 3c)", () => {
    /**
     * A page where an inline `display:none` or `visibility:hidden` stands for what the browser computed: such an element
     * has no layout box (getClientRects is empty), display:contents has none either but its children do.
     */
    const setup = (body: string): { document: any } => {   // eslint-disable-line @typescript-eslint/no-explicit-any
      const { document } = parseHTML(`<html><head><title>T</title><meta name="x"></head><body>${body}</body></html>`);
      const styleOf = (el: Element): { display: string; visibility: string } => {
        const s = el.getAttribute("style") ?? "";
        return { display: /display:\s*none/.test(s) ? "none" : /display:\s*contents/.test(s) ? "contents" : "block", visibility: /visibility:\s*hidden/.test(s) ? "hidden" : "visible" };
      };
      for (const el of Array.from(document.querySelectorAll("*")) as Element[]) {
        (el as unknown as { getClientRects(): unknown[] }).getClientRects = () => {
          for (let n: Element | null = el; n; n = n.parentElement) if (styleOf(n).display === "none") return [];
          return styleOf(el).display === "contents" ? [] : [{}];
        };
      }
      vi.stubGlobal("getComputedStyle", (el: Element) => styleOf(el));
      vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
      vi.stubGlobal("location", { href: "https://news.example.com/a" });
      vi.stubGlobal("performance", { getEntriesByType: () => [] });
      return { document };
    };

    it("a display:none modal and a visibility:hidden menu are marked, their children are not, shown parts and <head> are not", () => {
      const { document } = setup('<div id="modal" class="sheet-overlay" style="display:none"><p id="in">로그인 후 이용</p></div>'
        + '<nav id="mobile" style="visibility:hidden"><a href="/m">menu</a></nav><div id="wrap" style="display:contents"><p id="shown">Shown words</p><p id="gone" style="display:none">x</p></div>');
      const s = snapshot(HIDDEN_ATTR);
      const marked = parseHTML(s.html).document;
      const ids = Array.from(marked.querySelectorAll(`[${HIDDEN_ATTR}]`)).map((e) => e.getAttribute("id"));
      expect(ids).toEqual(["modal", "mobile", "gone"]);
      expect(marked.querySelector("head [" + HIDDEN_ATTR + "]")).toBeNull();
      // The live page has no mark left afterwards.
      expect(document.documentElement.outerHTML).not.toContain(HIDDEN_ATTR);
    });

    it("without the attribute nothing is marked; at most 5000 marks on a huge page", () => {
      setup('<p style="display:none">a</p>');
      expect(snapshot().html).not.toContain(HIDDEN_ATTR);
      const { document } = setup(Array.from({ length: 6000 }, (_, i) => `<p style="display:none">h${i}</p>`).join(""));
      const html = snapshot(HIDDEN_ATTR).html;
      expect(html.split(`${HIDDEN_ATTR}=""`).length - 1).toBe(5000);
      expect(document.documentElement.outerHTML).not.toContain(HIDDEN_ATTR);
    });

    it("options, option groups and datalists are not looked into; all elements are found before any is marked", () => {
      const log: string[] = [];
      const { document } = setup('<select id="pick"><option id="o1" style="display:none">a</option><optgroup id="g"><option>b</option></optgroup></select>'
        + '<datalist id="dl" style="display:none"><option>c</option></datalist><p id="p1" style="display:none">x</p><p id="p2" style="display:none">y</p>');
      vi.stubGlobal("getComputedStyle", (el: Element) => {
        log.push(`read ${el.localName}`);
        const st = el.getAttribute("style") ?? "";
        return { display: /display:\s*none/.test(st) ? "none" : "block", visibility: "visible" };
      });
      const set = (document.body as Element).setAttribute;
      for (const el of Array.from(document.querySelectorAll("*")) as Element[]) {
        (el as unknown as { setAttribute(n: string, v: string): void }).setAttribute = function (this: Element, n: string, v: string) { if (n === HIDDEN_ATTR) log.push(`mark ${this.localName}`); set.call(this, n, v); };
      }
      const marked = Array.from(parseHTML(snapshot(HIDDEN_ATTR).html).document.querySelectorAll(`[${HIDDEN_ATTR}]`)).map((e) => e.getAttribute("id"));
      expect(marked).toEqual(["p1", "p2"]);
      expect(log.filter((l) => /option|optgroup|datalist/.test(l))).toEqual([]);
      // Every style read comes before the first mark.
      expect(log.findIndex((l) => l.startsWith("mark"))).toBeGreaterThan(log.map((l) => l.startsWith("read")).lastIndexOf(true));
    });

    it("the HTML starts with the document's doctype", () => {
      const { document } = parseHTML("<!DOCTYPE html><html><head><title>T</title></head><body><p>x</p></body></html>");
      vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
      vi.stubGlobal("location", { href: "https://news.example.com/a" });
      vi.stubGlobal("performance", { getEntriesByType: () => [] });
      expect(snapshot().html.startsWith("<!DOCTYPE html><html>")).toBe(true);
    });

    it("no mark is left on the page when reading the text throws", () => {
      const { document } = setup('<p style="display:none">a</p><div id="bad"></div>');
      Object.defineProperty(document.getElementById("bad"), "childNodes", { get: () => { throw new Error("text walk failed"); } });
      expect(() => snapshot(HIDDEN_ATTR)).toThrow("text walk failed");
      expect(document.querySelector(`[${HIDDEN_ATTR}]`)).toBeNull();
    });

    it("the marks go also when serializing fails", () => {
      const { document } = setup('<p style="display:none">a</p>');
      Object.defineProperty(document.documentElement, "outerHTML", { get: () => { throw new Error("serializing failed"); } });
      expect(() => snapshot(HIDDEN_ATTR)).toThrow("serializing failed");
      expect(document.querySelector(`[${HIDDEN_ATTR}]`)).toBeNull();
    });
  });

  it("snapshot: counts the content images of the frame (a loaded size over 100 px both ways, or an alt), not icons", () => {
    const { document } = parseHTML('<html><body><img id="big"><img id="wide"><img id="icon"><img id="alt" alt=" a chart "><img id="blank-alt" alt="  "><img id="none"></body></html>');
    const set = (id: string, w: number, h: number): void => {
      const el = document.getElementById(id) as unknown as Record<string, number>;
      el.naturalWidth = w; el.naturalHeight = h;
    };
    set("big", 640, 480); set("wide", 800, 90); set("icon", 80, 80); set("blank-alt", 16, 16);
    vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
    vi.stubGlobal("location", { href: "https://news.example.com/a" });
    vi.stubGlobal("performance", { getEntriesByType: () => [] });
    expect(snapshot().images).toBe(2);   // big, and the one with an alt
  });

  it("snapshot: the time since the last resource finished, for the thin-page wait", () => {
    const { document } = parseHTML("<html><body>x</body></html>");
    vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
    vi.stubGlobal("location", { href: "https://news.example.com/a" });
    const entries: Record<string, object[]> = { navigation: [{ responseStatus: 200 }], resource: [{ responseEnd: 400 }, { responseEnd: 1_000 }, { responseEnd: 700 }] };
    vi.stubGlobal("performance", { getEntriesByType: (t: string) => entries[t] ?? [], now: () => 1_500 });
    expect(snapshot().quietMs).toBe(500);
  });

  it("snapshot: status 0 when the browser does not report it", () => {
    const { document } = parseHTML("<html><body>x</body></html>");
    vi.stubGlobal("document", Object.assign(document, { contentType: "application/pdf" }));
    vi.stubGlobal("location", { href: "https://docs.example.com/r.pdf" });
    vi.stubGlobal("performance", { getEntriesByType: () => [{}] });
    expect(snapshot()).toMatchObject({ contentType: "application/pdf", status: 0 });
  });

  it("bundled as the build bundles it, each function runs from its own source alone (Chrome serializes it)", async () => {
    const out = await build({
      entryPoints: [join(process.cwd(), "extension/src/page-scripts.ts")], bundle: true, write: false, platform: "browser", format: "esm",
      target: "chrome125", logLevel: "silent",
    });
    const file = join(tmpDir("page-scripts-"), "page-scripts.mjs");
    writeFileSync(file, out.outputFiles[0]!.text);
    const mod = await import(pathToFileURL(file).href) as typeof import("../../extension/src/page-scripts.js");
    // A function made from the source text alone sees only globals, as in the page.
    const alone = <F>(f: F): F => new Function(`return (${String(f)});`)() as F;
    const { document } = parseHTML("<html><head><title>T</title></head><body><p>x</p></body></html>");
    vi.stubGlobal("document", Object.assign(document, { contentType: "text/html" }));
    vi.stubGlobal("location", { href: "https://news.example.com/a" });
    vi.stubGlobal("performance", { getEntriesByType: () => [{ responseStatus: 200 }] });
    expect(alone(mod.snapshot)()).toMatchObject({ url: "https://news.example.com/a", title: "T", text: "x", status: 200 });
    // The hidden-element marks too (the attribute comes as the argument).
    (document.querySelector("p") as unknown as { getClientRects(): unknown[] }).getClientRects = () => [];
    vi.stubGlobal("getComputedStyle", () => ({ display: "none", visibility: "visible" }));
    expect(alone(mod.snapshot)(mod.HIDDEN_ATTR).html).toContain(`<p ${mod.HIDDEN_ATTR}="">x</p>`);
    vi.stubGlobal("PerformanceObserver", class { observe(): void {} disconnect(): void {} });
    expect(await alone(mod.idleProbe)(5, 50)).toBe(true);
  });

  it("idleProbe: true 500 ms after the last resource finished, false at maxMs while requests keep finishing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let notify: (() => void) | undefined;
    vi.stubGlobal("PerformanceObserver", class {
      constructor(cb: () => void) { notify = cb; }
      observe(): void {}
      disconnect(): void { notify = undefined; }
    });
    let quiet: boolean | undefined;
    void idleProbe(500, 10_000).then((v) => { quiet = v; });
    await vi.advanceTimersByTimeAsync(300);
    notify?.();   // a resource finished at 300 ms
    await vi.advanceTimersByTimeAsync(400);
    expect(quiet).toBeUndefined();
    await vi.advanceTimersByTimeAsync(150);
    expect(quiet).toBe(true);

    let busy: boolean | undefined;
    void idleProbe(500, 2_000).then((v) => { busy = v; });
    const feed = setInterval(() => notify?.(), 200);
    await vi.advanceTimersByTimeAsync(2_100);
    clearInterval(feed);
    expect(busy).toBe(false);
  });
});
