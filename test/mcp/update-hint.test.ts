import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UpdateCheck } from "../../src/core/updates.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO } from "../helpers/test-core.js";

const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r)) as { ok: boolean; hints?: string[] };

describe("the new version notice in answers", () => {
  it("a call starts the day's check, and the next answer carries the line once", async () => {
    const c = await connect({ core: { user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "t" } } });
    let asked = 0;
    c.core.updates = new UpdateCheck({
      file: join(mkdtempSync(join(tmpdir(), "uh-")), "u.json"), now: () => Date.UTC(2026, 11, 21), current: "0.1.12", enabled: () => true,
      log: { warn: () => {} }, fetchLatest: async () => { asked++; return { version: "v0.1.13", url: "https://example.test/r" }; },
    });
    const first = parse(await c.call("echo_ping", {}));
    expect(first.ok).toBe(true);
    expect(asked).toBe(1);
    await c.core.updates.touch();
    const second = parse(await c.call("echo_ping", {}));
    expect(second.hints?.some((h) => h.includes("Sonbal 0.1.13 is out"))).toBe(true);
    const third = parse(await c.call("echo_ping", {}));
    expect(third.hints?.some((h) => h.includes("0.1.13")) ?? false).toBe(false);
    expect(asked).toBe(1);
  });
});
