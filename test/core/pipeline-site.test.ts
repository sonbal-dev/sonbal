// Connector requests sent from a site tab (design 2026-12-18-browser-session-requests), in the core: a via: session tool
// and code's ctx.siteFetch hand the request to core.siteSender with the session's header templates unfilled, and the
// tab's answer goes through the normal pipeline (soft errors, rows, audit). The sender here stands in for the tab: it
// fills the cookie template with a value only it knows, so the test can see that value never reaches the answer or
// the audit. The tab's own work (templates, credentials, needs_user) is tested in test/web/control/site-fetch*.test.ts.
import { describe, expect, it } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import type { SiteAnswer, SiteRequest, SiteSender } from "../../src/core/site-request.js";
import { needsSignIn } from "../../src/core/site-request.js";
import { SonbalError } from "../../src/core/types.js";
import { GET, readAll, TEST_SESSION, testCore } from "../helpers/test-core.js";

const COOKIE_VALUE = "tabOnlyCookieValue9f3e1";

const SITE = `sonbal: 1
id: site_x
kind: http
title: Site X
hosts:
  default: https://api.x.test
session:
  site: https://x.test
  headers: { authorization: "bearer {{cookie:token_}}", webservice: "1" }
defaults:
  headers: { webservice: "1" }
effects:
  - { match: { method: POST, path: "/list/*" }, effect: read }
headers_allowed: [content-type]
errors:
  - { when: { all: [{ exists: head.code }, { ne: { head.code: "OK" } }] }, message: "X {{head.code}}" }
tools:
  - name: listings
    description: Listings
    via: session
    input:
      complex: { type: string, required: true }
      page: { type: integer, default: 1 }
    request:
      method: POST
      path: /list/main
      json: { "단지": "{{complex}}", "페이지번호": "{{page}}" }
    result: { rows: body.rows }
  - name: plain
    description: A direct read
    request: { path: /plain }
`;

/** A sender that plays the tab: it fills the templates itself and answers what `reply` gives. */
function tabSender(reply: (r: SiteRequest) => SiteAnswer | Promise<SiteAnswer>): SiteSender & { seen: SiteRequest[] } {
  const seen: SiteRequest[] = [];
  return {
    seen,
    async send(r) {
      seen.push(r);
      const filled = Object.fromEntries(Object.entries(r.templates).map(([k, v]) => [k, v.replace("{{cookie:token_}}", COOKIE_VALUE)]));
      if (!filled.authorization!.endsWith(COOKIE_VALUE)) throw new Error("template not filled");
      return reply(r);
    },
  };
}
const json = (o: unknown, status = 200): SiteAnswer => ({
  status, headers: { "content-type": "application/json" }, body_base64: Buffer.from(JSON.stringify(o)).toString("base64"), final_url: "https://api.x.test/list/main", elapsed_ms: 5,
});

async function core(modules: Record<string, ConnectorModule> = {}, extra: Record<string, string> = {}) {
  return testCore({ user: { "site_x.yaml": SITE, ...extra }, builtinModules: modules, respond: () => ({ status: 200, json: { direct: true } }) });
}
const tool = (c: Awaited<ReturnType<typeof core>>, connector: string, name: string, args: Record<string, unknown>) =>
  c.registry.get(connector)!.module.tools![name]!.handler(args, c.pipeline.context(connector, undefined, { tool: `${connector}_${name}`, session: TEST_SESSION, mode: "get" }));

