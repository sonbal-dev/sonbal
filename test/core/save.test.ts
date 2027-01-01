import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type Config } from "../../src/core/config.js";
import { Redactor } from "../../src/core/redact.js";
import { ORIGINAL_EXTENSIONS, safeFileName, saveAnswer, saveData, saveOriginal, withFormat } from "../../src/core/save.js";
import { SonbalError } from "../../src/core/types.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const ROWS = Array.from({ length: 8 }, (_, i) => ({ id: i, name: `n${i}` }));

function setup(config: Partial<Config> = {}) {
  const paths = tmpHome();
  const redactor = new Redactor();
  const save = (name: string, data: unknown, route: "local" | "remote" | "cli" = "local") =>
    saveData({ data, name, paths, config: { ...DEFAULT_CONFIG, ...config }, redactor, route });
  return { paths, redactor, save };
}
const failure = (f: () => unknown): SonbalError => {
  try { f(); } catch (e) { if (e instanceof SonbalError) return e; throw e; }
  throw new Error("expected a SonbalError");
};

describe("a name without a format", () => {
  it("gets one that holds the answer; a name with any other ending stays, to be refused", () => {
    expect(withFormat("ndx_5y_daily", false)).toBe("ndx_5y_daily.json");
    expect(withFormat("notes/page ", true)).toBe("notes/page.md");
    for (const n of ["rates.csv", "rates.xml", "folder/", "", "a."]) expect(withFormat(n, false)).toBe(n);
  });
});

