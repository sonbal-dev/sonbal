// The argument checks and the verdicts of scripts/live-web.mjs. The script is imported, never run: the live check reads
// real sites and is run by the user, on their own PC.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Site = { id: string; url: string; expect: RegExp; want: string; badNote?: RegExp; format?: string };
type Verdict = { result: string; hit: boolean; route: string };
type Row = { route: string; hit: boolean; as_expected: boolean };
const path = resolve(import.meta.dirname, "../../scripts/live-web.mjs");
// A variable specifier: the .mjs file has no type declarations.
const lib = (await import(pathToFileURL(path).href)) as {
  parseArgs(argv: string[]): { json: boolean; only?: RegExp; via?: string; ownHome?: boolean };
  verdict(site: Site, e: Record<string, unknown>): Verdict;
  asExpected(site: Site, v: Verdict): boolean;
  summary(rows: Row[]): { sites: number; as_expected: number; routes: Record<string, number>; hits: number };
  SITES: Site[];
};

describe("live-web arguments", () => {
  it("takes --json and --only <regex>", () => {
    expect(lib.parseArgs([])).toEqual({ json: false, only: undefined });
    const o = lib.parseArgs(["--only", "naver|kpx", "--json"]);
    expect(o.json).toBe(true);
    expect(o.only?.test("kpx-attachment-pdf")).toBe(true);
  });

  it("takes --via <route> and --own-home", () => {
    expect(lib.parseArgs(["--via", "plugin:cloudflare-browser-run", "--own-home"])).toMatchObject({ via: "plugin:cloudflare-browser-run", ownHome: true });
    expect(() => lib.parseArgs(["--via"])).toThrow(/^--via needs a route/);
  });

  it("refuses an unknown argument, also as the first one", () => {
    for (const args of [["--bogus"], ["--json", "--bogus"], ["stray"]]) {
      expect(() => lib.parseArgs(args), args.join(" ")).toThrow(/^unknown argument /);
    }
  });

  it("--only needs a value that is a regular expression", () => {
    for (const args of [["--only"], ["--only", "--json"]]) expect(() => lib.parseArgs(args), args.join(" ")).toThrow(/^--only needs a regular expression/);
    expect(() => lib.parseArgs(["--only", "("])).toThrow(/^--only "\(" is not a valid regular expression/);
  });
});

describe("live-web verdicts", () => {
  it("a content page that fell back to the whole page is not a hit, even with the expected text", () => {
    const site = lib.SITES.find((s) => s.id === "mdn")!;
    const text = "The Fetch API provides an interface for fetching resources.";
    expect(lib.verdict(site, { ok: true, format: "html", via: "direct", data: text, notes: [] })).toEqual({ result: "OK", hit: true, route: "direct" });
    expect(lib.verdict(site, { ok: true, format: "html", via: "direct", data: text, notes: ["article extraction kept 900 of 9000 characters; whole page shown"] }))
      .toEqual({ result: "fell back to the whole page", hit: false, route: "direct" });
  });

  it("a page that needs a browser is as expected only with its content; the route and a failed render show", () => {
    const site = lib.SITES.find((s) => s.id === "reddit")!;
    expect(site.want).toBe("render");
    const local = lib.verdict(site, { ok: true, format: "html", via: "local", data: "r/LocalLLaMA posts", steps: [{ step: "render", via: "local", ok: true }] });
    expect(local).toEqual({ result: "OK", hit: true, route: "local" });
    expect(lib.asExpected(site, local)).toBe(true);
    const server = lib.verdict(site, { ok: true, format: "html", via: "direct", data: "", steps: [{ step: "render", via: "local", ok: false, cause: "upstream_error" }] });
    expect(server).toEqual({ result: "read, expected text missing; render failed (upstream_error)", hit: false, route: "direct" });
    expect(lib.asExpected(site, server)).toBe(false);
    const refused = lib.verdict(site, { ok: false, cause: "upstream_error", http_status: 403 });
    expect(refused).toEqual({ result: "refused (403)", hit: false, route: "-" });
    expect(lib.asExpected(site, refused)).toBe(false);
  });

  it("the totals count the rows by route and the texts found", () => {
    expect(lib.summary([
      { route: "direct", hit: true, as_expected: true }, { route: "local", hit: true, as_expected: true },
      { route: "local", hit: false, as_expected: false }, { route: "-", hit: false, as_expected: true },
    ])).toEqual({ sites: 4, as_expected: 3, routes: { direct: 1, local: 2, "-": 1 }, hits: 2 });
  });

  it("lists only public https pages, with content pages checked for a fallback", () => {
    for (const s of lib.SITES) expect(s.url, s.id).toMatch(/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\//);
    for (const id of ["naver-blog-post", "hankyung-article", "bbc-article", "mdn"]) expect(lib.SITES.find((s) => s.id === id)?.badNote, id).toBeDefined();
  });
});
