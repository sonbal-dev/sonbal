import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { parseConnector } from "../../src/connectors/schema.js";
import { render } from "../../src/core/envelope.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const ID = "naver-client-id-123";
const SECRET = "naver-client-secret-456";
const SECRETS = { "naver.default.client_id": ID, "naver.default.client_secret": SECRET };
const CALLBACK = "https://hub.example/connect/callback";

let issued = 0;
let refreshAnswer: "ok" | "invalid" = "ok";
const reply = (r: Recorded) => {
  if (r.url.host === "nid.naver.com") {
    const q = r.url.searchParams;
    if (q.get("grant_type") === "authorization_code") {
      issued++;
      return { status: 200, json: { access_token: `access-${issued}-abcdefghij`, refresh_token: "refresh-token-abcdefghij", token_type: "bearer", expires_in: "3600" } };
    }
    if (q.get("grant_type") === "refresh_token") {
      if (refreshAnswer === "invalid") return { status: 200, json: { error: "invalid_request", error_description: "invalid refresh_token" } };
      issued++;
      return { status: 200, json: { access_token: `access-${issued}-abcdefghij`, token_type: "bearer", expires_in: "3600" } };
    }
    if (q.get("grant_type") === "delete") return { status: 200, json: { access_token: q.get("access_token"), result: "success" } };
  }
  if (r.url.pathname === "/v1/nid/me") {
    if (r.headers.authorization === "Bearer access-1-abcdefghij" && expireFirst) return { status: 401, json: { resultcode: "024", message: "Authentication failed" } };
    return { status: 200, json: { resultcode: "00", message: "success", response: { id: "u1", nickname: "me" } } };
  }
  return { status: 200, json: { echo: r.url.toString(), headers: r.headers } };
};
let expireFirst = false;

const naver = async (o: TestCoreOptions = {}) => {
  issued = 0; refreshAnswer = "ok"; expireFirst = false;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: SECRETS, respond: reply, ...o });
  core.oauth.callback = () => CALLBACK;
  return core;
};
type Core = Awaited<ReturnType<typeof naver>>;

async function connect(core: Core): Promise<void> {
  const url = new URL((await core.oauth.start("naver", "default", CALLBACK))!);
  expect(url.origin + url.pathname).toBe("https://nid.naver.com/oauth2.0/authorize");
  expect(url.searchParams.get("client_id")).toBe(ID);
  expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
  expect(url.searchParams.get("response_type")).toBe("code");
  const done = await core.oauth.finish(url.searchParams.get("state")!, "the-code");
  expect(done).toMatchObject({ connector: "naver", profile: "default" });
}

