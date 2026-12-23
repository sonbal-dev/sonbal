// HTML to Markdown: Readability for articles, a whole-page conversion otherwise, with site selectors. The steps in their
// order; what each does is in ./html.
import { collapseSpace, documentText, parsePage } from "../detect.js";
import { HIDDEN_ATTR } from "../page-snapshot.js";
import { IMAGE_MIN_PX } from "../render-types.js";
import { creditLine, headMatter, readCredits, withRecipe } from "./credits.js";
import { growingListNote } from "./growing-list.js";
import { isFrameset, type HtmlFrame, type HtmlSelect } from "./html-types.js";
import { ARTICLE_ELEMENTS_MAX, LIST_TITLES_MIN, ROWS_ALONE, SITE_NAME_AFTER, listTitles, popUpSetHolding, readArticle, readTitle, startsWithHeadline, strippedTitles, tableHolding, tocContainer } from "./html/article.js";
import { CLOSED_DIALOGS, FAILURE_CLASS, HOVER_HELP, NEW_WINDOW, POP_UPS, SCREEN_READER_CLASS, UNSHOWN, UNSHOWN_MESSAGE, WIKI_TOOLS, addressedScripts, boardLinks, commentsLeftOut, coverLinks, dropChoices, dropHiddenBefore, dropHiddenMenus, dropHiddenSigns, dropLinkTitles, dropOtherSteps, dropWordlessLinks, oneLineHeadings, ownCommentSections, plainCode, scriptLinks, shortenChoices, spaceCounts, texFormulas } from "./html/clean.js";
import { HIDDEN_SELECTOR_MARKED, dense, queryAll, removeAll, type El } from "./html/dom.js";
import { framesetBody, inlineFrames, linkFrames } from "./html/frames.js";
import { ARTICLE_MIN_CHARS, ARTICLE_MIN_SHARE, DEFAULT_IMAGE_ATTRS, absolutize, dropCardPictures, dropMapTiles, dropRepeatedIcons, meaningfulImages } from "./html/images.js";
import { FRONT_ARTICLE_SHARE, INDEX_CHARS, INDEX_KEPT_CHARS, INDEX_LINKS, LOSSY_SHARE, LOST_LEAD_EXTRA_SHARE, MAIN_SHARE_SAID, MAIN_SHARE_SAID_ALL, MAIN_SHARE_SHOWN, PROSE_SHARE, SLIDE_COPIES, dropAround, dropMenus, dropRepeatedLinks, dropTemplates, fromHeading, frontPart, inFooter, isFrontPage, isGoods, largestMain, linksLost, proseChars, proseShare, semanticContainer, textOutsideChrome, withoutChrome } from "./html/main-part.js";
import { EMPTY_TABLE_PAGE_CHARS, ariaTables, dropTwinColumns, normalizeTables, noscriptTables, threadTables, untangleTables } from "./html/tables.js";
import { breakAtMarks, newTurndown, toMarkdown } from "./html/turndown.js";
import { LABELS_LOST_MIN, headlineLost, labelsLost, putBack, putBackFiles, putBackSections, unfilled } from "./lost.js";

export { isFrameset, type HtmlFrame, type HtmlSelect };

export interface HtmlOptions {
  baseUrl: string; mode: "article" | "full"; select?: HtmlSelect;
  /** Child frames: each one whose address equals an <iframe src> takes that iframe's place (see inlineFrames). */
  frames?: HtmlFrame[];
  /**
   * The HTML comes from a browser snapshot: its HIDDEN_ATTR marks are the browser's (elements it did not render) and
   * are honoured. In HTML read directly the attribute is the page's own and is ignored.
   */
  hiddenMarks?: boolean;
  /** The reader asked for the page as it shows now (a driven tab): a form's other steps, not shown, are left out. */
  asShown?: boolean;
}