describe("saveData", () => {
  it("a text cell that a spreadsheet would run as a formula is written as text; numbers stay numbers", () => {
    const { save } = setup();
    const r = save("f.csv", [{ a: "=HYPERLINK(\"x\")", b: "+1+1", c: "@SUM(A1)", d: "-1.5", e: -2, f: "-", g: "plain" }]);
    expect(readFileSync(r.saved, "utf8")).toBe('a,b,c,d,e,f,g\r\n"\'=HYPERLINK(""x"")",\'+1+1,\'@SUM(A1),-1.5,-2,\'-,plain\r\n');
  });

  it("a number written with commas or a percent sign stays one; a sum of numbers does not", () => {
    const { save } = setup();
    const r = save("n.csv", ["-32,611", "+6.7%", "-0.3 %", "-1,234.5", "+1e-5", "-5.", "-1,23", "-1,000+1", "+1-1%", "-2%x", "-"].map((v) => ({ v })));
    expect(readFileSync(r.saved, "utf8").trim().split("\r\n").slice(1)).toEqual(['"-32,611"', "+6.7%", "-0.3 %", '"-1,234.5"', "+1e-5", "-5.", '"\'-1,23"', '"\'-1,000+1"', "'+1-1%", "'-2%x", "'-"]);
  });

  it("saves csv, json and ndjson with a row count, columns and five head rows", () => {
    const { paths, save } = setup();
    const data = { meta: { a: 1 }, rows: ROWS };
    const csv = save("r.csv", data);
    expect(csv).toMatchObject({ rows: 8, columns: ["id", "name"], head: ROWS.slice(0, 5) });
    expect(csv.saved).toBe(join(paths.workspace, "r.csv"));
    expect(readFileSync(csv.saved, "utf8")).toBe("id,name\r\n" + ROWS.map((r) => `${r.id},${r.name}`).join("\r\n") + "\r\n");
    const nd = save("r.ndjson", data);
    expect(readFileSync(nd.saved, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual(ROWS);
    const js = save("r.json", data);
    expect(JSON.parse(readFileSync(js.saved, "utf8"))).toEqual(data);
    expect(js.rows).toBe(8);
  });

  it("the summary has the sum, mean, lowest and highest of the number columns, so nobody adds them up by hand", () => {
    const { save } = setup();
    const rows = [
      { time: 1766534400000, code: "005930", rate: "0.0001", price: "123,000", floor: 3, note: "a", ratio: null },
      { time: 1766563200000, code: "000660", rate: "-0.0003", price: "95,500", floor: 12, note: "b", ratio: "1.5" },
      { time: 1766592000000, code: "035720", rate: "0.0002", price: "1,000,000", floor: 7, note: "3", ratio: "2.5" },
    ];
    expect(save("n.csv", rows)).toMatchObject({ rows: 3, numbers: {
      rate: { count: 3, sum: 0, mean: 0, median: 0.0001, min: -0.0003, min_at: 1766563200000, max: 0.0002, max_at: 1766592000000 },
      price: { count: 3, sum: 1218500, min: 95500, max: 1000000 },
      floor: { count: 3, sum: 22, min: 3, max: 12 },
      ratio: { count: 2, sum: 4, mean: 2 },
    } });
    expect(Object.keys((save("n2.csv", rows) as { numbers: object }).numbers).sort()).toEqual(["floor", "price", "rate", "ratio"]);
    expect(save("one.csv", [{ a: 1 }])).not.toHaveProperty("numbers");
  });

  it("writes csv per RFC 4180: union header in first-seen order, quoting, nested objects as JSON", () => {
    const { save } = setup();
    const r = save("q.csv", [{ a: "x,y", b: 'say "hi"' }, { c: { n: 1 }, a: "l1\nl2", b: null }]);
    expect(r.columns).toEqual(["a", "b", "c"]);
    expect(readFileSync(r.saved, "utf8")).toBe('a,b,c\r\n"x,y","say ""hi""",\r\n"l1\nl2",,"{""n"":1}"\r\n');
  });

  it("never overwrites: a second save gets -1", () => {
    const { paths, save } = setup();
    const a = save("r.csv", ROWS), b = save("r.csv", ROWS), c = save("r.csv", ROWS);
    expect([a.saved, b.saved, c.saved]).toEqual([join(paths.workspace, "r.csv"), join(paths.workspace, "r-1.csv"), join(paths.workspace, "r-2.csv")]);
    expect(readdirSync(paths.workspace).sort()).toEqual(["r-1.csv", "r-2.csv", "r.csv"]);   // no temp file left behind
  });

  it("the next number of a name with many files is found without trying each, and no file is replaced", () => {
    const { paths, save } = setup();
    mkdirSync(paths.workspace, { recursive: true });
    for (const n of ["m.csv", "m-1.csv", "m-2.csv", "m-3.csv", "m-4.csv", "m-5.csv", "m-6.csv", "m-900.csv", "m-x.csv", "m-77.json", "mm-950.csv"]) writeFileSync(join(paths.workspace, n), "old");
    expect(save("m.csv", [{ a: 1 }]).saved).toBe(join(paths.workspace, "m-901.csv"));
    writeFileSync(join(paths.workspace, "m-902.csv"), "old");   // someone else's, after ours
    expect(save("m.csv", [{ a: 2 }]).saved).toBe(join(paths.workspace, "m-903.csv"));
    expect(readFileSync(join(paths.workspace, "m-902.csv"), "utf8")).toBe("old");
  });

  it("refuses a relative name that leaves the workspace", () => {
    const { paths, save } = setup();
    expect(failure(() => save("../x.csv", ROWS)).cause).toBe("bad_request");
    expect(failure(() => save("a/../../x.csv", ROWS)).cause).toBe("bad_request");
    expect(existsSync(join(paths.workspace, "..", "x.csv"))).toBe(false);
    expect(save("sub/x.csv", ROWS).saved).toBe(join(paths.workspace, "sub", "x.csv"));
  });

  it("files.save listed refuses an outside absolute path but allows listed folders", () => {
    const outside = tmpDir("save-out-");
    const { paths, save } = setup({ files: { save: "listed", dirs: [], workspace_keep_days: 30 } });
    const e = failure(() => save(join(outside, "x.csv"), ROWS));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.message + JSON.stringify(e.extra)).toContain("files.save");
    expect(save(join(paths.workspace, "in.csv"), ROWS).saved).toBe(join(paths.workspace, "in.csv"));
    const listed = setup({ files: { save: "listed", dirs: [outside], workspace_keep_days: 30 } });
    expect(listed.save(join(outside, "x.csv"), ROWS).saved).toBe(join(outside, "x.csv"));
    expect(setup().save(join(outside, "y.csv"), ROWS).saved).toBe(join(outside, "y.csv"));   // anywhere
  });

  it("a remote session gets paging advice instead of a file", () => {
    const { paths, save } = setup();
    const e = failure(() => save("r.csv", ROWS, "remote"));
    expect(e.cause).toBe("bad_request");
    expect(e.extra.next_steps).toEqual(["page with offset=next_offset instead"]);
    expect(readdirSync(paths.workspace)).toEqual([]);
  });

  it("a key echoed in the data is masked in the file", () => {
    const { redactor, save } = setup();
    redactor.register("fakeSecretKey123456");
    for (const n of ["k.csv", "k.json", "k.ndjson"]) {
      const text = readFileSync(save(n, [{ v: "token=fakeSecretKey123456" }]).saved, "utf8");
      expect(text).not.toContain("fakeSecretKey123456");
      expect(text).toContain("***");
    }
  });

  it("csv and ndjson without a list, or an unknown extension, are bad_request", () => {
    const { save } = setup();
    expect(failure(() => save("x.csv", { a: 1 })).cause).toBe("bad_request");
    expect(failure(() => save("x.ndjson", "text")).cause).toBe("bad_request");
    expect(failure(() => save("x.txt", ROWS)).cause).toBe("bad_request");
    expect(failure(() => save("noext", ROWS)).cause).toBe("bad_request");
    expect(save("x.json", { a: 1 })).toMatchObject({ rows: 0, columns: [], head: [] });
  });

  it(".jsonl is .ndjson by its other name; .xlsx is refused with the name to use", () => {
    const { save } = setup();
    expect(readFileSync(save("r.jsonl", ROWS).saved, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown)).toEqual(ROWS);
    expect(failure(() => save("r.xlsx", ROWS)).extra.next_steps?.[0]).toBe("For Excel name it .csv: Excel opens that.");
  });

  it("says how Excel opens a .csv with letters it may garble, and only then", () => {
    const { save } = setup(), ko = save("ko.csv", [{ name: "삼성전자" }]);
    expect(ko.in_excel).toContain("65001");
    expect(readFileSync(ko.saved)[0]).toBe("n".charCodeAt(0));
    expect(save("en.csv", [{ name: "Nestlé – 5 €" }]).in_excel).toBeUndefined();
    expect(save("ko.json", [{ name: "삼성전자" }]).in_excel).toBeUndefined();
  });

  it("uses the given main list instead of the largest one", () => {
    const { paths, redactor } = setup();
    const data = [{ i: 0, big: "x".repeat(500) }, { i: 1, big: "y".repeat(500) }];
    const r = saveData({ data, name: "m.csv", paths, config: DEFAULT_CONFIG, redactor, route: "local", main: [] });
    expect(r.columns).toEqual(["i", "big"]);
    expect(r.rows).toBe(2);
  });

  it("an empty list is an empty file, and a list of plain values is bad_request for csv and ndjson", () => {
    const { save } = setup();
    const e = save("e.csv", []);
    expect(e).toMatchObject({ rows: 0, columns: [], head: [] });
    expect(readFileSync(e.saved, "utf8")).toBe("");
    expect(failure(() => save("p.csv", [1, 2, 3])).cause).toBe("bad_request");
    expect(failure(() => save("p.ndjson", ["a", "b"])).cause).toBe("bad_request");
    expect(save("p.json", [1, 2, 3]).rows).toBe(3);
  });

  it("two saves of the same name made at once both land, under different names", async () => {
    const { paths, save } = setup();
    const [a, b] = await Promise.all([Promise.resolve().then(() => save("c.csv", ROWS)), Promise.resolve().then(() => save("c.csv", ROWS))]);
    expect(a.saved).not.toBe(b.saved);
    expect(readdirSync(paths.workspace).sort()).toEqual(["c-1.csv", "c.csv"]);
  });

  it.runIf(process.platform === "win32")("windows names: a leading backslash is absolute, C:x.csv stays in the workspace", () => {
    const listed = setup({ files: { save: "listed", dirs: [], workspace_keep_days: 30 } });
    expect(failure(() => listed.save("\\x.csv", ROWS)).cause).toBe("blocked_by_policy");   // root of the current drive
    const drive = listed.paths.workspace.slice(0, 2);
    expect(listed.save(`${drive}x.csv`, ROWS).saved).toBe(join(listed.paths.workspace, "x.csv"));
  });

  it("files.save listed follows links: a junction or symlink inside the workspace cannot lead outside", () => {
    const outside = tmpDir("save-link-");
    const { paths, save } = setup({ files: { save: "listed", dirs: [], workspace_keep_days: 30 } });
    try { symlinkSync(outside, join(paths.workspace, "ln"), "junction"); } catch { return; }   // cannot make links here
    expect(failure(() => save("ln/x.csv", ROWS)).cause).toBe("blocked_by_policy");
    expect(failure(() => save(join(paths.workspace, "ln", "x.csv"), ROWS)).cause).toBe("blocked_by_policy");
    expect(existsSync(join(outside, "x.csv"))).toBe(false);
    mkdirSync(join(paths.workspace, "real"));
    expect(save("real/x.csv", ROWS).saved).toBe(join(paths.workspace, "real", "x.csv"));
  });
});

describe("saveAnswer: .md", () => {
  it("writes a text answer as is (keys masked), never overwriting, and reports the characters", () => {
    const paths = tmpHome();
    const redactor = new Redactor();
    redactor.register("QZXmarkdownKey123456");
    const md = "# Title\n\nBody with QZXmarkdownKey123456 and ünïcode.\r\n";
    const save = () => saveAnswer({ data: md, name: "page.md", paths, config: DEFAULT_CONFIG, redactor, route: "local" });
    const a = save();
    expect(a).toEqual({ saved: join(paths.workspace, "page.md"), chars: redactor.redact(md).length });
    const written = readFileSync(a.saved, "utf8");
    expect(written).toBe(redactor.redact(md));
    expect(written).not.toContain("QZXmarkdownKey123456");
    expect(save().saved).toBe(join(paths.workspace, "page-1.md"));
  });

  it("refuses .md for an answer that is not text, and keeps the other formats as saveData does", () => {
    const paths = tmpHome();
    const o = { paths, config: DEFAULT_CONFIG, redactor: new Redactor(), route: "local" as const };
    const e = failure(() => saveAnswer({ ...o, data: ROWS, name: "rows.md" }));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toMatch(/\.md file holds a text answer/);
    expect(saveAnswer({ ...o, data: ROWS, name: "rows.csv" })).toMatchObject({ rows: 8 });
  });
});

describe("saveAnswer: .txt (browser_run)", () => {
  it("writes a text answer as is (keys masked) and any other value as JSON text, never overwriting", () => {
    const paths = tmpHome();
    const redactor = new Redactor();
    redactor.register("QZXtextKey1234567890");
    const o = { paths, config: DEFAULT_CONFIG, redactor, route: "local" as const };
    const text = "plain text with QZXtextKey1234567890\n";
    const a = saveAnswer({ ...o, data: text, name: "out.txt" });
    expect(a).toEqual({ saved: join(paths.workspace, "out.txt"), chars: redactor.redact(text).length });
    expect(readFileSync(a.saved, "utf8")).toBe(redactor.redact(text));
    const v = saveAnswer({ ...o, data: { a: [1, "QZXtextKey1234567890"] }, name: "out.txt" });
    expect(v.saved).toBe(join(paths.workspace, "out-1.txt"));
    const written = readFileSync(v.saved, "utf8");
    expect(written).toBe(redactor.redact(JSON.stringify({ a: [1, "QZXtextKey1234567890"] }, null, 2)) + "\n");
    expect(written).not.toContain("QZXtextKey1234567890");
    expect(v).toMatchObject({ chars: written.length });
  });
});

describe("saveOriginal", () => {
  const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 2, 255, 254, 0x0d, 0x0a]);
  const opts = (config: Partial<Config> = {}) => ({ paths: tmpHome(), config: { ...DEFAULT_CONFIG, ...config }, route: "local" as const });

  it("writes the bytes unchanged, numbering a taken name", () => {
    const o = opts();
    const a = saveOriginal({ ...o, bytes: BYTES, name: "doc.pdf" });
    expect(a).toEqual({ saved: join(o.paths.workspace, "doc.pdf"), bytes: BYTES.length });
    expect(Buffer.from(readFileSync(a.saved)).equals(Buffer.from(BYTES))).toBe(true);
    expect(saveOriginal({ ...o, bytes: BYTES, name: "doc.pdf" }).saved).toBe(join(o.paths.workspace, "doc-1.pdf"));
  });

  it("takes only the extensions of the formats read_url knows, and follows files.save and the session's route", () => {
    const o = opts({ files: { save: "listed", dirs: [], workspace_keep_days: 30 } });
    expect(failure(() => saveOriginal({ ...o, bytes: BYTES, name: "run.exe" })).message).toMatch(/\.exe/);
    expect(failure(() => saveOriginal({ ...o, bytes: BYTES, name: "noext" })).cause).toBe("bad_request");
    expect(failure(() => saveOriginal({ ...o, bytes: BYTES, name: "../doc.pdf" })).cause).toBe("bad_request");
    expect(failure(() => saveOriginal({ ...o, bytes: BYTES, name: join(tmpdir(), "doc.pdf") })).cause).toBe("blocked_by_policy");
    expect(failure(() => saveOriginal({ ...o, route: "remote", bytes: BYTES, name: "doc.pdf" })).cause).toBe("bad_request");
    for (const ext of [".pdf", ".hwp", ".hwpx", ".docx", ".xlsx", ".html", ".json", ".txt", ".csv", ".png", ".jpg", ".bin"]) {
      expect(ORIGINAL_EXTENSIONS).toContain(ext);
    }
  });
});

