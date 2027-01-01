// What is put right in a page before its text is chosen: hidden layers, form choices, links that are scripts, code, formulas.
import { collapseSpace } from "../../detect.js";
import { HIDDEN_ATTR } from "../../page-snapshot.js";
import { HIDDEN_SELECTOR_MARKED, dense, elementsById, linkChars, queryAll, type Doc, type El } from "./dom.js";
import { MENU_LINKS, MENU_LINK_SHARE } from "./main-part.js";

/** What a page keeps ready and does not show: its error text, and the panel its results are filtered with. */
export const UNSHOWN = '[style*="display:none"], [style*="display: none"]', FAILURE_CLASS = /(?:^|[\s_-])(?:error|fail(?:ed|ure)?|retry)(?:$|[\s_-])/i;
/** What a list says when nothing was found, kept ready while something is. */
export const NONE_FOUND = /(?:no|n[o']t (?:have |find |found )?any) (?:matching |search )?(?:results?|items?|records?|data|matches)\b|(?:결과|데이터|자료|내역|게시물|상품)(?:이|가|은|는)? ?(?:없|존재하지)/i;
/** What a link says of its window to a screen reader. */
export const NEW_WINDOW = /^[([]?\s*(?:새\s*창(?:\s*(?:열림|열기|으로 열기|으로 이동|이동))?|opens? in (?:a )?new (?:tab|window))\s*[)\]]?$/i;
/** Messages a page keeps ready and does not show ("You signed out in another tab"). Only these: hidden text can be content. */
export const UNSHOWN_MESSAGE = ["[role=alert]", "[class*=flash]", "[class*=toast]", "[class*=snackbar]"].map((s) => `${s}[hidden]`).join(", ");
/** The help that shows while the pointer rests on something. */
export const HOVER_HELP = "[role=tooltip]";

/** A heading with blocks inside came out as an empty "#" and a line of its own. */
export function oneLineHeadings(document: Doc): void {
  for (const h of queryAll(document, "h1, h2, h3, h4, h5, h6")) {
    for (const b of queryAll(h, "div, p, section, header")) {
      const s = document.createElement("span");
      s.innerHTML = ` ${b.innerHTML} `;
      b.replaceWith(s);
    }
  }
}

const COMMENTS = "ytd-comments, #comments, #disqus_thread, [class~=comments], [class*=comment-list], [class*=comment_list], [class*=commentList], [id*=comment_list], [id*=commentList], [class*=reply_list]";
const COMMENTS_MIN = 200;
/** A wiki's own tools around the text: the page in other languages, menus that open, jumps. */
export const WIKI_TOOLS = ".mw-portlet, .vector-dropdown, .mw-jump-link, .vector-page-toolbar, .vector-toc, .vector-sticky-header, .vector-column-end, .vector-pinnable-header, .mw-indicators";
/** What readers' comments have about them, and a document's own section on comments has not. */
const COMMENT_SIGNS = "form, textarea, input, button, time, iframe, img, [class*=comment], [class*=reply], [class*=author], [class*=avatar], [class*=date], [class*=user]";

/** A manual's section on (code) comments has the name of a page's comments, for which article extraction would drop it. */
export function ownCommentSections(document: Doc): void {
  for (const e of queryAll(document, "article #comments, main #comments, [role=main] #comments, section#comments")) {
    if (e.querySelector("h1, h2, h3, h4") !== null && e.querySelector("p") !== null && e.querySelector(COMMENT_SIGNS) === null) e.removeAttribute("id");
  }
}

/** How long the page's comments are when the extract is without them; 0 when it has none or holds them. */
export function commentsLeftOut(document: Doc, body: string): number {
  let most = "";
  for (const el of queryAll(document, COMMENTS)) { const t = collapseSpace(el.textContent ?? ""); if (t.length > most.length) most = t; }
  if (most.length < COMMENTS_MIN) return 0;
  const middle = dense(most).slice(Math.floor(dense(most).length / 2)).slice(0, 40);
  return dense(body).includes(middle) ? 0 : most.length;
}

/** What a block of code never holds: such a <pre> is a page's own text in fixed width and is converted as before. */
const NOT_CODE = "img, table, p, ul, ol, h1, h2, h3, h4, h5, h6, input, textarea, button, iframe";
const COPY_BUTTON_CHARS = 20;
const LINE = "div, li, span[class~=line], span[class~=token-line]";

/** An example in several forms (ES modules and CommonJS) in one <pre>, a switch showing one at a time: each gets a <pre> of its own. */
function splitForms(document: Doc, pre: El): void {
  const kids = Array.from(pre.children) as El[], forms = kids.filter((k) => k.localName === "code");
  if (forms.length < 2 || !forms.every((f) => (f.textContent ?? "").includes("\n") || /\blang(?:uage)?-/.test(f.getAttribute("class") ?? ""))) return;
  // Beside them only the switch and a bar with the language's name; anything else is the page's text.
  const around = Array.from(pre.childNodes).filter((n) => !forms.includes(n as El)).map((n) => n.textContent ?? "").join("").replace(/\bcopy\b/gi, "").trim();
  if (around.length > COPY_BUTTON_CHARS) return;
  for (const f of forms) { const own = document.createElement("pre") as El; own.appendChild(f); pre.before(own); }
  pre.remove();
}

/**
 * Code as its plain text in <pre><code>, the one shape that becomes a fenced block: a <pre> without <code>, or with its
 * lines in elements of their own, came out as escaped text (a manual's SQL as "\\[ WHERE \\]") or on a single line.
 */
export function plainCode(document: Doc): void {
  for (const pre of queryAll(document, "pre")) splitForms(document, pre);
  for (const pre of queryAll(document, "pre")) {
    // The "Copy" button a site puts into its code boxes, with the bar it stands in.
    for (const b of queryAll(pre, "button")) {
      if ((b.textContent ?? "").trim().length > COPY_BUTTON_CHARS) continue;
      const bar = b.parentElement as El | null;
      b.remove();
      if (bar !== null && bar !== pre && bar.localName === "div" && (bar.textContent ?? "").trim() === "" && bar.children.length === 0) bar.remove();
    }
    if (pre.querySelector(NOT_CODE) !== null) continue;
    const only = pre.children.length === 1 && pre.children[0]!.tagName === "CODE" ? pre.children[0]! as El : undefined;
    for (const br of queryAll(pre, "br")) br.replaceWith(document.createTextNode("\n"));
    const lines = queryAll(pre, LINE).filter((l) => l.querySelector(LINE) === null);
    const whole = pre.textContent ?? "";
    const broken = lines.length > 1 && !whole.trim().includes("\n");
    if (only !== undefined && lines.length === 0) continue;   // in boxes, extraction would take the lines for paragraphs and drop their indentation
    const text = broken ? lines.map((l) => l.textContent ?? "").join("\n") : whole;
    if (text.trim() === "") continue;
    const code = document.createElement("code");
    const lang = /(?:^|\s)(?:language|lang|brush:?|highlight-source)-?\s?([a-z][\w+#-]*)/i.exec(`${pre.getAttribute("class") ?? ""} ${only?.getAttribute("class") ?? pre.querySelector("code")?.getAttribute("class") ?? ""}`)?.[1];
    if (lang !== undefined) code.setAttribute("class", `language-${lang}`);
    code.textContent = text;
    pre.innerHTML = "";
    pre.appendChild(code);
  }
}

export const TEX = "data-tex";
/** What holds one formula: the page's own wrapper (which often has it twice, once to see and once to be read aloud), or the bare <math>. */
const FORMULAS = ".mwe-math-element, .katex-display, .katex, .math-container, mjx-container, math";
const OPERATORS: Record<string, string> = { "−": "-", "∗": "*", "⁢": "", "⁡": "", "⁣": "", "⁤": "" };

/** MathML's structure as TeX, for a formula that comes without its source: fractions, powers, indices and roots. */
function mathTex(n: El): string {
  const kids = Array.from(n.children) as El[];
  const at = (i: number): string => (kids[i] === undefined ? "" : mathTex(kids[i]!));
  const all = (): string => kids.map(mathTex).join("");
  const base = (i: number): string => (at(i).length > 1 ? `{${at(i)}}` : at(i));
  switch (n.tagName.toLowerCase()) {
    case "mi": case "mn": case "mo": case "ms": { const t = collapseSpace(n.textContent ?? ""); return OPERATORS[t] ?? (t.length > 1 && /^[a-z]+$/i.test(t) ? `\\mathrm{${t}}` : t); }
    case "mtext": return `\\text{${collapseSpace(n.textContent ?? "")}}`;
    case "mfrac": return `\\frac{${at(0)}}{${at(1)}}`;
    case "msup": case "mover": return `${base(0)}^{${at(1)}}`;
    case "msub": case "munder": return `${base(0)}_{${at(1)}}`;
    case "msubsup": case "munderover": return `${base(0)}_{${at(1)}}^{${at(2)}}`;
    case "msqrt": return `\\sqrt{${all()}}`;
    case "mroot": return `\\sqrt[${at(1)}]{${at(0)}}`;
    case "mtable": return kids.map(mathTex).join(" \\\\ ");
    case "mtr": return kids.map(mathTex).join(" & ");
    case "semantics": return at(0);
    case "annotation": case "annotation-xml": case "mspace": return "";
    default: return all();
  }
}

/** The TeX a wiki keeps on its formula (data-mw's body.extsrc). */
function wikiTex(math: El | null): string | undefined {
  const raw = math?.getAttribute("data-mw");
  if (!raw) return undefined;
  try { const t = (JSON.parse(raw) as { body?: { extsrc?: unknown } }).body?.extsrc; return typeof t === "string" ? t : undefined; } catch { return undefined; }
}

/**
 * A formula as its TeX ($...$), when the page has it (Wikipedia, arXiv, KaTeX, MathJax's sources): the text of a
 * <math> loses its fractions and powers ("12σ2S2" for ½σ²S²), so it says something else.
 */
export function texFormulas(document: Doc): void {
  for (const el of queryAll(document, FORMULAS)) {
    if (el.parentElement?.closest(`[${TEX}], ${FORMULAS}`)) continue;
    const math = el.tagName.toLowerCase() === "math" ? el : el.querySelector("math") as El | null;
    const own = el.matches(".math-container") ? /^\s*(\${1,2})([^$]+)\1\s*$/.exec(el.textContent ?? "") : null;
    let tex = (own?.[2] ?? math?.querySelector('annotation[encoding*="tex" i]')?.textContent ?? math?.getAttribute("alttext") ?? wikiTex(math) ?? (math ? mathTex(math) : "")).trim();
    tex = (/^\{\\(?:displaystyle|textstyle)\s?([\s\S]*)\}$/.exec(tex)?.[1] ?? tex).replace(/\s+/g, " ").trim();
    if (tex === "") continue;
    const cell = el.closest("td, th") !== null;
    if (cell) tex = tex.replace(/\\\|/g, "\\Vert ").replace(/\|/g, "\\vert ");
    const block = !cell && (own?.[1] === "$$" || el.matches(".katex-display") || math?.getAttribute("display") === "block");
    const span = document.createElement(block ? "p" : "span");
    const inner = block ? span.appendChild(document.createElement("span")) as El : span;
    inner.setAttribute(TEX, block ? "block" : "inline");
    inner.textContent = tex;
    el.replaceWith(span);
  }
}

/** A list of this many boxes to tick (a search form's offices, sorts, years) is left out of a page; its entries are this short. */
const CHOICES_MIN = 8, CHOICE_CHARS = 30;

/** Takes a form's long lists of choices out; returns how many choices went. */
export function dropChoices(root: El): number {
  let n = 0;
  for (const list of queryAll(root, "ul, ol, fieldset")) {
    if (!root.contains(list)) continue;
    const boxes = list.querySelectorAll('input[type="checkbox"], input[type="radio"]').length;
    if (boxes < CHOICES_MIN || list.querySelector("a[href], table, p") !== null || collapseSpace(list.textContent ?? "").length > boxes * CHOICE_CHARS) continue;
    n += boxes;
    list.remove();
  }
  return n;
}

/**
 * Board programs many public offices run, whose attachments open by script alone: what the script makes of its values, on any host.
 * HHBbs is 울산시's: its table of 재건축 projects, an xlsx, was named on the page without an address.
 */
const BOARD_LINKS: ReadonlyArray<{ onclick: string; href: string }> = [
  { onclick: "HHBbs.EncDownFile('{path}','{board}','{file}','{sn}'", href: "{path}/enc/media/bbsFileDown.do?bbsId={board}&atchFileId={file}&fileSn={sn}" },
];
/**
 * Links that work by the page's own script. A rule says which address an onclick stands for (KIND's filings; a button
 * becomes a link then: data.go.kr's downloads); any other
 * whose address is "#" or a mark the page does not have leads nowhere outside the page: its words stay, not the link.
 */
export function scriptLinks(document: Doc, own: ReadonlyArray<{ onclick: string; href: string }>): void {
  const made = [...own, ...BOARD_LINKS].map((r) => {
    const names: string[] = [];
    const re = r.onclick.split(/(\{\w+\})/).map((p) => (/^\{\w+\}$/.test(p) ? (names.push(p.slice(1, -1)), "([^'\"(),;]*)") : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
    return { re: new RegExp(re), names, href: r.href };
  });
  const values = (run: string): string => run.replace(/,\s+/g, ",").replace(/\s+\)/g, ")");
  for (const b of made.length === 0 ? [] : queryAll(document, "button[onclick]")) {
    const run = values(b.getAttribute("onclick") ?? "");
    if (!made.some((m) => m.re.test(run))) continue;
    const a = document.createElement("a") as unknown as El;
    a.setAttribute("onclick", run);
    a.textContent = collapseSpace(b.textContent ?? "") || (b.getAttribute("title") ?? "");
    b.replaceWith(a as never);
  }
  let byId: ReturnType<typeof elementsById> | undefined;
  for (const a of queryAll(document, "a[onclick]")) {
    const href = (a.getAttribute("href") ?? "").trim(), run = values(a.getAttribute("onclick") ?? "");
    for (const m of made) {
      const hit = m.re.exec(run);
      if (hit === null) continue;
      a.setAttribute("href", m.names.reduce((h, n, i) => h.split(`{${n}}`).join(n === "path" ? encodeURI(hit[i + 1] ?? "") : encodeURIComponent(hit[i + 1] ?? "")), m.href));
      break;
    }
    if (a.getAttribute("href") !== href || !/^#(?![/!])/.test(href)) continue;
    if (href === "#" || (byId ??= elementsById(document))(href.slice(1)) === null) a.removeAttribute("href");
  }
}

const ADDRESS_IN_SCRIPT = /(['"])((?:https?:\/\/|\/(?!\/)|[\w-]+\.(?:do|es|jsp|php|aspx?|html?)\?)[^'"\s<>]*)\1/g;

/** A link that runs a script with one address among its words ("javascript:open('/board.es?no=1')", "location.href='view.do?no=7'") leads there. */
export function addressedScripts(document: Doc): void {
  for (const a of queryAll(document, 'a[href^="javascript:" i], a[href="#"][onclick], a[href=""][onclick], a[onclick]:not([href])')) {
    const href = a.getAttribute("href") ?? "";
    const found = [...`${/^javascript:/i.test(href) ? href : ""} ${a.getAttribute("onclick") ?? ""}`.matchAll(ADDRESS_IN_SCRIPT)].map((m) => m[2]!);
    if (new Set(found).size === 1 && found[0] !== "/") a.setAttribute("href", found[0]!);
  }
}

/** Public boards (selectNttList.do: the tax service, customs, many schools) whose titles open by a script from a number they carry. */
export function boardLinks(document: Doc, baseUrl: string): void {
  let u: URL;
  try { u = new URL(baseUrl); } catch { return; }
  if (!/\/selectNttList\.do$/.test(u.pathname)) return;
  for (const a of queryAll(document, "a.nttInfoBtn[data-id]")) {
    if (!/^(?:javascript:|#|$)/i.test((a.getAttribute("href") ?? "").trim())) continue;
    const to = new URL("selectNttInfo.do", u);
    for (const [k, v] of [["mi", a.getAttribute("data-mi") ?? u.searchParams.get("mi")], ["bbsId", a.getAttribute("data-bbs") ?? u.searchParams.get("bbsId")], ["nttSn", a.getAttribute("data-id")], ["nttSnUrl", a.getAttribute("data-url")]] as const) if (v) to.searchParams.set(k, v);
    a.setAttribute("href", to.href);
  }
}

/** What a link has besides words that makes it more than an empty one. */
const LINK_HOLDS = "img, picture, video, audio, iframe, object";
/** A dialog that is closed (a sign-up box waiting for a click): no reader sees it. */
export const CLOSED_DIALOGS = '[role="dialog"][aria-hidden="true"], [role="alertdialog"][aria-hidden="true"], dialog:not([open]), .modal.fade:not(.show):not(.in)';
/** A pop-up by its name; one the browser did not show is no part of the page (a site's terms were read as its article). */
export const POP_UPS = '[class*="modal"], [class*="popup"], [class*="layer-pop"], [class*="layer_pop"], [class*="layerpop" i]';
/** Hidden boxes above the page's heading go when they are this long together (a line or two is worth keeping), and at most this share of the page. */
const HIDDEN_ABOVE_MIN = 300, HIDDEN_ABOVE_MAX = 0.6;

/**
 * What stands above the page's heading and is not shown is the site's, not the page's: forms, offers and panels waiting
 * for a click (Barchart has thousands of characters of them). Below the heading a hidden part stays: a closed section.
 */
export function dropHiddenBefore(document: Doc): number {
  const h1 = queryAll(document, "h1").find((h) => h.closest(HIDDEN_SELECTOR_MARKED) === null && dense(h.textContent ?? "") !== "" && h.closest("header, nav, [role=banner]") === null);
  if (!h1) return 0;
  const above = queryAll(document, HIDDEN_SELECTOR_MARKED).filter((el) => (h1.compareDocumentPosition(el) & 2) !== 0 && !el.contains(h1) && el.closest("table") === null && queryAll(el, "h1, article, main").length === 0);
  const outer = above.filter((el) => el.parentElement?.closest(HIDDEN_SELECTOR_MARKED) == null);
  const chars = outer.reduce((n, el) => n + dense(el.textContent ?? "").length, 0);
  if (chars < HIDDEN_ABOVE_MIN || chars > HIDDEN_ABOVE_MAX * dense(document.body?.textContent ?? "").length) return 0;
  for (const el of outer) el.remove();
  return chars;
}

/** A closed menu (a site map in a layer, a breadcrumb's list) in a <nav> or outside the page's main part: a hidden box of mostly links. */
export function dropHiddenMenus(document: Doc): void {
  for (const el of queryAll(document, HIDDEN_SELECTOR_MARKED)) {
    if (!document.contains(el) || (el.closest("main, article, [role=main], table") !== null && el.closest("nav, [role=navigation]") === null) || el.querySelector("main, article, [role=main], h1, table") !== null) continue;
    if (queryAll(el, "a[href]").length >= MENU_LINKS && linkChars(el) >= MENU_LINK_SHARE * dense(el.textContent ?? "").length) el.remove();
  }
}

const FORM_CONTROLS = "input:not([type=hidden]), select, textarea, button, [role=button], [role=combobox]";

/**
 * The steps of a form that are not the one shown: hidden boxes beside a shown box of the same kind (tag and first
 * class), when one of them holds a field and each a control. Left in, they read as if the form asked for all at once.
 */
export function dropOtherSteps(document: Doc): number {
  const isHidden = (e: El): boolean => e.hasAttribute(HIDDEN_ATTR);
  const kind = (e: El): string => `${e.tagName}.${(e.getAttribute("class") ?? "").trim().split(/\s+/)[0]}`;
  let n = 0;
  for (const el of queryAll(document, "div[class], section[class], fieldset[class], form[class], li[class]").filter(isHidden)) {
    const parent = el.parentElement;
    if (!parent || parent.closest(HIDDEN_SELECTOR_MARKED) || kind(el).endsWith(".")) continue;
    const same = Array.from(parent.children as unknown as El[]).filter((x) => kind(x) === kind(el));
    const shown = same.filter((x) => !isHidden(x));
    if (shown.length !== 1 || !same.every((x) => x.querySelector(FORM_CONTROLS))) continue;
    if (!same.some((x) => x.querySelector("input:not([type=hidden]), select, textarea"))) continue;
    for (const x of same) if (isHidden(x)) { x.remove(); n++; }
  }
  return n;
}

/** An encyclopedia's "[edit]" at every heading goes, and a link with nothing in it; one with a label (an icon's) gets it as its words. */
export function dropWordlessLinks(root: El): void {
  for (const e of queryAll(root, ".mw-editsection")) e.remove();
  // A manual's "¶" or "#" after a heading links to the heading itself.
  for (const a of queryAll(root, 'h1 a[href*="#"], h2 a[href*="#"], h3 a[href*="#"], h4 a[href*="#"], h5 a[href*="#"], h6 a[href*="#"], a.headerlink')) if (/^[^\p{L}\p{N}]{1,2}$/u.test(collapseSpace(a.textContent ?? "")) && a.querySelector(LINK_HOLDS) === null) a.remove();
  for (const a of queryAll(root, "a[href]")) {
    if (collapseSpace(a.textContent ?? "") !== "" || a.querySelector(LINK_HOLDS) !== null) continue;
    const label = collapseSpace(a.getAttribute("aria-label") ?? a.getAttribute("title") ?? "");
    // An icon in a heading that leads to the heading itself or runs a script (a star, a chain) is no part of its words.
    const control = a.closest("h1, h2, h3, h4, h5, h6") !== null && /^(?:#|javascript:|$)/i.test((a.getAttribute("href") ?? "").trim());
    if (label === "" || control) a.remove(); else a.textContent = label;
  }
}

/** How far up from a covering link its card's title is looked for, and the least a title has. */
const CARD_UP = 5, CARD_TITLE_MIN = 8;

/**
 * A card with its title in plain text and an empty-looking link laid over the whole of it, the title again in it for
 * screen readers only: the link goes to the title, where a reader looks for it, and the repeat goes.
 */
export function coverLinks(document: Doc): void {
  for (const a of queryAll(document, "a[href]")) {
    const hidden = a.querySelector(".sr-only, .visually-hidden, .screen-reader-text");
    const words = dense(a.textContent ?? "");
    if (hidden === null || words.length < CARD_TITLE_MIN || dense(hidden.textContent ?? "") !== words || a.querySelector("img, picture, svg") !== null) continue;
    let card = a.parentElement as El | null;
    for (let up = 0; card !== null && up < CARD_UP && card.tagName !== "BODY"; up++, card = card.parentElement as El | null) {
      const title = queryAll(card, "h1, h2, h3, h4, h5, h6, div, p, span, strong").filter((e) => !e.contains(a) && !a.contains(e) && e.closest("a, button") === null && e.querySelector("a, button") === null && dense(e.textContent ?? "") === words).at(-1);
      if (title === undefined) continue;
      a.textContent = collapseSpace(title.textContent ?? "");
      title.replaceChildren(a);
      break;
    }
  }
}

/** A link's tooltip that repeats its text, or is a text of its own (a whole commit message), is not carried along. */
const LINK_TITLE_MAX = 120;

export function dropLinkTitles(document: Doc): void {
  for (const a of queryAll(document, "a[title]")) {
    const title = a.getAttribute("title") ?? "", t = dense(title), text = dense(a.textContent ?? "");
    if (title.length > LINK_TITLE_MAX || t === "" || (text !== "" && (text.includes(t) || t === text))) a.removeAttribute("title");
  }
}

/** "97,241 reviews", "댓글 31": a number with its word, whole. */
const COUNT_FIRST = /^\d[\d,.]*\s*[\p{L}%]+$/u, COUNT_LAST = /^\p{L}+\s*:?\s*\d[\d,.]*$/u;
/** A price's change after the price: with a plus or an arrow, or a minus between two numbers with decimals or thousands ("2024-12" is one). */
const CHANGE = /^[+▲▼△▽]\s*\d/, MINUS = /^[-−]\d[\d,]*\.\d+/, EXACT = /\d[,.]\d+$/;
/** A name with its price: letters, then a number with decimals or thousands. */
const NAME_ONLY = /\p{L}{2}$/u, PRICE = /^\d{1,3}(?:,\d{3})+|^\d+\.\d/;

const apart = (one: string, two: string): boolean =>
  [COUNT_FIRST, COUNT_LAST].some((r) => r.test(one) && r.test(two))
  || (/\d$/.test(one) && CHANGE.test(two)) || (EXACT.test(one) && MINUS.test(two)) || (NAME_ONLY.test(one) && !/\d/.test(one) && PRICE.test(two));

/** Two such pieces that stand side by side with only the page's style (or an icon) between them get a space. */
export function spaceCounts(document: Doc): void {
  for (const e of queryAll(document, "span, b, strong, em, a")) {
    let n = e.nextSibling;
    while (n !== null && (n.nodeType === 8 || (n.nodeType === 1 && n.textContent === "" && /^(?:SPAN|I|SVG)$/i.test(n.nodeName)))) n = n.nextSibling;   // a comment or an icon is not a gap
    if (n === null || n.nodeType !== 1 || !/^(?:SPAN|B|STRONG|EM|A)$/i.test(n.nodeName)) continue;
    const [one, two] = [e, n].map((x) => (x.textContent ?? "").replace(/\s+/g, " "));
    if (one!.length > 40 || two!.length > 40) continue;
    if (apart(one!, two!)) e.parentNode!.insertBefore(document.createTextNode(" "), n);
  }
}

/** Bold inside bold says nothing more, and as Markdown its marks run together ("****a**b**"). */
export function flattenBold(root: El): void {
  for (const e of queryAll(root, "strong strong, strong b, b strong, b b, em em, em i, i em, i i")) e.replaceWith(...(Array.from(e.childNodes) as never[]));
}

/** A name of its own for a loading sign or the pattern drawn before a list has its rows. */
const WAIT_SIGN = /^(?:skeleton[\w-]*|[\w-]*skeleton|loading|loader|spinner|loading[-_]?(?:bar|box|wrap|area|img|image|layer|div|spinner|indicator|overlay))$/i;

/** What a page keeps ready, hidden, for a visitor it turns away or lets wait. */
const REFUSAL = /(?:접속|접근|이용)이? ?(?:차단|제한|거부) ?되었습니다|접속이? ?불가(?:능)?합니다|(?:접근|접속) ?대기 ?중입니다|\baccess (?:is |has been )?(?:denied|blocked)\b|\byou have been blocked\b|\btoo many requests\b|\byou are (?:now )?in (?:line|the queue)\b/i;
/** The longest such notice; a longer hidden part is content that speaks of one. */
const REFUSAL_CHARS = 300;

/**
 * Hidden parts stay in the Markdown (a closed tab has content), but not the signs a page shows while it waits: they read
 * as an empty list. Nor the notices of a refusal that did not happen: they stand first and read as if it had.
 */
export function dropHiddenSigns(document: Doc): void {
  for (const e of queryAll(document, `[hidden], [style*="display:none"], [style*="display: none"], ${HIDDEN_SELECTOR_MARKED}`)) {
    if ([e.getAttribute("id") ?? "", ...(e.getAttribute("class") ?? "").split(/\s+/)].some((n) => WAIT_SIGN.test(n))) { e.remove(); continue; }
    if (e.closest("details, dl, li, td") !== null) continue;   // the answer to a question about it
    const said = collapseSpace(e.textContent ?? "");
    if (said.length <= REFUSAL_CHARS && REFUSAL.test(said)) e.remove();
  }
}

/** A class name that ends as the short form of its neighbour's ("header-label" and "header-label-short"). */
const SHORT_FORM = /^(.+?)(?:-|_|--|__)(?:short|abbr)$/;

/**
 * What a page holds twice and shows once: a name with its short form for narrow windows ("Perf WeekPerf W"), and the
 * first letter that stands in for a logo until it loads, which made the ticker TER read "TTER".
 */
export function dropStandIns(document: Doc): void {
  for (const e of queryAll(document, '[class*="short"], [class*="abbr"]')) {
    const long = e.previousElementSibling ?? e.nextElementSibling;
    if (long === null || collapseSpace(long.textContent ?? "") === "") continue;
    const names = (long.getAttribute("class") ?? "").split(/\s+/);
    if ((e.getAttribute("class") ?? "").split(/\s+/).some((c) => { const m = SHORT_FORM.exec(c); return m !== null && names.some((n) => n === m[1] || new RegExp(`[-_](?:long|full)$`).test(n) && n.startsWith(m[1]!)); })) e.remove();
  }
  for (const e of queryAll(document, '[aria-hidden="true"]')) {
    const letter = collapseSpace(e.textContent ?? "");
    if (letter === "" || [...letter].length > 1 || queryAll(e, "img").length === 0) continue;
    if (!collapseSpace(e.parentElement?.textContent ?? "").slice(letter.length).trimStart().toLowerCase().startsWith(letter.toLowerCase())) continue;
    for (const t of queryAll(e, "*")) if (t.children.length === 0 && collapseSpace(t.textContent ?? "") === letter) t.remove();
  }
}

/** The most choices of a drop-down list that are told one by one. */
const CHOICES_TOLD = 20;

/**
 * A drop-down list's choices, apart from each other; a long one (every month since 1995, in four lists) by its first and
 * last and how many there are. Run together they filled the first part of an answer, before the page's own figures.
 */
export function shortenChoices(document: Doc): void {
  for (const s of queryAll(document, "select")) {
    const names = queryAll(s, "option").map((e) => collapseSpace(e.textContent ?? "")).filter((t) => t !== "");
    if (names.length < 2) continue;
    const said = names.length <= CHOICES_TOLD ? names.join(" / ") : `${names[0]} … ${names[names.length - 1]} (${names.length} choices)`;
    s.textContent = ` [${said}] `;
  }
}

/** A class that shows an element to screen readers only. */
export const SCREEN_READER_CLASS = /visually-?hidden|\bsr-only\b|screen-?reader/i;
