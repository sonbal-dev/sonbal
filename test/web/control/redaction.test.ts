// Redaction on every browser path (B2 Task 24, design 9): one vault value is placed where a page can show it (an input
// and the text of the fixture page), in an eval result, in an engine's error and stderr, and in a browser_run throw. It
// is masked in every tool answer, in the event log, in the audit (record and blobs) and in the gate trace: the raw value
// occurs 0 times (and not even the front of it, where a text was cut to size). A screenshot's bytes are not redacted:
// the audit keeps their size and SHA-256 only. The engine is test/fixtures/fake-agent-browser.mjs; browser_run runs the
// real child with the stand-in playwright; the browser is a FakeBackend.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Session } from "../../../src/mcp/session.js";
import type { ToolCtx } from "../../../src/mcp/toolset.js";
import { agentBrowserOf, type AbSpawn } from "../../../src/web/control/engines/agent-browser.js";
import type { Snapshot } from "../../../src/web/page-snapshot.js";
import { buildRunChild, writeFakePlaywright, runRig, type RunRig } from "../../helpers/browser-run.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

/** The vault's value: its first five characters are distinctive, so a text cut inside it is found too. */
const VALUE = "zq7Xk-vault-8f3a91bdQ";
const FRONT = VALUE.slice(0, 5);
const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));

let script = "";
let fakeDir = "";
beforeAll(() => {
  script = buildRunChild();
  fakeDir = writeFakePlaywright(join(tmpDir("redaction-fake-"), "playwright-core"));
});

let rig: RunRig;
let scratch: string;
let evalValue = "";
/** The bytes the fixture page's screenshot has: a PNG header, then the vault value as plain bytes. */
let shotBytes: Buffer;

function png(): Buffer {
  const b = Buffer.alloc(80);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(1280, 16);
  b.writeUInt32BE(900, 20);
  b.write(VALUE, 30, "ascii");
  return b;
}

const snap = (html: string): Snapshot => ({ url: "https://work.example/", html, shadowRoots: 0, title: "Work page", contentType: "text/html", text: html.replace(/<[^>]*>/g, " "), status: 200, images: 0 });
const PARAS = Array.from({ length: 8 }, (_, i) => `<p>Paragraph ${i}: the reading room keeps its records in order, and every reader signs the book at the door before sitting down.</p>`).join("");

beforeEach(async () => {
  rig = await runRig({ childScript: script, playwrightDir: fakeDir, core: { config: "browser:\n  trace: true\n" } });
  await rig.core.vault.set("echo", "default", "token", VALUE, { source: "cli", secret: true });
  expect(rig.core.redactor.has(VALUE)).toBe(true);
  scratch = tmpDir("redaction-");
  shotBytes = png();
  evalValue = "";
  rig.backend.answer("Runtime.evaluate", (_t, _s, params) => {
    const expression = String((params as { expression?: string }).expression ?? "");
    if (expression.includes("devicePixelRatio")) return { result: { type: "number", value: 1 } };
    return { result: { type: "string", value: evalValue } };
  });
  rig.backend.answer("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900, scale: 1 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900 },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 900 },
  }));
  rig.backend.answer("Page.captureScreenshot", () => ({ data: shotBytes.toString("base64") }));
  rig.backend.snapshotAnswer = () => ({
    main: snap(`<!DOCTYPE html><html><head><title>Work page</title></head><body><article><h1>Work page</h1>${PARAS}<p>The key on the card reads ${VALUE}.</p><input name="k" value="${VALUE}"></article></body></html>`),
    frames: [],
  });
});
afterEach(async () => { await rig.close(); });

const mcp = new Session({ id: "s1", client: "claude-code", route: "local", capabilities: {} });
const ctx = (): ToolCtx => ({ session: mcp, requestId: 1, resent: false });
const call = (name: string, args: Record<string, unknown>): Promise<CallToolResult> => rig.toolset.call(name, args, ctx());
const textOf = (r: CallToolResult): string => r.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
const times = (text: string, needle: string): number => text.split(needle).length - 1;
/** Every file under a folder, concatenated (a missing folder is empty). */
const filesText = (dir: string): string => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => { try { return readFileSync(join(dir, String(f)), "utf8"); } catch { return ""; } }).join("\n") : "");

const logFile = (): string => join(scratch, "calls.jsonl");
const setScript = (script2: Record<string, object[]>): void => {
  writeFileSync(join(scratch, "script.json"), JSON.stringify(script2));
  writeFileSync(join(scratch, "script.json.used"), "{}");
};
const spawnFake: AbSpawn = (_file, args, options) =>
  spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: logFile(), FAKE_AB_SCRIPT: join(scratch, "script.json") } });

/** The session with one tab and the fake engine registered. */
async function withEngine(): Promise<void> {
  const { ts } = await rig.withTab();
  agentBrowserOf(ts, rig.core, { bin: async () => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true }), spawn: spawnFake });
}

/** Everything the daemon keeps about the calls: the audit's records and blobs, the logs (daemon log, trace). */
function kept(): string {
  const { paths } = rig.core;
  return [filesText(paths.audit), filesText(paths.auditBlobs), filesText(paths.logs)].join("\n");
}

