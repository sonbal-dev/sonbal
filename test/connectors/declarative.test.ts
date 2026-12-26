import { beforeEach, describe, expect, it } from "vitest";
import { declarativeModule, fewerThanAsked } from "../../src/connectors/declarative.js";
import { splitPath, toParams } from "../../src/connectors/paths.js";
import { renderTyped } from "../../src/connectors/template.js";
import { parseConnector } from "../../src/connectors/schema.js";
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { CallerRequest, Envelope } from "../../src/core/types.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";

const compile = (text: string): string => text.replace(/\{\{secret\.(\w+)\}\}/g, "@@T:$1@@");
const RES = { status: 200, headers: { get: () => null } };

interface Call { kind: "get" | "send"; path: string; method?: string; params?: Record<string, unknown>; headers?: Record<string, string>; body?: unknown }
function makeCtx() {
  const calls: Call[] = [];
  let ret: Envelope = { ok: true, data: null };
  const ctx = {
    connector: "x", profile: "default", account: {},
    get: async (_c: string, path: string, o: { params?: Record<string, unknown>; headers?: Record<string, string> } = {}) => { calls.push({ kind: "get", path, ...o }); return ret; },
    send: async (_c: string, path: string, method: string, o: { params?: Record<string, unknown>; body?: unknown } = {}) => { calls.push({ kind: "send", path, method, ...o }); return ret; },
    calls, getReturns: (e: Envelope) => { ret = e; },
  };
  return ctx as typeof ctx & ConnectorContext;
}

const XDEF = `sonbal: 1
id: x
kind: http
hosts:
  default: https://api.example.test
  other: https://other.example.test
routes:
  - { prefix: /other, host: other }
credentials:
  api_key: { label: Key, required: true }
  service_key: { label: Service key, required: true }
  key: { label: Path key, required: true }
  acct: { label: Account, profiles: true }
auth:
  - { in: query, name: api_key, value: "{{secret.api_key}}" }
  - { in: header, name: X-Key, value: "{{secret.api_key}}" }
  - { in: path, name: key, value: "{{secret.key}}" }
  - { in: raw_query, name: serviceKey, value: "{{secret.service_key}}" }
defaults:
  params: { file_type: json }
  headers: { accept: application/json }
headers_allowed: [X-Custom]
cache: { ttl: 30 }
tools:
  - name: hl
    description: POST read.
    input: { n: { type: integer }, f: { type: boolean }, s: { type: string } }
    request: { method: POST, path: /info, json: { type: "x", n: "{{ n }}", f: "{{ f }}", s: "id-{{s}}" } }
  - name: put
    description: Writes.
    effect: write
    input: { v: { type: string, required: true } }
    request: { method: PUT, path: "/things/{{v}}", json: { value: "{{v}}", missing: "{{nope}}" } }
  - name: rows
    description: Rows with meta.
    input: { s: { type: string } }
    request: { path: /r }
    result: { rows: items, fields: [a], meta: { note: "n-{{s|default:z}}" } }
`;
const xdef = parseConnector(XDEF, "x");
const m = declarativeModule(xdef.def!, compile);
const fredModule = declarativeModule(parseConnector(FRED_EXAMPLE, "fred").def!, compile);
const req = (o: Partial<CallerRequest> = {}): CallerRequest => ({ connector: "x", method: "GET", path: "/a/{key}", ...o });

let ctx: ReturnType<typeof makeCtx>;
beforeEach(() => { ctx = makeCtx(); });