describe("file names", () => {
  it("a name that is a reserved device name on Windows is refused for every save", () => {
    const { save } = setup();
    for (const n of ["CON.csv", "nul.json", "Com1.csv", "LPT9.ndjson", "sub/aux.csv", "con/x.csv", "a/nul/x.csv", "prn.d/x.csv"]) expect(failure(() => save(n, ROWS)).cause).toBe("bad_request");
    expect(save("console.csv", ROWS).saved).toContain("console.csv");
  });

  it("safeFileName keeps a plain or Korean name and turns a hostile one into a plain file name", () => {
    expect(safeFileName("보고서.pdf")).toBe("보고서.pdf");
    expect(safeFileName("report 2026.pdf")).toBe("report 2026.pdf");
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("..\\..\\Windows\\win.ini")).toBe("win.ini");
    expect(safeFileName("..")).toBe("download");
    expect(safeFileName(".")).toBe("download");
    expect(safeFileName("")).toBe("download");
    expect(safeFileName("   ")).toBe("download");
    expect(safeFileName("CON")).toBe("_CON");
    expect(safeFileName("nul.txt")).toBe("_nul.txt");
    expect(safeFileName("a\u0000b\u001fc\u007f.pdf")).toBe("a_b_c_.pdf");
    expect(safeFileName('a<b>c:d"e|f?g*.pdf')).toBe("a_b_c_d_e_f_g_.pdf");
    expect(safeFileName("name.pdf. . ")).toBe("name.pdf");
    expect(safeFileName("..hidden")).toBe("hidden");
    const long = safeFileName(`${"가".repeat(200)}.pdf`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
    expect(long.endsWith(".pdf")).toBe(true);
  });
});

