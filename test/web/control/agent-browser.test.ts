// The agent-browser runner (B2 Task 15, design 5 6.3 and 12): one `agent-browser` command line per call on the session's
// engine alias, the tab selected by its target id, the env and files confined to Sonbal's home, failures as engine_failed
// with a redacted stderr tail, and the engine's end with its session. The binary is test/fixtures/fake-agent-browser.mjs,
// run by node; the browser is a FakeBackend behind a real CDP gate (the engine alias is the gate's own).
import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue, type CallHandle } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import {
  AB_STDERR_LINES, AgentBrowser, agentBrowserOf, closeOrphanSessions, lostAnswerSteps, parseAbOutput, plainWaitMs, type AbSpawn,
} from "../../../src/web/control/engines/agent-browser.js";
import { enginePlatform, installedAgentBrowser, sha256File, type AgentBrowserManifest } from "../../../src/web/control/engines/fetch.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate, type Control } from "../../../src/web/control/gate.js";
import { callDetail } from "../../../src/web/control/queue.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { SessionQueue } from "../../../src/web/control/queue.js";
import { ToolSession, ToolSessions } from "../../../src/web/control/tool-session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { FakeBackend } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Step = { stdout?: string | object; stderr?: string; code?: number; delayMs?: number; hang?: true };

const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));
const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const OK = (data: object = {}): Step => ({ stdout: { success: true, data, error: null } });
const FAIL = (error: string): Step => ({ stdout: { success: false, data: null, error }, code: 1 });
const CMD_FLAGS = ["--json", "--no-auto-dialog", "--pin-tab", "--idle-timeout", "30m"];

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let control: Control;
let tools: ToolSessions;
let scratch: string;
let captured: { file: string; args: string[]; options: SpawnOptions }[];
let spawnCount: number;
const clients: CdpClient[] = [];

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore();
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  control = makeControl(core, gate, sessions);
  tools = new ToolSessions(control, { queue: new CallQueue(), unreceived: () => [], core });
  scratch = tmpDir("ab-run-");
  captured = [];
  spawnCount = 0;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

const stateDir = (): string => join(core.paths.home, "engines", "agent-browser", "state");
const logFile = (): string => join(scratch, "calls.jsonl");
const setScript = (script: Record<string, Step[]>): void => {
  writeFileSync(join(scratch, "script.json"), JSON.stringify(script));
  writeFileSync(join(scratch, "script.json.used"), "{}");
};
/** What the fake binary was run with, in order. */
const calls = (): { argv: string[]; cwd: string; pid: number; verb: string }[] =>
  (existsSync(logFile()) ? readFileSync(logFile(), "utf8").trim().split("\n").filter(Boolean) : []).map((l) => JSON.parse(l) as { argv: string[]; cwd: string; pid: number; verb: string });
const verbs = (): string[] => calls().map((c) => c.verb);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok: () => boolean, ms = 3000): Promise<void> => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); };

/** Runs the fake binary under node in place of the binary `file` the runner asked for; the options are kept as given. */
const spawnFake: AbSpawn = (file, args, options) => {
  captured.push({ file, args, options });
  spawnCount++;
  return spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: logFile(), FAKE_AB_SCRIPT: join(scratch, "script.json") } });
};
const bin = async (): Promise<{ bin: string; version: string; pinned: boolean }> => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true });

async function open(key: SessionKey = KEY_A): Promise<{ ts: ToolSession; tab: number; target: string }> {
  const ts = await tools.open(key);
  const tab = (await ts.session.openTab("https://work.example/")).tabId;
  return { ts, tab, target: targetOf(ts, tab) };
}
const targetOf = (ts: ToolSession, tab: number): string => ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId;
const runner = (ts: ToolSession, o: { bin?: typeof bin; closeMs?: number; spawn?: AbSpawn } = {}): AgentBrowser =>
  new AgentBrowser(ts, { core, bin: o.bin ?? bin, spawn: o.spawn ?? spawnFake, ...(o.closeMs !== undefined ? { closeMs: o.closeMs } : {}) });
