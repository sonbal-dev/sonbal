// browser_read (B2 Task 18, design 5 7): a tab of the browser session read as read_url reads a page it rendered: the tab's
// snapshot goes through readRendered (the same converter, signals, image list and paging), and the answer is read_url's
// document form. Later parts come from call_result(call_id, offset): the kept answer, not a page that changed meanwhile.
import { stamp } from "../../../core/time.js";
import { SonbalError } from "../../../core/types.js";
import type { Core } from "../../../core/index.js";
import { googleFileIn, readGoogleFile } from "../../../web/control/google-doc.js";
import { snapshotResult, snapshotTab } from "../../../web/control/snapshot.js";
import { readRendered, type ReadArgs } from "../../../web/read.js";
import { LINKS_DESCRIPTION, LINKS_MODES, shortenLinks, type LinksMode } from "../../../web/links.js";
import type { ToolSpec } from "../../toolset.js";
import { attachImages, MAX_IMAGES } from "../read-url.js";
import { BROWSER_COMMON_INPUT, filterRead, noSessionError, runBrowserCall } from "./common.js";
import { openFirst, PAGE_URL_INPUT, urlOverTab } from "./tabs.js";

const DEFAULT_IMAGES = 3;
const bad = (message: string): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`);

export function readSpec(core: Core): ToolSpec {
  return {
    name: "browser_read",
    description: "Read a tab of the browser session into Markdown, as read_url reads a page: the page as the tab shows it now (its scripts run, "
      + "its frames in place), without navigating; with url, that address is opened in a new tab first; an open Google document, sheet or presentation comes as its own text (Markdown, CSV). data is the Markdown; long results come in parts: the next part comes from call_result "
      + "{call_id, offset} (the same snapshot), never by sending the call again.",
    readOnly: true,
    view: true,
    viewOmit: ["fields", "where", "fmt"],
    pageByCallResult: true,
    input: {
      ...BROWSER_COMMON_INPUT,
      url: PAGE_URL_INPUT,
      mode: { type: "string", enum: ["article", "full"], description: "article (default): the main text only; full: the whole page." },
      images: { type: "string", enum: ["links", "none", "attach"], description: "links (default): Markdown image links; none; attach: image blocks as well." },
      max_images: { type: "integer", description: `With images: "attach", how many of the first images: 1-${MAX_IMAGES} (default ${DEFAULT_IMAGES}).` },
      links: { type: "string", enum: [...LINKS_MODES], words: { all: "full", true: "short", false: "none" }, description: LINKS_DESCRIPTION },
    },
    handler: (given, t) => {
      const a = urlOverTab(given);
      let args: ReadArgs | undefined;
      return runBrowserCall(core, t, a, {
        label: "browser_read", line: true, needsTab: true, ...openFirst(a),
        check: () => {
          const maxImages = a.max_images === undefined ? DEFAULT_IMAGES : a.max_images;
          if (typeof maxImages !== "number" || !Number.isInteger(maxImages) || maxImages < 1 || maxImages > MAX_IMAGES) throw bad(`max_images must be a whole number from 1 to ${MAX_IMAGES} (got ${JSON.stringify(a.max_images)})`);
          if (a.mode !== undefined && a.mode !== "article" && a.mode !== "full") throw bad(`mode must be "article" or "full" (got ${JSON.stringify(a.mode)})`);
          if (a.links !== undefined && !(LINKS_MODES as readonly unknown[]).includes(a.links)) throw bad(`links must be "short", "none" or "full" (got ${JSON.stringify(a.links)})`);
          if (a.images !== undefined && a.images !== "links" && a.images !== "none" && a.images !== "attach") throw bad(`images must be "links", "none" or "attach" (got ${JSON.stringify(a.images)})`);
          args = { url: "", render: "never", via: "auto", mode: (a.mode as ReadArgs["mode"] | undefined) ?? "article", images: (a.images as ReadArgs["images"] | undefined) ?? "links", max_images: maxImages, fresh: true };
        },
        whenMissing: () => { throw noSessionError("browser_read"); },
      }, async (x) => {
        const g = args!.mode === "full" ? undefined : await googleFileIn(x.ts, x.tab!);
        let gNote: string | undefined;
        if (g !== undefined) {
          try {
            const text = await readGoogleFile(x.ts, x.tab!, g, core.config.get().web.max_bytes, { core, signal: x.running.signal, deadline: x.deadline });
            const o = x.ts.session.owned().find((t2) => t2.tabId === x.tab);
            const f = await filterRead(x, x.tab, text);
            return {
              data: String(f.value),
              doc: {
                tab: x.tab, final_url: g.page, ...(o?.title !== undefined ? { title: o.title } : {}), format: g.kind === "sheet" ? "csv" : g.kind === "document" ? "markdown" : "text",
                via: "tab", retrieved_at: stamp(core.clock.now(), core.config.get().timezone),
                notes: [g.kind === "sheet" ? "the open sheet as CSV, from Google's export (values as shown, not formulas)" : "the file's text from Google's export, not the editor's page (mode full reads that)"],
              },
              ...(f.failed !== undefined ? { hints: [f.failed] } : {}),
              audit: { url: g.url, received: { chars: text.length } },
            };
          } catch (e) {
            if (x.running.signal.aborted) throw e;
            gNote = `Google's export of the file could not be read (${e instanceof Error ? e.message : String(e)}); the editor's page is shown, which does not hold the file's text`;
          }
        }
        const snap = await snapshotTab(x.ts, x.tab!, { signal: x.running.signal });
        const owned = x.ts.session.owned().find((o) => o.tabId === x.tab);
        const r = await readRendered(core, snapshotResult(snap, owned?.title), { ...args!, url: snap.main.url, as_shown: true }, t.session.info, { via: "tab" });
        const notes = [...(gNote !== undefined ? [gNote] : []), ...r.notes];
        let attached: Awaited<ReturnType<typeof attachImages>> | undefined;
        if (args!.images === "attach") attached = await attachImages(core, r, args!.max_images, t, notes);
        const markdown = shortenLinks(r.markdown, (a.links as LinksMode | undefined) ?? "short").markdown;
        return {
          data: markdown,
          doc: {
            tab: x.tab, final_url: r.final_url, ...(r.title !== undefined ? { title: r.title } : {}), format: r.format, via: r.via,
            retrieved_at: stamp(r.fetchedAt, core.config.get().timezone), steps: r.steps, notes,
            ...(attached ? { images_attached: attached.urls } : {}),
          },
          ...(attached?.images.length ? { images: attached.images } : {}),
          ...(r.next_steps?.length ? { next_steps: r.next_steps } : {}),
          audit: { url: r.final_url, received: { chars: markdown.length } },
        };
      });
    },
  };
}