describe("declarative connector", () => {
  it("test definition is valid", () => { expect(xdef.errors).toEqual([]); });
  it("puts auth in query, header, path and raw query", async () => {
    const p = await m.prepare({ connector: "x", method: "GET", path: "/StatisticSearch/{key}/json", params: { a: "1" } }, ctx);
    expect(p.path).toBe("/StatisticSearch/@@T:key@@/json"); expect(p.query).toContainEqual(["api_key", "@@T:api_key@@"]);
    expect(p.headers["x-key"]).toBe("@@T:api_key@@"); expect(p.rawQuery).toBe("serviceKey=@@T:service_key@@"); expect(p.shown).toEqual({ a: "1", file_type: "json" });
    expect(p.cacheTtl).toBe(30); expect(p.host).toBe("default"); expect(p.headers.accept).toBe("application/json");
  });
  it("lets the caller override defaults, and allows listed headers case-insensitively", async () => {
    const p = await m.prepare(req({ params: { file_type: "xml" }, headers: { "x-CUSTOM": "v" } }), ctx);
    expect(p.shown).toEqual({ file_type: "xml" }); expect(p.headers["x-custom"]).toBe("v");
    const q = await m.prepare(req({ path: "/a/{key}?file_type=csv" }), ctx);
    expect(q.query.filter(([k]) => k === "file_type")).toEqual([["file_type", "csv"]]);
  });
  it("picks the host by route", async () => { expect((await m.prepare(req({ path: "/other/{key}" }), ctx)).host).toBe("other"); });
  it("rejects headers that are not allowed", async () => {
    await expect(m.prepare(req({ headers: { cookie: "x" } }), ctx)).rejects.toMatchObject({ cause: "bad_request" });
  });
  it.each(["https://evil.example/x", "//evil.example/x", "/fapi/../../x", "/a\\b", "/x@evil.example", "/fapi/v1/x#frag", "/a/%2e%2e/b"])("refuses %s", async (path) => {
    await expect(m.prepare(req({ path }), ctx)).rejects.toMatchObject({ cause: "bad_request" });
  });
  it("rejects account on a connector without profiles", async () => {
    await expect(fredModule.prepare(req({ connector: "fred", account: "a" }), ctx)).rejects.toMatchObject({ cause: "bad_request" });
    await expect(m.prepare(req({ account: "a" }), ctx)).resolves.toBeTruthy();
  });
  it("never compiles caller-supplied text", async () => {
    const p = await m.prepare(req({ params: { q: "{{secret.api_key}}" }, headers: { "X-Custom": "{{secret.api_key}}" }, body: { k: "{{secret.api_key}}" }, method: "POST" }), ctx);
    expect(p.query).toContainEqual(["q", "{{secret.api_key}}"]); expect(p.shown.q).toBe("{{secret.api_key}}");
    expect(p.headers["x-custom"]).toBe("{{secret.api_key}}"); expect(JSON.parse(p.body!).k).toBe("{{secret.api_key}}");
    expect(JSON.stringify(p)).not.toContain("@@T:api_key@@\"}");
  });
  it("builds JSON bodies and adds body auth", async () => {
    const def = parseConnector(XDEF.replace("auth:\n", "auth:\n  - { in: body, name: token, value: \"{{secret.api_key}}\" }\n"), "x").def!;
    const p = await declarativeModule(def, compile).prepare(req({ method: "post", body: { a: 1 } }), ctx);
    expect(p.method).toBe("POST"); expect(JSON.parse(p.body!)).toEqual({ a: 1, token: "@@T:api_key@@" }); expect(p.headers["content-type"]).toBe("application/json");
    const s = await declarativeModule(def, compile).prepare(req({ method: "POST", body: "text" }), ctx).catch((e) => e);
    expect(s).toMatchObject({ cause: "bad_request" });
    const n = await m.prepare(req({ method: "POST", body: "text" }), ctx);
    expect(n.body).toBe("text"); expect(n.headers["content-type"]).toBeUndefined();
  });
  it("maps HTTP-200 errors with the errors rules", () => {
    expect(fredModule.softError({ error_code: 400, error_message: "Bad series" }, RES)).toBe("FRED 400: Bad series");
    expect(fredModule.softError({ ok: 1 }, RES)).toBeUndefined();
    expect(fredModule.softError({ error_code: 400 }, RES)).toBe("FRED 400: ?");
  });
  it("tools omit missing inputs and pick rows/fields", async () => {
    ctx.getReturns({ ok: true, data: { observations: [{ date: "2026-11-13", value: "4.1", realtime_start: "x" }] } });
    const env = await fredModule.tools.series!.handler({ series_id: "DGS10" }, ctx);
    expect(ctx.calls[0]!.params).toEqual({ series_id: "DGS10" }); expect(env.data).toEqual([{ date: "2026-11-13", value: "4.1" }]);
  });
  it("tool input errors come back as bad_request", async () => { expect(await fredModule.tools.series!.handler({}, ctx)).toMatchObject({ ok: false, cause: "bad_request" }); });
  it("read tools honour request.method and json, keeping input types", async () => {
    await m.tools.hl!.handler({ n: "5", f: "false", s: "q" }, ctx);
    expect(ctx.calls[0]).toMatchObject({ kind: "send", method: "POST", path: "/info", body: { type: "x", n: 5, f: false, s: "id-q" } });
    await m.tools.hl!.handler({}, ctx);
    expect(ctx.calls[1]!.body).toEqual({ type: "x" });
    expect(renderTyped("{{a|default:3}}", {})).toBe("3");
  });
  it("encodes tool inputs placed in the path", async () => {
    await m.tools.put!.handler({ v: "a?x=1/b" }, ctx);
    expect(ctx.calls[0]!.path).toBe("/things/a%3Fx%3D1%2Fb");
  });
  it("drops caller pairs that collide with query and raw query auth", async () => {
    const p = await m.prepare(req({ params: { api_key: "YOUR_KEY", serviceKey: "K", z: "1" } }), ctx);
    expect(p.query.filter(([k]) => k === "api_key")).toEqual([["api_key", "@@T:api_key@@"]]);
    expect(p.shown).toEqual({ z: "1", file_type: "json" });
  });
  it("sends scalar bodies as JSON", async () => {
    for (const b of [5, true, 0, false]) expect((await m.prepare(req({ method: "POST", body: b }), ctx)).body).toBe(JSON.stringify(b));
    expect((await m.prepare(req({ method: "POST", body: 0 }), ctx)).headers["content-type"]).toBe("application/json");
  });
  it("leaves out an auth item whose optional key is not registered, and keeps it once it is", async () => {
    const def = parseConnector(`sonbal: 1
id: o
kind: http
hosts: { default: https://o.example.test }
credentials:
  k: { label: Optional, required: false }
  r: { label: Required }
auth:
  - { in: header, name: x-opt, value: "{{secret.k}}" }
  - { in: query, name: req, value: "{{secret.r}}" }
`, "o").def!;
    const mod = declarativeModule(def, compile);
    const asked: string[] = [];
    const without = { ...ctx, secretId: (f: string) => { asked.push(f); return undefined; } } as typeof ctx;
    const p = await mod.prepare({ connector: "o", method: "GET", path: "/a" }, without);
    expect(p.headers["x-opt"]).toBeUndefined();
    expect(p.query).toContainEqual(["req", "@@T:r@@"]);             // a required key is always placed (and fails later if missing)
    expect(asked).toEqual(["k"]);
    const withKey = { ...ctx, secretId: (f: string) => `o.default.${f}` } as typeof ctx;
    expect((await mod.prepare({ connector: "o", method: "GET", path: "/a" }, withKey)).headers["x-opt"]).toBe("@@T:k@@");
  });
  it("a connector with two path keys places the one its path names", async () => {
    const two = parseConnector(`sonbal: 1
id: two
kind: http
title: Two
hosts: { default: "https://a.example" }
credentials:
  key: { label: K, required: true }
  sub_key: { label: S, required: false }
auth:
  - { in: path, name: key, value: "{{secret.key}}" }
  - { in: path, name: sub_key, value: "{{secret.sub_key}}" }
`, "two");
    expect(two.errors).toEqual([]);
    const mod = declarativeModule(two.def!, compile);
    expect((await mod.prepare({ connector: "two", method: "GET", path: "/a/{key}/x" }, ctx)).path).toBe("/a/@@T:key@@/x");
    expect((await mod.prepare({ connector: "two", method: "GET", path: "/b/{sub_key}/y" }, ctx)).path).toBe("/b/@@T:sub_key@@/y");
    await expect(mod.prepare({ connector: "two", method: "GET", path: "/c" }, ctx)).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("{key}") });
  });
  it("explains a missing path-auth placeholder", async () => {
    await expect(m.prepare(req({ path: "/a" }), ctx)).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("{key}") });
  });
  it("write tools use send with a rendered JSON body; rows and meta merge", async () => {
    await m.tools.put!.handler({ v: "q" }, ctx);
    expect(ctx.calls[0]).toMatchObject({ kind: "send", method: "PUT", path: "/things/q", body: { value: "q" } });
    ctx.getReturns({ ok: true, data: { items: [{ a: 1, b: 2 }] } });
    const env = await m.tools.rows!.handler({}, ctx);
    expect(env).toMatchObject({ ok: true, data: [{ a: 1 }], note: "n-z" });
    ctx.getReturns({ ok: true, data: { items: 5 } });
    expect(await m.tools.rows!.handler({}, ctx)).toMatchObject({ ok: false, cause: "upstream_error" });
    ctx.getReturns({ ok: false, error: "x" });
    expect(await m.tools.rows!.handler({}, ctx)).toEqual({ ok: false, error: "x" });
  });
});

