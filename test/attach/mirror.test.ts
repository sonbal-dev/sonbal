// The settings mirror (design 6.9): the hub builds a copy of its settings; the PC writes them into its own files.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stuck } from "../helpers/stuck-state.js";
import { applyMirror, MIRROR_MARKER, mirrorFile, type Mirror } from "../../src/attach/mirror.js";
import { DEFAULT_TRADE_SETTINGS } from "../../src/core/trade-settings.js";
import { Redactor } from "../../src/core/redact.js";
import { buildMirror, startMirrorBroadcast } from "../../src/server/mirror.js";
import { JobHub, type JobTimers } from "../../src/server/jobs.js";
import { testCore } from "../helpers/test-core.js";
import { ECHO2 } from "../helpers/test-core.js";

vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
const DEF = (id: string): string => `sonbal: 1\nid: ${id}\nkind: http\ntitle: ${id}\nhosts: { main: https://api.example.test }\n`;
const HUB_CONFIG = "# hub settings\nserver:\n  enabled: true\n  public_url: https://sonbal.example.com\nfiles:\n  save: listed\n  dirs: [/hub/only]\npolicy:\n  writes: deny\n";
const PC_CONFIG = "# pc file\nhub:\n  url: http://127.0.0.1:7662\nfiles:\n  dirs: [/pc/own]\nadmin:\n  port: 7700\n";

function mirror(over: Partial<Mirror> = {}): Mirror {
  return { config_text: HUB_CONFIG, trade_settings: { ...DEFAULT_TRADE_SETTINGS, approval: "deny" }, locks: { "policy.writes": "deny" }, connectors: { hubconn: DEF("hubconn") }, web_rules: {}, at: "2026-11-20T00:00:00.000Z", ...over };
}