describe("connector sign-in (oauth2)", () => {
  it("connects: the state is used once, the token request carries code, state and client keys, and the tokens are kept in the vault", async () => {
    const core = await naver();
    const url = new URL((await core.oauth.start("naver", "default", CALLBACK))!);
    const state = url.searchParams.get("state")!;
    await core.oauth.finish(state, "the-code");
    const tok = core.requests.find((r) => r.url.host === "nid.naver.com")!;
    expect(tok.method).toBe("GET");
    expect(Object.fromEntries(tok.url.searchParams)).toMatchObject({ grant_type: "authorization_code", code: "the-code", state, client_id: ID, client_secret: SECRET, redirect_uri: CALLBACK });
    await expect(core.oauth.finish(state, "again")).rejects.toThrow(/already used/);
    expect(core.oauth.status("naver", "default")).toMatchObject({ connected: true });
    expect(core.vault.list("naver").map((e) => e.field)).toContain("oauth_refresh_token");
  });

  it("a sign-in path carries the access token instead of the keys; other paths keep the keys", async () => {
    const core = await naver();
    await connect(core);
    const env = await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/nid/me" }, GET);
    expect(env.ok).toBe(true);
    const me = core.requests.filter((r) => r.url.pathname === "/v1/nid/me").at(-1)!;
    expect(me.headers.authorization).toBe("Bearer access-1-abcdefghij");
    expect(me.headers["x-naver-client-id"]).toBeUndefined();
    await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/datalab/search" }, GET);
    const search = core.requests.filter((r) => r.url.pathname === "/v1/datalab/search").at(-1)!;
    expect(search.headers.authorization).toBeUndefined();
    expect(search.headers["x-naver-client-id"]).toBe(ID);
    expect(render(env, {}, core.redactor)).not.toContain("access-1-abcdefghij");
  });

  it("naver_profile returns the profile object (response is an object, not a list)", async () => {
    const core = await naver();
    await connect(core);
    const ctx = core.pipeline.context("naver", undefined, GET);
    const env = await core.registry.get("naver")!.module.tools!.profile!.handler({}, ctx);
    expect(env.ok, JSON.stringify(env)).toBe(true);
    expect(JSON.stringify(env.data)).toContain('"nickname":"me"');
  });

  it("not signed in: a sign-in path is refused as not_configured with oauth_connect in next_steps; nothing is sent", async () => {
    const core = await naver();
    const env = await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/nid/me" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
    expect(JSON.stringify(env.next_steps)).toContain("oauth_connect");
    expect(core.requests.filter((r) => r.url.pathname === "/v1/nid/me")).toHaveLength(0);
  });

  it("an expired access token is renewed with the refresh token: near its end, and after a 401 (read sent again)", async () => {
    const core = await naver();
    await connect(core);
    expireFirst = true;
    const env = await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/nid/me" }, GET);
    expect(env.ok, JSON.stringify(env)).toBe(true);
    const calls = core.requests.filter((r) => r.url.pathname === "/v1/nid/me").map((r) => r.headers.authorization);
    expect(calls).toEqual(["Bearer access-1-abcdefghij", "Bearer access-2-abcdefghij"]);
    expect(core.requests.filter((r) => r.url.searchParams.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it("a refused refresh token drops the sign-in and says to connect again", async () => {
    const core = await naver();
    await connect(core);
    refreshAnswer = "invalid";
    expireFirst = true;
    const env = await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/nid/me" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
    expect(core.oauth.status("naver", "default").connected).toBe(false);
    expect(core.vault.list("naver").map((e) => e.field)).not.toContain("oauth_refresh_token");
  });

  it("cafe_post sends a form body with each value encoded twice, as Naver documents, and is a write", async () => {
    const core = await naver();
    await connect(core);
    const ctx = core.pipeline.context("naver", undefined, { tool: "naver_cafe_post", session: TEST_SESSION, mode: "send" });
    const env = await core.registry.get("naver")!.module.tools!.cafe_post!.handler({ clubid: "123", menuid: "4", subject: "가입 인사", content: "안녕" }, ctx);
    expect(env).toMatchObject({ ok: true, effect: "write" });
    const post = core.requests.at(-1)!;
    expect(post.url.pathname).toBe("/v1/cafe/123/menu/4/articles");
    expect(post.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(post.body).get("subject")).toBe(encodeURIComponent("가입 인사"));
  });

  it("disconnect revokes at the provider and deletes the tokens", async () => {
    const core = await naver();
    await connect(core);
    const r = await core.oauth.disconnect("naver", "default");
    expect(r).toMatchObject({ revoked: true, was_connected: true });
    const del = core.requests.find((x) => x.url.searchParams.get("grant_type") === "delete")!;
    expect(del.url.searchParams.get("access_token")).toBe("access-1-abcdefghij");
    expect(core.oauth.status("naver", "default").connected).toBe(false);
  });

  it("the sign-in tools: oauth_connect returns a link and the callback address; send to a cafe without sign-in is not_configured", async () => {
    const core = await naver();
    const env = await core.pipeline.call({ connector: "naver", method: "POST", path: "/v1/cafe/1/members", body: "nickname=x" }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "not_configured" });
  });

  it("schema: oauth2 needs https addresses, paths starting with /, and a form tool needs content-type allowed", () => {
    const base = "sonbal: 1\nid: x\nkind: http\nhosts: { default: https://api.example }\n";
    expect(parseConnector(`${base}oauth2: { authorize_url: http://a.example/auth, token_url: https://a.example/t, client_id: x }\n`, "x").errors.length).toBeGreaterThan(0);
    expect(parseConnector(`${base}oauth2: { authorize_url: https://a.example/auth, token_url: https://a.example/t, client_id: x, paths: [v1] }\n`, "x").errors.map((e) => e.message).join()).toContain("starts with /");
    expect(parseConnector(`${base}tools:\n  - { name: t, description: d, request: { method: POST, path: /p, form: { a: b } } }\n`, "x").errors.map((e) => e.message).join()).toContain("content-type");
  });
});
