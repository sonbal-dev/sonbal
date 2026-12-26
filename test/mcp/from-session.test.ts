// get / send with from: "session" (design 2026-12-19-session-auto-login): the request leaves from the connector's
// signed-in site tab (core.siteSender) instead of from Sonbal; session.default makes that the connector's default;
// from: "direct" overrides it; a connector without a session block refuses it.
import { describe, expect, it } from "vitest";
import type { SiteRequest } from "../../src/core/site-request.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, data, text } from "../helpers/mcp.js";
import { ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

const TAB = (extra = "") => `sonbal: 1
id: tabby
kind: http
title: Tabby
category: demo
hosts:
  default: https://tab.test
session:
  site: https://tab.test
  login: { url: /menu, click: ["Sign in"] }${extra}
effects:
  - { match: { method: POST, path: "/api/list" }, effect: read }
`;

async function setup(yaml: string) {
  const c = await connect({
    core: { builtinDir: REPO_CONNECTORS, user: { "tabby.yaml": yaml, "echo2.yaml": ECHO2 } },
    route: "local",
    register: (ts, core) => registerCoreTools(ts, core, { secretUrl: () => "", open: async () => true, adminUrl: () => "", approvalUrl: () => "" }, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
  const seen: SiteRequest[] = [];
  c.core.siteSender = { send: async (r) => { seen.push(r); return { status: 200, headers: { "content-type": "application/json" }, body_base64: Buffer.from('{"rows":[1]}').toString("base64"), final_url: r.url, elapsed_ms: 1, signed_in: ['pressed "Sign in"'] }; } };
  return { c, seen };
}

describe("get / send from the site tab", () => {
  it("from: session sends from the tab with the login steps; the audit notes the sign-in; direct does not", async () => {
    const { c, seen } = await setup(TAB());
    expect(data(await c.call("get", { connector: "tabby", path: "/api/items", from: "session" }))).toEqual({ rows: [1] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ connector: "tabby", site: "https://tab.test", method: "GET", login: { url: "/menu", click: ["Sign in"] } });
    expect(c.core.requests).toHaveLength(0);
    const rec = data(await c.call("audit_query", { connector: "tabby" }))[0];
    expect(JSON.stringify(rec)).toContain('signed in first (pressed \\"Sign in\\")');
    await c.call("get", { connector: "tabby", path: "/api/items" });
    expect(seen).toHaveLength(1);
    expect(c.core.requests).toHaveLength(1);
  });

  it("session.default: true makes the tab the default; from: direct still sends from Sonbal", async () => {
    const { c, seen } = await setup(TAB("\n  default: true"));
    await c.call("get", { connector: "tabby", path: "/api/items" });
    await c.call("send", { connector: "tabby", path: "/api/list", method: "POST", body: { a: 1 } });
    expect(seen.map((r) => r.method)).toEqual(["GET", "POST"]);
    await c.call("get", { connector: "tabby", path: "/api/items", from: "direct" });
    expect(seen).toHaveLength(2);
    expect(c.core.requests).toHaveLength(1);
  });

  it("the setting off leaves the login steps out; a connector with no session refuses from: session", async () => {
    const { c, seen } = await setup(TAB());
    expect(text(await c.call("config", { action: "set", key: "browser.site_auto_login", value: false }))).not.toMatch(/"ok":false/);
    await c.call("get", { connector: "tabby", path: "/api/items", from: "session" });
    expect(seen[0]!.login).toBeUndefined();
    const r = await c.call("get", { connector: "echo2", path: "/x", from: "session" });
    expect(text(r)).toContain("declares no session");
  });
});

it("get keeps an answer for the connector's cache time; fresh asks again, and overwrite is let through", async () => {
  const { c } = await setup(`${TAB().replace(/session:[\s\S]*?effects:/, "effects:")}cache: { ttl: 600 }\n`);
  const get = async (more: Record<string, unknown> = {}) => { expect((await c.call("get", { connector: "tabby", path: "/api/items", ...more })).isError ?? false).toBe(false); return c.core.requests.length; };
  expect([await get(), await get(), await get({ fresh: true }), await get({ overwrite: true })]).toEqual([1, 1, 2, 2]);
});