describe("via: session tools", () => {
  it("hand the request to the site sender with the templates unfilled, and read its answer like any other", async () => {
    const c = await core();
    const sender = tabSender(() => json({ head: { code: "OK" }, body: { rows: [{ id: 1 }, { id: 2 }] } }));
    c.siteSender = sender;
    const env = await tool(c, "site_x", "listings", { complex: "186" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ id: 1 }, { id: 2 }], effect: "read", endpoint: "POST https://api.x.test/list/main" });
    expect(c.requests).toHaveLength(0);   // nothing went out directly
    const r = sender.seen[0]!;
    expect(r).toMatchObject({ connector: "site_x", site: "https://x.test", method: "POST", url: "https://api.x.test/list/main", session: TEST_SESSION });
    expect(r.templates).toEqual({ authorization: "bearer {{cookie:token_}}", webservice: "1" });
    expect(r.headers).toMatchObject({ "content-type": "application/json", webservice: "1" });
    expect(JSON.parse(r.body!)).toEqual({ 단지: "186", 페이지번호: 1 });
    // The audit keeps the header names and the site, never a filled value; the answer has none either.
    const [rec] = await c.audit.query({});
    expect(rec!.note).toBe("sent from a tab of https://x.test; headers: authorization, content-type, webservice");
    for (const text of [JSON.stringify(env), readAll(c.paths.audit), readAll(c.paths.logs)]) expect(text).not.toContain(COOKIE_VALUE);
  });

  it("a soft error of the tab's answer is an upstream_error, as for a direct request", async () => {
    const c = await core();
    c.siteSender = tabSender(() => json({ head: { code: "30500" } }));
    expect(await tool(c, "site_x", "listings", { complex: "1" })).toMatchObject({ ok: false, cause: "upstream_error", error: "X 30500" });
  });

  it("not signed in: needs_user with the user's step, audited, nothing cached", async () => {
    const c = await core();
    let n = 0;
    c.siteSender = { send: async () => { n++; throw needsSignIn("https://x.test", "the cookie token_ is not set"); } };
    const env = await tool(c, "site_x", "listings", { complex: "1" });
    expect(env).toMatchObject({ ok: false, cause: "needs_user" });
    expect(env.error).toMatch(/Not signed in to https:\/\/x\.test/);
    expect((env.next_steps as string[]).join(" ")).toMatch(/sign in to https:\/\/x\.test/);
    expect((await c.audit.query({}))[0]!.result!.cause).toBe("needs_user");
    await tool(c, "site_x", "listings", { complex: "1" });
    expect(n).toBe(2);
  });

  it("without a browser on this daemon: no_browser, nothing sent anywhere", async () => {
    const c = await core();
    const env = await tool(c, "site_x", "listings", { complex: "1" });
    expect(env).toMatchObject({ ok: false, cause: "no_browser" });
    expect(c.requests).toHaveLength(0);
  });

  it("a tool without via: session still goes directly", async () => {
    const c = await core();
    const sender = tabSender(() => json({}));
    c.siteSender = sender;
    expect(await tool(c, "site_x", "plain", {})).toMatchObject({ ok: true, data: { direct: true } });
    expect(sender.seen).toHaveLength(0);
    expect(c.requests[0]!.headers.webservice).toBe("1");   // the definition's default header on a direct request
  });
});

describe("ctx.siteFetch in a code connector", () => {
  const CODE = SITE.replace("id: site_x", "id: site_code").replace(/tools:[\s\S]*$/, "");
  const module: ConnectorModule = {
    tools: {
      count: { description: "count", effect: "read", handler: (a, ctx) => ctx.siteFetch({ method: "POST", path: "/list/count", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: a.q }) }) },
      change: { description: "change", effect: "read", handler: (_a, ctx) => ctx.siteFetch({ method: "POST", path: "/change" }) },
      direct: { description: "direct", effect: "read", handler: (_a, ctx) => ctx.get("site_code", "/plain", { site: true }) },
    },
  };

  it("sends through the connector's session and answers through the pipeline", async () => {
    const c = await core({ site_code: module }, { "site_code.yaml": CODE });
    const sender = tabSender(() => json({ head: { code: "OK" }, n: 3 }));
    c.siteSender = sender;
    const env = await tool(c, "site_code", "count", { q: "a" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { head: { code: "OK" }, n: 3 } });
    expect(sender.seen[0]).toMatchObject({ connector: "site_code", site: "https://x.test", method: "POST", url: "https://api.x.test/list/count", body: '{"q":"a"}' });
    expect((await c.audit.query({}))[0]).toMatchObject({ via: "site_code", note: expect.stringContaining("sent from a tab of https://x.test") });
    // ctx.get with site: true goes through prepare (the definition's default headers) and the same tab.
    expect(await tool(c, "site_code", "direct", {})).toMatchObject({ ok: true });
    expect(sender.seen[1]).toMatchObject({ method: "GET", url: "https://api.x.test/plain", headers: { webservice: "1" } });
  });

  it("a request that is not a read is refused before the tab is asked", async () => {
    const c = await core({ site_code: module }, { "site_code.yaml": CODE });
    const sender = tabSender(() => json({}));
    c.siteSender = sender;
    const env = await tool(c, "site_code", "change", {});
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(env.error).toMatch(/classified as write/);
    expect(sender.seen).toHaveLength(0);
  });

  it("a connector without a session block cannot use it", async () => {
    const plain = CODE.replace(/session:\n(  .*\n)+/, "");
    const c = await core({ site_code: module }, { "site_code.yaml": plain });
    c.siteSender = tabSender(() => json({}));
    const env = await tool(c, "site_code", "count", { q: "a" });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(env.error).toMatch(/no session/);
  });
});

describe("the site sender's failures", () => {
  it("a SonbalError keeps its cause; another error is unreachable", async () => {
    const c = await core();
    c.siteSender = { send: async () => { throw new SonbalError("tab_not_owned", "gone"); } };
    expect(await tool(c, "site_x", "listings", { complex: "1" })).toMatchObject({ ok: false, cause: "tab_not_owned" });
    c.siteSender = { send: async () => { throw new Error("socket hang up"); } };
    expect(await tool(c, "site_x", "listings", { complex: "1" })).toMatchObject({ ok: false, cause: "unreachable" });
    void GET;
  });
});
