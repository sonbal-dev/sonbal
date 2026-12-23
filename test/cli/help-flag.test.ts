// `--help` after a command says what that command takes; it is never an unknown option, and never runs the command.
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../../src/cli/commands.js";

async function run(...argv: string[]) {
  let out = "", err = "";
  const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } } as unknown as CliIo;
  return { code: await runCli(argv, io), out, err };
}

describe("--help of one command", () => {
  it("shows that command's usage, also for -h and for a command of two words", async () => {
    expect(await run("issues", "--help")).toEqual({ code: 0, out: expect.stringMatching(/^Usage: \w+ issues \[--since/), err: "" });
    expect((await run("stop", "-h")).out).toMatch(/^Usage: \w+ stop/);
    expect((await run("connector", "remove", "--help")).out).toMatch(/^Usage: \w+ connector remove <id>/);
  });
  it("lists the commands of a group", async () => {
    const r = await run("connector", "--help");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/connector list[\s\S]*connector add <path>/);
  });
  it("another wrong option is still refused", async () => {
    expect(await run("issues", "--nope")).toMatchObject({ code: 2, err: expect.stringContaining("Unknown option --nope") });
  });
});
