// A Google document, sheet or presentation as the tab reads it: the editor draws its text on a canvas, so the page itself
// holds the menus and the ruler's numbers and nothing of what is written. Google's own export of the open file, fetched as
// the page (its sign-in), is the text.
import { SonbalError } from "../../core/types.js";
import { fetchTabBytes, type FetchFileOptions } from "./fetch-file.js";
import type { ToolSession } from "./tool-session.js";

export interface GoogleFile { kind: "document" | "sheet" | "presentation"; /** The export. */ url: string; /** The editor's page. */ page: string }

/** The export address of an open Google file; undefined for any other page (a published or embedded one reads as a page). */
export function googleFile(address: string): GoogleFile | undefined {
  let u: URL;
  try { u = new URL(address); } catch { return undefined; }
  if (u.protocol !== "https:" || u.hostname !== "docs.google.com") return undefined;
  const m = /^\/(document|spreadsheets|presentation)(\/u\/\d+)?\/d\/([\w-]{20,})(?:\/(?:edit|view|preview)?)?$/.exec(u.pathname);
  if (!m) return undefined;
  const base = `https://docs.google.com/${m[1]!}${m[2] ?? ""}/d/${m[3]!}`;
  if (m[1] === "document") {
    const tab = u.searchParams.get("tab");
    return { kind: "document", page: address, url: `${base}/export?format=md${tab !== null ? `&tab=${encodeURIComponent(tab)}` : ""}` };
  }
  if (m[1] === "presentation") return { kind: "presentation", page: address, url: `${base}/export/txt` };
  const gid = /(?:^|[#&?])gid=(\d+)/.exec(u.hash)?.[1] ?? u.searchParams.get("gid") ?? "0";
  return { kind: "sheet", page: address, url: `${base}/export?format=csv&gid=${/^\d+$/.test(gid) ? gid : "0"}` };
}

/**
 * The Google file open in `tab`. The session's copy of an address follows navigations only, and an editor changes its own
 * without one (a new sheet opens at /create), so on this host the browser is asked.
 */
export async function googleFileIn(ts: ToolSession, tab: number): Promise<GoogleFile | undefined> {
  const known = ts.session.owned().find((t) => t.tabId === tab)?.url ?? "";
  if (!known.startsWith("https://docs.google.com/")) return undefined;
  return googleFile((await ts.session.refreshed(tab))?.url ?? known);
}

/** The file's text. An answer that is a web page (a sign-in, a file that may not be exported) is a failure. */
export async function readGoogleFile(ts: ToolSession, tab: number, f: GoogleFile, maxBytes: number, o: FetchFileOptions): Promise<string> {
  const r = await fetchTabBytes(ts, tab, f.url, maxBytes, o);
  if (r.mime === "text/html") throw new SonbalError("upstream_error", "Google answered the export with a web page (the file's owner may have turned downloads off)");
  return r.bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}
