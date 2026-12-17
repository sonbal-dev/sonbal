import { describe, expect, it } from "vitest";
import { cliCommands } from "../../src/daemon/cli-commands.js";
import { Redactor } from "../../src/core/redact.js";
import { Session } from "../../src/mcp/session.js";
import type { AdminLinks } from "../../src/mcp/tools/common.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY = "fakeFredKey123456";

async function check(text: unknown, secrets: Record<string, string> = { "fred.default.api_key": KEY }) {
  const core = await testCore({ secrets });
  const run = cliCommands(core, links);
  return run({ sonbal: "cli", id: "1", command: "redaction-check", args: { text } } as never, new Session(TEST_SESSION));
}

describe("redaction-check", () => {
  it("returns only the number of secret occurrences", async () => {
    const r = await check(`a ${KEY} b ${KEY}`);
    expect(r).toMatchObject({ ok: true, result: { count: 2 } });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("counts encoded forms too and reports 0 when clean", async () => {
    const core = await testCore({ secrets: { "fred.default.api_key": "key with/special&chars=1" } });
    const run = cliCommands(core, links);
    const call = (text: string) => run({ sonbal: "cli", id: "1", command: "redaction-check", args: { text } } as never, new Session(TEST_SESSION));
    const enc = encodeURIComponent("key with/special&chars=1");
    expect(await call(`x ${enc} y key%20with%2fspecial%26chars%3D1`)).toMatchObject({ ok: true, result: { count: 2 } });
    expect(await call("nothing here")).toMatchObject({ ok: true, result: { count: 0 } });
  });

  it("rejects a missing text argument", async () => {
    expect(await check(undefined)).toMatchObject({ ok: false });
  });
});

describe("Redactor.count", () => {
  it("counts occurrences without changing state", () => {
    const r = new Redactor();
    r.register("abcdef123");
    expect(r.count("abcdef123 abcdef123")).toBe(2);
    expect(r.count("abcdef123")).toBe(1);
  });
});
