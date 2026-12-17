// The refusals, the list parser, the scheduler and the summary of scripts/field-recheck.mjs. The script is imported (or
// started for its refusals), never run against real sites: it holds no site names, and these tests use invented rows.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const path = resolve(import.meta.dirname, "../../scripts/field-recheck.mjs");
const repo = resolve(import.meta.dirname, "../..");
type Item = { url: string; group: string; baseline_ok?: boolean };
type Row = ReturnType<typeof lib.resultRow>;
// A variable specifier: the .mjs file has no type declarations.
const lib = (await import(pathToFileURL(path).href)) as {
  parseArgs(argv: string[]): { list: string; out: string; home?: string };
  insideRepo(p: string, repo?: string): boolean;
  parseList(text: string): Item[];
  resultRow(item: Item, e: Record<string, unknown>, ms: number): {
    url: string; group: string; ok: boolean; cause?: string; error?: string; via?: string; chars: number; notes: string[]; elapsed_ms: number; steps: string[]; baseline_ok?: boolean;
  };
  summarize(rows: Row[]): any;
  runLimited<T extends { url: string }, R>(items: T[], limit: number, task: (i: T) => Promise<R>): Promise<R[]>;
  SLOW_MS: number;
};

const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "field-recheck-test-")); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("field-recheck arguments and refusals", () => {
  it("needs --list and --out, takes an optional --home, refuses anything else", () => {
    expect(lib.parseArgs(["--list", "a", "--out", "b"])).toEqual({ list: "a", out: "b" });
    expect(lib.parseArgs(["--out", "b", "--list", "a", "--home", "h"])).toEqual({ list: "a", out: "b", home: "h" });
    expect(() => lib.parseArgs(["--list", "a"])).toThrow(/--out <dir> is required/);
    expect(() => lib.parseArgs(["--out", "b"])).toThrow(/--list <file> is required/);
    expect(() => lib.parseArgs(["--list", "a", "--out"])).toThrow(/--out needs a path/);
    expect(() => lib.parseArgs(["--list", "--out", "b"])).toThrow(/--list needs a path/);
    expect(() => lib.parseArgs(["--bogus"])).toThrow(/^unknown argument --bogus/);
  });

  it("knows what is inside the repository: the folder itself, files below it, paths not yet created, links into it", () => {
    expect(lib.insideRepo(repo)).toBe(true);
    expect(lib.insideRepo(join(repo, "list.jsonl"))).toBe(true);
    expect(lib.insideRepo(join(repo, "does", "not", "exist", "yet"))).toBe(true);
    expect(lib.insideRepo(join(repo, "scripts", "..", "x"))).toBe(true);
    expect(lib.insideRepo(tmp())).toBe(false);
    expect(lib.insideRepo(join(tmp(), "new-folder", "results"))).toBe(false);
    const outside = tmp();
    try { symlinkSync(repo, join(outside, "link"), "junction"); } catch { return; }   // no right to make links here
    expect(lib.insideRepo(join(outside, "link", "results"))).toBe(true);
  });

  it("the script exits 2 for a --list or an --out inside the repository, before reading or writing anything", () => {
    const outside = tmp();
    const list = join(outside, "list.jsonl");
    writeFileSync(list, JSON.stringify({ url: "http://127.0.0.1:9/", group: "random" }));
    const inRepoList = join(repo, "field-recheck-test-list.jsonl");
    const inRepoOut = join(repo, "field-recheck-test-out");
    const run = (args: string[]) => spawnSync(process.execPath, [path, ...args], { encoding: "utf8", windowsHide: true });
    const a = run(["--list", inRepoList, "--out", join(outside, "out")]);
    expect(a.status).toBe(2);
    expect(a.stderr).toContain("--list is inside the repository");
    const b = run(["--list", list, "--out", inRepoOut]);
    expect(b.status).toBe(2);
    expect(b.stderr).toContain("--out is inside the repository");
    expect(() => mkdirSync(join(outside, "out"))).not.toThrow();   // nothing was created for the first refusal
    expect(run(["--list", list]).status).toBe(2);
    const c = run(["--list", list, "--out", join(outside, "out2"), "--home", join(repo, "field-recheck-test-home")]);
    expect(c.status).toBe(2);
    expect(c.stderr).toContain("--home is inside the repository");
  });
});

