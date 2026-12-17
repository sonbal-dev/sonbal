// The gate trace (B2 Task 24, design 9): browser.trace is off by default; with it on, each command a client sends through a
// session's CDP gate is one JSON line in <home>/logs/browser-trace/<session id>.ndjson ({t, client, engine?, route, tab?,
// method, params (redacted, 2 KB), ms, answer_bytes, error?}), the file rotates at 50 MB keeping one `.1`, and nothing of
// it goes to the audit log. Redaction of what it holds is asserted with the other paths in redaction.test.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Redactor } from "../../../src/core/redact.js";
import { pruneTraces, Trace, TRACE_MAX_BYTES, TRACE_MAX_AGE_MS, TRACE_PARAMS_MAX } from "../../../src/web/control/trace.js";
import { buildRunChild, KEY, mcp, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const SECRET = "tr4ce-secret-Zk39dd01";
const lines = (file: string): Record<string, any>[] => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);

describe("Trace (the file)", () => {
  const make = (o: { enabled?: boolean; maxBytes?: number } = {}): { trace: Trace; dir: string } => {
    const dir = join(tmpDir("trace-"), "browser-trace");
    const redactor = new Redactor();
    redactor.register(SECRET);
    return { dir, trace: new Trace({ dir, sessionId: "sess1", now: () => 1234, redact: (s) => redactor.redact(s), enabled: () => o.enabled ?? true, ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}) }) };
  };
  const rec = (over: Record<string, unknown> = {}) => ({ client: "c1", route: "tab" as const, method: "Page.navigate", params: { url: "https://a.test/" }, ms: 5, answer_bytes: 17, ...over });

  it("writes one line per command with the documented fields, under <dir>/<session id>.ndjson", () => {
    const { trace, dir } = make();
    trace.record(rec({ engine: "agent-browser", tab: 7 }));
    trace.record(rec({ route: "browser", method: "Target.getTargets", params: {}, error: `refused ${SECRET}` }));
    expect(trace.file).toBe(join(dir, "sess1.ndjson"));
    expect(lines(trace.file)).toEqual([
      { t: 1234, client: "c1", engine: "agent-browser", route: "tab", tab: 7, method: "Page.navigate", params: { url: "https://a.test/" }, ms: 5, answer_bytes: 17 },
      { t: 1234, client: "c1", route: "browser", method: "Target.getTargets", params: {}, ms: 5, answer_bytes: 17, error: "refused ***" },
    ]);
  });

  it("params are redacted whole and then cut at 2 KB: a value across the cut leaves no front, and the cut text says so", () => {
    const { trace } = make();
    trace.record(rec({ params: { text: `${"a".repeat(TRACE_PARAMS_MAX - 8)}${SECRET}` } }));
    const [line] = lines(trace.file);
    expect(typeof line!.params).toBe("string");
    expect((line!.params as string).length).toBe(TRACE_PARAMS_MAX + 1);
    expect((line!.params as string).endsWith("…")).toBe(true);
    expect(readFileSync(trace.file, "utf8")).not.toContain(SECRET.slice(0, 5));
  });

  it("keeps nothing while it is off, and makes no folder", () => {
    const { trace, dir } = make({ enabled: false });
    trace.record(rec());
    expect(existsSync(dir)).toBe(false);
  });

  it("rotates at 50 MB, keeping one .1: the old file moves, the next line starts a new one, and a second rotation replaces the .1", () => {
    expect(TRACE_MAX_BYTES).toBe(50 * 1024 * 1024);
    const { trace, dir } = make();
    mkdirSync(dir, { recursive: true });
    // A file already at the limit (a sparse file: cheap to make).
    writeFileSync(trace.file, "first\n");
    truncateSync(trace.file, TRACE_MAX_BYTES - 10);
    trace.record(rec({ method: "Page.reload" }));
    expect(statSync(`${trace.file}.1`).size).toBe(TRACE_MAX_BYTES - 10);
    expect(lines(trace.file).map((l) => l.method)).toEqual(["Page.reload"]);
    // The new file grows again and rotates again: the .1 is the newer one, and no .2 exists.
    truncateSync(trace.file, TRACE_MAX_BYTES - 10);
    const again = new Trace({ dir, sessionId: "sess1", now: () => 1, redact: (s) => s, enabled: () => true });
    again.record(rec({ method: "Page.stopLoading" }));
    expect(statSync(`${trace.file}.1`).size).toBe(TRACE_MAX_BYTES - 10);
    expect(lines(trace.file).map((l) => l.method)).toEqual(["Page.stopLoading"]);
    expect(existsSync(`${trace.file}.2`)).toBe(false);
  });

  it("a trace that cannot be written never throws", () => {
    const dir = join(tmpDir("trace-blocked-"), "browser-trace");
    const warnings: string[] = [];
    mkdirSync(join(dir, "sess1.ndjson"), { recursive: true });   // a folder where the file should be
    const t = new Trace({ dir, sessionId: "sess1", now: () => 1, redact: (s) => s, enabled: () => true, warn: (m) => warnings.push(m) });
    expect(() => { t.record(rec()); t.record(rec()); }).not.toThrow();
    expect(warnings).toHaveLength(1);
  });
});

