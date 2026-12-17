// help("browser") (B2 Task 23): the six tools, the pinned command summary kept in step with engines.json, and the
// `site` argument that answers a host's browser tips.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { OUTSIDE_SESSION_VERBS, refusedVerb } from "../../src/web/control/engines/ab-command.js";
import { AB_COMMANDS, AB_HELP_VERSION } from "../../src/web/control/engines/ab-commands.generated.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const links: AdminLinks = { secretUrl: () => "x", open: async () => true, adminUrl: () => "x", approvalUrl: () => "x" };
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));

async function tc(): Promise<Connected> {
  let me: Connected | undefined;
  me = await connect({
    core: { builtinDir: REPO_CONNECTORS },
    route: "local",
    register: (ts, core) => registerCoreTools(ts, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session] }),
  });
  return me;
}

describe('help("browser")', () => {
  const t = HELP_TOPICS.browser!;

  it("says a remote desktop may keep a pasted secret, and quiet mode is quieter, not invisible (final review I7, M6)", () => {
    expect(t).toContain("whose clipboard history may keep a pasted secret");
    expect(t).toContain("quieter, not invisible");
    expect(t).not.toContain("cannot tell a debugger is attached");
  });

  it("names all six tools, the status check after a time-out and the carried limits", () => {
    for (const name of ["browser(", "browser_run", "browser_read", "browser_shot", "browser_tabs", "browser_dialog"]) expect(t).toContain(name);
    expect(t).toContain("browser_tabs status");
    expect(t).toContain("not the network");
    expect(t).toContain("cert_pass: strict");
    expect(t).toContain('"unchecked"');
    expect(t).toContain("Apache-2.0");
    expect(t).toContain("scripts/agent-browser-help.mjs");
  });

  it("describes browser.trace: off by default, one redacted ndjson file per session", () => {
    const line = t.split("\n").find((l) => l.includes("browser.trace: true")) ?? "";
    expect(line).toContain("off by default");
    expect(line).toContain("logs/browser-trace/<session id>.ndjson");
    expect(line).toContain("redacted");
  });

  it("is listed with the other topics and shows the command summary", () => {
    expect(Object.keys(HELP_TOPICS)).toContain("browser");
    // The command list is its own topic, so help("browser") stays small; browser points to it.
    expect(t).toContain('help("browser-commands")');
    const t2 = HELP_TOPICS["browser-commands"]!;
    expect(AB_COMMANDS.length).toBeGreaterThan(20);
    for (const c of AB_COMMANDS.filter((x) => !refusedVerb(x.name)).slice(0, 5)) expect(t2).toContain(`- ${c.usage}: ${c.summary}`);
    expect(t2).toContain(`version ${AB_HELP_VERSION}`);
  });

  it("does not advertise a refused command, and names every refused group", () => {
    const t = HELP_TOPICS["browser-commands"]!;
    const listed = t.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(/[\s:]/)[0]);
    for (const c of AB_COMMANDS) {
      if (refusedVerb(c.name)) expect(listed, c.name).not.toContain(c.name);
      else expect(t, c.name).toContain(`- ${c.usage}: ${c.summary}`);
    }
    const refusedLine = t.split("\n").find((l) => l.startsWith("Some commands")) ?? "";
    for (const v of ["close", "connect", "install", "session", "batch", "state", "auth", ...OUTSIDE_SESSION_VERBS]) expect(refusedLine, v).toContain(v);
  });

  it("the generated command list holds no command the daemon refuses (the generator filters them)", () => {
    expect(AB_COMMANDS.filter((c) => refusedVerb(c.name)).map((c) => c.name)).toEqual([]);
  });

  it("says uploads take any path outside the home, a relative one the workspace's", () => {
    const line = t.split("\n").find((l) => l.startsWith("- Uploads:")) ?? "";
    expect(line).not.toContain("takes files from the workspace");
    expect(line).toContain("a relative path is the workspace's");
    expect(line).toMatch(/any path on the PC except/);
  });

  it("the generated summary is for the pinned agent-browser version (run scripts/agent-browser-help.mjs after a bump)", () => {
    const engines = JSON.parse(readFileSync(new URL("../../src/web/control/engines.json", import.meta.url), "utf8")) as { "agent-browser": { version: string } };
    expect(AB_HELP_VERSION).toBe(engines["agent-browser"].version);
  });
});

describe('help {topic: "browser", site}', () => {
  it("gives the recipes of a built-in rule and of a user rule", async () => {
    const c = await tc();
    const builtin = parse(await c.call("help", { topic: "browser", site: "docs.google.com" }));
    expect(builtin.ok).toBe(true);
    expect(JSON.stringify(builtin.data)).toContain("export?format=csv");
    c.core.webRules.add("tip_site", "id: tip_site\nmatch:\n  hosts: [work.example]\nbrowser:\n  recipes: Click the green button first.\n");
    const user = parse(await c.call("help", { topic: "browser", site: "Work.Example" }));
    expect(user.data).toEqual([{ id: "tip_site", source: "user", recipes: "Click the green button first." }]);
  });

  it("says so for a host without tips, and refuses site without the browser topic", async () => {
    const c = await tc();
    expect(parse(await c.call("help", { topic: "browser", site: "nothing.example" }))).toMatchObject({ ok: true, data: "no tips for nothing.example" });
    expect(parse(await c.call("help", { topic: "web", site: "nothing.example" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe('help("browser"): secrets and sign-in (B3 Task 12)', () => {
  const t = HELP_TOPICS.browser!;

  it("names the placeholder form, browser_login with wait, the origin check and the unmasked screenshot", () => {
    expect(t).toContain("{{secret:<site>.<field>}}");
    expect(t).toContain("browser_login");
    expect(t).toContain("wait: true");
    expect(t).toContain("browser.secrets.check_origin");
    expect(t).toMatch(/screenshots? (is|are) not (redacted|masked)/i);
  });

  it("states the limits: the one-key race of check_origin, TOTP codes not masked, site sign-ins on the PC", () => {
    expect(t).toContain("already sent");
    expect(t).toMatch(/TOTP codes? (is|are) not masked/);
    expect(t).toContain("stay on the PC whose browser types them");
    expect(t).toContain("hub");
  });

  it("the secrets topic names the site: entries and the sign-in tool", () => {
    const s = HELP_TOPICS.secrets!;
    expect(s).toContain("site:");
    expect(s).toContain("browser_login");
  });
});
