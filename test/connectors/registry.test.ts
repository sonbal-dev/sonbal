import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { Registry, resolveBuiltinDir } from "../../src/connectors/registry.js";
import { AuditLog } from "../../src/core/audit.js";
import { ConfigStore, DEFAULT_CONFIG } from "../../src/core/config.js";
import { EffectIndex } from "../../src/core/effects.js";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import { Notices } from "../../src/core/notices.js";
import { Redactor } from "../../src/core/redact.js";
import { SecretBroker } from "../../src/core/secrets.js";
import { Vault } from "../../src/core/vault.js";
import { fakeClock } from "../helpers/clock.js";
import { ECHO, FRED_EXAMPLE } from "../helpers/fixtures.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { waitFor } from "../helpers/wait.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const key = randomBytes(32);
const mk: MasterKeyProvider = { kind: "env", load: async () => key, create: async () => key };

let userDir: string;
let vault: Vault;
let effects: EffectIndex;
let notices: Notices;
let r: Registry;
const open: Registry[] = [];

function put(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const f = join(dir, name);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  }
}

function registry(o: { builtin?: Record<string, string>; user?: Record<string, string>; config?: string; modules?: Record<string, ConnectorModule>; reserved?: string[] } = {}): Registry {
  const root = tmpDir("reg-test-");
  const builtinDir = join(root, "builtin");
  userDir = join(root, "user");
  put(builtinDir, o.builtin ?? {});
  put(userDir, o.user ?? {});
  const cfg = join(root, "config.yaml");
  if (o.config !== undefined) writeFileSync(cfg, o.config);
  const reg = new Registry({
    builtinDir, userDir, builtinModules: o.modules ?? {}, config: new ConfigStore(cfg), vault,
    broker: new SecretBroker(vault, notices, audit, redactor, () => []), notices, effects, ...(o.reserved ? { reservedToolNames: o.reserved } : {}),
  });
  open.push(reg);
  return reg;
}

let audit: AuditLog;
let redactor: Redactor;

beforeEach(async () => {
  const p = tmpHome(), clock = fakeClock();
  redactor = new Redactor();
  vault = await Vault.open(p, mk, redactor, clock);
  notices = new Notices(p, clock, async () => {});
  audit = new AuditLog(p, () => DEFAULT_CONFIG, redactor, clock);
  effects = new EffectIndex();
  r = registry({ builtin: { "fred.yaml": FRED_EXAMPLE } });
});

afterEach(() => {
  for (const x of open.splice(0)) x.close();
});