describe("applyMirror", () => {
  it("writes go through writeDurable", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    stuck.writes.length = 0;
    await applyMirror(pc, mirror());
    expect(stuck.writes).toEqual(expect.arrayContaining([pc.paths.config, mirrorFile(pc.paths), join(pc.paths.connectors, "hubconn.yaml")]));
  });

  it("changes the PC's effective config, trade settings and locks, keeping machine-local sections", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    const r = await applyMirror(pc, mirror());
    expect(r.changed.sort()).toEqual(["config", "connectors", "locks", "trade_settings"]);
    const cfg = pc.config.get();
    expect(cfg.files.save).toBe("listed");
    expect(cfg.policy.writes).toBe("deny");
    expect(cfg.server.enabled).toBe(false);
    expect(cfg.hub.url).toBe("http://127.0.0.1:7662");
    expect(cfg.files.dirs).toEqual(["/pc/own"]);
    expect(cfg.admin.port).toBe(7700);
    expect(readFileSync(pc.paths.config, "utf8")).toContain("# hub settings");
    expect(pc.tradeSettings.get().approval).toBe("deny");
    expect(pc.locks.get()).toEqual({ "policy.writes": "deny" });
    expect(JSON.parse(readFileSync(mirrorFile(pc.paths), "utf8"))).toEqual({ at: "2026-11-20T00:00:00.000Z" });
    expect(pc.registry.get("hubconn")).toBeDefined();
  });

  it("leaves out a machine-local key the PC file does not have", async () => {
    const pc = await testCore({ config: "files:\n  save: anywhere\n" });
    await applyMirror(pc, mirror());
    const text = readFileSync(pc.paths.config, "utf8");
    expect(text).not.toContain("enabled");
    expect(text).not.toContain("/hub/only");
    expect(pc.config.get().server.enabled).toBe(false);
  });

  it("applies a hub config without the parent of a machine-local key (no files section on either side)", async () => {
    const pc = await testCore({ config: "hub:\n  url: http://127.0.0.1:7662\n" });
    const r = await applyMirror(pc, mirror({ config_text: "server:\n  enabled: true\npolicy:\n  writes: deny\n" }));
    expect(r.changed).toContain("config");
    expect(pc.config.get().policy.writes).toBe("deny");
    expect(pc.config.get().hub.url).toBe("http://127.0.0.1:7662");
    expect(pc.config.get().server.enabled).toBe(false);
    expect(existsSync(mirrorFile(pc.paths))).toBe(true);
  });

  it("keeps the PC's own browser path and downloads folder (the hub's are paths on another machine)", async () => {
    const pc = await testCore({ config: `${PC_CONFIG}web:\n  browser:\n    path: /pc/chrome\n    downloads_dir: /pc/downloads\n` });
    const hub = `${HUB_CONFIG}web:\n  max_bytes: 2000000\n  browser:\n    path: /usr/bin/chromium\n    downloads_dir: /data/downloads\n    tabs: 2\n`;
    await applyMirror(pc, mirror({ config_text: hub }));
    const b = pc.config.get().web.browser;
    expect(b.path).toBe("/pc/chrome");
    expect(b.downloads_dir).toBe("/pc/downloads");
    expect(b.tabs).toBe(2);   // the rest of web.browser follows the hub
    expect(pc.config.get().web.max_bytes).toBe(2_000_000);
    // A PC without them gets neither of the hub's.
    const bare = await testCore({ config: PC_CONFIG });
    await applyMirror(bare, mirror({ config_text: hub }));
    expect(bare.config.get().web.browser.path).toBe("");
    expect(bare.config.get().web.browser.downloads_dir).toBe("");
    expect(readFileSync(bare.paths.config, "utf8")).not.toContain("/usr/bin/chromium");
  });

  it("keeps the PC's own browser.upload_dirs (folders on this machine): a PC's limit is not lost, a hub's is not applied", async () => {
    const pc = await testCore({ config: `${PC_CONFIG}browser:\n  upload_dirs: [/pc/uploads]\n` });
    const hub = `${HUB_CONFIG}browser:\n  upload_dirs: [/data/uploads]\n  popups: all\n`;
    await applyMirror(pc, mirror({ config_text: hub }));
    expect(pc.config.get().browser.upload_dirs).toEqual(["/pc/uploads"]);
    expect(pc.config.get().browser.popups).toBe("all");
    const bare = await testCore({ config: PC_CONFIG });
    await applyMirror(bare, mirror({ config_text: hub }));
    expect(bare.config.get().browser.upload_dirs).toEqual([]);
  });

  it("is idempotent", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    await applyMirror(pc, mirror());
    expect((await applyMirror(pc, mirror())).changed).toEqual([]);
  });

  it("does not touch PC-own connector files, replaces a mirrored one and removes a mirrored one the hub dropped", async () => {
    const pc = await testCore({ user: { "own.yaml": DEF("own"), "samehub.yaml": DEF("samehub") } });
    await applyMirror(pc, mirror({ connectors: { hubconn: DEF("hubconn"), gone: DEF("gone"), samehub: `${DEF("samehub")}# from hub\n` } }));
    expect(readFileSync(join(pc.paths.connectors, "own.yaml"), "utf8")).toBe(DEF("own"));
    expect(readFileSync(join(pc.paths.connectors, "samehub.yaml"), "utf8")).toBe(`${MIRROR_MARKER}\n${DEF("samehub")}# from hub\n`);
    expect(readFileSync(join(pc.paths.connectors, "gone.yaml"), "utf8").startsWith(MIRROR_MARKER)).toBe(true);
    await applyMirror(pc, mirror({ connectors: { hubconn: `${DEF("hubconn")}# v2\n` } }));
    expect(readdirSync(pc.paths.connectors).sort()).toEqual(["hubconn.yaml", "own.yaml"]);
    expect(readFileSync(join(pc.paths.connectors, "hubconn.yaml"), "utf8")).toContain("# v2");
  });

  it("leaves the previous files intact when the copy is not usable", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    await applyMirror(pc, mirror());
    const before = readFileSync(pc.paths.config, "utf8");
    await expect(applyMirror(pc, mirror({ config_text: "policy: [\n" }))).rejects.toThrow(/not usable/);
    await applyMirror(pc, mirror({ connectors: { "../evil": "x" } }));   // skipped, not fatal
    await expect(applyMirror(pc, mirror({ config_text: "policy:\n  writes: nope\n" }))).rejects.toThrow(/not usable/);
    expect(readFileSync(pc.paths.config, "utf8")).toBe(before);
    expect(pc.tradeSettings.get().approval).toBe("deny");
    expect(existsSync(join(pc.paths.connectors, "evil.yaml"))).toBe(false);
  });
});

