// browser_run, the tool (B2 Task 20, design 7.2, 6.7; P14, P24): Playwright code in the session's child on its current
// tab. Its data is the code's value, save writes it (.json, .txt, .csv), a timeout_s past the client's answer budget
// still starts and answers still_running (the result comes as late_results), and on_dialog "code" is accepted. The
// child is the real bundle with a stand-in playwright-core connected to the gate for real (test/helpers/browser-run.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BROWSER_COMMON_INPUT } from "../../../src/mcp/tools/browser/common.js";
import { buildRunChild, mcp, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

let script = "";
let fakeDir = "";
beforeAll(() => {
  script = buildRunChild();
  fakeDir = writeFakePlaywright(join(tmpDir("browser-run-fake-"), "playwright-core"));
});

let rig: RunRig | undefined;
const open = async (config?: string): Promise<RunRig> => {
  rig = await runRig({ childScript: script, playwrightDir: fakeDir, ...(config !== undefined ? { core: { config } } : {}) });
  return rig;
};
afterEach(async () => { await rig?.close(); rig = undefined; });

describe("browser_run: the tool", () => {
  it("is registered, not read-only, with code, args, files, timeout_s, the common input and save", async () => {
    const r = await open();
    const t = r.toolset.list(mcp("s1")).find((x) => x.name === "browser_run") as { inputSchema: { properties: Record<string, unknown>; required?: string[] }; annotations?: { readOnlyHint?: boolean } } | undefined;
    expect(t).toBeDefined();
    const props = Object.keys(t!.inputSchema.properties);
    expect(props).toEqual(expect.arrayContaining(["code", "args", "files", "timeout_s", ...Object.keys(BROWSER_COMMON_INPUT), "save", "max_chars", "offset"]));
    expect(t!.inputSchema.required).toEqual(["code"]);
    expect(t!.annotations?.readOnlyHint).not.toBe(true);
  });

  it("bad arguments are bad_request and nothing is opened: no code, a timeout_s out of 1-300, files that are not {name: path}", async () => {
    const r = await open();
    for (const a of [{}, { code: "" }, { code: 3 }, { code: "return 1", timeout_s: 0 }, { code: "return 1", timeout_s: 301 }, { code: "return 1", timeout_s: 1.5 }, { code: "return 1", files: ["a"] }, { code: "return 1", files: { a: 1 } }]) {
      expect(await r.call(a), JSON.stringify(a)).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(r.tools.get({ client: "local|claude-code", name: "default" })).toBeUndefined();
  });

  it("without a session it answers what starts one, and starts nothing", async () => {
    const r = await open();
    expect(await r.call({ code: "return 1" })).toMatchObject({ ok: false, cause: "bad_request", next_steps: [expect.stringContaining("browser_tabs new")] });
    expect(r.tools.list()).toHaveLength(0);
  });

  it("runs on the session's current tab, and its limit (status) is timeout_s plus the abort's grace (P24); timeout_ms is Playwright's action timeout", async () => {
    const r = await open();
    const { ts } = await r.withTab();
    const p = r.call({ code: "await new Promise((x) => setTimeout(x, 400)); return { url: page.url(), t: globalThis.__fake.calls.filter((c) => c.m === 'context.setDefaultTimeout').map((c) => c.a[0]).at(-1) }", timeout_s: 7, timeout_ms: 1234 });
    await vi.waitFor(() => { expect(ts.queue.status().running).toMatchObject({ label: "browser_run", limit_ms: 12_000 }); }, { timeout: 10_000 });
    expect(await p).toMatchObject({ ok: true, data: { url: "about:blank", t: 1234 } });
  });

  it("timeout_s 70 with a 1 s answer budget (the 60 s app, scaled) answers still_running, and the result comes as late_results", async () => {
    const r = await open("calls:\n  budget:\n    claude-code: { wait_s: 30, answer_s: 1 }\n");
    await r.withTab();
    const s1 = mcp("s1");
    const first = await r.call({ code: "await new Promise((x) => setTimeout(x, 2500)); return 'done late'", timeout_s: 70 }, s1);
    expect(first).toMatchObject({ ok: false, cause: "still_running", tool: "browser_run", call_id: expect.stringMatching(/^call_/) });
    await vi.waitFor(() => { expect(r.toolset.calls.get(String(first.call_id))?.finished).toBeDefined(); }, { timeout: 15_000 });
    const next = parsed(await r.toolset.call("help", {}, { session: s1, requestId: 2, resent: false }));
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: first.call_id, tool: "browser_run", ok: true, summary: expect.stringContaining("done late") })]);
  }, 30_000);

  it("save: out.txt writes the value; a value that is not text goes as JSON; .json and .csv as for other tools", async () => {
    const r = await open();
    await r.withTab();
    const txt = await r.call({ code: "return 'line one\\nline two'", save: "out.txt" });
    expect(txt).toMatchObject({ ok: true, data: { saved: join(r.core.paths.workspace, "out.txt"), chars: 17 } });
    expect(readFileSync(join(r.core.paths.workspace, "out.txt"), "utf8")).toBe("line one\nline two");
    const obj = await r.call({ code: "return { a: 1 }", save: "obj.txt" });
    expect(readFileSync(String((obj.data as { saved: string }).saved), "utf8")).toBe('{\n  "a": 1\n}\n');
    const csv = await r.call({ code: "return [{ a: 1, b: 'x' }, { a: 2, b: 'y' }]", save: "rows.csv" });
    expect(csv).toMatchObject({ ok: true, data: { rows: 2, columns: ["a", "b"] } });
    expect(readFileSync(join(r.core.paths.workspace, "rows.csv"), "utf8")).toBe("a,b\r\n1,x\r\n2,y\r\n");
    const json = await r.call({ code: "return [1, 2]", save: "v.json" });
    expect(JSON.parse(readFileSync(String((json.data as { saved: string }).saved), "utf8"))).toEqual([1, 2]);
  });

  it("on_dialog code is accepted here: the child's own dialog listener is off for that call only", async () => {
    const r = await open();
    await r.withTab();
    expect(await r.call({ code: "return context.listenerCount('dialog')", on_dialog: "code" })).toMatchObject({ ok: true, data: 0 });
    expect(await r.call({ code: "return context.listenerCount('dialog')" })).toMatchObject({ ok: true, data: 1 });
    expect(await r.call({ code: "return 1", on_dialog: "accept" })).toMatchObject({ ok: true, data: 1 });
  });
});

function parsed(x: { content: unknown[] }): Record<string, any> {
  return JSON.parse((x.content[0] as { text: string }).text) as Record<string, any>;
}