describe("registry", () => {
  it("loads built-ins and user connectors, user wins on the same id", () => {
    const r2 = registry({ builtin: { "fred.yaml": FRED_EXAMPLE }, user: { "fred.yaml": FRED_EXAMPLE.replace("FRED (St. Louis Fed)", "My FRED") } });
    expect(r2.get("fred")!.def.title).toBe("My FRED"); expect(r2.get("fred")!.overridesBuiltin).toBe(true);
    expect(r2.allDefs().filter((d) => d.def.id === "fred")).toHaveLength(2);
  });
  it("keeps the previous definition when a user file breaks", async () => {
    const r2 = registry({ user: { "echo.yaml": ECHO } }); r2.watch();
    writeFileSync(join(userDir, "echo.yaml"), "sonbal: 1\nid: echo\nkind: http\ntitle: a: b\n");
    await waitFor(() => r2.errors().length > 0); expect(r2.get("echo")!.def.title).toBe("Echo"); expect(r2.errors()[0]!.line).toBe(4);
    await waitFor(() => notices.list().some((n) => n.kind === "connector_invalid"));
  });
  it("disabled connectors are hidden but still floor effects", () => {
    const r2 = registry({ builtin: { "fred.yaml": FRED_EXAMPLE }, config: "connectors:\n  disabled: [fred]\n" });
    expect(r2.list().map((c) => c.def.id)).not.toContain("fred"); expect(r2.allDefs().map((d) => d.def.id)).toContain("fred");
    expect(r2.get("fred")).toBeUndefined();
  });
  it("feeds every definition, overridden ones included, to the effect index", () => {
    const money = FRED_EXAMPLE.replace("kind: http", "kind: http\nmoney: true");
    registry({ builtin: { "fred.yaml": money }, user: { "fred.yaml": FRED_EXAMPLE } });
    expect(effects.isMoney("https://api.stlouisfed.org")).toBe(true);
  });
  it("add validates, writes and returns tools", () => {
    expect(r.add("echo", ECHO)).toMatchObject({ ok: true, tools: ["echo_ping", "echo_post"] }); expect(existsSync(join(userDir, "echo.yaml"))).toBe(true);
    expect(r.add("bad", "sonbal: 1\nid: bad\n")).toMatchObject({ ok: false }); expect(existsSync(join(userDir, "bad.yaml"))).toBe(false);
    expect(r.get("echo")).toBeDefined();
  });
  it("add accepts an object, warns about missing keys and about overriding a built-in", () => {
    const res = r.add("echo", { sonbal: 1, id: "echo", kind: "http", hosts: { default: "https://echo.test" }, credentials: { token: { label: "Token" } } });
    expect(res).toMatchObject({ ok: true }); if (res.ok) expect(res.warnings.join("\n")).toMatch(/secret_request/);
    const over = r.add("fred", FRED_EXAMPLE); expect(over.ok && over.warnings.join("\n")).toMatch(/built-in/);
    expect(r.get("fred")!.overridesBuiltin).toBe(true);
    expect(r.add("Bad-Id", ECHO)).toMatchObject({ ok: false });
  });
  it("add rejects plugin and mcp kinds with a line number", () => {
    const res = r.add("p", "sonbal: 1\nid: p\nkind: plugin\ntitle: P\nhosts: {}\nruntime: node\nentry: index.ts\n");
    expect(res).toMatchObject({ ok: false, errors: [{ line: 3, message: expect.stringMatching(/stage 2/) }] });
  });
  it("remove refuses built-ins with a hint", () => {
    expect(r.remove("fred")).toMatchObject({ ok: false, message: expect.stringMatching(/connectors\.disabled/) });
    expect(r.remove("nothing")).toMatchObject({ ok: false });
  });
  it("remove deletes a user connector and restores the built-in it overrode", () => {
    const r2 = registry({ builtin: { "fred.yaml": FRED_EXAMPLE }, user: { "fred.yaml": FRED_EXAMPLE.replace("FRED (St. Louis Fed)", "My FRED"), "echo/connector.yaml": ECHO } });
    expect(r2.get("echo")).toBeDefined();
    expect(r2.remove("echo")).toMatchObject({ ok: true }); expect(r2.get("echo")).toBeUndefined(); expect(existsSync(join(userDir, "echo"))).toBe(false);
    expect(r2.remove("fred")).toMatchObject({ ok: true }); expect(r2.get("fred")!.def.title).toBe("FRED (St. Louis Fed)");
  });
  it("emits changed after a new file appears", async () => {
    let n = 0; r.on("changed", () => n++); r.watch(); writeFileSync(join(userDir, "echo.yaml"), ECHO); await waitFor(() => n > 0);
    expect(r.get("echo")).toBeDefined();
  });
  it("emits changed when connectors.disabled changes", async () => {
    const root = tmpDir("reg-cfg-"); const cfg = join(root, "config.yaml");
    const store = new ConfigStore(cfg);
    const r2 = new Registry({ builtinDir: join(root, "b"), userDir: join(root, "u"), builtinModules: {}, config: store, vault,
      broker: new SecretBroker(vault, notices, audit, redactor, () => []), notices, effects });
    open.push(r2); put(join(root, "b"), { "fred.yaml": FRED_EXAMPLE }); r2.load(); r2.watch();
    let n = 0; r2.on("changed", () => n++);
    writeFileSync(cfg, "connectors:\n  disabled: [fred]\n"); store.reload();
    expect(n).toBe(1); expect(r2.get("fred")).toBeUndefined();
  });
  it("removing a user file drops the connector", async () => {
    const r2 = registry({ user: { "echo.yaml": ECHO } }); r2.watch();
    rmSync(join(userDir, "echo.yaml")); await waitFor(() => r2.get("echo") === undefined);
  });
  it("refuses user plugins in stage 1", () => {
    const r2 = registry({ user: { "p.yaml": "sonbal: 1\nid: p\nkind: plugin\ntitle: P\nhosts: {}\nruntime: node\nentry: index.ts\n",
    } });
    const msgs = r2.errors().map((e) => e.message).join("\n"); expect(msgs).toMatch(/stage 2/);
    expect(r2.get("p")).toBeUndefined();
  });
  it("one broken file does not hide the others", () => {
    const r2 = registry({ user: { "echo.yaml": ECHO, "broken.yaml": "sonbal: 1\nid: other\nkind: http\n" } });
    expect(r2.get("echo")).toBeDefined(); expect(r2.errors().some((e) => e.id === "broken")).toBe(true);
  });
  it("usable reflects registered credentials", async () => {
    expect(r.usable("fred")).toBe(false);
    await vault.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true }); expect(r.usable("fred")).toBe(true);
    r.add("echo", ECHO); expect(r.usable("echo")).toBe(false);
    r.add("open", "sonbal: 1\nid: open\nkind: http\nhosts:\n  default: https://open.test\n"); expect(r.usable("open")).toBe(true);
    expect(r.usable("missing")).toBe(false);
  });
  it("merges a code module with the declarative connector, module first", () => {
    const code: ConnectorModule = { softError: () => "from module", tools: { ping: { description: "code ping", handler: async () => ({ ok: true }) }, extra: { description: "x", handler: async () => ({ ok: true }) } } };
    const r2 = registry({ builtin: { "echo.yaml": ECHO }, modules: { echo: code } });
    const m = r2.get("echo")!.module;
    expect(m.prepare).toBeTypeOf("function"); expect(m.softError!({}, { status: 200, headers: { get: () => null } })).toBe("from module");
    expect(m.tools!.ping!.description).toBe("code ping"); expect(Object.keys(m.tools!).sort()).toEqual(["extra", "ping", "post"]);
  });
  it("records a watcher that cannot start and registers the config listener once", async () => {
    const root = tmpDir("reg-bad-"); const blocker = join(root, "file"); writeFileSync(blocker, "x");
    const store = new ConfigStore(join(root, "config.yaml"));
    const r2 = new Registry({ builtinDir: join(root, "b"), userDir: join(blocker, "sub"), builtinModules: {}, config: store, vault,
      broker: new SecretBroker(vault, notices, audit, redactor, () => []), notices, effects });
    open.push(r2); r2.watch(); r2.watch();
    expect(r2.errors().some((e) => /cannot watch/.test(e.message))).toBe(true);
    expect(store.listenerCount("change")).toBe(1);
    await waitFor(() => notices.list().some((n) => /cannot watch/.test(n.message)));
    r2.close(); expect(store.listenerCount("change")).toBe(0);
  });
  it("re-arms the watcher on a later load once the folder is usable", () => {
    const root = tmpDir("reg-rearm-"); const blocker = join(root, "file"); writeFileSync(blocker, "x");
    const r2 = new Registry({ builtinDir: join(root, "b"), userDir: join(blocker, "sub"), builtinModules: {}, config: new ConfigStore(join(root, "c.yaml")), vault,
      broker: new SecretBroker(vault, notices, audit, redactor, () => []), notices, effects });
    open.push(r2); r2.watch(); expect(r2.errors()).toHaveLength(1);
    rmSync(blocker); r2.load(); expect(r2.errors()).toHaveLength(0);
  });
  it("does not expose colliding tool names and reports them", () => {
    const mk2 = (id: string, tool: string) => `sonbal: 1\nid: ${id}\nkind: http\nhosts:\n  default: https://${id}.test\ntools:\n  - { name: ${tool}, description: d, request: { path: /x } }\n`;
    const r2 = registry({ builtin: { "a.yaml": mk2("a", "b_c") }, user: { "a_b.yaml": mk2("a_b", "c"), "secret.yaml": mk2("secret", "request") }, reserved: ["secret_request"] });
    expect(r2.exposedTools().map((t) => t.name).sort()).toEqual(["a_b_c"]);
    expect(r2.exposedTools()[0]!.id).toBe("a");
    const msgs = r2.errors().map((e) => `${e.id}:${e.message}`).join("\n");
    expect(msgs).toMatch(/a_b:tool a_b_c is not exposed/); expect(msgs).toMatch(/secret:tool secret_request is not exposed/);
    const res = r2.add("secret", mk2("secret", "request")); expect(res).toMatchObject({ ok: true, tools: [] });
    if (res.ok) expect(res.warnings.join("\n")).toMatch(/not exposed/);
  });
  it("add warns when the id is disabled or keeps built-in code", () => {
    const r2 = registry({ builtin: { "echo.yaml": ECHO }, config: "connectors:\n  disabled: [echo]\n", modules: { echo: {} } });
    const res = r2.add("echo", ECHO); expect(res.ok).toBe(true);
    if (res.ok) { const w = res.warnings.join("\n"); expect(w).toMatch(/disabled in config/); expect(w).not.toMatch(/secret_request/); expect(w).toMatch(/keeps the built-in code for "echo"/); }
  });
  it("resolves a built-in folder path",() => { expect(resolveBuiltinDir()).toMatch(/connectors$/); });
});

describe("registry: kind mcp", () => {
  it("loads an mcp definition from the user folder; without a module factory it has no tools", () => {
    const r2 = registry({ user: { "fx.yaml": "sonbal: 1\nid: fx\nkind: mcp\ntitle: F\ntransport: stdio\ncommand: node\n" } });
    expect(r2.errors()).toEqual([]);
    expect(r2.get("fx")!.def.kind).toBe("mcp");
    expect(r2.exposedTools().filter((e) => e.id === "fx")).toEqual([]);
  });
});
