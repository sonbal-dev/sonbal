// The browser control tools (B2, design 5 7): every spec maker in BROWSER_TOOLS is
// registered through browserSpec, so the rules that hold for all of them are checked in one place (P23).
import type { Core } from "../../../core/index.js";
import type { Toolset, ToolSpec } from "../../toolset.js";
import type { ControlTool } from "../../../node-link.js";
import { hubBrowserCall } from "../../../server/browser-forward.js";
import { browserToolSpec } from "./browser.js";
import { browserAvailable } from "./common.js";
import { dialogSpec } from "./dialog.js";
import { inputSpec } from "./input.js";
import { loginSpec } from "./login.js";
import { readSpec } from "./read.js";
import { runSpec } from "./run.js";
import { shotSpec } from "./shot.js";
import { tabsSpec } from "./tabs.js";

/** The browser tools' spec makers, in registration order. */
const BROWSER_TOOLS: ReadonlyArray<(core: Core) => ToolSpec> = [shotSpec, tabsSpec, dialogSpec, browserToolSpec, readSpec, runSpec, loginSpec, inputSpec];

/**
 * A browser tool's spec as it is registered: `readOnly` must be stated (the tool list's hint and C1's same-call rule
 * depend on it), and the tool is listed only while this computer can drive a browser (P23). `tools.exposure: all` and
 * use() ignore the rule.
 */
export function browserSpec(spec: ToolSpec, core?: Core): ToolSpec {
  if (typeof (spec as { readOnly?: unknown }).readOnly !== "boolean") throw new Error(`Browser tool ${spec.name} must state readOnly.`);
  // A hub lists them for a session that has a browser to reach (an attached PC with one, or the hub's own); a PC's daemon, while it can drive one.
  // On a hub the call goes to the backend its session is bound to (B5); `core` is read at call time, as the hub sets it after registration.
  const handler: ToolSpec["handler"] = core === undefined ? spec.handler : (a, t) => (core.hubBrowsers !== undefined ? hubBrowserCall(core, t, spec.name as ControlTool, a, spec.handler) : spec.handler(a, t));
  return { ...spec, handler, listed: (core, session) => (core.hubBrowsers !== undefined ? core.hubBrowsers.listed(session.info) : browserAvailable(core)) };
}

export function registerBrowserTools(toolset: Toolset, core: Core): void {
  for (const make of BROWSER_TOOLS) toolset.register(browserSpec(make(core), core));
}