describe("the gate trace through a session", () => {
  let script = "";
  let fakeDir = "";
  beforeAll(() => {
    script = buildRunChild();
    fakeDir = writeFakePlaywright(join(tmpDir("trace-fake-"), "playwright-core"));
  });
  let rig: RunRig | undefined;
  afterEach(async () => { await rig?.close(); rig = undefined; });
  const open = async (config?: string): Promise<RunRig> => {
    rig = await runRig({ childScript: script, playwrightDir: fakeDir, ...(config !== undefined ? { core: { config } } : {}) });
    return rig;
  };
  const traceDir = (r: RunRig): string => join(r.core.paths.logs, "browser-trace");

  it("with trace on, a client's commands are traced by route (browser, tab) with the tab, the answer's size and the time", async () => {
    const r = await open("browser:\n  trace: true\n");
    const { ts, tab } = await r.withTab();
    const c = await CdpClient.connect(r.gate.endpoint(ts.session.secret).ws);
    try {
      await c.send("Browser.getVersion", {});
      const { sessionId } = (await c.send("Target.attachToTarget", { targetId: `T${tab}`, flatten: true })) as { sessionId: string };
      await c.send("Runtime.evaluate", { expression: "1" }, sessionId);
      await c.send("Target.getTargetInfo", { targetId: "nope" }).catch(() => undefined);
    } finally { c.close(); }
    const file = join(traceDir(r), `${ts.session.id}.ndjson`);
    const all = lines(file);
    const by = (m: string) => all.find((l) => l.method === m);
    expect(by("Browser.getVersion")).toMatchObject({ route: "browser", params: {} });
    expect(by("Browser.getVersion")!.answer_bytes).toBeGreaterThan(2);
    expect(by("Runtime.evaluate")).toMatchObject({ route: "tab", tab, params: { expression: "1" } });
    expect(by("Runtime.evaluate")!.engine).toBeUndefined();
    for (const l of all) {
      expect(typeof l.t).toBe("number");
      expect(typeof l.client).toBe("string");
      expect(l.ms).toBeGreaterThanOrEqual(0);
    }
  });

  it("an engine's connection is tagged with the engine: browser_run's commands carry engine browser_run", async () => {
    const r = await open("browser:\n  trace: true\n");
    await r.withTab();
    expect(await r.call({ code: "return await page.title()" })).toMatchObject({ ok: true, data: "fake title" });
    const ts = await r.tools.open(KEY);
    const all = lines(join(traceDir(r), `${ts.session.id}.ndjson`));
    expect(all.some((l) => l.engine === "browser_run" && l.method === "Target.getTargets" && l.route === "browser")).toBe(true);
  });

  it("is off by default: the same traffic makes no file and no folder", async () => {
    const r = await open();
    const { ts } = await r.withTab();
    const c = await CdpClient.connect(r.gate.endpoint(ts.session.secret).ws);
    try { await c.send("Browser.getVersion", {}); } finally { c.close(); }
    await r.call({ code: "return 1" }, mcp("s1"));
    expect(r.core.config.get().browser.trace).toBe(false);
    expect(existsSync(traceDir(r))).toBe(false);
  });

  it("never goes to the audit log", async () => {
    const r = await open("browser:\n  trace: true\n");
    const { ts } = await r.withTab();
    const c = await CdpClient.connect(r.gate.endpoint(ts.session.secret).ws);
    try { await c.send("Browser.getVersion", { marker: "trace-marker-77" }); } finally { c.close(); }
    await r.call({ code: "return 1" }, mcp("s1"));
    expect(existsSync(join(traceDir(r), `${ts.session.id}.ndjson`))).toBe(true);
    const audit = [r.core.paths.audit, r.core.paths.auditBlobs]
      .flatMap((d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(d, e.name), "utf8")) : [])).join("\n");
    expect(audit).not.toContain("trace-marker-77");
    expect(audit).not.toContain("Browser.getVersion");
  });
});

describe("pruneTraces (daemon start)", () => {
  it("removes trace files (and their .1) older than 7 days, keeps newer ones and other files, and is silent about a missing folder", () => {
    const dir = join(tmpDir("trace-prune-"), "browser-trace");
    expect(() => pruneTraces(dir, Date.now())).not.toThrow();
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const put = (name: string, ageMs: number): void => {
      const f = join(dir, name);
      writeFileSync(f, "x");
      utimesSync(f, new Date(now - ageMs), new Date(now - ageMs));
    };
    put("old.ndjson", TRACE_MAX_AGE_MS + 60_000);
    put("old.ndjson.1", TRACE_MAX_AGE_MS + 60_000);
    put("new.ndjson", 60_000);
    put("note.txt", TRACE_MAX_AGE_MS + 60_000);
    pruneTraces(dir, now);
    expect(readdirSync(dir).sort()).toEqual(["new.ndjson", "note.txt"]);
  });
});
