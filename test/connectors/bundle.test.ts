import { describe, expect, it } from "vitest";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { firstOk } from "../../src/connectors/bundle.js";
import { parseConnector } from "../../src/connectors/schema.js";
import { DEFAULT_CONFIG, parseConfig } from "../../src/core/config.js";
import type { Core } from "../../src/core/index.js";
import type { Envelope } from "../../src/core/types.js";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import type { Toolset } from "../../src/mcp/toolset.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { ECHO, ECHO2, GET, REPO_CONNECTORS, type TestCoreOptions } from "../helpers/test-core.js";

/** A test-only bundle definition: its tools come from the `demo` code module below. */
const bundle = (members: string[], id = "demo", extra = ""): string =>
  `sonbal: 1\nid: ${id}\nkind: bundle\ntitle: Demo\ncategory: demo\nnotes: Pings echo services.\nmembers: [${members.join(", ")}]\n${extra}`;

const demo: ConnectorModule = {
  tools: {
    pick: {
      description: "Ping the first echo service that answers.",
      handler: (_args, ctx) => firstOk(ctx, ctx.sources("demo", ["echo", "echo2"]), (c) => ctx.get(c, "/v1/ping")),
    },
  },
};

const KEY = { "echo.default.token": "fakeEchoToken123456" };

function coreTools(toolset: Toolset, core: Core): void {
  const links = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: async () => true, adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
}

const open = (o: TestCoreOptions) => connect({ core: { builtinModules: { demo }, ...o }, register: coreTools });
type Session = Awaited<ReturnType<typeof open>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (s: Session, name: string, args: Record<string, unknown> = {}): Promise<any> => JSON.parse(text(await s.call(name, args)));
const ALL = { "echo.yaml": ECHO, "echo2.yaml": ECHO2, "demo.yaml": bundle(["echo", "echo2"]) };
const byHost = (fails: Record<string, number>) => (r: { url: URL }) =>
  (Object.hasOwn(fails, r.url.hostname) ? { status: fails[r.url.hostname]!, json: { msg: `no from ${r.url.hostname}` } } : undefined);

describe("bundle connectors (brief)", () => {
  it("a bundle loads without hosts, exposes its module tools and is usable when a member is", async () => {
    const s = await open({ user: ALL });
    const c = s.core.registry.get("demo")!;
    expect(c.def).toMatchObject({ kind: "bundle", members: ["echo", "echo2"], hosts: {} });
    expect(s.core.registry.errors()).toEqual([]);
    expect(s.core.registry.usable("demo")).toBe(true);           // echo2 needs no key
    expect((await s.client.listTools()).tools.map((t) => t.name)).toContain("demo_pick");

    const only = await open({ user: { "echo.yaml": ECHO, "demo.yaml": bundle(["echo"]) } });
    expect(only.core.registry.usable("demo")).toBe(false);
    expect((await only.client.listTools()).tools.map((t) => t.name)).not.toContain("demo_pick");
    await only.core.vault.set("echo", "default", "token", "fakeEchoToken123456", { source: "cli", secret: true });
    expect(only.core.registry.usable("demo")).toBe(true);
  });

  it("bundle with no usable member: not_configured with secret_request for the first source", async () => {
    const s = await open({ user: { "echo.yaml": ECHO, "demo.yaml": bundle(["echo"]) } });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: false, cause: "not_configured", next_steps: [expect.stringMatching(/^secret_request\("echo"\) opens a page/)], alternatives: ["echo"] });
    expect(env.error).toMatch(/echo/);
    expect(env.tried).toBeUndefined();
    expect(s.core.requests).toHaveLength(0);
  });

  it("firstOk returns the first success and records earlier failures in tried", async () => {
    const s = await open({ user: ALL, secrets: KEY, respond: byHost({ "echo.test": 429 }) });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: true, connector: "echo2", source: "Echo 2" });
    expect(env.tried).toEqual([{ connector: "echo", cause: "rate_limited", error: "HTTP 429 from echo: no from echo.test" }]);
    expect(s.core.requests.map((r) => r.url.hostname)).toEqual(["echo.test", "echo2.test"]);
  });

  it("firstOk with every source failing returns ok:false and every attempt", async () => {
    const s = await open({ user: ALL, secrets: KEY, respond: byHost({ "echo.test": 429, "echo2.test": 404 }) });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", connector: "echo2", http_status: 404 });
    expect(env.tried).toEqual([
      { connector: "echo", cause: "rate_limited", error: "HTTP 429 from echo: no from echo.test" },
      { connector: "echo2", cause: "upstream_error", error: "HTTP 404 from echo2: no from echo2.test" },
    ]);
  });

  it("config sources reorders the attempts", async () => {
    const s = await open({ user: ALL, secrets: KEY, config: "sources:\n  demo: [echo2, echo]\n", respond: byHost({ "echo2.test": 404 }) });
    const env = await call(s, "demo_pick");
    expect(s.core.requests.map((r) => r.url.hostname)).toEqual(["echo2.test", "echo.test"]);
    expect(env).toMatchObject({ ok: true, connector: "echo", source: "Echo" });
    expect(env.tried).toEqual([{ connector: "echo2", cause: "upstream_error", error: "HTTP 404 from echo2: no from echo2.test" }]);
  });
});

