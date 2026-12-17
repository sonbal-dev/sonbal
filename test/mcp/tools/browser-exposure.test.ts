// Browser tool exposure (B2 Task 7, P21-P23): the tools are listed only while this computer can drive a browser (a gate
// runs, and an extension is paired or Chrome or Edge is installed); tools.exposure all lists them anyway; use() and a
// direct call run them either way. A change of the pairings emits tools/list_changed. On a hub (no gate), and for the
// sessions a hub serves on a PC, they answer no_browser with the hub's reason.
import { afterEach, describe, expect, it } from "vitest";
import type { Toolset } from "../../../src/mcp/toolset.js";
import { inputSpec } from "../../../src/mcp/tools/browser/input.js";
import { useTool } from "../../../src/mcp/tools/use.js";
import { browserAvailable, BROWSER_COMMON_INPUT, NO_BROWSER_HERE, runBrowserCall } from "../../../src/mcp/tools/browser/common.js";
import { browserSpec } from "../../../src/mcp/tools/browser/index.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { connect, text, type Connected } from "../../helpers/mcp.js";
import type { Core } from "../../../src/core/index.js";
import { waitFor } from "../../helpers/wait.js";

const MISSING = "web:\n  browser:\n    path: /no/such/browser-binary\n";
/** A file that exists, standing for an installed browser (findBrowser only checks the path). */
const present = (): string => `web:\n  browser:\n    path: ${JSON.stringify(process.execPath)}\n`;
const CHROME = { name: "chrome" as const, version: "157.0" };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

/** Registers `browser_shot` through browserSpec, as every browser tool is. */
function registerShot(toolset: Toolset, core: Core): void {
  toolset.register(useTool(toolset));
  toolset.register(browserSpec({
    name: "browser_shot", description: "test browser tool", readOnly: true, input: { ...BROWSER_COMMON_INPUT },
    handler: (a, t) => runBrowserCall(core, t, a, { label: "browser_shot", line: false, needsTab: false }, async () => ({ data: { shot: true } })),
  }));
}

/** A local daemon's browser tools: the gate and tool sessions over a control with no backend. */
function withGate(toolset: Toolset, core: Core): void {
  const sessions = new ControlSessions(core, () => undefined);
  const gate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, gate, sessions);
  core.control = control;
  core.browserTools = new ToolSessions(control, { queue: core.queue, unreceived: () => [], core });
  cleanups.push(async () => { await sessions.close(); await gate.close(); });
  registerShot(toolset, core);
}

const names = async (s: Connected): Promise<string[]> => (await s.client.listTools()).tools.map((t) => t.name);
const parse = (r: Parameters<typeof text>[0]): Record<string, unknown> => JSON.parse(text(r)) as Record<string, unknown>;

