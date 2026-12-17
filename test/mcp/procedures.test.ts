import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { installSkills } from "../../src/cli/install.js";
import { procedures } from "../../src/mcp/procedures.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
const NAMES = ["account-automation", "data-collection", "equity-report", "korean-web-research"];
// Words in backticks that look like tool names but are answer fields, statuses or arguments.
const NOT_TOOLS = new Set([
  "retry_in_s", "next_offset", "rate_limited", "still_running", "needs_approval", "needs_user", "save_original", "latest_bar", "retrieved_at",
]);

describe("research procedures", () => {
  it("are the four of the design, each with a description and a body", () => {
    const list = procedures();
    expect(list.map((p) => p.name)).toEqual(NAMES);
    for (const p of list) {
      expect(p.skill).toBe(`sonbal-${p.name}`);
      expect(p.description.length).toBeGreaterThan(40);
      expect(p.body).toMatch(/^# /);
    }
  });

  it("name only tools that exist", async () => {
    const c = await connect({
      core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES },
      register: (ts, k) => { registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }); },
    });
    // Every registered tool, listed or not (browser tools are listed only for clients that can use them).
    const listed = [...(c.toolset as unknown as { specs: Map<string, unknown> }).specs.keys()];
    const tools = new Set([...listed, ...c.core.registry.exposedTools().map((e) => e.name)]);
    const prefixes = new Set(c.core.registry.list().map((x) => x.def.id));
    const unknown: string[] = [];
    for (const p of procedures()) {
      for (const m of p.body.matchAll(/`([a-z][a-z0-9_]*)(\(|[ `*])/g)) {
        const name = m[1]!;
        const call = m[2] === "(";
        const wildcard = m[2] === "*";
        if (wildcard) { if (!prefixes.has(name.replace(/_$/, ""))) unknown.push(`${p.name}: ${name}*`); continue; }
        if (!call && !name.includes("_")) continue;
        if (tools.has(name) || NOT_TOOLS.has(name)) continue;
        unknown.push(`${p.name}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it("are served by help: a list topic and one topic each, the list once in the topic index", async () => {
    const c = await connect({ core: { builtinDir: REPO_CONNECTORS }, register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
    const index = parse(await c.call("help", {}));
    const topics = index.data.map((t: { topic: string }) => t.topic);
    expect(topics).toContain("procedure");
    expect(topics.filter((t: string) => t.startsWith("procedure-"))).toEqual([]);
    const list = parse(await c.call("help", { topic: "procedure" }));
    for (const n of NAMES) expect(list.data).toContain(`procedure-${n}`);
    const one = parse(await c.call("help", { topic: "procedure-data-collection" }));
    expect(one.data).toContain("# Data collection");
    expect(one.data).not.toContain("description:");
  });
});

describe("install skills", () => {
  it("copies new skills, leaves identical ones, and keeps a changed one unless forced", () => {
    const dir = mkdtempSync(join(tmpdir(), "skills-"));
    const list = procedures();
    const first = installSkills(list, dir, false);
    expect(first.installed).toHaveLength(4);
    const again = installSkills(list, dir, false);
    expect(again).toMatchObject({ installed: [], kept: [] });
    expect(again.same).toHaveLength(4);
    const mine = join(dir, "sonbal-equity-report", "SKILL.md");
    writeFileSync(mine, "my own edit");
    expect(installSkills(list, dir, false).kept).toEqual(["sonbal-equity-report"]);
    expect(readFileSync(mine, "utf8")).toBe("my own edit");
    expect(installSkills(list, dir, true).installed).toEqual(["sonbal-equity-report"]);
    expect(readFileSync(mine, "utf8")).toContain("# Equity report");
  });
});