describe("bundle connectors (edges)", () => {
  it("a success on the first source carries no tried", async () => {
    const s = await open({ user: ALL, secrets: KEY });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: true, connector: "echo" });
    expect(env.tried).toBeUndefined();
  });

  it("in a bundle, sources uses the bundle's own category, keeps only members and names what it left out", async () => {
    const s = await open({
      user: { ...ALL, "echo3.yaml": ECHO2.replace(/echo2/g, "echo3"), "demo.yaml": bundle(["echo", "echo2"]) },
      config: "sources:\n  demo: [nope, echo3, echo2, echo2, echo]\nconnectors:\n  disabled: [echo]\n",
    });
    const ctx = s.core.pipeline.context("demo", undefined, GET);
    for (const category of ["demo", "other"]) {      // a bundle always reads sources.<its category>
      const order = ctx.sources(category, ["echo3"]);
      expect([...order]).toEqual(["echo2"]);
      expect(order.ignored).toEqual(["nope", "echo3", "echo"]);   // unknown, not a member, disabled
    }
    // without a config entry the code's fallback is filtered the same way
    const plain = await open({ user: { ...ALL, "echo3.yaml": ECHO2.replace(/echo2/g, "echo3") } });
    const order = plain.core.pipeline.context("demo", undefined, GET).sources("demo", ["echo3", "echo2"]);
    expect([...order]).toEqual(["echo2"]);
    expect(order.ignored).toEqual(["echo3"]);
    expect(ctx.usable("echo2")).toBe(true);
    expect(ctx.usable("echo")).toBe(false);
    expect(ctx.usable("demo")).toBe(true);
  });

  it("outside a bundle, sources uses the given category and drops only unknown or disabled connectors", async () => {
    const s = await open({ user: ALL, config: "connectors:\n  disabled: [echo]\n" });
    const order = s.core.pipeline.context("echo2", undefined, GET).sources("other", ["echo2", "missing", "echo"]);
    expect([...order]).toEqual(["echo2"]);
    expect(order.ignored).toEqual(["missing", "echo"]);
  });

  it("a configured non-member is never called and is reported in sources_ignored", async () => {
    const s = await open({ user: ALL, secrets: KEY, config: "sources:\n  demo: [binance, echo2]\n" });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: true, connector: "echo2", sources_ignored: ["binance"] });
    expect(s.core.requests.map((r) => r.url.hostname)).toEqual(["echo2.test"]);

    // a loaded connector that is not a member is left out too
    const t = await open({ user: { ...ALL, "demo.yaml": bundle(["echo2"]) }, secrets: KEY, config: "sources:\n  demo: [echo, echo2]\n" });
    const env2 = await call(t, "demo_pick");
    expect(env2).toMatchObject({ ok: true, connector: "echo2", sources_ignored: ["echo"] });
    expect(t.core.requests.map((r) => r.url.hostname)).toEqual(["echo2.test"]);

    const d = await call(t, "describe", { connector: "demo" });
    expect(d.data).toMatchObject({ sources_config: ["echo2"], sources_ignored: ["echo"] });
  });

  it("a source without keys is skipped as not_configured in tried, with secret_request when all fail", async () => {
    const s = await open({ user: ALL });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: true, connector: "echo2" });
    expect(env.tried).toEqual([{ connector: "echo", cause: "not_configured" }]);
    expect(s.core.requests.map((r) => r.url.hostname)).toEqual(["echo2.test"]);

    const f = await open({ user: ALL, respond: byHost({ "echo2.test": 404 }) });
    const failed = await call(f, "demo_pick");
    expect(failed).toMatchObject({ ok: false, cause: "upstream_error", connector: "echo2" });
    expect(failed.tried).toEqual([{ connector: "echo", cause: "not_configured" }, { connector: "echo2", cause: "upstream_error", error: "HTTP 404 from echo2: no from echo2.test" }]);
    expect(failed.next_steps).toContainEqual(expect.stringMatching(/^secret_request\("echo"\) opens a page/));
  });

  it("when every source fails, alternatives leave out the sources already tried", async () => {
    const s = await open({ user: ALL, secrets: KEY, config: "sources:\n  demo: [echo2, echo]\n", respond: byHost({ "echo2.test": 404, "echo.test": 429 }) });
    const env = await call(s, "demo_pick");
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", connector: "echo" });   // the pipeline offered echo2 as echo's alternative
    expect(env.tried.map((t: { connector: string }) => t.connector)).toEqual(["echo2", "echo"]);
    expect(env.alternatives).toBeUndefined();

    const ctx = { usable: () => true } as unknown as ConnectorContext;
    const out = await firstOk(ctx, ["a"], async () => ({ ok: false, cause: "rate_limited", alternatives: ["a", "z"] }));
    expect(out.alternatives).toEqual(["z"]);
  });

  it("firstOk stops at outcome_unknown, needs_approval and blocked_by_policy", async () => {
    const ctx = { usable: () => true } as unknown as ConnectorContext;
    for (const cause of ["outcome_unknown", "needs_approval", "blocked_by_policy"]) {
      const seen: string[] = [];
      const env = await firstOk(ctx, ["a", "b"], async (c): Promise<Envelope> => {
        seen.push(c);
        return c === "a" ? { ok: false, cause, error: "stop here" } : { ok: true };
      });
      expect(seen).toEqual(["a"]);
      expect(env).toMatchObject({ ok: false, cause, tried: [{ connector: "a", cause, error: "stop here" }] });
    }
  });

  it("duplicate members are a format error with a line number", () => {
    const r = parseConnector(bundle(["echo", "echo2", "echo"]), "demo");
    expect(r.def).toBeUndefined();
    expect(r.errors).toEqual([expect.objectContaining({ line: 7, message: expect.stringMatching(/member "echo" is listed more than once/) })]);
  });

  it("firstOk skips unusable sources and records a thrown call as plugin_error, its message whole", async () => {
    const usable = new Set(["a", "b", "c"]);
    const ctx = { usable: (id: string) => usable.has(id) } as unknown as ConnectorContext;
    const seen: string[] = [];
    const longThrow = `boom ${"k".repeat(1000)}`;
    const env = await firstOk(ctx, ["skip", "a", "b", "c"], async (c): Promise<Envelope> => {
      seen.push(c);
      if (c === "a") throw new Error(longThrow);
      if (c === "b") return { ok: false, cause: "upstream_error", error: "x".repeat(1000) };
      return { ok: true, connector: c, data: 1 };
    });
    expect(seen).toEqual(["a", "b", "c"]);
    expect(env).toMatchObject({ ok: true, connector: "c" });
    const tried = env.tried as Array<{ connector: string; cause?: string; error?: string }>;
    expect(tried.map((t) => [t.connector, t.cause])).toEqual([["skip", "not_configured"], ["a", "plugin_error"], ["b", "upstream_error"]]);
    expect(tried[1]!.error).toContain(longThrow);                     // never cut before the renderer redacts it
    expect(tried[2]!.error!.length).toBeLessThanOrEqual(300);          // envelope errors are already redacted

    const none = await firstOk(ctx, [], async () => ({ ok: true }));
    expect(none).toMatchObject({ ok: false, cause: "not_configured" });
  });

  it("get and send on a bundle are bad_request naming its members and tools", async () => {
    const s = await open({ user: ALL, secrets: KEY });
    for (const env of [await call(s, "get", { connector: "demo", path: "/v1/ping" }), await call(s, "send", { connector: "demo", path: "/v1/x", method: "POST" })]) {
      expect(env).toMatchObject({ ok: false, cause: "bad_request" });
      expect(env.error).toBe("demo is a bundle of echo, echo2; call its tools (demo_pick)");
    }
    expect(s.core.requests).toHaveLength(0);
  });

  it("status, describe, find and secret_request understand a bundle", async () => {
    const s = await open({ user: { "echo.yaml": ECHO, "demo.yaml": bundle(["echo", "nope"]) } });
    const st = await call(s, "status", { connector: "demo" });
    expect(st).toMatchObject({ ok: true, data: { connector: "demo", kind: "bundle", usable: false } });
    expect(st.data.health).toMatch(/bundle/);
    expect(s.core.requests).toHaveLength(0);

    const d = await call(s, "describe", { connector: "demo" });
    expect(d.data).toMatchObject({ id: "demo", kind: "bundle", usable: false });
    expect(d.data.members).toEqual([{ id: "echo", title: "Echo", usable: false }, { id: "nope", known: false, usable: false }]);
    expect(d.data.tools.map((t: { name: string }) => t.name)).toEqual(["demo_pick"]);
    expect(d.data.hosts).toBeUndefined();
    expect(d.next_steps).toEqual(['secret_request("echo") asks the user for the keys of echo, a member of demo.']);

    const f = await call(s, "find", { query: "echo", kind: "connector" });
    expect(f.data.map((e: { id: string }) => e.id)).toContain("demo");

    const sr = await call(s, "secret_request", { connector: "demo" });
    expect(sr).toMatchObject({ ok: false, cause: "bad_request", next_steps: ['secret_request("echo")'] });
    expect(sr.error).toMatch(/bundle/);
  });

  it("connector_add of a bundle warns about missing code, unknown members and keys", async () => {
    const s = await open({ user: { "echo.yaml": ECHO } });
    const r = s.core.registry.add("pack", bundle(["echo", "gone"], "pack"));
    expect(r.ok).toBe(true);
    const warnings = r.ok ? r.warnings.join(" | ") : "";
    expect(warnings).toMatch(/no tools/);
    expect(warnings).toMatch(/Members not available \(unknown or disabled\): gone/);
    expect(warnings).toMatch(/None of the members of pack \(echo, gone\) is usable yet/);
  });

  it("a bundle is never another connector's alternative", async () => {
    const s = await open({ user: ALL, secrets: KEY, respond: () => ({ status: 429, headers: { "retry-after": "120" }, json: {} }) });
    const env = await s.core.pipeline.call({ connector: "echo", method: "GET", path: "/v1/ping" }, GET);
    expect(env).toMatchObject({ cause: "rate_limited", alternatives: ["echo2"] });
  });

  it("usable follows nested bundles and stops on a cycle", async () => {
    const s = await open({ user: { "echo2.yaml": ECHO2, "one.yaml": bundle(["two"], "one"), "two.yaml": bundle(["one", "echo2"], "two"),
      "loop1.yaml": bundle(["loop2"], "loop1"), "loop2.yaml": bundle(["loop1"], "loop2") } });
    expect(s.core.registry.usable("one")).toBe(true);
    expect(s.core.registry.usable("loop1")).toBe(false);
  });

  it("the format checks bundles", () => {
    const err = (text: string): string => parseConnector(text, "demo").errors.map((e) => e.message).join("; ");
    expect(parseConnector(bundle(["echo"]), "demo").errors).toEqual([]);
    expect(err("sonbal: 1\nid: demo\nkind: bundle\n")).toMatch(/members/);
    expect(err(bundle([]))).toMatch(/members/);
    expect(err(bundle(["Bad-Id"]))).toMatch(/members/);
    expect(err(bundle(["demo"]))).toMatch(/itself/);
    expect(err(bundle(["echo"], "demo", "hosts:\n  default: https://x.test\n"))).toMatch(/hosts/);
    expect(err(bundle(["echo"], "demo", "credentials:\n  k: { label: K }\n"))).toMatch(/credentials/);
    expect(err(bundle(["echo"], "demo", "auth:\n  - { in: query, name: k, value: v }\n"))).toMatch(/auth/);
    expect(err(bundle(["echo"], "demo", "tools:\n  - { name: t, description: d, request: { path: /x } }\n"))).toMatch(/tools/);
    expect(err(ECHO2.replace("id: echo2", "id: demo") + "members: [echo]\n")).toMatch(/members/);
    expect(err(ECHO2.replace("id: echo2", "id: demo").replace(/hosts:[\s\S]*$/, ""))).toMatch(/at least one host/);
  });

  it("a user file cannot turn a built-in bundle with code into an http connector", async () => {
    const s = await open({ builtin: { "demo.yaml": bundle(["echo2"]) }, user: { "echo2.yaml": ECHO2, "demo.yaml": ECHO2.replace("id: echo2", "id: demo") } });
    expect(s.core.registry.get("demo")!.def.kind).toBe("bundle");
    expect(s.core.registry.errors().map((e) => e.message).join("; ")).toMatch(/kind must stay bundle/);
  });

  it("config takes a sources section", () => {
    expect(DEFAULT_CONFIG.sources).toEqual({});
    const r = parseConfig("sources:\n  macro: [fred, ecos]\n");
    expect("config" in r && r.config.sources).toEqual({ macro: ["fred", "ecos"] });
    expect("errors" in parseConfig("sources:\n  macro: fred\n")).toBe(true);
  });

  it("describe says per built-in bundle whether sources applies, and warns when a sources entry has no effect", async () => {
    const s = await connect({
      core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, config: "sources:\n  macro: [ecos, fred]\n  crypto: [okx]\n  equity: [tiingo, yahoo]\n" },
      register: coreTools,
    });
    const eq = (await call(s, "describe", { connector: "equity" })).data;
    expect(eq.source_order).toMatch(/first that succeeds/);
    expect(eq.source_order).toMatch(/sources\.equity in the config file changes the order/);
    expect(eq.sources_config).toEqual(["tiingo", "yahoo"]);
    expect(eq.warnings).toBeUndefined();
    const mac = (await call(s, "describe", { connector: "macro" })).data;
    expect(mac.source_order).toMatch(/shape of series_id/);
    expect(mac.source_order).toMatch(/sources\.macro in the config file has no effect/);
    expect(mac.source_order).not.toMatch(/first that succeeds/);
    expect(mac.sources_config).toBeUndefined();
    expect(mac.warnings).toEqual([expect.stringMatching(/^sources\.macro is set in the config file but has no effect/)]);
    const cr = (await call(s, "describe", { connector: "crypto" })).data;
    expect(cr.source_order).toMatch(/in parallel/);
    expect(cr.warnings).toEqual([expect.stringMatching(/^sources\.crypto is set/)]);
    // without an entry there is nothing to warn about
    const plain = await connect({ core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES }, register: coreTools });
    expect((await call(plain, "describe", { connector: "macro" })).data.warnings).toBeUndefined();
  });

  it("help describes kind bundle and members", () => {
    const h = HELP_TOPICS["connector-format"]!;
    expect(h).toMatch(/kind: bundle/);
    expect(h).toMatch(/\| members \|/);
    expect(HELP_TOPICS.accounts).toContain("a broker app key per securities account");
  });
});
