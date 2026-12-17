import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";
import { render } from "../../src/core/envelope.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const KEY = { "fred.default.api_key": "fakeFredKey123456" };

describe("built-in connector fred", () => {
  it("sends the key in the query and hides it from params", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: KEY });
    const env = await core.pipeline.call({ connector: "fred", method: "GET", path: "/fred/series/observations", params: { series_id: "DGS10" } }, GET);
    const q = core.requests[0]!.url.searchParams;
    expect(q.get("api_key")).toBe("fakeFredKey123456");
    expect(q.get("file_type")).toBe("json");
    expect(env.params).toEqual({ series_id: "DGS10", file_type: "json" });
    expect(render(env, {}, core.redactor)).not.toContain("fakeFredKey");
  });

  it("turns error_code into a failure", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, secrets: KEY,
      respond: () => ({ status: 400, json: { error_code: 400, error_message: "Bad Request. The series does not exist." } }),
    });
    const env = await core.pipeline.call({ connector: "fred", method: "GET", path: "/fred/series/observations", params: { series_id: "NOPE" } }, GET);
    expect(env.ok).toBe(false);
    expect(env.error).toMatch(/FRED 400/);
  });

  it("fred_series returns date/value rows", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, secrets: KEY,
      respond: () => ({ status: 200, json: { observations: [{ date: "2026-11-13", value: "4.1", realtime_start: "x" }] } }),
    });
    const env = await core.registry.get("fred")!.module.tools!.series!.handler({ series_id: "DGS10" }, core.pipeline.context("fred", undefined, GET));
    expect(env.data).toEqual([{ date: "2026-11-13", value: "4.1" }]);
    expect(core.requests[0]!.url.searchParams.get("series_id")).toBe("DGS10");
  });

  it("is not usable without a key", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS });
    expect(core.registry.usable("fred")).toBe(false);
    await core.vault.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    expect(core.registry.usable("fred")).toBe(true);
  });

  it("the repo file stays a valid superset of the design example", () => {
    const r = parseConnector(readFileSync(join(REPO_CONNECTORS, "fred.yaml"), "utf8"), "fred");
    expect(r.errors).toEqual([]);
    expect(r.def!.tools!.map((t) => t.name)).toEqual(parseConnector(FRED_EXAMPLE, "fred").def!.tools!.map((t) => t.name));
  });
});
