// help("hub") states values the code decides; this keeps the text in step with them.
import { describe, expect, it } from "vitest";
import { standaloneNotice } from "../../src/attach/fallback.js";
import { LOCAL_PATHS } from "../../src/attach/mirror.js";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";

describe('help("hub")', () => {
  const text = HELP_TOPICS.hub!;

  it("is named in the instructions' topic hint (help() lists every topic)", () => {
    expect(INSTRUCTIONS).toContain("help() lists the topics (procedure, connector-format, approvals, hub, mcp, ...).");
  });

  it("quotes the standalone notice and names every machine-local config section", () => {
    expect(text).toContain(standaloneNotice("<cause>"));
    for (const p of LOCAL_PATHS) expect(text).toContain(p.join("."));
  });

  it("names the fallback setting and the user's commands", () => {
    for (const s of ["hub.fallback: local", "hub.fallback: fail", "hub status", "detach", "server nodes", "/nodes"]) expect(text).toContain(s);
  });
});

describe('help("calls")', () => {
  const text = HELP_TOPICS.calls!;

  it("names browser session lines as a source of not_executed, and no longer says today's lines never give it", () => {
    expect(text).toContain("lines that start a call");
    expect(text).toContain("browser session lines start calls");
    expect(text).toContain('"browser session <name> was busy for <n> s; nothing was done."');
    expect(text).not.toContain("Today's lines do not produce it");
    expect(text).not.toContain("come with a later release");
  });

  it("tells that a call can answer now and keep working, also inside sequence and batch", () => {
    expect(text).toContain("needs_decision");
    expect(text).toMatch(/inside sequence or batch[^.]*step/i);
    expect(text).toContain('call_result {"call_id": "<id>", "offset": <n>}');
  });
});