const run = (ab: AgentBrowser, argv: string[], tab: number, o: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  ab.run(argv, { timeoutMs: o.timeoutMs ?? 10_000, tab, signal: o.signal ?? new AbortController().signal });

describe("lostAnswerSteps", () => {
  it("explains a lost answer (EOF, or the CLI's retries giving up) and says to read state before repeating a write; other failures get none", () => {
    expect(lostAnswerSteps("Invalid response: EOF while parsing a value at line 1 column 0 (the command reached the daemon but no response came back)")!.join(" ")).toMatch(/events.*Read the page's state/s);
    expect(lostAnswerSteps("Invalid response: EOF while parsing a value at line 1 column 0 (after 5 retries - daemon may be busy or unresponsive)")).toBeDefined();
    expect(lostAnswerSteps("Element not found")).toBeUndefined();
    expect(lostAnswerSteps(undefined)).toBeUndefined();
  });
});

describe("plainWaitMs", () => {
  it("is only `wait <digits>`: a wait with a condition, a unit or more words goes to the engine", () => {
    expect(plainWaitMs(["wait", "2500"])).toBe(2500);
    expect(plainWaitMs(["wait", "0"])).toBe(0);
    for (const a of [["wait", "2s"], ["wait", "--text", "x"], ["wait", "#id"], ["wait", "100", "x"], ["wait"], ["get", "100"], ["wait", "-5"]]) expect(plainWaitMs(a)).toBeUndefined();
  });
});

describe("parseAbOutput", () => {
  it("reads F2's shapes: a success, a failure, a warning, the daemon's lifecycle note, a batch", () => {
    const ok = parseAbOutput(JSON.stringify({ success: true, data: { title: "T", lifecycle: { started: true } }, error: null, warning: "w" }), 0);
    expect(ok).toMatchObject({ ok: true, data: { title: "T" } });
    expect(JSON.stringify(ok.data)).not.toContain("lifecycle");
    expect(parseAbOutput(JSON.stringify({ success: false, data: null, error: "Unknown ref: e999" }), 1)).toMatchObject({ ok: false, error: "Unknown ref: e999" });
    expect(parseAbOutput(JSON.stringify({ error: "Unknown command: x", success: false, type: "unknown_command" }), 1)).toMatchObject({ ok: false, error: "Unknown command: x" });
    expect(parseAbOutput(JSON.stringify([{ success: true, data: {} }, { success: false, error: "no" }]), 1)).toMatchObject({ ok: false });
    expect(parseAbOutput(JSON.stringify([{ success: true, data: {} }]), 0).ok).toBe(true);
  });

  it("a success on a non-zero exit, or output that is not an answer, is not ok", () => {
    expect(parseAbOutput(JSON.stringify({ success: true, data: {} }), 2).ok).toBe(false);
    const junk = parseAbOutput("not json at all", 1);
    expect(junk).toMatchObject({ ok: false, raw: "not json at all" });
    expect(junk.error).toBeTruthy();
    expect(parseAbOutput("", 0).ok).toBe(false);
    expect(parseAbOutput('{"success": 1}', 0).ok).toBe(false);
  });

  it("takes the last line when the engine wrote notes before its answer", () => {
    expect(parseAbOutput(`note\n${JSON.stringify({ success: true, data: { a: 1 } })}\n`, 0)).toMatchObject({ ok: true, data: { a: 1 } });
  });
});

describe("AgentBrowser", () => {
  it("runs `<bin> --session <id> --cdp <ws alias> --json --no-auto-dialog --pin-tab --idle-timeout 30m <argv>` in the workspace, with only the listed env", async () => {
    const { ts, tab, target } = await open();
    setScript({ "*": [OK({ title: "Work" })] });
    const ab = runner(ts);
    const r = await run(ab, ["get", "title"], tab);
    expect(r).toMatchObject({ ok: true, data: { title: "Work" } });
    expect(r.ms).toEqual(expect.any(Number));

    const alias = ts.alias("agent-browser");
    const head = ["--session", ts.session.id, "--cdp", alias.ws, ...CMD_FLAGS];
    expect(calls().map((c) => c.argv)).toEqual([[...head, "tab", target], [...head, "get", "title"]]);
    expect(alias.ws.startsWith("ws://")).toBe(true);
    expect(captured[0]!.file).toBe("agent-browser-under-test");
    expect(calls()[1]!.cwd.toLowerCase()).toBe(core.paths.workspace.toLowerCase());

    const o = captured[1]!.options;
    expect(o.windowsHide).toBe(true);
    const want = ["PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"].filter((k) => process.env[k] !== undefined);
    expect(Object.keys(o.env!).sort()).toEqual([...want, "AGENT_BROWSER_SOCKET_DIR", "AGENT_BROWSER_CONFIG", "AGENT_BROWSER_NO_VERSION_CHECK"].sort());
    expect(o.env!.AGENT_BROWSER_SOCKET_DIR).toBe(stateDir() + (stateDir().endsWith("/") || stateDir().endsWith("\\") ? "" : (process.platform === "win32" ? "\\" : "/")));
    const config = o.env!.AGENT_BROWSER_CONFIG!;
    expect(config).toBe(join(core.paths.home, "engines", "agent-browser", "config.json"));
    expect(readFileSync(config, "utf8").trim()).toBe("{}");
    expect(o.env!.AGENT_BROWSER_NO_VERSION_CHECK).toBe("1");
    expect(Object.keys(o.env!).filter((k) => /SONBAL|MASTER|KEY/i.test(k))).toEqual([]);
    expect(existsSync(stateDir())).toBe(true);
  });

  it("uses the ws:// address of the engine alias, never the http:// one", async () => {
    const { ts, tab } = await open();
    const ab = runner(ts);
    await run(ab, ["get", "title"], tab);
    const alias = ts.alias("agent-browser");
    for (const c of calls()) {
      expect(c.argv[c.argv.indexOf("--cdp") + 1]).toBe(alias.ws);
      expect(c.argv.join(" ")).not.toContain("http://");
    }
    expect(alias.http.startsWith("http://")).toBe(true);
  });

  it("selects the tab by target id first when the current tab changed, once, and not again when it did not", async () => {
    const { ts, tab, target } = await open();
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    const ab = runner(ts);
    await run(ab, ["get", "title"], tab);
    await run(ab, ["get", "url"], tab);
    expect(verbs()).toEqual(["tab", "get", "get"]);
    await run(ab, ["get", "text"], other);
    await run(ab, ["snapshot"], other);
    await run(ab, ["get", "title"], tab);
    expect(verbs()).toEqual(["tab", "get", "get", "tab", "get", "snapshot", "tab", "get"]);
    expect(calls().filter((c) => c.verb === "tab").map((c) => c.argv.at(-1))).toEqual([target, targetOf(ts, other), target]);
    // Every command carries --pin-tab.
    for (const c of calls()) expect(c.argv).toContain("--pin-tab");
  });

  it("a tab_gone answer selects the tab again and sends the command once more, once", async () => {
    const { ts, tab } = await open();
    setScript({ get: [FAIL("tab_gone: the pinned tab closed"), OK({ title: "back" })] });
    const ab = runner(ts);
    const r = await run(ab, ["get", "title"], tab);
    expect(r).toMatchObject({ ok: true, data: { title: "back" } });
    expect(verbs()).toEqual(["tab", "get", "tab", "get"]);

    // A second tab_gone in a row is the answer, not another retry.
    setScript({ get: [FAIL("tab_gone"), FAIL("tab_gone")] });
    const again = await run(ab, ["get", "text"], tab);
    expect(again).toMatchObject({ ok: false });
    expect(verbs().slice(4)).toEqual(["get", "tab", "get"]);
  });

  it("a tab select whose answer was lost (os error 10060) is sent once more; a lost answer to a click is never resent", async () => {
    const { ts, tab } = await open();
    const LOST = "Failed to read: no answer from the connected party (os error 10060) (the command reached the daemon but no response came back; it may or may not have run, so it was not retried)";
    setScript({ tab: [FAIL(LOST), OK({})], get: [OK({ title: "fine" })] });
    const ab = runner(ts);
    expect(await run(ab, ["get", "title"], tab)).toMatchObject({ ok: true, data: { title: "fine" } });
    expect(verbs()).toEqual(["tab", "tab", "get"]);

    // Twice in a row: the second lost answer is the answer, and the command is not sent.
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    setScript({ tab: [FAIL(LOST), FAIL(LOST)] });
    await expect(run(ab, ["get", "url"], other)).rejects.toMatchObject({ cause: "engine_failed" });
    expect(verbs().slice(3)).toEqual(["tab", "tab"]);

    // A click whose answer is lost is not sent again: it may have run.
    setScript({ tab: [OK({})], click: [FAIL(LOST)] });
    const click = await run(ab, ["click", "@e1"], tab);
    expect(click).toMatchObject({ ok: false });
    expect(verbs().slice(5).filter((v) => v === "click")).toHaveLength(1);
  });

  it("a tab_gone of a tab the session no longer holds falls back to its most recent remaining tab (resolveTab)", async () => {
    const { ts, tab } = await open();
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    setScript({ get: [FAIL("tab_gone"), OK()] });
    const ab = runner(ts);
    // The tab goes away between the engine's answer and the re-selection: the session no longer holds it.
    vi.spyOn(ts.session, "owns").mockImplementation((t: number) => t !== tab);
    const resolve = vi.spyOn(ts, "resolveTab").mockReturnValue({ tab: other });
    const r = await run(ab, ["get", "title"], tab);
    expect(resolve).toHaveBeenCalledWith(undefined);
    expect(r.ok).toBe(true);
    expect(calls().filter((c) => c.verb === "tab").map((c) => c.argv.at(-1))).toEqual([targetOf(ts, tab), targetOf(ts, other)]);
    expect(verbs()).toEqual(["tab", "get", "tab", "get"]);
  });

  it("an output holding the engine alias comes back masked in its data too (Task 17 review)", async () => {
    const { ts, tab } = await open();
    const alias = ts.alias("agent-browser");
    setScript({ get: [OK({ url: alias.ws, nested: [{ http: alias.http }], n: 3 })] });
    const r = await run(runner(ts), ["get", "cdp-url"], tab);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.data)).not.toContain(alias.ws);
    expect(JSON.stringify(r.data)).not.toContain(alias.http);
    expect(r.data).toMatchObject({ n: 3 });
  });

  it("an error holding the engine alias and a vault value comes back masked; the stderr tail is the last 20 lines, masked", async () => {
    const { ts, tab } = await open();
    const alias = ts.alias("agent-browser");
    core.redactor.register("vault-value-98765");
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    lines[27] = `connecting to ${alias.ws} with vault-value-98765`;
    setScript({
      get: [{ stdout: { success: false, data: null, error: `cannot reach ${alias.ws} (vault-value-98765)` }, code: 1 }],
      snapshot: [{ stdout: "", stderr: lines.join("\n") + "\n", code: 3 }],
    });
    const ab = runner(ts);
    const soft = await run(ab, ["get", "title"], tab);
    expect(soft.ok).toBe(false);
    for (const t of [soft.error!, soft.raw]) {
      expect(t).not.toContain(alias.ws);
      expect(t).not.toContain("vault-value-98765");
    }
    const hard = await run(ab, ["snapshot"], tab).then(() => undefined, (e: unknown) => e as SonbalError);
    expect(hard).toBeInstanceOf(SonbalError);
    expect(hard!.cause).toBe("engine_failed");
    const tail = hard!.extra.stderr_tail!;
    expect(tail).toHaveLength(AB_STDERR_LINES);
    expect(tail[0]).toBe("line 11");
    expect(tail.at(-1)).toBe("line 30");
    expect(tail.join("\n")).not.toContain(alias.ws);
    expect(tail.join("\n")).not.toContain("vault-value-98765");
    expect(hard!.message).not.toContain(alias.ws);
  });

  it("a stderr window cut at its front with no line break in it is left out whole (it may hold half a value)", async () => {
    const { ts, tab } = await open();
    setScript({ snapshot: [{ stdout: "", stderr: "half-" + "x".repeat(70 * 1024), code: 3 }] });
    const e = await run(runner(ts), ["snapshot"], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e!.extra.stderr_tail).toEqual([]);
  });

  it("a timeout kills the process and fails engine_failed with retry: true", async () => {
    const { ts, tab } = await open();
    setScript({ wait: [{ hang: true, stderr: "waiting\n" }] });
    const ab = runner(ts);
    // The tab is selected first, so the bound below is for the hanging command alone (a loaded machine starts node slowly).
    await run(ab, ["get", "title"], tab);
    const t0 = Date.now();
    // 4 s, not less: under a full parallel run the fake engine's node can take over 1.5 s to start and print "waiting".
    const e = await run(ab, ["wait", "--load", "networkidle"], tab, { timeoutMs: 4000 }).then(() => undefined, (x: unknown) => x as SonbalError);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(e).toMatchObject({ cause: "engine_failed", extra: { retry: true } });
    expect(e!.message).toMatch(/4000 ms/);
    expect(e!.extra.stderr_tail).toEqual(["waiting"]);
    const pid = calls().find((c) => c.verb === "wait")!.pid;
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
  });

  it("an abort kills the process too", async () => {
    const { ts, tab } = await open();
    setScript({ wait: [{ hang: true }] });
    const ab = runner(ts);
    const stop = new AbortController();
    const p = run(ab, ["wait", "--load", "networkidle"], tab, { signal: stop.signal }).then(() => undefined, (x: unknown) => x as SonbalError);
    await until(() => calls().some((c) => c.verb === "wait"));
    stop.abort();
    const e = await p;
    expect(e).toMatchObject({ cause: "engine_failed" });
    const pid = calls().find((c) => c.verb === "wait")!.pid;
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
    // Already aborted: nothing is spawned.
    const before = spawnCount;
    await expect(run(ab, ["get", "title"], tab, { signal: AbortSignal.abort() })).rejects.toMatchObject({ cause: "engine_failed" });
    expect(spawnCount).toBe(before);
  });

  it("a crash, then a call: engine.restarted is logged and the tab is selected again", async () => {
    const { ts, tab } = await open();
    setScript({ get: [{ stdout: "", stderr: "boom\n", code: 3 }, OK({ title: "up again" })] });
    const report = vi.spyOn(ts.session, "report");
    const ab = runner(ts);
    await expect(run(ab, ["get", "title"], tab)).rejects.toMatchObject({ cause: "engine_failed", extra: { retry: true } });
    expect(report).not.toHaveBeenCalledWith("engine.restarted", expect.anything());
    expect(ab.alive()).toBe(false);
    const r = await run(ab, ["get", "title"], tab);
    expect(r.ok).toBe(true);
    expect(report).toHaveBeenCalledWith("engine.restarted", { engine: "agent-browser" });
    expect(verbs()).toEqual(["tab", "get", "tab", "get"]);
    // Only the first call after the crash says so.
    await run(ab, ["get", "url"], tab);
    expect(report.mock.calls.filter((c) => c[0] === "engine.restarted")).toHaveLength(1);
  });

  it("unparsable output of a successful exit is engine_failed without a retry hint", async () => {
    const { ts, tab } = await open();
    setScript({ get: [{ stdout: "<html>nope</html>", code: 0 }] });
    const e = await run(runner(ts), ["get", "title"], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    expect(e).toMatchObject({ cause: "engine_failed", extra: { retry: false } });
  });

  it("a spawn failure of a binary that was fine before checks the install once; a binary that never started fails at once", async () => {
    const { ts, tab } = await open();
    let broken = false;
    let repairs = false;
    let binCalls = 0;
    const flaky: AbSpawn = (file, args, options) => (broken ? spawn("this-binary-does-not-exist-sonbal", [], options) : spawnFake(file, args, options));
    const checked = async (): Promise<{ bin: string; version: string; pinned: boolean }> => {
      binCalls++;
      // The second look at the install (after a spawn failure) puts a damaged binary back.
      if (repairs && binCalls % 2 === 0) broken = false;
      return bin();
    };
    // Never started: engine_failed without a second look.
    broken = true;
    const first = runner(ts, { bin: checked, spawn: flaky });
    await expect(run(first, ["get", "title"], tab)).rejects.toMatchObject({ cause: "engine_failed", extra: { retry: false } });
    expect(binCalls).toBe(1);

    // Fine before, now broken, and the check repairs it: the call goes through.
    broken = false; binCalls = 0; repairs = true;
    const ab = runner(ts, { bin: checked, spawn: flaky });
    await run(ab, ["get", "title"], tab);
    expect(binCalls).toBe(1);
    broken = true; binCalls = 0;
    expect((await run(ab, ["get", "url"], tab)).ok).toBe(true);
    expect(binCalls).toBe(2);   // the call's own, and the one look after the spawn failure (it repaired the install)

    // Fine before, still broken after the check: engine_failed.
    repairs = false; broken = true; binCalls = 0;
    await expect(run(ab, ["get", "text"], tab)).rejects.toMatchObject({ cause: "engine_failed" });
    expect(binCalls).toBe(2);
  });

  it("engine status lists agent-browser alive, with its last answer", async () => {
    const { ts, tab } = await open();
    const ab = agentBrowserOf(ts, core, { bin, spawn: spawnFake });
    expect(agentBrowserOf(ts, core, { bin, spawn: spawnFake })).toBe(ab);
    expect(ts.engines.get("agent-browser")).toBe(ab);
    expect(ts.engineStatus()).toEqual([{ name: "agent-browser", alive: false }]);
    await run(ab, ["get", "title"], tab);
    const [s] = ts.engineStatus();
    expect(s).toMatchObject({ name: "agent-browser", alive: true, last_answer: expect.any(Number) });
    expect(s!.last_answer).toBe(ab.lastAnswer);
    expect(control.engineStatus(ts.session)).toEqual(ts.engineStatus());
  });

  it("an upload the gate refused comes back as blocked_by_policy with the browser tool's next steps", async () => {
    const { ts, tab } = await open();
    const secret = join(core.paths.home, "vault", "a-key-file.txt");
    mkdirSync(join(core.paths.home, "vault"), { recursive: true });
    writeFileSync(secret, "k");
    const reason = ts.session.uploadFailure(secret)!;
    expect(reason).toBeInstanceOf(SonbalError);
    // As agent-browser 0.44.0 words it through the gate (Task 17's smoke, once the gate's data is a string).
    setScript({ upload: [FAIL(`CDP error (DOM.setFileInputFiles): ${secret}: ${reason.message.slice(secret.length + 2)}`)], click: [FAIL("Element not found: #nope")] });
    const ab = runner(ts);
    const e = await run(ab, ["upload", "#file", secret], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    expect(e).toMatchObject({ cause: "blocked_by_policy" });
    expect(e!.extra.next_steps!.length).toBeGreaterThan(0);
    expect(e!.extra.next_steps).toEqual(reason.extra.next_steps);
    // An ordinary failure of another command stays a result.
    expect((await run(ab, ["click", "#nope"], tab)).ok).toBe(false);
  });

  it("close is `<bin> --session <id> close`, bounded, and removes only that session's files from the socket folder", async () => {
    const { ts, tab } = await open();
    const ab = runner(ts);
    await run(ab, ["get", "title"], tab);
    mkdirSync(stateDir(), { recursive: true });
    const id = ts.session.id;
    for (const ext of ["config", "engine", "lock", "pid", "port", "stream", "target", "version"]) writeFileSync(join(stateDir(), `${id}.${ext}`), "x");
    writeFileSync(join(stateDir(), "other.target"), "x");
    await ab.close();
    expect(calls().at(-1)!.argv).toEqual(["--session", id, "close"]);
    expect(readdirSync(stateDir())).toEqual(["other.target"]);
    expect(ab.alive()).toBe(false);
    // It never sent a CDP command of its own: the fake does none, and `close` carries no --cdp.
    expect(calls().at(-1)!.argv).not.toContain("--cdp");
  });

  it("a close that never answers is killed within its bound", async () => {
    const { ts, tab } = await open();
    setScript({ close: [{ hang: true }] });
    const ab = runner(ts, { closeMs: 400 });
    await run(ab, ["get", "title"], tab);
    const t0 = Date.now();
    await ab.close();
    expect(Date.now() - t0).toBeLessThan(4000);
    const pid = calls().find((c) => c.verb === "close")!.pid;
    await until(() => !alive(pid));
    expect(alive(pid)).toBe(false);
  });

  it("close is sent when the session ends; a run after it is refused", async () => {
    const { ts, tab } = await open();
    const ab = agentBrowserOf(ts, core, { bin, spawn: spawnFake });
    await run(ab, ["get", "title"], tab);
    await ts.close();
    expect(verbs().filter((v) => v === "close")).toHaveLength(1);
    await expect(run(ab, ["get", "title"], tab)).rejects.toMatchObject({ cause: expect.stringMatching(/engine_failed|bad_request/) });
    expect(verbs().filter((v) => v === "close")).toHaveLength(1);
  });

  it("a released tab the daemon is pinned on closes the daemon: its pin lock goes and the next call starts fresh", async () => {
    const { ts, tab } = await open();
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    const ab = runner(ts);
    ts.engines.set("agent-browser", ab);
    await run(ab, ["get", "title"], tab);
    await ts.session.release(tab);
    await until(() => verbs().includes("close"));
    await run(ab, ["get", "title"], other);
    expect(verbs()).toEqual(["tab", "get", "close", "tab", "get"]);
  });

  it("a released tab the daemon is not on leaves the daemon running", async () => {
    const { ts, tab } = await open();
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    const ab = runner(ts);
    ts.engines.set("agent-browser", ab);
    await run(ab, ["get", "title"], tab);
    await ts.session.release(other);
    await run(ab, ["get", "url"], tab);
    expect(verbs()).toEqual(["tab", "get", "get"]);
  });

  it("closes the blank tab a starting daemon opens for itself, once it is on the session's tab, and only then", async () => {
    const { ts, tab } = await open();
    let made: Promise<number> | undefined;
    // Stands in for the daemon's own Target.createTarget while it connects (the fake binary cannot open a tab).
    const spawnOpening: AbSpawn = (file, args, options) => {
      if (made === undefined && args.includes("tab")) made = ts.session.openTab("about:blank").then((t) => t.tabId);
      return spawnFake(file, args, options);
    };
    setScript({ tab: [{ ...OK(), delayMs: 200 }, OK()] });
    const ab = runner(ts, { spawn: spawnOpening });
    await run(ab, ["get", "title"], tab);
    const blank = await made!;
    expect(backend.calls.filter((c) => c.startsWith("closeTab("))).toEqual([`closeTab(${blank})`]);
    // A running daemon that moves to another tab of the session closes nothing.
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    await run(ab, ["get", "title"], other);
    expect(backend.calls.filter((c) => c.startsWith("closeTab("))).toEqual([`closeTab(${blank})`]);
    expect(tab).not.toBe(blank);
  });

  it("a starting daemon's first tab selection announces the tab's child sessions to it again; a running daemon's does not", async () => {
    const { ts, tab } = await open();
    const announce = vi.spyOn(ts.session, "announceChildren");
    setScript({ tab: [OK(), OK()] });
    const ab = runner(ts);
    await run(ab, ["get", "title"], tab);
    // agent-browser turns auto-attach on before it listens: the frames of a page loaded before are told to it again.
    expect(announce.mock.calls).toEqual([[tab, new Set(["agent-browser"])]]);
    const other = (await ts.session.openTab("https://work.example/two")).tabId;
    await run(ab, ["get", "title"], other);
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it("a plain `wait <ms>` is waited by Sonbal, not by the engine (a long engine command under many page events loses its answer)", async () => {
    const { ts, tab } = await open();
    const ab = runner(ts);
    const t0 = Date.now();
    const r = await run(ab, ["wait", "300"], tab);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    expect(r).toMatchObject({ ok: true, data: { ms: 300, waited: "timeout" } });
    expect(verbs()).not.toContain("wait");
    // A wait with a condition still goes to the engine.
    await run(ab, ["wait", "--text", "done"], tab);
    expect(verbs()).toContain("wait");
  });

  it("a plain wait longer than the call's time left is refused at once; an abort or a reset ends it with its reason", async () => {
    const { ts, tab } = await open();
    const ab = runner(ts);
    const t0 = Date.now();
    const r = await run(ab, ["wait", "60000"], tab, { timeoutMs: 1000 });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/60000 ms.*time left/);
    const stop = new AbortController();
    const p = run(ab, ["wait", "5000"], tab, { signal: stop.signal }).then(() => undefined, (x: unknown) => x as SonbalError);
    setTimeout(() => stop.abort(), 50);
    expect(await p).toMatchObject({ cause: "engine_failed", extra: { retry: true } });
    const q = run(ab, ["wait", "5000"], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    await until(() => ab.alive());
    await ab.reset("reset by browser_tabs reset");
    const e = await q;
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e!.message).toContain("reset by browser_tabs reset");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("a tab selection whose answer agent-browser lost says why and what to do, and may be tried again", async () => {
    const { ts, tab } = await open();
    setScript({ tab: [FAIL("Invalid response: EOF while parsing a value at line 1 column 0 (the command reached the daemon but no response came back)")] });
    const e = await run(runner(ts), ["get", "title"], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    expect(e).toMatchObject({ cause: "engine_failed", extra: { retry: true } });
    expect((e!.extra.next_steps as string[]).join(" ")).toMatch(/Read the page's state/);
  });

  it("a plain wait on a tab the session does not hold is refused like any command", async () => {
    const { ts } = await open();
    const ab = runner(ts);
    await expect(run(ab, ["wait", "10"], 987654)).rejects.toMatchObject({ cause: "tab_not_owned" });
  });

  it("reset closes the daemon, fails a running call with the reason, and forgets the selected tab", async () => {
    const { ts, tab } = await open();
    setScript({ wait: [{ hang: true }] });
    const ab = runner(ts);
    await run(ab, ["get", "title"], tab);
    const p = run(ab, ["wait", "--load", "networkidle"], tab).then(() => undefined, (x: unknown) => x as SonbalError);
    await until(() => calls().some((c) => c.verb === "wait"));
    await ab.reset("reset by browser_tabs reset");
    const e = await p;
    expect(e).toMatchObject({ cause: "engine_failed" });
    expect(e!.message).toContain("reset by browser_tabs reset");
    expect(verbs()).toContain("close");
    setScript({});
    await run(ab, ["get", "title"], tab);
    expect(verbs().filter((v) => v === "tab")).toHaveLength(2);
  });
});

describe("the engine at the session's and the daemon's end", () => {
  it("an engine whose close never settles does not hold the tool session's close", async () => {
    const control = await sessions.open({ client: "local|claude-code", name: "bound" });
    const ts = new ToolSession(control, new SessionQueue(control, { queue: new CallQueue(), unreceived: () => [] }), { core, engineCloseMs: 300 });
    const hung = { name: "stuck", alive: () => true, reset: async () => {}, close: () => new Promise<void>(() => {}) };
    let closed = 0;
    const fine = { name: "fine", alive: () => true, reset: async () => {}, close: async () => { closed++; } };
    ts.engines.set("stuck", hung);
    ts.engines.set("fine", fine);
    const t0 = Date.now();
    await ts.close();
    expect(closed).toBe(1);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("an engine whose close times out is killed when it can be, and the log says so", async () => {
    const control = await sessions.open({ client: "local|claude-code", name: "bound-kill" });
    const ts = new ToolSession(control, new SessionQueue(control, { queue: new CallQueue(), unreceived: () => [] }), { core, engineCloseMs: 200 });
    let killed = 0;
    const hung = { name: "stuck", alive: () => true, reset: async () => {}, close: () => new Promise<void>(() => {}), kill: () => { killed++; } };
    ts.engines.set("stuck", hung);
    await ts.close();
    expect(killed).toBe(1);
  });

  it("an engine added after the tool session closed is refused and closed", async () => {
    const ts = await tools.open(KEY_A);
    await ts.close();
    let closed = 0;
    const late = { name: "late", alive: () => true, reset: async () => {}, close: async () => { closed++; } };
    expect(() => ts.engines.set("late", late)).toThrow(expect.objectContaining({ cause: "bad_request" }) as Error);
    await until(() => closed === 1);
    expect(closed).toBe(1);
    expect(ts.engines.size).toBe(0);
  });

  it("at daemon start a stored session id gets one close, with the same env; nothing runs when the binary is not installed", async () => {
    const ids = ["0123456789ab", "ba9876543210"];
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(join(stateDir(), `${ids[0]}.target`), "x");
    await closeOrphanSessions(core, ids, { installed: () => undefined, spawn: spawnFake });
    expect(spawnCount).toBe(0);
    await closeOrphanSessions(core, ids, { installed: () => "agent-browser-under-test", spawn: spawnFake });
    expect(calls().map((c) => c.argv).sort()).toEqual(ids.map((id) => ["--session", id, "close"]).sort());
    expect(Object.keys(captured[0]!.options.env!)).toContain("AGENT_BROWSER_SOCKET_DIR");
    // The ended sessions' files go too.
    expect(existsSync(join(stateDir(), `${ids[0]}.target`))).toBe(false);
  });

  it("a failing orphan close is best effort: the others still run", async () => {
    setScript({ close: [{ hang: true }, OK()] });
    const warn = vi.spyOn(core.log, "warn");
    await closeOrphanSessions(core, ["0123456789ab", "ba9876543210"], { installed: () => "x", spawn: spawnFake, closeMs: 300 });
    expect(verbs().filter((v) => v === "close")).toHaveLength(2);
    expect(warn).toHaveBeenCalled();
  });

  it("installedAgentBrowser answers the pinned binary only when it is installed and its hash holds, and installs nothing", async () => {
    const version = "0.44.0";
    const key = enginePlatform();
    const text = "FAKE-BINARY";
    const rel = "package/bin/agent-browser-test";
    const manifest = {
      version, license: "Apache-2.0", licenseFile: { tarball: "x", integrity: "x", path: "package/LICENSE" },
      platforms: { [key]: { package: "p", tarball: "x", integrity: "x", bin: rel, binSha256: "" } },
    } as unknown as AgentBrowserManifest;
    const dir = join(core.paths.home, "engines", "agent-browser", version);
    const file = join(dir, ...rel.split("/"));
    expect(installedAgentBrowser(core, { manifest })).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    mkdirSync(join(dir, "package", "bin"), { recursive: true });
    writeFileSync(file, text);
    const sha = sha256File(file);
    (manifest.platforms[key] as { binSha256: string; integrity: string }).binSha256 = sha;
    (manifest.platforms[key] as { binSha256: string; integrity: string }).integrity = "sha512-abc";
    expect(installedAgentBrowser(core, { manifest })).toBeUndefined();   // no .ok marker yet
    writeFileSync(join(dir, ".ok"), `sha512-abc\n${sha}`);
    expect(installedAgentBrowser(core, { manifest })).toBe(file);
    writeFileSync(file, "SWAPPED-BINARY");
    expect(installedAgentBrowser(core, { manifest })).toBeUndefined();
  });
});

describe("the engine through the gate", () => {
  async function engineClient(ts: ToolSession, tab: number): Promise<{ c: CdpClient; sid: string }> {
    const alias = ts.alias("agent-browser");
    const c = await CdpClient.connect(alias.ws);
    clients.push(c);
    const { sessionId } = (await c.send("Target.attachToTarget", { targetId: targetOf(ts, tab), flatten: true })) as { sessionId: string };
    return { c, sid: sessionId };
  }
  const sentFiles = (tab: number): unknown[] => backend.sent.filter((x) => x.tabId === tab && x.method === "DOM.setFileInputFiles").map((x) => x.params);

  it("an engine's DOM.setFileInputFiles and Sonbal's own both pass the guards stage, and both are refused for a protected file", async () => {
    const { ts, tab } = await open();
    const { c, sid } = await engineClient(ts, tab);
    const okFile = join(core.paths.workspace, "report.txt");
    writeFileSync(okFile, "data");
    await c.send("DOM.setFileInputFiles", { files: [okFile], backendNodeId: 3 }, sid);
    await ts.session.command(tab, "DOM.setFileInputFiles", { files: [okFile], backendNodeId: 3 });
    expect(sentFiles(tab)).toHaveLength(2);

    mkdirSync(join(core.paths.home, "vault"), { recursive: true });
    const secret = join(core.paths.home, "vault", "key.txt");
    writeFileSync(secret, "k");
    await expect(c.send("DOM.setFileInputFiles", { files: [secret], backendNodeId: 3 }, sid)).rejects.toThrow(secret);
    await expect(ts.session.command(tab, "DOM.setFileInputFiles", { files: [secret], backendNodeId: 3 })).rejects.toMatchObject({ cause: "blocked_by_policy" });
    expect(sentFiles(tab)).toHaveLength(2);
  });

  it("an engine's failure inside a call carries the redacted stderr tail, and the call's steps stay within 50", async () => {
    const { ts, tab } = await open();
    const { c, sid } = await engineClient(ts, tab);
    setScript({ click: [{ stdout: "", stderr: "a\nb\n", code: 3 }] });
    const ab = runner(ts);
    const handle: CallHandle = {
      id: "call_0123456789ab", budget: { waitMs: 20_000, answerMs: 50_000 }, startedAt: Date.now(),
      signal: new AbortController().signal, answered: false, step() {}, extras() {}, child() { return handle; }, answerWith() { return false; },
    };
    const err = await ts.queue.run(handle, { label: "browser_run" }, async () => {
      for (let i = 0; i < 60; i++) await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 5 }, sid);
      return run(ab, ["click", "@e1"], tab);
    }).then(() => undefined, (e: unknown) => e as SonbalError);
    expect(err).toMatchObject({ cause: "engine_failed" });
    const detail = callDetail(err);
    expect(detail!.steps_started).toHaveLength(50);
    expect(detail!.steps_more).toBe(10);
    expect(err!.extra.stderr_tail).toEqual(["a", "b"]);
  });
});