describe("applyMirror, hardening", () => {
  it("a lock alone changes the effective config, and a later copy without it removes it", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    const open = "policy:\n  writes: allow\n";
    await applyMirror(pc, mirror({ config_text: open, locks: { "policy.writes": "deny" } }));
    expect(pc.config.get().policy.writes).toBe("deny");
    expect(pc.config.fileConfig().policy.writes).toBe("allow");
    const r = await applyMirror(pc, mirror({ config_text: open, locks: {} }));
    expect(r.changed).toEqual(["locks"]);
    expect(pc.config.get().policy.writes).toBe("allow");
  });

  it("does not overwrite a PC config.yaml that has errors, still applies the other parts, and tells the user", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    writeFileSync(pc.paths.config, "hub: [\n");
    await expect(applyMirror(pc, mirror())).rejects.toThrow(/config\.yaml has errors/);
    expect(readFileSync(pc.paths.config, "utf8")).toBe("hub: [\n");
    expect(pc.tradeSettings.get().approval).toBe("deny");
    expect(existsSync(join(pc.paths.connectors, "hubconn.yaml"))).toBe(true);
    expect(pc.notices.list(10).some((n) => n.kind === "hub_mirror_failed" && n.message.includes("config.yaml has errors"))).toBe(true);
    expect(existsSync(mirrorFile(pc.paths))).toBe(false);
  });

  it("accepts schema ids (leading underscore) and refuses reserved or oversize copies", async () => {
    const pc = await testCore();
    await applyMirror(pc, mirror({ connectors: { _x: DEF("_x") } }));
    expect(existsSync(join(pc.paths.connectors, "_x.yaml"))).toBe(true);
    await applyMirror(pc, mirror({ connectors: { _x: DEF("_x"), nul: DEF("nul"), Upper: DEF("upper"), ["a".repeat(65)]: "x" } }));
    expect(readdirSync(pc.paths.connectors)).toEqual(["_x.yaml"]);
    const n = pc.notices.list(10).filter((x) => x.kind === "hub_mirror_failed");
    expect(n.some((x) => x.message.includes("nul") && x.message.includes("Upper"))).toBe(true);
    await expect(applyMirror(pc, mirror({ connectors: { big: "x".repeat(5 * 1024 * 1024) } }))).rejects.toThrow(/byte limit/);
  });

  it("a hub connector named con is not sent, and the rest of the copy still mirrors", async () => {
    const hub = await testCore({ user: { "con.yaml": DEF("con"), "echo2.yaml": ECHO2 }, config: HUB_CONFIG });
    await hub.locks.set("policy.writes", true);
    const m = buildMirror(hub);
    expect(Object.keys(m.connectors)).toEqual(["echo2"]);
    const pc = await testCore({ config: PC_CONFIG });
    await applyMirror(pc, m);
    expect(pc.config.get().files.save).toBe("listed");
    expect(pc.locks.get()).toEqual({ "policy.writes": "deny" });
    expect(pc.registry.get("echo2")).toBeDefined();
  });

  it("applies two copies sent at once one after the other", async () => {
    const pc = await testCore({ config: PC_CONFIG });
    const a = applyMirror(pc, mirror({ trade_settings: { ...DEFAULT_TRADE_SETTINGS, approval: "deny" } }));
    const b = applyMirror(pc, mirror({ trade_settings: { ...DEFAULT_TRADE_SETTINGS, approval: "confirm" } }));
    await Promise.all([a, b]);
    expect(pc.tradeSettings.get().approval).toBe("confirm");
  });
});

