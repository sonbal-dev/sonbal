import { writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigStore, DEFAULT_CONFIG, parseConfig, type Config, type ConfigError } from "../../src/core/config.js";
import { systemTimeZone } from "../../src/core/time.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { waitFor } from "../helpers/wait.js";
import { tmpDir } from "../helpers/tmp-dir.js";

function file(text: string): string {
  const f = join(tmpDir("cfg-test-"), "config.yaml");
  writeFileSync(f, text);
  return f;
}

describe("config", () => {
  it("returns defaults when the file is missing", () => {
    const c = new ConfigStore(join(tmpHome().home, "config.yaml")).get();
    expect(c.policy.writes).toBe("allow"); expect(c.tools.exposure).toBe("auto");
    expect(c.audit).toEqual({ reads: "summary", writes: "full", retention_days: 365, fsync: "writes" });
    expect(c.daemon).toEqual({ idle_exit_minutes: 30, always_on: false }); expect(c.admin.port).toBe(7662);
    expect(c.timezone).toBe(systemTimeZone()); expect(c.connectors.disabled).toEqual([]);
    expect(DEFAULT_CONFIG.files).toEqual({ save: "anywhere", dirs: [], workspace_keep_days: 30 });
  });
  it("audit.fsync is always or batch; never is rejected", () => {
    expect(new ConfigStore(file("audit:\n  fsync: batch\n")).get().audit.fsync).toBe("batch");
    expect(new ConfigStore(file("audit:\n  fsync: never\n")).errors()[0]).toMatchObject({ line: 2 });
  });
  it("calls.budget: defaults per client; a user map merges key by key; values are integers 1..3600", () => {
    const base = { "claude-code": { wait_s: 90, answer_s: 170 }, codex: { wait_s: 90, answer_s: 170 }, default: { wait_s: 20, answer_s: 50 } };
    expect(DEFAULT_CONFIG.calls.budget).toEqual(base);
    const c = new ConfigStore(file("calls:\n  budget:\n    default: { wait_s: 5, answer_s: 8 }\n    mine: { wait_s: 1, answer_s: 2 }\n")).get();
    expect(c.calls.budget).toEqual({ ...base, default: { wait_s: 5, answer_s: 8 }, mine: { wait_s: 1, answer_s: 2 } });
    for (const bad of ["0", "3601", "2.5"]) expect(new ConfigStore(file(`calls:\n  budget:\n    default: { wait_s: ${bad}, answer_s: 8 }\n`)).errors()[0]).toMatchObject({ line: 3 });
  });
  it("web.browser: path, tabs and downloads_dir default to auto-detect, 4 and the system folder; tabs are 1 to 16", () => {
    expect(new ConfigStore(file("")).get().web).toEqual({ max_bytes: 52_428_800, browser: { path: "", tabs: 4, downloads_dir: "", use: "auto", exclude: [], launch: true }, block_rest_minutes: 30, renderers: [] });
    // A site's block rest: minutes, 0 (off) to 24 h.
    expect(new ConfigStore(file("web:\n  block_rest_minutes: 0\n")).get().web.block_rest_minutes).toBe(0);
    expect(new ConfigStore(file("web:\n  block_rest_minutes: -1\n")).errors()).toHaveLength(1);
    expect(new ConfigStore(file("web:\n  block_rest_minutes: 1441\n")).errors()).toHaveLength(1);
    const c = new ConfigStore(file("web:\n  browser:\n    tabs: 16\n")).get();
    expect(c.web.browser).toEqual({ path: "", tabs: 16, downloads_dir: "", use: "auto", exclude: [], launch: true }); expect(c.web.max_bytes).toBe(52_428_800);
    expect(new ConfigStore(file("web:\n  browser:\n    path: /opt/chrome\n")).get().web.browser).toEqual({ path: "/opt/chrome", tabs: 4, downloads_dir: "", use: "auto", exclude: [], launch: true });
    const abs = process.platform === "win32" ? "D:/Files" : "/srv/files";
    expect(new ConfigStore(file(`web:\n  browser:\n    downloads_dir: ${abs}\n`)).get().web.browser.downloads_dir).toBe(abs);
    expect(new ConfigStore(file("web:\n  browser:\n    downloads_dir: ~/dl\n")).get().web.browser.downloads_dir).toBe(join(homedir(), "dl"));
    expect(new ConfigStore(file("web:\n  browser:\n    downloads_dir: relative/dl\n")).errors()[0]).toMatchObject({ line: 3, message: expect.stringContaining("absolute path") });
    for (const bad of ["0", "17", "2.5"]) expect(new ConfigStore(file(`web:\n  browser:\n    tabs: ${bad}\n`)).errors()[0]).toMatchObject({ line: 3 });
  });
  it("web.browser: use, exclude and launch default to auto, [] and true; a bad use or exclude entry is a config error", () => {
    const yaml = (body: string) => new ConfigStore(file(`web:\n  browser:\n    ${body}\n`));
    expect(new ConfigStore(file("")).get().web.browser).toMatchObject({ use: "auto", exclude: [], launch: true });
    expect(DEFAULT_CONFIG.web.browser).toMatchObject({ use: "auto", exclude: [], launch: true });
    expect(yaml("use: extension\n    launch: false\n    exclude: [Bank.Example.COM, shop.example.test]").get().web.browser)
      .toMatchObject({ use: "extension", launch: false, exclude: ["bank.example.com", "shop.example.test"] });
    expect(yaml("use: dedicated").get().web.browser.use).toBe("dedicated");
    expect(yaml("use: sometimes").errors()[0]).toMatchObject({ line: 3 });
    for (const bad of ["https://a.example.com", "a.example.com/path", "a.example.com:8080", "''", "'a b.example'"]) {
      expect(yaml(`exclude: [${bad}]`).errors()[0], bad).toMatchObject({ line: 3 });
    }
    expect(yaml("launch: maybe").errors()[0]).toMatchObject({ line: 3 });
  });
  it("browser: defaults (design 5 section 6), a dialog timeout of 500 to 60000 ms, per-host overrides, unknown keys warn", () => {
    const d = { timeout_ms: 3000, ask_timeout_ms: 60_000, pre_attach: "report", loop: "blank", alert: "accept", confirm: "accept", prompt: "accept", beforeunload: "accept", sites: {} };
    expect(new ConfigStore(file("")).get().browser).toEqual({ dialogs: d, popups: "work_sites", page_hook: "work_sites", interstitial: "blank", file_urls: "allow", network_files: "private", block_admin: false, tell_changes: true, site_auto_login: true, user_page: true, engines: { agent_browser: "pinned" }, upload_dirs: [], quiet_sites: [], cert_pass: "normal", run: { permissions: "full" }, trace: false, secrets: { check_origin: false }, sign_in: { default: "allow", allow: [], ask: [], never: [] } });
    expect(DEFAULT_CONFIG.browser.dialogs).toEqual(d);
    for (const ok of ["500", "60000"]) expect(new ConfigStore(file(`browser:\n  dialogs:\n    timeout_ms: ${ok}\n`)).get().browser.dialogs.timeout_ms).toBe(Number(ok));
    for (const bad of ["499", "60001", "1.5", "'3s'"]) expect(new ConfigStore(file(`browser:\n  dialogs:\n    timeout_ms: ${bad}\n`)).errors()[0], bad).toMatchObject({ line: 3 });
    const c = new ConfigStore(file("browser:\n  dialogs:\n    confirm: dismiss\n    sites:\n      Shop.Example.test: { confirm: ask, alert: dismiss }\n  popups: all\n  file_urls: deny\n")).get().browser;
    expect(c.dialogs).toMatchObject({ confirm: "dismiss", alert: "accept", sites: { "shop.example.test": { confirm: "ask", alert: "dismiss" } } });
    expect(c).toMatchObject({ popups: "all", file_urls: "deny", page_hook: "work_sites" });
    expect(new ConfigStore(file("browser:\n  popups: sometimes\n")).errors()[0]).toMatchObject({ line: 2 });
    const typo = new ConfigStore(file("browser:\n  dialogs:\n    timout_ms: 1000\n  pop_ups: all\n"));
    expect(typo.errors().map((e) => [e.line, e.severity])).toEqual([[3, "warning"], [4, "warning"]]);
    expect(typo.get().browser.dialogs.timeout_ms).toBe(3000);
  });
  it("browser.upload_dirs is a list of full folder paths, empty by default (no limit)", () => {
    expect(new ConfigStore(file("")).get().browser.upload_dirs).toEqual([]);
    const dir = process.platform === "win32" ? "D:\\uploads" : "/srv/uploads";
    expect(new ConfigStore(file(`browser:\n  upload_dirs: [${JSON.stringify(dir)}]\n`)).get().browser.upload_dirs).toEqual([dir]);
    for (const bad of ["[uploads]", "['']", "D:/uploads", "[1]"]) {
      expect(new ConfigStore(file(`browser:\n  upload_dirs: ${bad}\n`)).errors()[0], bad).toMatchObject({ line: 2 });
    }
  });
  it("browser.quiet_sites is a list of host patterns, empty by default, kept lowercase", () => {
    expect(new ConfigStore(file("")).get().browser.quiet_sites).toEqual([]);
    expect(new ConfigStore(file("browser:\n  quiet_sites: [Example.com, '*.shop.test']\n")).get().browser.quiet_sites).toEqual(["example.com", "*.shop.test"]);
    for (const bad of ["['https://example.com']", "['example.com/x']", "['']", "[1]"]) {
      expect(new ConfigStore(file(`browser:\n  quiet_sites: ${bad}\n`)).errors()[0], bad).toMatchObject({ line: 2 });
    }
  });
  it("browser.run.permissions is full (default) or sandbox", () => {
    expect(new ConfigStore(file("")).get().browser.run.permissions).toBe("full");
    expect(new ConfigStore(file("browser:\n  run:\n    permissions: sandbox\n")).get().browser.run.permissions).toBe("sandbox");
    expect(new ConfigStore(file("browser:\n  run:\n    permissions: none\n")).errors()[0]).toMatchObject({ line: 3 });
  });

  it("browser.cert_pass is normal (default) or strict", () => {
    expect(new ConfigStore(file("")).get().browser.cert_pass).toBe("normal");
    expect(new ConfigStore(file("browser:\n  cert_pass: strict\n")).get().browser.cert_pass).toBe("strict");
    expect(new ConfigStore(file("browser:\n  cert_pass: loose\n")).errors()[0]).toMatchObject({ line: 2 });
  });
  it("browser.block_admin is a boolean that defaults to false", () => {
    expect(new ConfigStore(file("")).get().browser.block_admin).toBe(false);
    expect(new ConfigStore(file("browser:\n  block_admin: true\n")).get().browser.block_admin).toBe(true);
    expect(new ConfigStore(file("browser:\n  block_admin: sometimes\n")).errors()[0]).toMatchObject({ line: 2 });
  });
  it("merges a partial file over defaults", () => {
    const c = new ConfigStore(file("policy:\n  writes: deny\n")).get();
    expect(c.policy.writes).toBe("deny"); expect(c.policy.secret_scope).toBe("open");
  });
  it("treats an empty file as defaults and accepts fractional idle minutes", () => {
    expect(new ConfigStore(file("")).get()).toEqual(DEFAULT_CONFIG);
    expect(new ConfigStore(file("daemon:\n  idle_exit_minutes: 0.05\n")).get().daemon.idle_exit_minutes).toBe(0.05);
  });
  it("reports the line of an invalid value", () => {
    const s = new ConfigStore(file("tools:\n  exposure: everything\n"));
    expect(s.errors()[0]).toMatchObject({ line: 2 }); expect(s.get().tools.exposure).toBe("auto");
  });
  it("rejects an unknown time zone and reports every problem", () => {
    const s = new ConfigStore(file("timezone: Mars/Base\npolicy:\n  writes: maybe\n"));
    expect(s.errors().map((e) => e.line)).toEqual([1, 3]);
  });
  it("keeps the last good config when the file breaks", () => {
    const f = file("policy:\n  writes: deny\n"); const s = new ConfigStore(f); let bad: ConfigError[] = [];
    s.on("invalid", (e: ConfigError[]) => (bad = e));
    writeFileSync(f, "policy:\n  writes: deny: x\n"); s.reload();
    expect(s.get().policy.writes).toBe("deny"); expect(s.errors()[0]!.line).toBe(2); expect(bad[0]!.line).toBe(2);
  });
  it("clears errors after a fix and only emits change when values differ", () => {
    const f = file("policy:\n  writes: deny\n"); const s = new ConfigStore(f); let changes = 0;
    s.on("change", () => changes++);
    writeFileSync(f, "policy:\n  writes: nope\n"); s.reload(); expect(s.errors().length).toBe(1);
    writeFileSync(f, "policy:\n  writes: deny\n"); s.reload(); expect(s.errors()).toEqual([]); expect(changes).toBe(0);
    writeFileSync(f, "policy:\n  writes: allow\n"); s.reload(); expect(changes).toBe(1);
  });
  it("watch picks up changes", async () => {
    const f = file("tools:\n  exposure: all\n"); const s = new ConfigStore(f); let seen = "";
    s.on("change", (c: Config) => (seen = c.tools.exposure)); s.startWatching(); s.startWatching(); writeFileSync(f, "tools:\n  exposure: core\n");
    await waitFor(() => seen === "core"); s.close();
  });
  it("reports unknown keys as warnings with their lines; the rest of the file still applies", () => {
    const s = new ConfigStore(file("polcy:\n  writes: deny\npolicy:\n  writez: deny\n  rules:\n    - { action: deny, conector: kis }\ntools:\n  exposure: core\n"));
    expect(s.get().tools.exposure).toBe("core"); expect(s.get().policy.writes).toBe("allow");
    const w = s.errors();
    expect(w.map((e) => e.line)).toEqual([1, 4, 6]);
    for (const e of w) { expect(e.severity).toBe("warning"); expect(e.message).toMatch(/unknown key/); }
    expect(w.map((e) => e.message).join(" ")).toMatch(/polcy.*writez.*conector/);
  });
  it("a reload that adds an unknown key emits warn with the new warnings", () => {
    const f = file("tools:\n  exposure: all\n"); const s = new ConfigStore(f); let warned: ConfigError[] = [];
    s.on("warn", (e: ConfigError[]) => (warned = e));
    writeFileSync(f, "tools:\n  exposure: all\n  exposur: core\n"); s.reload();
    expect(warned).toHaveLength(1); expect(warned[0]).toMatchObject({ line: 3, severity: "warning" });
    expect(s.errors()).toEqual(warned);
  });
  it("unknown keys next to a real error are reported with it", () => {
    const s = new ConfigStore(file("tools:\n  exposure: everything\n  exposur: core\n"));
    expect(s.errors().map((e) => [e.line, e.severity ?? "error"])).toEqual([[2, "error"], [3, "warning"]]);
  });
  it("server settings default to off and parse", () => {
    expect(DEFAULT_CONFIG.server).toEqual({ enabled: false, listen: "0.0.0.0:7662", public_url: "", lan_hosts: [], secret_entry: "any",
      oauth: { access_ttl_s: 3600, refresh_ttl_days: 30, extra_redirects: [] } });
    const r = parseConfig("server:\n  enabled: true\n  public_url: https://sonbal.example.com/\n  lan_hosts: [nas.local]\n");
    expect("config" in r && r.config.server).toMatchObject({ enabled: true, public_url: "https://sonbal.example.com/", lan_hosts: ["nas.local"] });
    expect(parseConfig("server:\n  public_url: ftp://x\n")).toHaveProperty("errors");
    expect(parseConfig("server:\n  public_url: https://x.example.com/path?q=1\n")).toHaveProperty("errors");   // origin only
    expect(parseConfig("server:\n  public_url: http://localhost:8080\n")).toHaveProperty("config");   // loopback testing
    expect(parseConfig("server:\n  public_url: http://example.com\n")).toHaveProperty("errors");
    expect(parseConfig("server:\n  listen: nonsense\n")).toHaveProperty("errors");
    expect(parseConfig("server:\n  listen: 127.0.0.1:99999\n")).toHaveProperty("errors");
  });

  it("hub settings default to local fallback and take an origin only", () => {
    expect(DEFAULT_CONFIG.hub).toEqual({ url: "", fallback: "local", browser_control: true, home_link: true });
    const r = parseConfig("hub:\n  url: http://192.168.0.10:7662\n  fallback: fail\n");
    expect("config" in r && r.config.hub).toEqual({ url: "http://192.168.0.10:7662", fallback: "fail", browser_control: true, home_link: true });
    const off = parseConfig("hub:\n  browser_control: false\n");
    expect("config" in off && off.config.hub.browser_control).toBe(false);
    expect(parseConfig("hub:\n  browser_control: maybe\n")).toHaveProperty("errors");
    expect(parseConfig("hub:\n  url: https://sonbal.example.com\n")).toHaveProperty("config");
    expect(parseConfig("hub:\n  url: https://sonbal.example.com/path\n")).toHaveProperty("errors");
    expect(parseConfig("hub:\n  url: ftp://x\n")).toHaveProperty("errors");
    expect(parseConfig("hub:\n  fallback: maybe\n")).toHaveProperty("errors");
  });

  it("lays an overlay over the file, keeps it across reloads and never mutates DEFAULT_CONFIG", () => {
    const f = file("network:\n  private_addresses: allow\n");
    const s = new ConfigStore(f);
    let changes = 0;
    s.on("change", () => { changes++; });
    s.setOverlay(() => ({ "network.private_addresses": "deny" }));
    expect(s.get().network.private_addresses).toBe("deny");
    expect(changes).toBe(1);
    writeFileSync(f, "network:\n  private_addresses: allow\ntimezone: Asia/Seoul\n");
    s.reload();
    expect(s.get().network.private_addresses).toBe("deny");
    expect(s.get().timezone).toBe("Asia/Seoul");
    const missing = new ConfigStore(join(tmpHome().home, "config.yaml"));
    missing.setOverlay(() => ({ "policy.writes": "deny" }));
    expect(missing.get().policy.writes).toBe("deny");
    expect(DEFAULT_CONFIG.policy.writes).toBe("allow");
  });
});
