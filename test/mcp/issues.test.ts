import { describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import type { AuditRecord } from "../../src/core/audit.js";
import { issueReport, issueText, SLOW_MS } from "../../src/core/issues.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { connect, text } from "../helpers/mcp.js";
import { VERSION } from "../../src/version.js";

function fakeCoreTools(toolset: Toolset, core: Core): void {
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
}

const S = { client: "c1", id: "s1", route: "local" as const };
const rec = (over: Partial<AuditRecord>): AuditRecord => ({ ts: "2026-12-15T01:00:00.000Z", id: "a1", session: S, effect: "read", ...over });

describe("issueReport", () => {
  it("groups failures by tool, connector and cause, newest example first, and counts slow, late and repeated calls", () => {
    const r = issueReport([
      rec({ id: "a1", ts: "2026-12-15T01:00:00.000Z", tool: "get", connector: "kosis", result: { ok: false, cause: "upstream_error", error: "old \u001b[2merror\u001b[22m" } }),
      rec({ id: "a2", ts: "2026-12-15T02:00:00.000Z", tool: "get", connector: "kosis", result: { ok: false, cause: "upstream_error", error: "newer error" }, session: { ...S, client: "c2" } }),
      rec({ id: "a3", tool: "browser_run", result: { ok: true, elapsed_ms: SLOW_MS + 5 }, late: true }),
      rec({ id: "a4", tool: "send", result: { ok: true }, same_as: "a0" }),
      rec({ id: "a5", tool: "feedback", effect: "admin", note: "describe hid the path", feedback: { kind: "confusing", about_tool: "describe" }, result: { ok: true } }),
    ], "2026-12-08T00:00:00.000Z", "2026-12-15T03:00:00.000Z");
    expect(r.calls).toBe(4); expect(r.failed).toBe(2); expect(r.late).toBe(1); expect(r.repeated).toBe(1);
    expect(r.failures).toEqual([expect.objectContaining({ tool: "get", connector: "kosis", cause: "upstream_error", count: 2, example_id: "a2", example_error: "newer error", clients: ["c2", "c1"] })]);
    expect(r.slow).toEqual([expect.objectContaining({ tool: "browser_run", count: 1, example_id: "a3" })]);
    expect(r.feedback).toEqual([expect.objectContaining({ kind: "confusing", text: "describe hid the path", about_tool: "describe", id: "a5" })]);
    const t = issueText(r);
    expect(t).toContain("2  get kosis [upstream_error]"); expect(t).toContain("[confusing] describe describe hid the path");
  });

  it("cuts long errors and strips terminal colour codes", () => {
    const r = issueReport([rec({ tool: "x", result: { ok: false, error: `\u001b[2m${"y".repeat(1000)}\u001b[22m` } })], "a", "b");
    expect(r.failures[0]!.example_error!.length).toBeLessThanOrEqual(301); expect(r.failures[0]!.example_error).not.toContain("\u001b");
  });
});

describe("feedback tool and the issues report", () => {
  it("feedback is recorded once, shows in audit_query report: issues, and other calls carry elapsed_ms", async () => {
    const s = await connect({ register: fakeCoreTools });
    const fb = JSON.parse(text(await s.call("feedback", { text: "kosis_data needed objL1 I did not know", kind: "missing", tool: "kosis_data", connector: "kosis" })));
    expect(fb.ok).toBe(true); expect(fb.audit_id).toBe(fb.data.recorded);
    const bad = JSON.parse(text(await s.call("feedback", { text: " " })));
    expect(bad.cause).toBe("bad_request");
    const rows = await s.core.audit.query({ limit: 100 });
    expect(rows.filter((r) => r.tool === "feedback" && r.feedback !== undefined)).toHaveLength(1);
    const plain = rows.find((r) => r.tool === "feedback" && r.feedback === undefined);
    expect(typeof plain?.result?.elapsed_ms).toBe("number");
    const rep = JSON.parse(text(await s.call("audit_query", { report: "issues" })));
    expect(rep.data.feedback).toEqual([expect.objectContaining({ kind: "missing", about_tool: "kosis_data", text: "kosis_data needed objL1 I did not know" })]);
    expect(rep.data.failures).toEqual([expect.objectContaining({ tool: "feedback", cause: "bad_request", count: 1 })]);
  });

  it("feedback is listed as read-only", async () => {
    const { client } = await connect({ register: fakeCoreTools });
    const t = (await client.listTools()).tools.find((x) => x.name === "feedback")!;
    expect(t.annotations?.readOnlyHint).toBe(true);
  });
});