describe("buildMirror", () => {
  it("sends only connectors the registry loaded, and not a broken config", async () => {
    const hub = await testCore({ user: { "echo2.yaml": ECHO2, "foo.bak.yaml": DEF("foo"), "bad.yaml": "id: [\n" }, config: HUB_CONFIG });
    expect(Object.keys(buildMirror(hub).connectors)).toEqual(["echo2"]);
    writeFileSync(hub.paths.config, "policy: [\n");
    expect(buildMirror(hub).config_text).toBe(HUB_CONFIG);
  });

  it("carries no key value, and sends only user connectors", async () => {
    const KEY = "k-9f8e7d6c5b4a-secretvalue";
    const hub = await testCore({ user: { "echo2.yaml": ECHO2 }, config: HUB_CONFIG, secrets: { "echo2.default.api_key": KEY } });
    const m = buildMirror(hub);
    expect(Object.keys(m.connectors)).toEqual(["echo2"]);
    const r = new Redactor();
    r.register(KEY);
    expect(r.count(JSON.stringify(m))).toBe(0);
    expect(m.config_text).toBe(HUB_CONFIG);
    expect(Object.keys(m).sort()).toEqual(["at", "config_text", "connectors", "locks", "trade_settings", "web_rules"]);
  });
});

describe("startMirrorBroadcast", () => {
  it("sends one copy per second of changes", async () => {
    const hub = await testCore({ config: HUB_CONFIG });
    const fns: Array<() => void> = [];
    const timers: JobTimers = { every: () => () => {}, after: (fn) => { const i = fns.push(fn) - 1; return () => { fns[i] = () => {}; }; } };
    const sent: unknown[] = [];
    const jobs = { broadcast: (_e: string, d: unknown) => sent.push(d) } as unknown as JobHub;
    const stop = startMirrorBroadcast(hub, jobs, timers);
    await hub.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, approval: "deny" });
    await hub.locks.set("policy.writes", true);
    for (const f of fns) f();
    expect(sent).toHaveLength(1);
    expect((sent[0] as Mirror).trade_settings.approval).toBe("deny");
    expect((sent[0] as Mirror).locks).toEqual({ "policy.writes": "deny" });
    stop();
  });
});

describe("a PC that never received a hub copy", () => {
  const order = { kind: "order", summary: "BUY", amount: { currency: "USD", value: 1 } } as const;
  const AUTO = { ...DEFAULT_TRADE_SETTINGS, approval: "auto" as const, order_limits: { USD: 100 } };

  it("confirms trades even when its own setting is auto", async () => {
    const pc = await testCore({ config: "hub:\n  url: http://127.0.0.1:7662\n" });
    await pc.vault.kvSet("_internal.hub", "device_token", "t");
    await pc.tradeSettings.set(AUTO);
    expect(pc.tradeSettings.autoDecision(order)).toMatchObject({ auto: false, reason: expect.stringContaining("not received") });
    writeFileSync(mirrorFile(pc.paths), JSON.stringify({ at: "x" }));
    expect(pc.tradeSettings.autoDecision(order)).toEqual({ auto: true });
  });

  it("does not apply on a hub (server.enabled with hub.url and a token)", async () => {
    const hub = await testCore({ config: "server:\n  enabled: true\nhub:\n  url: http://127.0.0.1:7662\n" });
    await hub.vault.kvSet("_internal.hub", "device_token", "t");
    await hub.tradeSettings.set(AUTO);
    expect(hub.tradeSettings.autoDecision(order)).toEqual({ auto: true });
  });

  it("is not affected when the PC is not attached", async () => {
    const pc = await testCore();
    await pc.tradeSettings.set(AUTO);
    expect(pc.tradeSettings.autoDecision(order)).toEqual({ auto: true });
  });
});