describe("redaction on every browser path", () => {
  it("the vault value is masked in every tool answer: eval, the page's text and input (browser_read), an engine error and stderr, a browser_run value and throw", async () => {
    await withEngine();
    const answers: string[] = [];

    evalValue = `card ${VALUE}`;
    const ev = await call("browser", { cmd: 'eval "document.title"' });
    answers.push(textOf(ev));
    expect(answers[0]).toContain("card ***");

    const read = await call("browser_read", {});
    answers.push(textOf(read));
    expect(answers[1]).toContain("The key on the card reads");

    // An engine's own error, and its stderr: the value sits where the line is cut to size (1000 characters).
    setScript({ get: [{ stdout: { success: false, data: null, error: `token ${VALUE} was refused` }, code: 1 }], click: [{ stdout: "", stderr: `${"x".repeat(990)}${VALUE}\nlast line ${VALUE}\n`, code: 1 }] });
    answers.push(textOf(await call("browser", { cmd: "get title" })));
    const failed = await call("browser", { cmd: "click @e1" });
    answers.push(textOf(failed));
    expect(answers[3]).toContain("stderr_tail");

    // browser_run: a value, and a throw, from the code.
    answers.push(textOf(await call("browser_run", { code: "return { v: args.v, n: [args.v] }", args: { v: VALUE } })));
    answers.push(textOf(await call("browser_run", { code: "throw new Error('refused ' + args.v)", args: { v: VALUE } })));
    expect(answers[5]).toContain("refused ***");
    // The child's stderr tail names a value too (cut at 1000 characters).
    answers.push(textOf(await call("browser_run", { code: `process.stderr.write("y".repeat(990) + args.v + "\\n"); throw new Error("exit")`, args: { v: VALUE } })));

    for (const [i, a] of answers.entries()) {
      expect(times(a, VALUE), `answer ${i}`).toBe(0);
      expect(times(a, FRONT), `the front of the value in answer ${i}`).toBe(0);
    }
  });

  it("the event log, the audit (records and blobs) and the logs hold the value 0 times, however long the text it sat in", async () => {
    await withEngine();
    const { ts, tab } = await (async () => { const t = await rig.tools.open({ client: "local|claude-code", name: "default" }); return { ts: t, tab: t.session.ownedTabs()[0]!.tabId }; })();
    ts.session.events.add("navigation", tab, { url: `https://work.example/?t=${VALUE}`, detail: { nested: [`a ${VALUE} b`] } });
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(FRONT);
    const events = textOf(await call("browser_tabs", { action: "events" }));
    expect(times(events, VALUE)).toBe(0);
    expect(events).toContain("***");

    // The audit keeps the start of an answer: a value across the cut must not leave its front (a sweep over where the cut falls).
    for (let pad = 230; pad <= 300; pad += 7) {
      evalValue = `${"y".repeat(pad)}${VALUE}`;
      await call("browser", { cmd: 'eval "document.title"' });
    }
    await call("browser_run", { code: "return 'r'.repeat(285) + args.v", args: { v: VALUE } });
    await call("browser_run", { code: "throw new Error('refused ' + args.v)", args: { v: VALUE } });
    await call("browser_read", {});
    setScript({ get: [{ stdout: { success: false, data: null, error: `token ${VALUE} was refused` }, code: 1 }] });
    await call("browser", { cmd: "get title" });

    const all = kept();
    expect(all.length).toBeGreaterThan(1000);
    expect(times(all, VALUE)).toBe(0);
    expect(times(all, FRONT)).toBe(0);
    expect(times(all, encodeURIComponent(VALUE))).toBe(0);
  });

  it("a screenshot is not redacted: its bytes reach the client as they are, and the audit keeps their size and SHA-256 only", async () => {
    await withEngine();
    const r = await call("browser_shot", {});
    const image = r.content.find((c) => c.type === "image") as { data: string } | undefined;
    expect(image).toBeDefined();
    expect(Buffer.from(image!.data, "base64").equals(shotBytes)).toBe(true);
    const audit = filesText(rig.core.paths.audit) + filesText(rig.core.paths.auditBlobs);
    expect(audit).toContain(createHash("sha256").update(shotBytes).digest("hex"));
    expect(audit).not.toContain(shotBytes.toString("base64").slice(0, 60));
    expect(times(audit, VALUE)).toBe(0);
  });

  it("the gate trace holds neither the vault value, nor a gate secret, nor an engine alias, nor the front of a value cut at 2 KB", async () => {
    const { ts } = await rig.withTab();
    // A client on the session's own secret sends the value in params, with a long text that cuts it at the trace's limit.
    const c = await CdpClient.connect(rig.gate.endpoint(ts.session.secret).ws);
    try {
      await c.send("Browser.getVersion", { note: VALUE });
      await c.send("Target.getTargets", { filter: [{ note: `${"z".repeat(2040)}${VALUE}` }] });
    } finally { c.close(); }
    // browser_run connects through an engine alias of its own: its address, read back reversed so the answer's masking leaves it.
    const back = await call("browser_run", { code: "return [...globalThis.__fake.connected].reverse().join('')" });
    const alias = [...String((JSON.parse(textOf(back)) as { data: string }).data)].reverse().join("").split("/cdp/")[1]!.split("/")[0]!;
    expect(alias.length).toBeGreaterThan(20);
    expect(alias).not.toBe(ts.session.secret);
    const dir = join(rig.core.paths.logs, "browser-trace");
    const text = filesText(dir);
    expect(text).toContain("Browser.getVersion");
    expect(times(text, VALUE)).toBe(0);
    expect(times(text, FRONT)).toBe(0);
    expect(times(text, ts.session.secret)).toBe(0);
    expect(times(text, alias)).toBe(0);
    expect(text).toContain("browser_run");
  });
});
