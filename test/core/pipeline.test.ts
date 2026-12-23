import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { render } from "../../src/core/envelope.js";
import { DNS_TEXT, RESET_TEXT } from "../../src/core/http.js";
import type { CallerRequest, FetchLike } from "../../src/core/types.js";
import {
  BROKER, ECHO, ECHO2, GET, SEND, readAll, testCore, throwingFetch, type TestCoreOptions,
} from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const echoCore = (o: TestCoreOptions = {}) => testCore({
  user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2, "broker.yaml": BROKER }, secrets: { "echo.default.token": "fakeEchoToken123456" }, ...o,
});
const getItems: CallerRequest = { connector: "echo", method: "GET", path: "/v1/items" };
const post: CallerRequest = { connector: "echo", method: "POST", path: "/v1/items", body: { a: 1 } };

describe("pipeline (brief)", () => {
  it("returns a full read envelope and audits it", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    const env = await core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items", params: { q: "1" } }, GET);
    expect(env).toMatchObject({ ok: true, connector: "echo", effect: "read", cached: false, http_status: 200, params: { q: "1" } });
    expect((env.retrieved_at as any).local).toMatch(/[+-]\d\d:\d\d$/); expect((await core.audit.query({}))[0]!.id).toBe(env.audit_id);
    expect(core.requests[0]!.headers.authorization).toBe("Bearer fakeEchoToken123456");
  });

  it("serves the second identical read from cache", async () => {
    const core = await echoCore(); await core.pipeline.call(getItems, GET); const env = await core.pipeline.call(getItems, GET);
    expect(env.cached).toBe(true); expect(core.requests).toHaveLength(1); expect((await core.audit.query({}))[0]!.result!.cached).toBe(true);
  });

  it("get refuses a write and sends nothing", async () => {
    const core = await echoCore(); const env = await core.pipeline.call(post, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toMatch(/use send/); expect(core.requests).toHaveLength(0);
  });

  it("send records write bodies", async () => {
    const core = await echoCore(); expect(await core.pipeline.call(post, SEND)).toMatchObject({ ok: true, effect: "write" });
    expect((await core.audit.query({}))[0]!.body!.sent).toEqual({ a: 1 });
  });

  it("holds trades for approval and sends nothing", async () => {
    const core = await echoCore(); const env = await core.pipeline.call({ connector: "broker", method: "POST", path: "/order" }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" }); expect(core.requests).toHaveLength(0);
  });

  it("resent writes become outcome_unknown, resent reads run", async () => {
    const core = await echoCore();
    expect(await core.pipeline.call(post, { ...SEND, resent: true })).toMatchObject({ ok: false, cause: "outcome_unknown" }); expect(core.requests).toHaveLength(0);
    expect(await core.pipeline.call(getItems, { ...GET, resent: true })).toMatchObject({ ok: true }); expect(core.requests).toHaveLength(1);
  });

  it("429 blocks the connector and suggests alternatives", async () => {
    const core = await echoCore({ respond: () => ({ status: 429, headers: { "retry-after": "120" }, json: {} }) });
    expect(await core.pipeline.call(getItems, GET)).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: 120, alternatives: ["echo2"] });
    expect((await core.pipeline.call(getItems, GET)).error).toMatch(/back off/); expect(core.requests).toHaveLength(1);
  });

  it("a write answered with 429 blocks the connector but gives no retry hint or alternatives: it is looked up first", async () => {
    const core = await echoCore({ respond: () => ({ status: 429, headers: { "retry-after": "120" }, json: {} }) });
    const env = await core.pipeline.call(post, SEND);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", http_status: 429 });
    for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(env).not.toHaveProperty(k);
    const steps = env.next_steps as string[];
    // the lookup read is held too, so the step says to wait first
    expect(steps[0]).toBe("It was refused at the rate limit and most likely not processed. Calls to echo, reads included, are held for about 120 s (the provider's back-off). Then: check open orders in the exchange app before sending again");
    expect(steps.join(" ")).not.toMatch(/before sending again.*before sending again/);
    expect((await core.pipeline.call(getItems, GET)).error).toMatch(/back off/); expect(core.requests).toHaveLength(1);
  });

  it("a write the connector calls unclear keeps outcome_unknown when it also comes with 429", async () => {
    const code: ConnectorModule = { softError: () => ({ message: "state unknown", cause: "outcome_unknown" }) };
    const core = await testCore({ user: { "echo2.yaml": ECHO2 }, builtinModules: { echo2: code }, respond: () => ({ status: 429, headers: { "retry-after": "20" }, json: {} }) });
    const env = await core.pipeline.call({ connector: "echo2", method: "POST", path: "/x" }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", http_status: 429 });
    for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(env).not.toHaveProperty(k);
    expect((env.next_steps as string[])[0]).toMatch(/^Calls to echo2, reads included, are held for about 20 s/);
    expect(env.error).not.toMatch(/most likely not processed/);
  });

  it("long-window budgets fail fast", async () => {
    const core = await echoCore({ config: "limits:\n  echo: 1/h\n" });
    await core.pipeline.call(getItems, GET); const env = await core.pipeline.call({ ...getItems, params: { q: "2" } }, GET);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true }); expect(core.requests).toHaveLength(1);
  });

  it("retries reads on 5xx but not writes", async () => {
    const core = await echoCore({ respond: () => ({ status: 503, json: {} }) });
    await core.pipeline.call(getItems, GET); expect(core.requests).toHaveLength(3);
    await core.pipeline.call(post, SEND); expect(core.requests).toHaveLength(4);
  });

  it("does not follow redirects by default", async () => {
    const core = await echoCore({ respond: () => ({ status: 302, headers: { location: "https://other.test/x" } }) });
    expect((await core.pipeline.call(getItems, GET)).http_status).toBe(302); expect(core.requests).toHaveLength(1);
  });

  it("returns binary bodies as metadata", async () => {
    const core = await echoCore({ respond: () => ({ status: 200, text: "%PDF-1.7\n", headers: { "content-type": "application/pdf",
      "content-disposition": "attachment; filename*=UTF-8''%EB%B3%B4%ED%98%B8.pdf" } }) });
    expect((await core.pipeline.call(getItems, GET)).data).toMatchObject({ binary: true, filename: "보호.pdf", bytes: 9, content_type: "application/pdf" });
  });

  it("vault_locked cause", async () => {
    const core = await echoCore({ lockedVault: true });
    expect(await core.pipeline.call(getItems, GET)).toMatchObject({ ok: false, cause: "vault_locked", next_steps: expect.any(Array) });
    expect(await core.pipeline.call({ ...getItems, connector: "echo2" }, GET)).toMatchObject({ ok: true });
  });

  it("not_configured names secret_request", async () => {
    const core = await echoCore({ secrets: {} }); const env = await core.pipeline.call(getItems, GET);
    expect(env.cause).toBe("not_configured"); expect((env.next_steps as string[])[0]).toMatch(/^secret_request\("echo"\) opens a page/); expect(core.requests).toHaveLength(0);
  });

  it("re-classifies after prepare", async () => {
    const sneaky: ConnectorModule = { prepare: async () => ({ method: "POST", path: "/order", query: [], headers: {}, shown: {}, meta: {} }) };
    const core = await testCore({ builtin: { "broker.yaml": BROKER }, builtinModules: { broker: sneaky } });
    expect((await core.pipeline.call({ connector: "broker", method: "GET", path: "/quote" }, GET)).cause).toBe("blocked_by_policy"); expect(core.requests).toHaveLength(0);
  });

  it("ctx.get passes the caller's account only when one was chosen", async () => {
    const core = await echoCore({ secrets: { "echo.default.token": "fakeEchoToken123456", "echo.work.token": "fakeWorkToken123456" } });
    await core.pipeline.context("echo", undefined, GET).get("echo", "/v1/a"); await core.pipeline.context("echo", "work", GET).get("echo", "/v1/b");
    expect(core.requests.map((r) => r.headers.authorization)).toEqual(["Bearer fakeEchoToken123456", "Bearer fakeWorkToken123456"]);
    expect(await core.pipeline.context("echo", "work", GET).get("echo2", "/v1/c")).toMatchObject({ ok: true });
  });

  it("a connector's timeout_s bounds its requests; a write that ran into it is not sent again", async () => {
    let sent = 0;
    const fetch: FetchLike = (_u, i) => { sent++; return new Promise((_res, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted")))); };
    const slow = "sonbal: 1\nid: slow\nkind: http\ntitle: Slow\nhosts: { default: \"https://slow.example.test\" }\ntimeout_s: 1\n";
    const core = await testCore({ user: { "slow.yaml": slow }, fetch });
    const env = await core.pipeline.call({ connector: "slow", method: "POST", path: "/x", body: {} }, SEND);
    expect(env.ok).toBe(false);
    expect(String(env.error)).toMatch(/within 1 s/);
    expect(sent).toBe(1);
    // A read is asked twice, not three times: each time-out is waited out whole.
    expect(await core.pipeline.call({ connector: "slow", method: "GET", path: "/x" }, GET)).toMatchObject({ ok: false, cause: "unreachable" });
    expect(sent).toBe(3);
  });

  it("secrets never reach output, audit or log", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" },
      fetch: throwingFetch((url, init) => `connect ECONNREFUSED ${url} ${init.headers.authorization}`) });
    const env = await core.pipeline.call(getItems, GET);
    const text = render(env, {}, core.redactor) + readAll(core.paths.audit) + readAll(core.paths.logs);
    expect(env.cause).toBe("unreachable"); expect(text).not.toContain("fakeEchoToken123456");
    for (const respond of [() => ({ status: 401, json: { msg: "bad token fakeEchoToken123456" } }), () => ({ status: 200, json: { echoed: "fakeEchoToken123456" } })]) {
      const c = await echoCore({ respond }); const e = await c.pipeline.call(getItems, GET);
      expect(render(e, {}, c.redactor) + readAll(c.paths.audit) + readAll(c.paths.logs)).not.toContain("fakeEchoToken123456");
    }
  });

  it("registers response values listed in register", async () => {
    const core = await echoCore({ respond: () => ({ status: 200, json: { access_token: "fakeIssuedToken123456" } }) });
    const env = await core.pipeline.raw("echo2", undefined, { method: "POST", path: "/token", register: ["access_token"] }, SEND);
    expect(core.redactor.has("fakeIssuedToken123456")).toBe(true); expect(render(env, {}, core.redactor)).not.toContain("fakeIssuedToken123456");
  });

  it("a config file that breaks while running becomes a config_invalid notice", async () => {
    const core = await echoCore({ config: "tools:\n  exposure: all\n" }); writeFileSync(core.paths.config, "tools:\n  exposure: everything\n"); core.config.reload();
    await waitFor(() => core.notices.list().some((n) => n.kind === "config_invalid" && /line 2/.test(n.message)));
  });
});