describe("JobHub onConnect", () => {
  it("lets the hub send the copy to the one PC that just connected", () => {
    const written: string[] = [];
    const res = { writeHead: () => res, write: (s: string) => { written.push(s); return true; }, once: () => res, end: () => {}, destroyed: false, writableEnded: false };
    const jobs = new JobHub({ timers: { every: () => () => {}, after: () => () => {} }, onConnect: (_n, send) => send("mirror", { at: "x" }) });
    jobs.connect({ id: "n1", capabilities: [] } as never, res as never);
    expect(written.at(-1)).toBe('event: mirror\ndata: {"at":"x"}\n\n');
  });
});

describe("web rules in the mirror", () => {
  const RULE = (id: string, extra = ""): string => `id: ${id}\nmatch:\n  hosts: [example.com]\n${extra}`;

  it("the hub sends its user rules and the PC writes them marked and loads them", async () => {
    const hub = await testCore({ config: HUB_CONFIG });
    hub.webRules.add("naver_finance", RULE("naver_finance", "render: never\n").replace("example.com", "finance.naver.com"));
    hub.webRules.add("site_a", RULE("site_a", "render: always\n"));
    const m = buildMirror(hub);
    expect(Object.keys(m.web_rules).sort()).toEqual(["naver_finance", "site_a"]);
    const pc = await testCore({ config: PC_CONFIG });
    const r = await applyMirror(pc, m);
    expect(r.changed).toContain("web_rules");
    const file = readFileSync(join(pc.paths.web, "site_a.yaml"), "utf8");
    expect(file.split("\n", 1)[0]).toBe(MIRROR_MARKER);
    expect(pc.webRules.match(new URL("https://example.com/"))?.rule.render).toBe("always");
    expect(pc.webRules.match(new URL("https://finance.naver.com/x"))?.rule.render).toBe("never");
    expect((await applyMirror(pc, m)).changed).not.toContain("web_rules");   // idempotent
  });

  it("removes only the marked rule files the hub dropped, and keeps the PC's own", async () => {
    const pc = await testCore();
    mkdirSync(pc.paths.web, { recursive: true });
    writeFileSync(join(pc.paths.web, "own.yaml"), RULE("own"));
    pc.webRules.reload();
    await applyMirror(pc, mirror({ web_rules: { gone: RULE("gone"), kept: RULE("kept") } }));
    expect(readdirSync(pc.paths.web).sort()).toEqual(["gone.yaml", "kept.yaml", "own.yaml"]);
    await applyMirror(pc, mirror({ web_rules: { kept: RULE("kept") } }));
    expect(readdirSync(pc.paths.web).sort()).toEqual(["kept.yaml", "own.yaml"]);
    expect(pc.webRules.userDefinitions().map((d) => d.id).sort()).toEqual(["kept", "own"]);
  });

  it("skips a rule id that cannot be a file name and accepts a copy from a hub without web_rules", async () => {
    const pc = await testCore();
    await applyMirror(pc, mirror({ web_rules: { nul: RULE("nul"), "../evil": "x", ok: RULE("ok") } }));
    expect(readdirSync(pc.paths.web)).toEqual(["ok.yaml"]);
    const { web_rules: _drop, ...old } = mirror();
    await applyMirror(pc, old as Mirror);
    expect(existsSync(join(pc.paths.web, "ok.yaml"))).toBe(false);
  });

  it("the hub broadcasts after a rule is added", async () => {
    const hub = await testCore({ config: HUB_CONFIG });
    const jobs = new JobHub();
    const sent: unknown[] = [];
    jobs.broadcast = ((_e: string, d: unknown) => { sent.push(d); }) as typeof jobs.broadcast;
    let fire: (() => void) | undefined;
    const timers: JobTimers = { every: () => () => {}, after: (fn) => { fire = fn; return () => { fire = undefined; }; } };
    const stop = startMirrorBroadcast(hub, jobs, timers, 0);
    hub.webRules.add("site_b", RULE("site_b"));
    fire?.();
    stop();
    expect((sent[0] as Mirror).web_rules).toHaveProperty("site_b");
  });
});