describe("fewer rows than asked for", () => {
  const input = { market: { type: "string" }, count: { type: "integer", default: 200 }, to: { type: "string" } } as never;
  it("a provider's own most is said, with the argument that goes on", () => {
    expect(fewerThanAsked(input, { count: 500 }, 200)).toMatch(/500 rows were asked for and 200 came.*the argument "to" goes on from there$/);
    expect(fewerThanAsked({ limit: { type: "integer" } } as never, { limit: "5000" }, 1000)).toMatch(/there may be more$/);
  });
  it("a list that simply ended, one that is whole, and a count nobody gave say nothing", () => {
    for (const [args, given] of [[{ count: 500 }, 137], [{ count: 200 }, 200], [{}, 200], [{ count: 30 }, 0], [{ count: 100 }, 20], [{ count: "many" }, 200]] as const) expect(fewerThanAsked(input, args, given), JSON.stringify([args, given])).toBeUndefined();
  });
});

describe("paths", () => {
  it("flattens params and splits inline queries", () => {
    expect(toParams({ a: [1, 2], b: null, c: true })).toEqual([["a", "1"], ["a", "2"], ["c", "true"]]);
    expect(splitPath("x?y=%20z", { a: 1 })).toEqual({ path: "/x", params: [["y", " z"], ["a", "1"]] });
    expect(() => splitPath("  ")).toThrow();
  });
});