import { boundedHead } from "../../src/core/save.js";

describe("the saved answer's head stays small", () => {
  it("keeps plain fields of each row and stops within its size, so a row holding a whole chart is not echoed", () => {
    const big = { symbol: "MNQ=F", timestamp: Array.from({ length: 5000 }, (_, i) => 1_700_000_000 + i), indicators: { quote: [{ close: Array(5000).fill(1.5) }] } };
    const head = boundedHead([big]);
    expect(head).toEqual([{ symbol: "MNQ=F", _nested_fields: 2 }]);
    expect(JSON.stringify(boundedHead(Array.from({ length: 5 }, (_, i) => ({ i, note: "x".repeat(600) })))).length).toBeLessThanOrEqual(1500);
    expect(boundedHead([{ a: 1 }, { a: 2 }])).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

it("a page that is JSON, shown as a fenced block, is saved as the JSON it is; a page with text around a block, as its text", () => {
  const paths = tmpHome(), redactor = new Redactor(), o = { paths, config: DEFAULT_CONFIG, redactor, route: "local" as const };
  const page = "```json\n" + JSON.stringify({ events: [{ date: "2026-11-29", score: 4 }, { date: "2026-12-05", score: 1 }] }, null, 2) + "\n```";
  const a = saveAnswer({ ...o, data: page, name: "page.json" });
  expect(JSON.parse(readFileSync(a.saved, "utf8"))).toEqual({ events: [{ date: "2026-11-29", score: 4 }, { date: "2026-12-05", score: 1 }] });
  expect(readFileSync(saveAnswer({ ...o, data: page, name: "page.csv" }).saved, "utf8")).toContain("2026-12-05,1");
  expect(readFileSync(saveAnswer({ ...o, data: page, name: "page.md" }).saved, "utf8")).toBe(page);
  const mixed = `# Notes\n\n${page}\n\nmore`;
  expect(JSON.parse(readFileSync(saveAnswer({ ...o, data: mixed, name: "mixed.json" }).saved, "utf8"))).toBe(mixed);
});