describe("pipeline (review decisions and edges)", () => {
  it("an unknown connector is bad_request with the known ids and a find hint", async () => {
    const core = await echoCore(); const env = await core.pipeline.call({ ...getItems, connector: "nope" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toMatch(/echo, echo2/);
    expect((env.next_steps as string[]).join(" ")).toMatch(/find/); expect(env.audit_id).toBeTruthy();
  });

  it("an account matching neither def.profiles nor a vault profile is bad_request with the registered list", async () => {
    const core = await echoCore({ secrets: { "echo.default.token": "fakeEchoToken123456", "echo.work.token": "fakeWorkToken123456" } });
    const env = await core.pipeline.call({ ...getItems, account: "wrok" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toMatch(/default, work/); expect(core.requests).toHaveLength(0);
    expect(await core.pipeline.call({ ...getItems, account: "work" }, GET)).toMatchObject({ ok: true, account: "work" });
  });

  it("a profile declared only in def.profiles is accepted", async () => {
    const def = ECHO2.replace("hosts:\n", "profiles:\n  paper: { host: paper }\ncredentials:\n  token: { label: Token, required: false, profiles: true }\nhosts:\n  paper: https://paper.echo2.test\n");
    const core = await testCore({ user: { "echo2.yaml": def } });
    expect(await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x", account: "paper" }, GET)).toMatchObject({ ok: true });
    expect(core.requests[0]!.url.host).toBe("paper.echo2.test");
  });

  it("when only the module picks the host, step 1 takes the strictest effect over all hosts", async () => {
    const def = `sonbal: 1
id: twohost
kind: http
hosts: { real: https://real.test, paper: https://paper.test }
profiles: { paper: { host: paper } }
credentials:
  token: { label: Token, required: false, profiles: true }
money: true
effects:
  - { match: { host: paper, method: "POST|PUT|PATCH|DELETE" }, effect: write }
`;
    const mod: ConnectorModule = {
      prepare: async (req, ctx) => ({ method: req.method, host: ctx.profile === "paper" ? "paper" : "real", path: req.path, query: [], headers: {}, shown: {}, meta: {} }),
    };
    const core = await testCore({ builtin: { "twohost.yaml": def }, builtinModules: { twohost: mod }, secrets: { "twohost.paper.token": "fakePaperToken123456" } });
    expect(await core.pipeline.call({ connector: "twohost", method: "GET", path: "/q" }, GET)).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests.at(-1)!.url.host).toBe("real.test");
    expect(await core.pipeline.call({ connector: "twohost", method: "POST", path: "/o" }, SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(await core.pipeline.call({ connector: "twohost", method: "POST", path: "/o", account: "paper" }, SEND)).toMatchObject({ ok: true, effect: "write" });
    expect(core.requests.at(-1)!.url.host).toBe("paper.test"); expect(core.requests).toHaveLength(2);
  });

  it("a failing audit write still returns the envelope and logs the failure", async () => {
    const core = await echoCore();
    core.audit.write = async () => { throw new Error("disk full"); };
    const env = await core.pipeline.call(getItems, GET);
    expect(env.ok).toBe(true); expect(env.audit_id).toBeTruthy();
    expect(readAll(core.paths.logs)).toMatch(/disk full/);
  });

  it("plugin exceptions become plugin_error and are logged", async () => {
    const boom: ConnectorModule = { prepare: async () => { throw new Error("kaboom fakeEchoToken123456"); } };
    const core = await testCore({ builtin: { "echo.yaml": ECHO }, builtinModules: { echo: boom }, secrets: { "echo.default.token": "fakeEchoToken123456" } });
    const env = await core.pipeline.call(getItems, GET);
    expect(env).toMatchObject({ ok: false, cause: "plugin_error" }); expect(env.error).toMatch(/kaboom/);
    expect(env.error).not.toContain("fakeEchoToken123456");
    const log = readAll(core.paths.logs); expect(log).toMatch(/kaboom/); expect(log).not.toContain("fakeEchoToken123456");
  });

  it("2xx with a softError is upstream_error", async () => {
    const def = ECHO2 + "errors:\n  - { when: { exists: error_code }, message: \"E{{error_code}}\" }\n";
    const core = await testCore({ user: { "echo2.yaml": def }, respond: () => ({ status: 200, json: { error_code: 7 } }) });
    expect(await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET)).toMatchObject({ ok: false, cause: "upstream_error", error: "E7" });
  });

  it("a structured softError names the cause, retry_in_s and next steps; a malformed one is no soft error", async () => {
    const code: ConnectorModule = {
      softError: (data) => {
        const d = data as { code?: string };
        if (d.code === "slow") return { message: "too many calls", cause: "rate_limited", retry_in_s: 1.2, next_steps: ["wait a little"] };
        if (d.code === "odd") return { message: "" } as never;
        return undefined;
      },
    };
    const core = await testCore({ user: { "echo2.yaml": ECHO2 }, builtinModules: { echo2: code }, respond: (r) => ({ status: r.url.pathname === "/ok" ? 200 : 500, json: { code: r.url.pathname.slice(1) } }) });
    // a read: retry hint and alternatives; its 5xx is retried (a rate limit may pass)
    const slow = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/slow" }, GET);
    expect(slow).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: 2, next_steps: ["wait a little"], http_status: 500 });
    expect(slow.error).toBe("HTTP 500 from echo2: too many calls");
    expect(core.requests.filter((r) => r.url.pathname === "/slow")).toHaveLength(3);
    // a write: sent once, no retry hint or alternatives, and a check before sending again
    const write = await core.pipeline.call({ connector: "echo2", method: "POST", path: "/slow" }, SEND);
    expect(write).toMatchObject({ ok: false, cause: "rate_limited", http_status: 500 });
    for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(write).not.toHaveProperty(k);
    expect((write.next_steps as string[])[0]).toMatch(/^It was refused at the rate limit and most likely not processed\. First: /);
    expect(core.requests.filter((r) => r.url.pathname === "/slow")).toHaveLength(4);
    expect(await core.pipeline.call({ connector: "echo2", method: "GET", path: "/ok" }, GET)).toMatchObject({ ok: true });
    expect(await core.pipeline.call({ connector: "echo2", method: "POST", path: "/odd" }, SEND)).toMatchObject({ ok: false, cause: "upstream_error", error: "HTTP 500 from echo2" });
  });

  it("a read refused at the rate limit with a 2xx answer is not sent again when the caller gives up during the wait", async () => {
    const ctl = new AbortController();
    const clock = { now: () => 1_700_000_000_000, sleep: () => { ctl.abort(); return new Promise<void>(() => {}); } };
    const code: ConnectorModule = { softError: () => ({ message: "slow down", cause: "rate_limited", retry_in_s: 1 }) };
    const core = await testCore({ clock, user: { "echo2.yaml": ECHO2 }, builtinModules: { echo2: code }, respond: () => ({ status: 200, json: {} }) });
    const env = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, { ...GET, signal: ctl.signal });
    expect(env).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(core.requests).toHaveLength(1);
  });

  it("non-2xx keeps at most 2,000 characters of the body", async () => {
    const core = await testCore({ user: { "echo2.yaml": ECHO2 }, respond: () => ({ status: 400, text: "x".repeat(5000) }) });
    const env = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", http_status: 400 }); expect(env.error).toMatch(/^HTTP 400 from echo2/);
    expect((env.data as string).length).toBeLessThanOrEqual(2000);
  });

  it("transport errors on reads retry twice, then unreachable", async () => {
    const core = await testCore({ user: { "echo2.yaml": ECHO2 }, fetch: throwingFetch(() => "socket hang up") });
    const env = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "unreachable" }); expect(env.error).toBe(RESET_TEXT);
  });

  it("connectors see the same sentences as web reads (DNS failure)", async () => {
    const dns: FetchLike = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) }); };
    const core = await testCore({ user: { "echo2.yaml": ECHO2 }, fetch: dns });
    const env = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(env.error).toContain(DNS_TEXT);
  });

  it("retryHint re-prepares and sends once more", async () => {
    let n = 0;
    const mod: ConnectorModule = {
      prepare: async () => ({ method: "GET", path: `/try${++n}`, query: [], headers: {}, shown: {}, meta: {} }),
      retryHint: async (_p, _r, data) => (data as { retry?: boolean }).retry === true,
    };
    const core = await testCore({ builtin: { "echo2.yaml": ECHO2 }, builtinModules: { echo2: mod },
      respond: (r) => ({ status: 200, json: { retry: r.url.pathname === "/try1" } }) });
    expect(await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET)).toMatchObject({ ok: true });
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/try1", "/try2"]);
  });

  it("writes are resent once only when rejectedForSure and retryHint agree", async () => {
    let n = 0;
    const mod: ConnectorModule = {
      prepare: async () => ({ method: "POST", path: `/w${++n}`, query: [], headers: {}, shown: {}, meta: {} }),
      rejectedForSure: (res) => res.status === 400,
      retryHint: async () => true,
    };
    const core = await testCore({ builtin: { "echo2.yaml": ECHO2 }, builtinModules: { echo2: mod }, respond: () => ({ status: 400, json: {} }) });
    await core.pipeline.call({ connector: "echo2", method: "POST", path: "/x" }, SEND);
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/w1", "/w2"]);
  });

  it("path tokens are encoded once and pre-encoded tool paths are not re-encoded", async () => {
    const def = `sonbal: 1
id: pathkey
kind: http
hosts: { default: https://pk.test }
credentials:
  key: { label: Key }
auth:
  - { in: path, name: key, value: "{{secret.key}}" }
`;
    const core = await testCore({ user: { "pathkey.yaml": def }, secrets: { "pathkey.default.key": "fake/Key 12345" } });
    const env = await core.pipeline.call({ connector: "pathkey", method: "GET", path: "/v1/{key}/a%20b" }, GET);
    expect(env.ok).toBe(true);
    expect(core.requests[0]!.url.pathname).toBe("/v1/fake%2FKey%2012345/a%20b");
    expect(render(env, {}, core.redactor) + readAll(core.paths.audit)).not.toContain("fake/Key 12345");
  });

  it("query keys and values use encodeURIComponent only", async () => {
    const core = await testCore({ user: { "echo2.yaml": ECHO2 } });
    await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x", params: { "a b": "c+d e" } }, GET);
    expect(core.requests[0]!.url.search).toBe("?a%20b=c%2Bd%20e");
  });

  it("a deny rule blocks with the setting", async () => {
    const core = await echoCore({ config: "policy:\n  rules:\n    - { connector: echo2, action: deny }\n" });
    expect(await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET)).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "policy.rules" });
  });

  it("private_addresses: deny refuses a user connector on a LAN address and audits the cause", async () => {
    const lan = ECHO2.replace("https://echo2.test", "http://192.168.0.10");
    const core = await testCore({ user: { "echo2.yaml": lan }, config: "network:\n  private_addresses: deny\n" });
    const env = await core.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "network.private_addresses" });
    expect((env.next_steps as string[]).length).toBeGreaterThan(0);
    expect(core.requests).toHaveLength(0);
    expect((await core.audit.query({}))[0]!.result!.cause).toBe("blocked_by_policy");
    const open = await testCore({ user: { "echo2.yaml": lan } });
    expect((await open.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET)).ok).toBe(true);
  });

  it("ctx.timeZone follows config.timezone", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, config: "timezone: Asia/Seoul\n" });
    expect(core.pipeline.context("echo", undefined, GET).timeZone()).toBe("Asia/Seoul");
  });

  it("ctx exposes non-secret profile fields, kv and use", async () => {
    const def = ECHO.replace("credentials:\n", "credentials:\n  account_no: { label: Account, secret: false, required: false, profiles: true }\n");
    const core = await testCore({ user: { "echo.yaml": def }, secrets: { "echo.default.token": "fakeEchoToken123456", "echo.work.account_no": "12345678-01" } });
    const ctx = core.pipeline.context("echo", "work", GET);
    expect(ctx.account).toEqual({ account_no: "12345678-01" }); expect(ctx.profile).toBe("work");
    expect(core.pipeline.context("echo", undefined, GET).profile).toBe("default");
    expect(ctx.secretId("token")).toBe("echo.default.token"); expect(ctx.secret("token")).not.toContain("fakeEchoToken");
    await ctx.kv.set("k", "v"); expect(ctx.kv.get("k")).toBe("v");
    expect(await ctx.use("x", {})).toMatchObject({ ok: false, cause: "bad_request" });
    core.pipeline.setToolRunner(async (tool) => ({ ok: true, data: tool }));
    expect(await ctx.use("echo_ping", {})).toMatchObject({ ok: true, data: "echo_ping" });
  });

  it("ctx.send in a read context refuses writes", async () => {
    const core = await echoCore();
    expect(await core.pipeline.context("echo", undefined, GET).send("echo", "/v1/items", "POST", { body: { a: 1 } })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await core.pipeline.context("echo", undefined, SEND).send("echo", "/v1/items", "POST", { body: { a: 1 } })).toMatchObject({ ok: true, effect: "write" });
  });

  it("ctx.fetch audits with via = the connector", async () => {
    const core = await echoCore();
    expect(await core.pipeline.context("echo2", undefined, GET).fetch({ method: "GET", path: "/t" })).toMatchObject({ ok: true });
    expect((await core.audit.query({}))[0]).toMatchObject({ connector: "echo2", via: "echo2" });
  });

  it("alternatives list usable connectors of the same category", async () => {
    const core = await echoCore({ secrets: {} });
    expect(core.pipeline.alternatives("echo2")).toEqual([]);   // echo has no key
    expect(core.pipeline.alternatives("echo")).toEqual(["echo2"]);
    expect(core.pipeline.alternatives("broker")).toEqual([]);
  });

  it("ctx.account of a chosen profile never borrows per-profile fields from default", async () => {
    const def = ECHO.replace("credentials:\n", "credentials:\n  account_no: { label: Account, secret: false, required: false, profiles: true }\n" +
      "  customer_type: { label: Customer type, secret: false, required: false }\n");
    const core = await testCore({ user: { "echo.yaml": def }, secrets: {
      "echo.default.token": "fakeEchoToken123456", "echo.default.account_no": "11111111-01", "echo.default.customer_type": "P",
      "echo.work.token": "fakeWorkToken123456",
    } });
    expect(core.pipeline.context("echo", "work", GET).account).toEqual({ customer_type: "P" });            // shared field still falls back
    expect(core.pipeline.context("echo", undefined, GET).account).toEqual({ account_no: "11111111-01", customer_type: "P" });
    expect(core.pipeline.context("echo", "default", GET).account).toEqual({ account_no: "11111111-01", customer_type: "P" });
  });

  it("error bodies are redacted before the 2,000-character cut", async () => {
    const key = "fakeEchoToken123456";
    for (const respond of [
      () => ({ status: 400, text: "x".repeat(1990) + key + "y".repeat(500) }),
      () => ({ status: 400, json: { pad: "x".repeat(1975), k: key, more: "y".repeat(500) } }),
    ]) {
      const core = await echoCore({ respond });
      const env = await core.pipeline.call(getItems, GET);
      expect(env.cause).toBe("upstream_error");
      expect(JSON.stringify(env.data)).not.toContain(key.slice(0, 8));
      expect(render(env, {}, core.redactor)).not.toContain(key.slice(0, 8));
    }
  });

  it("ctx.fetch on a multi-host connector without host says to pass host; a module that omits it is plugin_error", async () => {
    const def = `sonbal: 1
id: twohost
kind: http
hosts: { real: https://real.test, paper: https://paper.test }
`;
    const noHost: ConnectorModule = { prepare: async (req) => ({ method: req.method, path: req.path, query: [], headers: {}, shown: {}, meta: {} }) };
    const core = await testCore({ builtin: { "twohost.yaml": def }, builtinModules: { twohost: noHost } });
    const env = await core.pipeline.context("twohost", undefined, GET).fetch({ method: "GET", path: "/t" });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toMatch(/pass host \(one of: real, paper\)/);
    expect(await core.pipeline.context("twohost", undefined, GET).fetch({ method: "GET", host: "paper", path: "/t" })).toMatchObject({ ok: true });
    const prepared = await core.pipeline.call({ connector: "twohost", method: "GET", path: "/q" }, GET);
    expect(prepared).toMatchObject({ ok: false, cause: "plugin_error" }); expect(prepared.error).toMatch(/must set host/);
    expect(core.requests).toHaveLength(1);
  });

  it("read retries take a slot each when a long-window budget exists", async () => {
    const respond = () => ({ status: 503, json: {} });
    const tight = await testCore({ user: { "echo2.yaml": ECHO2 }, config: "limits:\n  echo2: 2/h\n", respond });
    const env = await tight.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true }); expect(env.error).toMatch(/HTTP 503 from echo2/);
    expect(tight.requests).toHaveLength(2);
    const roomy = await testCore({ user: { "echo2.yaml": ECHO2 }, config: "limits:\n  echo2: 5/h\n", respond });
    expect(await roomy.pipeline.call({ connector: "echo2", method: "GET", path: "/x" }, GET)).toMatchObject({ ok: false, cause: "upstream_error", http_status: 503 });
    expect(roomy.requests).toHaveLength(3);
    expect((await roomy.pipeline.call({ connector: "echo2", method: "GET", path: "/y" }, GET)).cause).toBe("rate_limited");   // 3 of 5 used: 2 sends, then out
    expect(roomy.requests).toHaveLength(5);
  });

  it("close() stops timers and watchers", async () => {
    const core = await echoCore(); await core.close();
  });
});

describe("pipeline (module cache default)", () => {
  it("a module prepare without cacheTtl inherits cache.ttl of the definition", async () => {
    const mod: ConnectorModule = { prepare: async (req) => ({ method: "GET", path: req.path, query: [], headers: {}, shown: {}, meta: {} }) };
    const core = await testCore({ builtin: { "echo2.yaml": ECHO2.replace("hosts:", "cache: { ttl: 60 }\nhosts:") }, builtinModules: { echo2: mod } });
    const req: CallerRequest = { connector: "echo2", method: "GET", path: "/v1/x" };
    await core.pipeline.call(req, GET);
    expect((await core.pipeline.call(req, GET)).cached).toBe(true);
    expect(core.requests).toHaveLength(1);
  });
});
