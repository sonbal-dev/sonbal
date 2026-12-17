import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

// The bundled worker (dist/convert-worker.mjs) must load and convert on its own, without node_modules.
describe("bundled convert worker", () => {
  it("converts HTML from dist/", async () => {
    const file = new URL("../../dist/convert-worker.mjs", import.meta.url);
    expect(existsSync(file)).toBe(true);
    const worker = new Worker(file);
    const reply = await new Promise<{ ok: boolean; result?: { markdown: string } }>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.postMessage({
        format: "html",
        bytes: new TextEncoder().encode("<h1>Bundled</h1><p>worker</p>"),
        options: { baseUrl: "https://example.com/", mode: "full", contentType: "text/html" },
      });
    });
    await worker.terminate();
    expect(reply.ok).toBe(true);
    expect(reply.result?.markdown).toContain("# Bundled");
  });

  it("reads one XLSX sheet in full for connector code (options.sheet: the first sheet whose name contains it, spaces ignored)", async () => {
    const sheetXml = (rows: string[][]) => strToU8(`<worksheet><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((v, k) => `<c r="${String.fromCharCode(65 + k)}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`);
    const bytes = zipSync({
      "xl/workbook.xml": strToU8('<workbook xmlns:r="r"><sheets><sheet name="표지" r:id="rId1"/><sheet name="매매 APT" r:id="rId2"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>'),
      "xl/worksheets/sheet1.xml": sheetXml([["cover"]]),
      "xl/worksheets/sheet2.xml": sheetXml([["date", "seoul"], ["2026-12-07", "101.2"]]),
    });
    const worker = new Worker(new URL("../../dist/convert-worker.mjs", import.meta.url));
    const reply = await new Promise<{ ok: boolean; result?: { sheet?: { name: string; names: string[]; rows: string[][] } } }>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.postMessage({ format: "xlsx", bytes, options: { baseUrl: "", mode: "full", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sheet: "매매APT" } });
    });
    await worker.terminate();
    expect(reply.ok).toBe(true);
    expect(reply.result?.sheet).toEqual({ name: "매매 APT", names: ["표지", "매매 APT"], rows: [["date", "seoul"], ["2026-12-07", "101.2"]] });
  });
});

// The daemon looks for the worker next to itself, so every package must ship the two together.
describe("packaging", () => {
  it("dist/ has daemon.mjs and convert-worker.mjs, and the MCPB build copies both", async () => {
    expect(existsSync(new URL("../../dist/daemon.mjs", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../../dist/convert-worker.mjs", import.meta.url))).toBe(true);
    const { readFileSync } = await import("node:fs");
    const script = readFileSync(new URL("../../scripts/build-mcpb.mjs", import.meta.url), "utf8");
    expect(script).toContain('"convert-worker.mjs"');
    expect(script).toContain('join(dist, "convert-worker.mjs")');
  });

  it("dist/ has browser-run-child.mjs without playwright-core in it, and the MCPB build copies it next to the daemon", async () => {
    const { readFileSync, statSync } = await import("node:fs");
    const child = new URL("../../dist/browser-run-child.mjs", import.meta.url);
    expect(existsSync(child)).toBe(true);
    // playwright-core is loaded at run time from the module folder the init message names, never bundled.
    expect(statSync(child).size).toBeLessThan(100_000);
    expect(readFileSync(child, "utf8")).not.toContain("coreBundle");
    const script = readFileSync(new URL("../../scripts/build-mcpb.mjs", import.meta.url), "utf8");
    expect(script).toContain('"browser-run-child.mjs"');
    expect(script).toContain('join(dist, "browser-run-child.mjs")');
  });

  it("the converters and their libraries are only in convert-worker.mjs, not in daemon.mjs", async () => {
    const { readFileSync } = await import("node:fs");
    const meta = JSON.parse(readFileSync(new URL("../../dist/daemon.meta.json", import.meta.url), "utf8")) as { inputs: string[]; bytes: number };
    // linkedom stays allowed: the browser sign-in checks (control/login.ts through detect.ts, B3) parse pages in the
    // daemon, through deps-dom.ts only. The frameset check lives in html-types.ts; kbland reads its sheets in the worker.
    const converters = meta.inputs.filter((f) => /node_modules[\\/](@mozilla[\\/]readability|turndown|unpdf|mammoth)[\\/]|src[\\/]web[\\/](deps\.ts|convert[\\/](run|html|pdf|docx|hwpx|xlsx|zip)\.ts)$/.test(f));
    expect(converters).toEqual([]);
    expect(meta.inputs.some((f) => /src[\\/]web[\\/]convert[\\/]index\.ts$/.test(f))).toBe(true);   // the dispatcher itself is there
  });
});