describe("browser tool exposure", () => {
  it("the disk lookup is kept per config, so a caller that passes a fresh object each time (pcCapabilities) does not scan again", () => {
    const config = { get: () => ({ web: { browser: { path: "" } } }) };
    let found = 0;
    const find = () => { found++; return undefined; };
    for (let i = 0; i < 3; i++) {
      browserAvailable({ control: {} as never, config: config as never, clock: { now: () => 1_000 } as never, extension: { paired: () => false } }, find);
    }
    expect(found).toBe(1);
  });

  it("hidden without a browser, listed with one; tools.exposure all lists them anyway; browserSpec sets the rule", async () => {
    const none = await connect({ core: { config: MISSING }, register: withGate });
    expect(browserAvailable(none.core)).toBe(false);
    expect(await names(none)).not.toContain("browser_shot");

    const found = await connect({ core: { config: present() }, register: withGate });
    expect(browserAvailable(found.core)).toBe(true);
    expect(await names(found)).toContain("browser_shot");

    const all = await connect({ core: { config: `${MISSING}tools:\n  exposure: all\n` }, register: withGate });
    expect(browserAvailable(all.core)).toBe(false);
    expect(await names(all)).toContain("browser_shot");

    // P23: the rule is set by browserSpec, and a spec without readOnly never registers.
    const spec = browserSpec({ name: "browser_x", description: "x", readOnly: false, input: {}, handler: async () => ({ ok: true }) });
    expect(spec.listed).toBeTypeOf("function");   // (core, session): a hub asks its HubBrowsers, a PC browserAvailable
    expect(() => browserSpec({ name: "browser_y", description: "y", input: {}, handler: async () => ({ ok: true }) } as never)).toThrow(/must state readOnly/);
  });

  it("browser_input is in the tool list itself: listed with a browser, hidden without one, listed under exposure all", async () => {
    // The tool's own spec, registered as every browser tool is (browserSpec), over the same gate and tool sessions.
    const withInput = (toolset: Toolset, core: Core): void => { withGate(toolset, core); toolset.register(browserSpec(inputSpec(core))); };
    const none = await connect({ core: { config: MISSING }, register: withInput });
    expect(await names(none)).not.toContain("browser_input");
    const found = await connect({ core: { config: present() }, register: withInput });
    expect(await names(found)).toContain("browser_input");
    const all = await connect({ core: { config: `${MISSING}tools:
  exposure: all
` }, register: withInput });
    expect(await names(all)).toContain("browser_input");
  });

  it("a paired extension makes them available even without an installed browser", async () => {
    const s = await connect({ core: { config: MISSING }, register: withGate });
    expect(await names(s)).not.toContain("browser_shot");
    s.core.extension.pairings.add({ browser: CHROME });
    expect(browserAvailable(s.core)).toBe(true);
    expect(await names(s)).toContain("browser_shot");
  });

  it("use() runs a hidden one and gets B1's no_browser reasons", async () => {
    const s = await connect({ core: { config: MISSING }, register: withGate });
    expect(await names(s)).not.toContain("browser_shot");
    const r = parse(await s.call("use", { tool: "browser_shot", args: {} }));
    expect(r).toMatchObject({ ok: false, cause: "no_browser", error: expect.stringContaining("the browser extension is not connected") });
    expect((r.next_steps as string[]).length).toBeGreaterThan(0);
    // A direct call is the same as use().
    expect(parse(await s.call("browser_shot", {}))).toMatchObject({ ok: false, cause: "no_browser" });
  });

  it("a pairing added emits list_changed, and one removed does too", async () => {
    const s = await connect({ core: { config: MISSING }, register: withGate });
    await s.client.listTools();
    const changes = (): number => s.notifications.filter((n) => n === "notifications/tools/list_changed").length;
    const { pairing } = s.core.extension.pairings.add({ browser: CHROME });
    await waitFor(() => changes() === 1);
    expect(await names(s)).toContain("browser_shot");
    s.core.extension.pairings.remove(pairing.id);
    await waitFor(() => changes() === 2);
    expect(await names(s)).not.toContain("browser_shot");
  });
});

describe("browser tools on a hub and for the sessions it serves", () => {
  const HUB_STEPS = [expect.stringContaining("client on a PC with your browser"), expect.stringContaining("browser_open")];

  it("on a hub, use('browser_shot') answers no_browser with the hub reason and both next steps; the tools are not listed", async () => {
    // No gate: a pairing and a browser on the machine do not matter.
    const s = await connect({ core: { config: present() }, register: registerShot });
    s.core.extension.pairings.add({ browser: CHROME });
    expect(browserAvailable(s.core)).toBe(false);
    expect(await names(s)).not.toContain("browser_shot");
    const r = parse(await s.call("use", { tool: "browser_shot", args: {} }));
    expect(r).toMatchObject({ ok: false, cause: "no_browser", error: NO_BROWSER_HERE });
    expect(r.next_steps).toEqual(HUB_STEPS);
    expect(parse(await s.call("browser_shot", {}))).toMatchObject({ ok: false, cause: "no_browser", error: NO_BROWSER_HERE });
  });
});
