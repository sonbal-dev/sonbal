// Autofilled passwords in the browser tools (B3 Task 9, Review Focus 1): the value a page autofilled is read after input and
// held, so the answer, the audit line and the session's events never hold it. The engines are the fake agent-browser and the
// stand-in playwright; the browser is a FakeBackend whose probe answers the value once a click has happened. Test values only.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { agentBrowserOf, type AbSpawn } from "../../../src/web/control/engines/agent-browser.js";
import { AUTOFILL_PROBE } from "../../../src/web/control/autofill.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { buildRunChild, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const VALUE = "Pw-autofill-7q3x";
const mcp = (id: string): Session => new Session({ id, client: "claude-code", route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

describe("browser: an autofilled password is masked", () => {
  let core: Awaited<ReturnType<typeof testCore>>;
  let backend: FakeBackend;
  let sessions: ControlSessions;
  let cdpGate: CdpGate;
  let toolset: Toolset;
  let tools: ToolSessions;
  let scratch: string;
  /** The engine verbs that had run (the tab pin aside) each time the page was probed. */
  let probedAfter: string[][];

  const engineVerbs = (): string[] => {
    const file = join(scratch, "calls.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; verb: string })
      .filter((x) => x.argv.at(-2) !== "tab").map((x) => x.verb);
  };

  beforeEach(async () => {
    backend = new FakeBackend();
    backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
    core = await testCore({ clock: { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) } });
    sessions = new ControlSessions(core, () => backend);
    cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
    await cdpGate.listen();
    const control = makeControl(core, cdpGate, sessions);
    core.control = control;
    toolset = new Toolset(core);
    registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
    tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
    core.browserTools = tools;
    scratch = tmpDir("browser-autofill-");
    probedAfter = [];
    // The page shows the autofilled value only once a click reached the engine (F2).
    backend.answer("Runtime.evaluate", (_t, _s, p) => {
      if ((p as { expression: string }).expression !== AUTOFILL_PROBE) return { result: { value: null } };
      const verbs = engineVerbs();
      probedAfter.push(verbs);
      return { result: { value: verbs.includes("click") ? [VALUE] : [""] } };
    });
    writeFileSync(join(scratch, "script.json"), JSON.stringify({
      click: [{ stdout: { success: true, data: {}, error: null } }],
      get: [{ stdout: { success: true, data: { value: VALUE }, error: null } }, { stdout: { success: true, data: { value: VALUE }, error: null } }, { stdout: { success: false, data: null, error: `no such field (was ${VALUE})` } }],
    }));
  });
  afterEach(async () => {
    await sessions.close();
    await cdpGate.close();
    await core.close();
  });

  const spawnFake: AbSpawn = (_file, args, options) =>
    spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: join(scratch, "calls.jsonl"), FAKE_AB_SCRIPT: join(scratch, "script.json") } });
  const bin = async (): Promise<{ bin: string; version: string; pinned: boolean }> => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true });
  const open = async () => {
    const ts = await tools.open(KEY);
    ts.use((await ts.session.openTab("https://demo.example/login")).tabId);
    agentBrowserOf(ts, core, { bin, spawn: spawnFake });
    return ts;
  };
  const callBrowser = (args: Record<string, unknown>) => toolset.call("browser", args, { session: mcp("s1"), requestId: 1, resent: false } as ToolCtx);

  it("click, then get value: the page is probed right after the click, and the value appears 0 times", async () => {
    const ts = await open();
    const r = await callBrowser({ cmds: ["click @e2", "get value @e2"] });
    const text = (r.content[0] as { text: string }).text;
    expect(parsed(r)).toMatchObject({ ok: true });
    // Between the click and the next command, not only at the end of the call.
    expect(probedAfter.some((v) => v.join() === "click")).toBe(true);
    expect(text).not.toContain(VALUE);
    expect(text).toContain("***");
    expect(JSON.stringify(await core.audit.query({ limit: 50 }))).not.toContain(VALUE);
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(VALUE);
    expect(ts.secrets.size).toBe(1);
  });

  it("a later command that fails: the failure, its earlier results, the audit and the events hold the value 0 times", async () => {
    const ts = await open();
    const r = await callBrowser({ cmds: ["click @e2", "get value @e2", "get value @e9", "get value @e9"] });
    const text = (r.content[0] as { text: string }).text;
    expect(parsed(r)).toMatchObject({ ok: false, stopped_at: 3 });
    expect(probedAfter.some((v) => v.join() === "click")).toBe(true);
    expect(text).toContain("no such field");
    expect(text).not.toContain(VALUE);
    expect(JSON.stringify(await core.audit.query({ limit: 50 }))).not.toContain(VALUE);
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(VALUE);
  });
});

describe("browser_run: an autofilled password is masked", () => {
  let script = "";
  let fakeDir = "";
  let rig: RunRig;
  beforeAll(() => {
    script = buildRunChild();
    fakeDir = writeFakePlaywright(join(tmpDir("browser-autofill-fake-"), "playwright-core"));
  });
  beforeEach(async () => {
    rig = await runRig({ childScript: script, playwrightDir: fakeDir });
    await rig.withTab();
    rig.backend.answer("Runtime.evaluate", (_t, _s, p) => {
      if ((p as { expression: string }).expression === AUTOFILL_PROBE) return { result: { value: [VALUE] } };
      return { result: { value: "visible" } };
    });
  });
  afterEach(async () => { await rig.close(); });

  const everywhere = async (text: string): Promise<void> => {
    expect(text).not.toContain(VALUE);
    expect(JSON.stringify(await rig.core.audit.query({ limit: 50 }))).not.toContain(VALUE);
    const ts = rig.tools.get({ client: "local|claude-code", name: "default" })!;
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(VALUE);
  };

  it("code that returns the value gets it masked", async () => {
    const r = await rig.raw({ code: `await page.click("#p"); return await page.evaluate(() => "${VALUE}")` });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: true });
    await everywhere(text);
  });

  it("code that throws the value (a failure answer) gets it masked before the scheduled probe could run", async () => {
    const r = await rig.raw({ code: `await page.click("#pw"); throw new Error(await page.evaluate(() => "${VALUE}"))` });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: false });
    expect(text).toContain("***");
    await everywhere(text);
  });
});