export interface HtmlResult {
  markdown: string; title?: string; images: string[];
  /** Length of `text`. */
  visibleChars: number;
  /** Visible text of the whole page (scripts, styles, noscript, template removed; whitespace collapsed), inlined frames included. */
  text: string;
  /**
   * Visible text of the page itself, without inlined frames: what bot-check and sign-in signals are judged on (an
   * embedded challenge widget or sign-in box in a frame does not make the page one). Equals `text` without frames.
   */
  ownText: string;
  /** <img>s of the whole page (inlined frames included) a reader would see as content, see meaningfulImages. */
  meaningfulImages: number;
  /** Length of the visible text of the part converted (the main selector's element, the article, or the page). */
  contentChars: number;
  /**
   * Length of the visible text outside the page's header, menus and footer (each one holding no main, article or h1):
   * a page its scripts fill in can carry a long footer and menus and nothing else (a shop's search page read directly).
   */
  bodyChars: number;
  /** What the page's scripts are still to fill in (a table with no rows), when something is. */
  toFill?: string;
  /** The visible text outside the header, menus and footer (bodyChars is its length). */
  bodyText: string;
  /** True when a main selector was given and matched nothing. */
  mainMissed: boolean;
  notes: string[];
}

export { IMAGE_MIN_PX };

export function htmlToMarkdown(html: string, o: HtmlOptions): HtmlResult {
  const sel = o.select ?? {};
  const notes: string[] = [];
  const document = parsePage(html);
  framesetBody(document);
  // The link sign beside a heading: later its label would be taken for a link's words.
  for (const e of queryAll(document, 'a[href^="#"][aria-label^="Permalink"]')) if (collapseSpace(e.textContent ?? "") === "") e.remove();
  untangleTables(document);
  threadTables(document);
  ownCommentSections(document);
  if (o.mode === "article" && document.querySelector('meta[name=generator][content^=MediaWiki]') !== null) for (const e of queryAll(document, WIKI_TOOLS)) e.remove();
  for (const copy of queryAll(document, SLIDE_COPIES)) copy.remove();
  noscriptTables(document);
  coverLinks(document);
  const forSale = o.mode === "article" && isGoods(document);
  const credits = readCredits(document);
  const toFill = unfilled(document, o.baseUrl);
  if (o.mode === "article") { dropHiddenSigns(document); shortenChoices(document); }
  const imageAttrs = sel.imageAttr ?? DEFAULT_IMAGE_ATTRS;
  const ownText = documentText(document); // also removes scripts, styles, noscript and template
  let text = ownText;
  if (o.frames?.length) {
    inlineFrames(document, o.frames, o.baseUrl, imageAttrs);
    text = documentText(document);   // the frames' own scripts and styles go too
  }
  linkFrames(document, o.baseUrl);
  const meaningful = meaningfulImages(document);
  const bodyText = textOutsideChrome(document, o.hiddenMarks === true);
  const bodyChars = bodyText.length;
  // The marks were for the judgment only: the Markdown keeps those elements (a closed accordion stays readable), not the marks.
  const otherSteps = o.hiddenMarks && o.asShown && o.mode === "article" ? dropOtherSteps(document) : 0;
  if (otherSteps > 0) notes.push(`${otherSteps} other step${otherSteps === 1 ? "" : "s"} of this form, not shown now, left out (mode full has them)`);
  if (o.hiddenMarks && o.mode === "article") { dropHiddenBefore(document); dropHiddenMenus(document); }
  if (o.hiddenMarks) for (const el of queryAll(document, HIDDEN_SELECTOR_MARKED)) if (o.mode === "article" && el.matches(POP_UPS)) el.remove(); else el.removeAttribute(HIDDEN_ATTR);
  boardLinks(document, o.baseUrl);
  scriptLinks(document, sel.links ?? []);
  addressedScripts(document);
  absolutize(document, o.baseUrl, imageAttrs);
  if (sel.drop?.length) removeAll(document, sel.drop);
  texFormulas(document);
  if (o.mode === "article") {
    for (const e of queryAll(document, CLOSED_DIALOGS)) e.remove();
    dropWordlessLinks((document.body ?? document.documentElement) as El);
  }
  const drawn = ariaTables(document);
  // As the browser drew it, a short page whose table has nothing in it: the rows come only once its search button is pressed.
  if (o.hiddenMarks && ownText.length < EMPTY_TABLE_PAGE_CHARS && queryAll(document, "table").some((t) => t.hasAttribute("id") && dense(t.textContent ?? "") === "" && t.querySelector("img, input") === null)) {
    notes.push("a table on the page is empty: its rows may come only after a choice or a button on the page (browser control can press it)");
  }
  if (drawn) notes.push(`a table on the page has ${drawn.total} rows and draws them as it is scrolled: ${drawn.shown} are here (browser control can scroll it)`);
  const growing = growingListNote(queryAll(document, "div, p, span, li, button, section") as unknown as Parameters<typeof growingListNote>[0]);
  if (growing !== undefined) notes.push(growing);
  normalizeTables(document);
  dropLinkTitles(document);
  plainCode(document);
  oneLineHeadings(document);
  spaceCounts(document);
  for (const e of queryAll(document, UNSHOWN_MESSAGE)) e.remove();
  for (const e of queryAll(document, UNSHOWN)) {
    const failure = FAILURE_CLASS.test(e.getAttribute("class") ?? "") && (e.textContent ?? "").length < 400;
    if (failure || (o.mode === "article" && e.querySelector("[role=listbox], [role=radiogroup]") !== null)) e.remove();
  }
  dropTwinColumns(document);
  // A menu named by a heading for screen readers only ("Repository navigation"): neither is part of the page's text.
  if (o.mode === "article") for (const e of queryAll(document, "h1, h2, h3")) {
    const next = e.nextElementSibling as El | null;
    if (SCREEN_READER_CLASS.test(e.getAttribute("class") ?? "") && next?.tagName === "NAV") { next.remove(); e.remove(); }
  }
  // A list box that holds tab lists is a filter panel (Naver's search options), shown or not.
  if (o.mode === "article") for (const e of queryAll(document, "[role=listbox]")) if (queryAll(e, "[role=tablist]").length >= 2) e.remove();
  for (const e of queryAll(document, "a span, a em, a i, a small")) if (NEW_WINDOW.test(collapseSpace(e.textContent ?? ""))) e.remove();
  if (o.mode === "article") for (const e of queryAll(document, HOVER_HELP)) e.remove();
  const headlines = queryAll(document, "h1").map((h) => collapseSpace(h.textContent ?? "")).filter((t) => t.length >= 4);

  let title = readTitle(document, sel.title, undefined);
  const body = (document.body ?? document.documentElement) as El;
  let root = body;
  /** The part shown came from article extraction. */
  let articleRoot = false;
  /** What the extraction took for the byline (and out of the text); set when the part shown is an article's. */
  let byline: string | undefined;
  let head: ReturnType<typeof headMatter> | undefined;
  const main = sel.main ? queryAll(document, sel.main)[0] : undefined;
  if (sel.main && !main) notes.push(`main selector "${sel.main}" matched nothing; whole page shown`);
  if (main) {
    root = main;
  } else if (o.mode === "article") {
    // A page of so many elements is a list of everything a site has, and the extraction alone takes many seconds on it.
    let article = document.querySelectorAll("*").length > ARTICLE_ELEMENTS_MAX ? null : readArticle(document, true);
    const popUps = article?.textContent ? popUpSetHolding(document, article.textContent) : [];
    if (popUps.length > 0) {
      for (const e of popUps) e.remove();
      text = documentText(document);
      article = readArticle(document, true);
      notes.push(`left out: ${popUps.length} pop-ups the page opens from its list (mode full keeps them)`);
    }
    const titles = article?.textContent ? listTitles(document) : [];
    const base = dense(article?.textContent ?? "");
    if (titles.filter((t) => !base.includes(dense(t.text))).length >= LIST_TITLES_MIN) {
      const fuller = readArticle(document, false);
      if (fuller?.content && strippedTitles(titles, base, dense(fuller.textContent ?? "")) >= LIST_TITLES_MIN) {
        article = fuller;
        notes.push("article extraction dropped the titles of a list; read again with them");
      }
    }
    const parsed = article?.content ? parsePage(article.content).body as El : null;
    const kept = parsed ? collapseSpace(parsed.textContent ?? "").length : 0;
    const toc = tocContainer(document, parsed, o.baseUrl);
    // Article extraction is made for prose. On a cart, a list of goods or an app's page it drops what looks like clutter
    // (the goods in the cart) and says nothing: there the page is shown without its menus.
    // One whose only text is an article (a page of its own at a site's root) stays one.
    const front = !toc && isFrontPage(o.baseUrl) && text.length >= ARTICLE_MIN_CHARS && kept < FRONT_ARTICLE_SHARE * bodyChars;
    const nameless = parsed !== null && !toc && labelsLost(document, parsed.textContent ?? "") >= LABELS_LOST_MIN;
    const index = parsed !== null && !toc && text.length < INDEX_CHARS && kept < INDEX_KEPT_CHARS && linksLost(document, parsed.textContent ?? "") >= INDEX_LINKS;
    const own = front ? frontPart(document, bodyChars) ?? body : index ? withoutChrome(document) ?? body : nameless ? withoutChrome(document) : toc || (parsed && inFooter(document, collapseSpace(parsed.textContent ?? ""))) || (parsed && proseShare(parsed) >= PROSE_SHARE
      && !(kept < ARTICLE_MIN_SHARE * text.length && kept < ARTICLE_MIN_CHARS)) ? undefined : withoutChrome(document);
    if (own) {
      root = own;
      articleRoot = true;
      notes.push("not an article: the page is shown without its menus, header and footer (mode full keeps them)");
    } else if (toc) {
      root = toc;
      if (!sel.title && article?.title) title = readTitle(document, undefined, collapseSpace(article.title));
      articleRoot = true;
      notes.push("article extraction missed the sections the table of contents lists; the part holding them is shown");
    } else if (parsed && kept > 0) {
      // Only the part shown is converted: the whole page is converted (below) only when it is the one shown.
      const goods = forSale;
      if (goods || (kept < ARTICLE_MIN_SHARE * text.length && kept < ARTICLE_MIN_CHARS)) {
        const mainPart = goods && largestMain(document) === undefined ? fromHeading(document, title ?? "") : withoutChrome(document);
        if (mainPart) {
          root = mainPart;
          articleRoot = true;
          notes.push("not an article: the page is shown without its menus, header and footer (mode full keeps them)");
        } else notes.push(`article extraction kept ${kept} of ${text.length} characters; whole page shown`);
      } else if (inFooter(document, collapseSpace(parsed.textContent ?? ""))) {
        notes.push("article extraction picked the page footer; whole page shown");
      } else {
        root = (ROWS_ALONE.test(article!.content ?? "") ? tableHolding(document, parsed.textContent ?? "") : undefined) ?? semanticContainer(document, collapseSpace(parsed.textContent ?? "")) ?? parsed;
        if (root === parsed && kept < LOSSY_SHARE * text.length && proseShare(parsed) < PROSE_SHARE) notes.push(`this page is no article: the extract holds ${kept} of ${text.length} characters and may miss parts (mode full: the whole page)`);
        if (!sel.title) title = readTitle(document, undefined, collapseSpace(article!.title ?? ""));
        articleRoot = true;
        byline = collapseSpace(article!.byline ?? "");
        const line = headlineLost(document, root, title ?? "");
        if (line !== undefined && !sel.title) title = line;
        head = headMatter(document, title ?? "", collapseSpace(root.textContent ?? ""));
        // The text's first paragraphs were dropped: the page's own container has them, and what stands between them.
        const whole = head.paragraphs.length > 0 && root === parsed ? semanticContainer(document, collapseSpace(parsed.textContent ?? ""), LOST_LEAD_EXTRA_SHARE) : undefined;
        if (whole) {
          root = whole;
          head = undefined;
          notes.push("article extraction dropped the first paragraphs; the page's main part is shown");
        }
        // Of a page of many parts (a question with its answers, a shop's page with its FAQ) the extraction takes one and says nothing.
        const part = largestMain(document);
        // Counted in prose: a page's lists (every release of a package) are not what an article lacks.
        const holds = part === undefined ? 1 : proseChars(root) / Math.max(1, proseChars(part));
        if (part !== undefined && holds < MAIN_SHARE_SHOWN) {
          root = part;
          head = undefined;
          byline = undefined;
          notes.push(`article extraction kept ${Math.round(holds * 100)}% of the prose in the page's main part; the main part is shown`);
        }
        const comments = commentsLeftOut(document, root.textContent ?? "");
        if (comments > 0) notes.push(`the page's comments (${comments} characters) are left out; mode full has them`);
        const sections = putBackSections(document, root);
        if (sections > 0) notes.push(`article extraction had dropped ${sections} section${sections === 1 ? "" : "s"}; put back between those beside ${sections === 1 ? "it" : "them"}`);
        const files = putBackFiles(document, root);
        if (files > 0) notes.push(`${files} file${files === 1 ? "" : "s"} attached to the page, listed at the end`);
        const back = putBack(document, root);
        if (back.tables + back.code > 0) notes.push(`article extraction had dropped ${[...(back.tables > 0 ? [`${back.tables} table${back.tables === 1 ? "" : "s"}`] : []), ...(back.code > 0 ? [`${back.code} code block${back.code === 1 ? "" : "s"}`] : [])].join(" and ")}; put back under their headings`);
        if (part !== undefined && root !== part) {
          const prose = proseChars(root) / Math.max(1, proseChars(part)), all = dense(root.textContent ?? "").length / Math.max(1, dense(part.textContent ?? "").length);
          if (prose < MAIN_SHARE_SAID || all < MAIN_SHARE_SAID_ALL) notes.push(`the extract holds ${Math.round(all * 100)}% of the text in the page's main part (mode full: the whole page)`);
        }
      }
    } else {
      notes.push("article extraction found nothing; whole page shown");
    }
  }

  for (const s of sel.last ?? []) for (const el of queryAll(root, s)) root.appendChild(el);
  if (o.mode === "article") {
    dropTemplates(root);
    dropAround(root);
    // A link that runs the page's own script leads nowhere outside it: its words stay, not the script.
    for (const link of queryAll(root, 'a[href^="javascript:" i]')) link.removeAttribute("href");
    // Of an article only the text is left; any other page still has its menus in it, most of what a public site's page holds.
    const menus = root === body || notes.some((x) => x.startsWith("not an article")) ? dropMenus(root) : 0;
    const choices = dropChoices(root), links = dropRepeatedLinks(root), icons = dropRepeatedIcons(root);
    const said = [...(menus > 0 ? [`${menus} menu${menus === 1 ? "" : "s"}`] : []), ...(choices > 0 ? [`${choices} choices of a form`] : []), ...(links > 0 ? [`${links} links given before`] : []), ...(icons > 0 ? [`${icons} repeats of the same icons`] : [])];
    if (said.length > 0) notes.push(`left out: ${said.join(", ")} (mode full keeps them)`);
  }
  const tiles = dropMapTiles(root);
  if (tiles > 0) notes.push(`${tiles} map tile image${tiles === 1 ? "" : "s"} left out`);
  const images: string[] = [];
  const cardPictures = (): void => {
    const n = o.mode === "article" ? dropCardPictures(root) : 0;
    if (n > 0) notes.push(`${n} pictures inside links left out (mode full keeps them)`);
  };
  for (const img of Array.from(root.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src");
    if (src && !images.includes(src)) images.push(src);
  }
  cardPictures();
  let markdown = breakAtMarks(toMarkdown(newTurndown(), root));
  // Readability takes the headline out of the article (it becomes the title): put it back on top, unless the text
  // already starts with it or with the part's own <h1>.
  if (articleRoot && title && !startsWithHeadline(markdown, title, root)) markdown = `# ${headlines.find((h) => title!.startsWith(h) && SITE_NAME_AFTER.test(title!.slice(h.length))) ?? title}\n\n${markdown}`;
  if (articleRoot && o.mode === "article") {
    const recipe = withRecipe(credits, markdown);
    markdown = recipe.markdown;
    if (recipe.back.length > 0) notes.push(`article extraction had dropped the recipe's ${recipe.back.join(" and ")}; put back from the page's own data`);
  }
  const under = head === undefined ? "" : [head.line, ...head.paragraphs].filter((s) => s !== "").join("\n\n");
  const credit = byline === undefined ? "" : [under, creditLine(credits, byline || undefined, `${under}\n${markdown}`)].filter((s) => s !== "").join("\n\n");
  if (credit !== "") markdown = /^# .*\n/.test(markdown) ? markdown.replace(/^# .*\n/, (h) => `${h}\n${credit}\n`) : `${credit}\n\n${markdown}`;
  const contentChars = root === body ? text.length : collapseSpace(root.textContent ?? "").length;
  return { markdown, title, images, visibleChars: text.length, meaningfulImages: meaningful, text, ownText, contentChars, bodyChars, bodyText, ...(toFill !== undefined ? { toFill } : {}), mainMissed: !!sel.main && !main, notes };
}
