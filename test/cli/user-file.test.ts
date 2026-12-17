import { describe, expect, it } from "vitest";
import { Fail, userFile } from "../../src/cli/commands.js";

const io = { cwd: process.cwd() };
const none = () => false;
const all = () => true;

describe("userFile", () => {
  it("on Windows, a missing path with one leading backslash (a network path Git Bash stripped) fails with how to type it", () => {
    let err: unknown;
    try { userFile(io, "\\servershareenv.txt", "win32", none); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Fail);
    expect((err as Fail).message).toMatch(/^\\servershareenv\.txt does not exist .*typed in Git Bash, the shell removed its backslashes/);
    expect((err as Fail).next.join(" ")).toContain("single quotes: '\\\\server\\share\\file'");
    expect((err as Fail).next.join(" ")).toMatch(/PowerShell/);
  });

  it("leaves everything else to the daemon: a network path as typed, an existing root path, other platforms, plain paths", () => {
    expect(() => userFile(io, "\\\\server\\share\\env.txt", "win32", none)).not.toThrow();
    expect(() => userFile(io, "\\keys\\env.txt", "win32", all)).not.toThrow();
    expect(() => userFile(io, "\\servershareenv.txt", "linux", none)).not.toThrow();
    expect(() => userFile(io, "env.txt", "win32", none)).not.toThrow();
  });
});
