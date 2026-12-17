import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Logger } from "../../src/core/log.js";
import { Redactor } from "../../src/core/redact.js";

describe("daemon log size limit", () => {
  it("a log past its limit moves to daemon.log.1 and a new one starts; only one older file is kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "sonbal-log-"));
    const file = join(dir, "daemon.log");
    writeFileSync(file, "x".repeat(2000));
    writeFileSync(`${file}.1`, "oldest");
    new Logger(file, new Redactor(), 1000).info("fresh line");
    expect(readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(2000));
    expect(readFileSync(file, "utf8")).toMatch(/ INFO fresh line\n$/);
    expect(statSync(file).size).toBeLessThan(1000);
  });

  it("a log under its limit is appended to", () => {
    const dir = mkdtempSync(join(tmpdir(), "sonbal-log-"));
    const file = join(dir, "daemon.log");
    writeFileSync(file, "kept\n");
    new Logger(file, new Redactor(), 1000).warn("next");
    expect(readFileSync(file, "utf8")).toMatch(/^kept\n.* WARN next\n$/);
    expect(existsSync(`${file}.1`)).toBe(false);
  });
});
