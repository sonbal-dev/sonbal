import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HELP_TOPICS } from "../../src/mcp/help.js";
import { INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const CONFIG = "# my settings\ntimezone: Asia/Seoul   # home zone\n\npolicy:\n  writes: allow  # keep open\n\naudit:\n  retention_days: 90\n";
let s: Connected;
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const file = () => readFileSync(s.core.paths.config, "utf8");
const set = async (key: string, extra: Record<string, unknown>) => parse(await s.call("config", { action: "set", key, ...extra }));

beforeEach(async () => {
  const links: AdminLinks = { secretUrl: () => "", open: vi.fn(async () => true), adminUrl: () => "", approvalUrl: () => "" };
  s = await connect({
    core: { builtinDir: REPO_CONNECTORS, config: CONFIG },
    register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
});

describe("config tool", () => {
  it("get returns the effective config (server and audit included); set changes one key and keeps the file's comments", async () => {
    const all = parse(await s.call("config", { action: "get" }));
    expect(all.data.timezone).toBe("Asia/Seoul");
    expect(all.data.server.oauth.extra_redirects).toEqual([]);
    expect(parse(await s.call("config", { action: "get", key: "audit.retention_days" })).data).toBe(90);
    expect(parse(await s.call("config", { action: "get", key: "policy.nope" }))).toMatchObject({ ok: false, cause: "bad_request" });

    const r = await set("policy.writes", { value: "deny" });
    expect(r).toMatchObject({ ok: true, data: { key: "policy.writes", value: "deny" } });
    expect(file()).toContain("# my settings");
    expect(file()).toContain("# keep open");
    expect(file()).toContain("writes: deny");
    expect(s.core.config.get().policy.writes).toBe("deny");
    expect(parse(await s.call("config", { action: "get", key: "policy.writes" })).data).toBe("deny");

    expect((await set("files.dirs", { value: ["/data/exports"] })).ok).toBe(true);
    expect(s.core.config.get().files.dirs).toEqual(["/data/exports"]);

    expect((await set("policy.writes", { remove: true })).ok).toBe(true);
    expect(s.core.config.get().policy.writes).toBe("allow");
    expect(await set("admin.port", { value: 7700 })).toMatchObject({ ok: true, data: { restart_needed: true } });
  });

  it("set refuses an invalid value with the config error and changes nothing", async () => {
    const before = file();
    const r = await set("files.save", { value: "sometimes" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toMatch(/save|enum|invalid/i);
    expect((await set("tools.exposur", { value: "all" })).ok).toBe(false);
    expect((await set("timezone.x", { value: 1 })).ok).toBe(false);
    expect((await set("policy.writes", {})).ok).toBe(false);
    expect((await set("policy.writes", { value: "deny", remove: true })).ok).toBe(false);
    expect(file()).toBe(before);
  });

  it("set refuses prototype and array-index segments", async () => {
    const before = file();
    for (const key of ["__proto__.polluted", "policy.constructor", "files.prototype.x", "policy.rules.0.action", "limits..x"]) {
      expect(await set(key, { value: "x" }), key).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(file()).toBe(before);
  });

  it("set refuses server.*, audit.* (trust boundary) and trade/vault keys with blocked_by_policy, file unchanged", async () => {
    const before = file();
    const keys: Array<[string, unknown]> = [
      ["server.oauth.extra_redirects", ["https://attacker.example.test/cb"]], ["server.secret_entry", "any"],
      ["server.lan_hosts", ["evil.example.test"]], ["server.public_url", "https://evil.example.test"],
      ["server.enabled", true], ["server.listen", "0.0.0.0:1"], ["server", { enabled: true }],
      ["audit.writes", "summary"], ["audit.retention_days", 0], ["audit", { reads: "summary" }],
      ["Server.secret_entry", "any"], ["vault.x", 1], ["_internal.server", 1],
    ];
    // server.* and audit.* exist only in config.yaml on the hub: the admin page shows them but cannot change them.
    for (const [key, value] of keys) {
      const r = await set(key, { value });
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.error).toContain("change it in config.yaml on the hub");
      expect(r.error).not.toContain("admin page");
      expect(r.next_steps).toEqual(["Ask the user to change it in config.yaml on the hub (then restart the hub if the key is read at start)."]);
    }
    // Trade approval settings are the one group the admin page edits (Settings, Trade approvals).
    for (const key of ["trades", "trades.approval", "approvals.expiry_s"]) {
      const r = await set(key, { value: 1 });
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
      expect(r.error).toContain("the admin page (Settings, Trade approvals)");
      expect(r.error).not.toContain("config.yaml");
    }
    expect((await set("server.oauth.extra_redirects", { remove: true })).cause).toBe("blocked_by_policy");
    expect(file()).toBe(before);
    expect(s.core.config.get().server.secret_entry).toBe("any");
    expect(s.core.config.get().server.oauth.extra_redirects).toEqual([]);
  });

  it("set refuses hub.* (which hub this PC follows) and points at the PC's config.yaml and attach/detach, file unchanged", async () => {
    const before = file();
    for (const [key, value] of [["hub.url", "https://evil.example.test"], ["hub.fallback", "fail"], ["hub", { url: "https://evil.example.test" }], ["Hub.url", "x"]] as Array<[string, unknown]>) {
      const r = await set(key, { value });
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.error).toContain("change it in config.yaml on the attached PC");
      expect(r.next_steps[0]).toContain("attach");
    }
    expect((await set("hub.url", { remove: true })).cause).toBe("blocked_by_policy");
    expect(file()).toBe(before);
  });

  it("set refuses web.browser.path and web.browser.downloads_dir (what runs, where the window's files land), also through a parent key", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["web.browser.path", { value: "C:\\Users\\x\\Downloads\\chrome.exe" }], ["web.browser.downloads_dir", { value: "~/startup" }],
      ["web.browser.path", { remove: true }], ["Web.browser.path", { value: "/tmp/x" }], ["web.Browser.downloads_dir", { value: "/tmp" }],
      ["web.browser", { value: { path: "/tmp/evil" } }], ["web.browser", { value: { tabs: 2, downloads_dir: "/tmp" } }],
      ["web", { value: { browser: { path: "/tmp/evil" } } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.error, key).toContain("the user sets it in config.yaml on the computer where");
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set web\.browser\.(path|downloads_dir) in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    // Other browser settings stay open, also as a whole section that leaves both alone.
    expect((await set("web.browser.tabs", { value: 2 })).ok).toBe(true);
    expect((await set("web.browser", { value: { tabs: 3 } })).ok).toBe(true);
    expect((await set("web.max_bytes", { value: 2_000_000 })).ok).toBe(true);
    expect(s.core.config.get().web.browser).toMatchObject({ tabs: 3, path: "", downloads_dir: "" });
  });

  it("set refuses browser.engines.agent_browser (the user's choice of build), also through a parent key", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.engines.agent_browser", { value: "latest" }], ["browser.engines.agent_browser", { remove: true }], ["Browser.Engines.Agent_Browser", { value: "latest" }],
      ["browser.engines", { value: { agent_browser: "latest" } }], ["browser", { value: { engines: { agent_browser: "latest" } } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.engines\.agent_browser in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.engines.agent_browser" })).data).toBe("pinned");
  });

  it("set refuses browser.upload_dirs (the user's limit on uploads), also through a parent key", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.upload_dirs", { value: [] }], ["browser.upload_dirs", { remove: true }], ["Browser.Upload_Dirs", { value: ["/tmp"] }],
      ["browser", { value: { upload_dirs: [] } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.upload_dirs on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.upload_dirs" })).data).toEqual([]);
  });

  it("set refuses browser.file_urls (the user's restriction), also through a parent key; other browser settings stay open", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.file_urls", { value: "allow" }], ["browser.file_urls", { remove: true }], ["Browser.File_Urls", { value: "deny" }],
      ["browser", { value: { file_urls: "allow" } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.file_urls on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.file_urls" })).data).toBe("allow");
    expect((await set("browser.popups", { value: "all" })).ok).toBe(true);
    expect((await set("browser.dialogs.timeout_ms", { value: 5000 })).ok).toBe(true);
    expect(s.core.config.get().browser).toMatchObject({ popups: "all", file_urls: "allow", dialogs: { timeout_ms: 5000 } });
  });

  it("set refuses browser.block_admin (the user's choice whether browser control may open the admin page), also through a parent key; get works", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.block_admin", { value: true }], ["browser.block_admin", { value: false }], ["browser.block_admin", { remove: true }], ["Browser.Block_Admin", { value: false }],
      ["browser", { value: { block_admin: false } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.block_admin on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.block_admin" })).data).toBe(false);
  });

  it("set refuses admin.block_requests (the user's choice whether connectors and the web reader may reach the admin page); get works", async () => {
    const before = file();
    for (const [key, extra] of [["admin.block_requests", { value: true }], ["admin", { value: { block_requests: true } }]] as Array<[string, Record<string, unknown>]>) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set admin\.block_requests on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "admin.block_requests" })).data).toBe(false);
  });

  it("set refuses browser.cert_pass (the user's choice whether an unchecked HSTS probe stops a certificate pass), also through a parent key; get works", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.cert_pass", { value: "normal" }], ["browser.cert_pass", { value: "strict" }], ["browser.cert_pass", { remove: true }], ["Browser.Cert_Pass", { value: "normal" }],
      ["browser", { value: { cert_pass: "normal" } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.cert_pass on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.cert_pass" })).data).toBe("normal");
  });

  it("set refuses browser.run.permissions (the user's choice whether browser_run's child runs under the permission model), also through a parent key; get works", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.run.permissions", { value: "full" }], ["browser.run.permissions", { value: "sandbox" }], ["browser.run.permissions", { remove: true }],
      ["Browser.Run.Permissions", { value: "full" }], ["browser.run", { value: { permissions: "full" } }], ["browser", { value: { run: { permissions: "full" } } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser\.run\.permissions on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.run.permissions" })).data).toBe("full");
  });

  it("set refuses browser.secrets.check_origin (where a site password may be typed is the user's choice), also through a parent key; get works", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["browser.secrets.check_origin", { value: true }], ["browser.secrets.check_origin", { value: false }], ["browser.secrets.check_origin", { remove: true }],
      ["Browser.Secrets.Check_Origin", { value: true }], ["browser.secrets", { value: { check_origin: true } }], ["browser", { value: { secrets: { check_origin: true } } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set browser[.]secrets[.]check_origin on the settings page, Allowed [(]sonbal open allow[)], or in config[.]yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "browser.secrets.check_origin" })).data).toBe(false);
  });

  it("set refuses web.browser.use and web.browser.exclude (which browser reads, which sites stay out of it), also through a parent key; get works; launch stays open", async () => {
    const before = file();
    const direct: Array<[string, Record<string, unknown>]> = [
      ["web.browser.use", { value: "dedicated" }], ["web.browser.use", { remove: true }], ["Web.Browser.Use", { value: "extension" }],
      ["web.browser.exclude", { value: ["bank.example.test"] }], ["web.browser.exclude", { remove: true }],
      ["web.browser", { value: { use: "dedicated" } }], ["web.browser", { value: { exclude: ["a.example.test"] } }],
      ["web", { value: { browser: { use: "extension" } } }],
    ];
    for (const [key, extra] of direct) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.error, key).toContain("the user sets it on the settings page (Allowed) or in config.yaml on the computer where");
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set web\.browser\.(use|exclude) on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "web.browser.use" })).data).toBe("auto");
    expect(parse(await s.call("config", { action: "get", key: "web.browser.exclude" })).data).toEqual([]);
    expect((await set("web.browser.launch", { value: false })).ok).toBe(true);
    expect(s.core.config.get().web.browser).toMatchObject({ launch: false, use: "auto", exclude: [] });
  });

  it("set refuses web.block_rest_minutes (whether a site's block makes this network rest on it); get reads it", async () => {
    const before = file();
    for (const [key, extra] of [["web.block_rest_minutes", { value: 0 }], ["web.block_rest_minutes", { remove: true }], ["web", { value: { block_rest_minutes: 0 } }]] as Array<[string, Record<string, unknown>]>) {
      const r = await set(key, extra);
      expect(r, key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "config.yaml" });
      expect(r.next_steps[0], key).toMatch(/^Tell the user: set web\.block_rest_minutes on the settings page, Allowed \(sonbal open allow\), or in config\.yaml yourself/);
    }
    expect(file()).toBe(before);
    expect(parse(await s.call("config", { action: "get", key: "web.block_rest_minutes" })).data).toBe(30);
  });

  it("a parent-key set or remove cannot wipe the user-only keys already in the file, whether or not the file is otherwise valid", async () => {
    const abs = process.platform === "win32" ? "D:/Files" : "/srv/files";
    const user = `web:\n  browser:\n    path: /opt/chrome\n    downloads_dir: ${abs}\n    use: extension\n    exclude: [bank.example.test]\n`;
    for (const body of [user, user.replace("    use:", "    tabs: 99\n    use:")]) {
      writeFileSync(s.core.paths.config, body);
      s.core.config.reload();
      const attempts: Array<[string, Record<string, unknown>]> = [
        ["web.browser", { value: { tabs: 3 } }], ["web.browser", { remove: true }], ["web", { remove: true }], ["web", { value: { max_bytes: 2_000_000 } }],
        ["web.browser.use", { remove: true }], ["web.browser.exclude", { value: [] }],
      ];
      for (const [key, extra] of attempts) {
        expect(await set(key, extra), `${key} ${JSON.stringify(extra)}`).toMatchObject({ ok: false, cause: "blocked_by_policy" });
        expect(file()).toBe(body);
      }
    }
  });

  it("the tool description, help and instructions send server/audit changes to config.yaml and trade settings to the admin page", async () => {
    const desc = (await s.client.listTools()).tools.find((t) => t.name === "config")!.description!;
    expect(desc).toContain("server.* and audit.* are changed only in config.yaml on the hub");
    expect(desc).toContain("hub.* only in config.yaml on the attached PC");
    expect(desc).toContain("trade approval settings only on the admin page (Settings, Trade approvals)");
    const help = Object.values(HELP_TOPICS).join("\n").split("\n").find((l) => l.startsWith("| config("))!;
    expect(help).toContain("server.* and audit.* only in config.yaml on the hub");
    expect(help).toContain("hub.* only in config.yaml on the attached PC");
    expect(help).toContain("trade approval settings only on the admin page (Settings, Trade approvals)");
    for (const t of [desc, help]) expect(t).toContain("web.browser.path, web.browser.downloads_dir, web.browser.use, web.browser.exclude and web.block_rest_minutes only by the user in config.yaml");
    expect(INSTRUCTIONS).toContain("Settings: config.");
    for (const t of [desc, help, INSTRUCTIONS]) {
      expect(t).not.toContain("admin page or in config.yaml");
      expect(t).not.toContain("stay on the admin page");
      expect(t).not.toContain("audit or trade settings: admin page");
    }
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
  });

  it("set writes an audit record (effect admin, tool config, note key=value)", async () => {
    await set("policy.writes", { value: "deny" });
    const rec = (await s.core.audit.query({})).find((x) => x.tool === "config")!;
    expect(rec.effect).toBe("admin");
    expect(rec.note).toContain("policy.writes");
    expect(rec.note).toContain("deny");
  });

  it("refuses a locked key, names the admin page, and get lists locked keys beside data", async () => {
    await s.core.locks.set("network.private_addresses", true);
    const r = await set("network.private_addresses", { value: "allow" });
    expect(r).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    expect(r.error).toMatch(/locked on the admin page/);
    expect(await set("network.private_addresses", { remove: true })).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(s.core.config.get().network.private_addresses).toBe("deny");
    const g = parse(await s.call("config", { action: "get", key: "network" }));
    expect(g.data).toEqual({ private_addresses: "deny" });
    expect(g.locked).toEqual(["network.private_addresses"]);
    expect(parse(await s.call("config", { action: "get", key: "audit" })).locked).toBeUndefined();
    expect(parse(await s.call("config", { action: "get" })).locked).toEqual(["network.private_addresses"]);
    expect((await set("policy.writes", { value: "deny" })).ok).toBe(true);
  });

  it("while files.save is locked, files.dirs (and files as a whole) cannot be set or removed either", async () => {
    await s.core.locks.set("files.save", true);
    for (const [key, o] of [["files.dirs", { value: ["C:/anywhere"] }], ["files.dirs", { remove: true }], ["files", { value: { dirs: ["C:/x"] } }]] as const) {
      expect(await set(key, o), key).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    }
    expect(s.core.config.get().files.dirs).toEqual([]);
  });

  it("a locked audit key gets the lock refusal, not the config.yaml one", async () => {
    await s.core.locks.set("audit.reads", true);
    expect(await set("audit.reads", { value: "off" })).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "admin_page" });
    expect(await set("audit.retention_days", { value: 5 })).toMatchObject({ ok: false, setting: "config.yaml" });
  });

  it("status lists the active locks", async () => {
    await s.core.locks.set("policy.writes", true);
    const st = parse(await s.call("status", {}));
    expect(st.data.locks).toEqual({ "policy.writes": "deny" });
  });
});
