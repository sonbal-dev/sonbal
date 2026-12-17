import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../../src/cli/commands.js";

function io(): { io: CliIo; err: string[]; prompts: string[] } {
  const err: string[] = [], prompts: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "sb-cli-"));
  return {
    err, prompts,
    io: {
      paths: { home } as never, env: {}, cwd: home, out: () => {}, err: (t) => { err.push(t); },
      readSecret: async (p) => { prompts.push(p); return "x"; }, readText: async () => "", open: async () => false,
      daemonPath: "d", shimPath: "s", nodePath: "n", restartDaemon: async () => {},
    },
  };
}

describe("secret set site", () => {
  it("refuses --account with the site form before asking for a value", async () => {
    const t = io();
    expect(await runCli(["secret", "set", "site", "demo", "password", "--account", "other"], t.io)).not.toBe(0);
    expect(t.err.join("")).toMatch(/--account/);
    expect(t.prompts).toEqual([]);
  });
});
