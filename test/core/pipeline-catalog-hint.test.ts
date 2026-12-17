// A path from a connector's API list answered 404 or 405: the provider may have changed it since the list was made,
// so the answer points to the function's doc (or the list's docs) and the list's date.
import { describe, expect, it } from "vitest";
import { ECHO, GET, testCore } from "../helpers/test-core.js";

const LIST = JSON.stringify({
  as_of: "2026-12-13", source: "example-sdk abc1234", docs: "https://docs.example.test/api",
  apis: [
    { id: "items", method: "GET", path: "/v1/items", name: "Items", group: "g", fields: {}, doc: "https://docs.example.test/api/items" },
    { id: "item", method: "GET", path: "/v1/items/{id}", name: "One item", group: "g", fields: {} },
  ],
});

async function core(status: number) {
  return testCore({
    user: { "echo.yaml": ECHO, "echo.apis.json": LIST }, secrets: { "echo.default.token": "fakeEchoToken123456" },
    respond: (r) => (r.url.hostname === "echo.test" ? { status, json: { error: "Not Found" } } : undefined),
  });
}

describe("a listed path the provider no longer has", () => {
  it("404 on a listed path names the function's doc and the list's date", async () => {
    const c = await core(404);
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env).toMatchObject({ ok: false, http_status: 404 });
    const steps = (env.next_steps as string[]).join(" ");
    expect(steps).toContain("as of 2026-12-13");
    expect(steps).toContain("https://docs.example.test/api/items");
  });

  it("a path with a parameter matches its template; without its own doc the list's docs are named", async () => {
    const c = await core(405);
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items/42" }, GET);
    expect((env.next_steps as string[]).join(" ")).toContain("https://docs.example.test/api");
  });

  it("a path not in the list gets no such step", async () => {
    const c = await core(404);
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v2/other" }, GET);
    expect(JSON.stringify(env.next_steps ?? [])).not.toContain("as of 2026-12-13");
  });
});