describe("field-recheck list and summary", () => {
  it("parses JSON lines, skipping blank lines, and names the bad line", () => {
    const text = [
      JSON.stringify({ url: "https://a.example/1", group: "false_fail" }), "", "  ",
      JSON.stringify({ url: "http://b.example/2", group: "random", baseline_ok: true }),
    ].join("\r\n");
    expect(lib.parseList(text)).toEqual([{ url: "https://a.example/1", group: "false_fail" }, { url: "http://b.example/2", group: "random", baseline_ok: true }]);
    expect(() => lib.parseList("{nope")).toThrow(/line 1 is not JSON/);
    expect(() => lib.parseList(`${JSON.stringify({ url: "https://a.example/", group: "random" })}\n[]`)).toThrow(/line 2 is not an object/);
    expect(() => lib.parseList(JSON.stringify({ url: "ftp://a.example/", group: "random" }))).toThrow(/"url" must be an http\(s\) address/);
    expect(() => lib.parseList(JSON.stringify({ url: "https://a.example/", group: "other" }))).toThrow(/"group" must be one of/);
    expect(() => lib.parseList(JSON.stringify({ url: "https://a.example/", group: "random", baseline_ok: "yes" }))).toThrow(/"baseline_ok" must be true or false/);
  });

  it("a result row keeps the cause, the error, the route only for a success, and the steps compactly", () => {
    const item = { url: "https://a.example/", group: "random", baseline_ok: true };
    const ok = lib.resultRow(item, { ok: true, via: "local", page: { total_chars: 1234 }, notes: ["n1"], steps: [{ step: "fetch", via: "direct", ok: false, cause: "unreachable", code: "ECONNRESET" }, { step: "render", via: "local", ok: true }] }, 4200);
    expect(ok).toEqual({ url: item.url, group: "random", ok: true, via: "local", chars: 1234, notes: ["n1"], elapsed_ms: 4200, steps: ["fetch:direct:unreachable(ECONNRESET)", "render:local:ok"], baseline_ok: true });
    const bad = lib.resultRow({ url: "https://b.example/", group: "false_fail" }, { ok: false, cause: "unreachable", error: "the connection\nwas reset", via: "direct" }, 10);
    expect(bad).toMatchObject({ ok: false, cause: "unreachable", error: "the connection was reset", chars: 0, notes: [], steps: [] });
    expect("via" in bad).toBe(false);
  });

  it("the summary: success rate and failures with cause, resolved false successes, warnings, random against baseline, slow reads", () => {
    const row = (group: string, e: Record<string, unknown>, ms = 1000, extra: Record<string, unknown> = {}, n = 0) =>
      lib.resultRow({ url: `https://${group}${n}.example/`, group, ...extra }, e, ms);
    const rows = [
      row("false_fail", { ok: true, via: "direct", page: { total_chars: 500 } }, 1000, {}, 1),
      row("false_fail", { ok: true, via: "local", page: { total_chars: 800 } }, 1000, {}, 2),
      row("false_fail", { ok: true, via: "local", page: { total_chars: 800 } }, 1000, {}, 3),
      row("false_fail", { ok: false, cause: "not_found", error: "the site answered 404" }, 1000, {}, 4),
      row("false_success", { ok: true, page: { total_chars: 900 } }, 1000, {}, 1),                                   // content
      row("false_success", { ok: false, cause: "bad_request", error: "the page shows no text (likely: a block page)" }, 1000, {}, 2),   // named cause
      row("false_success", { ok: true, page: { total_chars: 0 }, notes: ["the page has images but no text"] }, 1000, {}, 3),          // named by a note
      row("false_success", { ok: true, page: { total_chars: 0 } }, 1000, {}, 4),                                    // neither
      row("warning", { ok: true, page: { total_chars: 300 }, notes: ["certificate note"] }, 1000, {}, 1),
      row("warning", { ok: false, cause: "unreachable", error: "x" }, 1000, {}, 2),
      row("random", { ok: true, page: { total_chars: 10 } }, 91_000, { baseline_ok: true }, 1),
      row("random", { ok: false, cause: "unreachable", error: "x" }, 1000, { baseline_ok: true }, 2),
      row("random", { ok: true, page: { total_chars: 10 } }, 1000, { baseline_ok: false }, 3),
    ];
    const s = lib.summarize(rows);
    expect(s.total).toBe(13);
    expect(s.false_fail).toEqual({ n: 4, ok: 3, success_rate: 0.75, failures: [{ url: "https://false_fail4.example/", cause: "not_found", error: "the site answered 404" }] });
    expect(s.false_success).toEqual({ n: 4, with_content: 1, named_cause: 2, resolved: 3, resolved_rate: 0.75, unresolved: ["https://false_success4.example/"] });
    expect(s.warning).toEqual({ n: 2, ok: 1, with_note: 1 });
    expect(s.random).toEqual({ n: 3, ok: 2, baseline_ok: 2, baseline_ok_now_ok: 1, regressions: ["https://random2.example/"] });
    expect(s.over_90s).toEqual([{ url: "https://random1.example/", group: "random", elapsed_ms: 91_000 }]);
    expect(lib.SLOW_MS).toBe(90_000);
    expect(lib.summarize([]).false_fail).toMatchObject({ n: 0, success_rate: null });
  });
});

describe("field-recheck scheduling", () => {
  it("runs at most 4 at once and never two reads of one host together, results in list order", async () => {
    const items = [
      ...Array.from({ length: 6 }, (_, i) => ({ url: `https://one.example/${i}` })),
      ...Array.from({ length: 6 }, (_, i) => ({ url: `https://h${i}.example/` })),
    ];
    let running = 0, peak = 0;
    const perHost = new Map<string, number>();
    let hostPeak = 0;
    const out = await lib.runLimited(items, 4, async (it) => {
      const host = new URL(it.url).host;
      running++; peak = Math.max(peak, running);
      perHost.set(host, (perHost.get(host) ?? 0) + 1); hostPeak = Math.max(hostPeak, perHost.get(host)!);
      await new Promise((r) => setTimeout(r, 15));
      running--; perHost.set(host, perHost.get(host)! - 1);
      return it.url;
    });
    expect(out).toEqual(items.map((i) => i.url));
    expect(peak).toBe(4);
    expect(hostPeak).toBe(1);
  });
});
