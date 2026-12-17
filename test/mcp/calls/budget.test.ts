import { describe, expect, it } from "vitest";
import { budgetFor } from "../../../src/mcp/calls/budget.js";
import { DEFAULT_CONFIG, type Config } from "../../../src/core/config.js";

type Over = { calls?: { budget: Record<string, { wait_s: number; answer_s: number }> } };
// A config whose calls.budget is the defaults with the given keys laid over them (as parseConfig does).
const cfg = (over: Over = {}): Config => ({
  ...DEFAULT_CONFIG,
  calls: { budget: { ...DEFAULT_CONFIG.calls.budget, ...(over.calls?.budget ?? {}) } },
});

describe("budgetFor", () => {
  it("claude-code gets 90/170", () => expect(budgetFor({ client: "claude-code", route: "local" }, cfg())).toEqual({ waitMs: 90_000, answerMs: 170_000 }));
  it("matches by prefix, case-insensitive", () => expect(budgetFor({ client: "Codex-MCP-Client", route: "local" }, cfg()).answerMs).toBe(170_000));
  it("an attached session uses the name before ' via '", () => expect(budgetFor({ client: "claude-code via PC-1", route: "attached" }, cfg()).answerMs).toBe(170_000));
  it("unknown and remote clients get the default", () => {
    expect(budgetFor({ client: "claude-ai", route: "remote" }, cfg())).toEqual({ waitMs: 20_000, answerMs: 50_000 });
    expect(budgetFor({ client: "", route: "local" }, cfg()).answerMs).toBe(50_000);
  });
  it("a hub-remote session is named by the OAuth client's own label and always gets the default budget", () => {
    // The hub labels a remote session "<client_name> (<client_id>)": a client that calls itself claude-code is still remote.
    expect(budgetFor({ client: "claude-code (abc123)", route: "remote" }, cfg())).toEqual({ waitMs: 20_000, answerMs: 50_000 });
    expect(budgetFor({ client: "codex (abc123)", route: "remote" }, cfg()).answerMs).toBe(50_000);
    expect(budgetFor({ client: "claude-code (abc123)", route: "local" }, cfg()).answerMs).toBe(170_000);
  });
  it("config overrides one key and keeps the others", () => {
    const c = cfg({ calls: { budget: { default: { wait_s: 5, answer_s: 8 } } } });
    expect(budgetFor({ client: "x", route: "local" }, c)).toEqual({ waitMs: 5_000, answerMs: 8_000 });
    expect(budgetFor({ client: "claude-code", route: "local" }, c).answerMs).toBe(170_000);
  });
  it("the longest matching key wins", () => {
    const c = cfg({ calls: { budget: { claude: { wait_s: 1, answer_s: 2 }, "claude-code": { wait_s: 3, answer_s: 4 } } } });
    expect(budgetFor({ client: "claude-code", route: "local" }, c)).toEqual({ waitMs: 3_000, answerMs: 4_000 });
    expect(budgetFor({ client: "claude-desktop", route: "local" }, c)).toEqual({ waitMs: 1_000, answerMs: 2_000 });
  });
});
