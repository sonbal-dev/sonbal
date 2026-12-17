// web_rule_add / web_rule_remove: live effect, audit, refusals.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));

async function tc(route: "local" | "remote" = "local"): Promise<Connected> {
  let me: Connected | undefined;
  const c = await connect({
    core: { builtinDir: REPO_CONNECTORS },
    route,
    register: (ts, core) => registerCoreTools(ts, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session] }),
  });
  me = c;
  return c;
}

const RULE = "id: naver_finance\nmatch:\n  hosts: [finance.naver.com]\nrender: never\n";
const render = (c: Connected) => c.core.webRules.match(new URL("https://finance.naver.com/x"))?.rule.render;

describe("web_rule_add and web_rule_remove", () => {
  it("an add takes effect without a restart, is audited, and a remove restores the built-in", async () => {
    const c = await tc();
    expect(render(c)).toBe("always");
    const r = parse(await c.call("web_rule_add", { id: "naver_finance", definition: RULE }));
    expect(r).toMatchObject({ ok: true, data: { id: "naver_finance", replaced_builtin: true } });
    expect(render(c)).toBe("never");
    expect(existsSync(join(c.core.paths.web, "naver_finance.yaml"))).toBe(true);
    const rm = parse(await c.call("web_rule_remove", { id: "naver_finance" }));
    expect(rm).toMatchObject({ ok: true, data: { removed: true, builtin_active: true } });
    expect(render(c)).toBe("always");
    const audit = await c.core.audit.query({});
    expect(audit.filter((a) => a.tool === "web_rule_add" || a.tool === "web_rule_remove").map((a) => a.tool).sort()).toEqual(["web_rule_add", "web_rule_remove"]);
  });

  it("accepts an object definition", async () => {
    const c = await tc();
    const r = parse(await c.call("web_rule_add", { id: "mine", definition: { id: "mine", match: { hosts: ["example.com"] }, render: "always" } }));
    expect(r.ok).toBe(true);
    expect(c.core.webRules.match(new URL("https://example.com/"))?.rule.id).toBe("mine");
  });

  it("refuses an invalid rule with the zod path, and writes nothing", async () => {
    const c = await tc();
    const r = parse(await c.call("web_rule_add", { id: "bad", definition: "id: bad\nmatch:\n  hosts: [example.com]\n  paths: [\"(\"]\n" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toContain("match.paths.0");
    expect(existsSync(join(c.core.paths.web, "bad.yaml"))).toBe(false);
    expect(parse(await c.call("web_rule_add", { id: "bad", definition: "id: other\nmatch: { hosts: [example.com] }\n" })).error).toContain("must equal");
  });

  it("remove says why when there is nothing to remove", async () => {
    const c = await tc();
    expect(parse(await c.call("web_rule_remove", { id: "naver_blog" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await c.call("web_rule_remove", { id: "nope" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("is not read-only and offers no file path (so a remote session reads nothing from a PC)", async () => {
    const c = await tc("remote");
    const tool = (await c.client.listTools()).tools.find((t) => t.name === "web_rule_add")!;
    expect(tool.annotations?.readOnlyHint).toBeFalsy();
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(["id", "definition"]);
    expect(parse(await c.call("web_rule_add", { id: "mine", definition: "id: mine\nmatch: { hosts: [example.com] }\n" })).ok).toBe(true);
  });
});
