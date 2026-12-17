// The real dist/cli.mjs against real daemons in temporary homes. Fake keys only. Run with `npm run test:e2e`.
// Nothing here may touch the user's real Claude config: Claude Desktop's config path is always pointed at a temp
// file, and `install claude-code` (which would run the real `claude` command) is never started.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { paths } from "../../src/core/paths.js";
import { cleanup, freePort, freshHome, runCli as runCliIn, upstream, waitFor } from "./helpers.js";

const SHIM_PATH = resolve("dist/shim.mjs");
const scratch = mkdtempSync(join(tmpdir(), `${BRAND.cli}-cli-e2e-`));
const desktopConfig = join(scratch, "claude_desktop_config.json");

afterAll(async () => {
  await cleanup();
  rmSync(scratch, { recursive: true, force: true });
});

/** The CLI against `home`, with Claude Desktop's config always pointed at a temp file. */
const runCli = (home: string, args: string[], stdin = "") =>
  runCliIn(home, args, stdin, { [`${BRAND.envPrefix}_CLAUDE_DESKTOP_CONFIG`]: desktopConfig });

describe("cli: daemon and secrets", () => {
  const home = freshHome();
  const cli = (args: string[], stdin?: string) => runCli(home, args, stdin);

  it("start, secret set via stdin, status, stop", async () => {
    expect(JSON.parse((await cli(["start", "--json"])).stdout).pid).toBeGreaterThan(0);
    const set = await cli(["secret", "set", "echo", "token"], "fakeEchoToken123456\n");
    expect(set.code).toBe(0);
    expect(set.stdout).toContain("echo.default.token");
    expect(set.stderr).toContain("reading the value from standard input");
    expect((await cli(["secret", "set", "echo", "nope"], "fakeValue123456\n")).stderr).not.toContain("reading the value");   // checked before reading
    expect(set.stdout + set.stderr).not.toContain("fakeEchoToken123456");
    expect(JSON.parse((await cli(["status", "--json"])).stdout).vault.state).toBe("unlocked");
    const list = await cli(["secret", "list", "--json"]);
    expect(list.stdout).not.toContain("fakeEchoToken123456");
    expect(JSON.parse(list.stdout).secrets.map((s: { id: string }) => s.id)).toContain("echo.default.token");
    const stop = await cli(["stop"]);
    expect(stop.code).toBe(0);
    await waitFor(() => !existsSync(join(home, "state", "daemon.json")), 10_000);
  });

  it("start again after a stop, list in text, delete, and a bad field fails with the fields named", async () => {
    expect((await cli(["start"])).code).toBe(0);
    expect((await cli(["start", "--json"])).stdout).toContain('"already_running": true');
    const text = await cli(["secret", "list", "echo"]);
    expect(text.stdout).toMatch(/echo\.default\.token\s+secret\s+cli/);
    const bad = await cli(["secret", "set", "echo", "nope"], "fakeValue123456\n");
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('no credential field "nope"');
    expect(bad.stderr).toContain("token");
    expect((await cli(["secret", "set", "echo", "token"], "\n")).stderr).toContain("No value was given");
    expect((await cli(["secret", "delete", "echo", "--account", "other"])).code).toBe(1);
    const del = await cli(["secret", "delete", "echo", "token"]);
    expect(del.code).toBe(0);
    expect((await cli(["secret", "list", "--json"])).stdout).not.toContain("echo.default.token");
  });

  it("imports a NAME=VALUE file by path and prints ids and skipped names only", async () => {
    const file = join(scratch, "fake.env");
    writeFileSync(file, [
      "# fake values only", "KIS_APP_KEY=PSfakeKisAppKey1234", "KIS_ACCOUNT_STOCK=12345678-01", "KIS_ACCOUNT_STOCK_APP_SECRET=fakeKisSecretValue123456",
      `${BRAND.envPrefix}_SECRET_ECHO_TOKEN=fakeEchoImported123456`, "UNRELATED_NAME=fakeUnrelatedValue123",
    ].join("\n"));
    const r = await cli(["secret", "import", file]);
    expect(r.code).toBe(0);
    for (const id of ["kis.default.app_key", "kis.stock.account_no", "kis.stock.app_secret", "echo.default.token"]) expect(r.stdout).toContain(id);
    expect(r.stdout).toContain("UNRELATED_NAME");
    for (const v of ["PSfakeKisAppKey1234", "12345678-01", "fakeKisSecretValue123456", "fakeEchoImported123456", "fakeUnrelatedValue123"]) expect(r.stdout + r.stderr).not.toContain(v);
    const ids = JSON.parse((await cli(["secret", "list", "kis", "--json"])).stdout).secrets.map((s: { id: string }) => s.id).sort();
    expect(ids).toEqual(["kis.default.app_key", "kis.stock.account_no", "kis.stock.app_secret"]);
    expect((await cli(["secret", "import", join(scratch, "missing.env")])).stderr).toContain("Cannot read");
  });

  it("adds, lists, tests and removes a connector", async () => {
    const yaml = join(scratch, "echo2.yaml");
    writeFileSync(yaml, `${BRAND.formatKey}: 1
id: echo2
kind: http
title: Echo two
hosts:
  default: http://127.0.0.1:${upstream.port}
credentials:
  token: { label: Token }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.token}}" }
tools:
  - { name: ping, description: Ping., request: { path: /ping } }
health: { path: /cli-health-check }
`);
    const add = await cli(["connector", "add", yaml]);
    expect(add.code).toBe(0);
    expect(add.stdout).toContain("Added connector echo2");
    expect((await cli(["connector", "list"])).stdout).toMatch(/echo2\s+user\s+needs keys/);
    await cli(["secret", "set", "echo2", "token"], "fakeEcho2Token123456\n");
    const t = await cli(["connector", "test", "echo2"]);
    expect(t.code).toBe(0);
    expect(t.stdout).toContain("echo2: ok");
    expect(upstream.count("GET", "/cli-health-check")).toBe(1);

    writeFileSync(yaml, "not: a connector\n");
    const bad = await cli(["connector", "add", yaml]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/not added/);
    expect((await cli(["connector", "remove", "echo2"])).stdout).toContain("Removed connector echo2");
    expect((await cli(["connector", "remove", "kis"])).code).toBe(1);
  });

  it("open prints a one-time admin address with --json and never starts a browser", async () => {
    const r = await cli(["open", "--json"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ opened: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/\?t=/) });
    const s = await cli(["open", "echo", "--no-open", "--json"]);
    expect(JSON.parse(s.stdout).url).toMatch(/\?t=/);
    expect((await cli(["open", "nonexistent", "--json"])).code).toBe(1);
  });

  it("doctor reports ok or fix per item", async () => {
    const r = await cli(["doctor", "--json"]);
    const checks: Array<{ name: string; ok: boolean; fix?: string }> = JSON.parse(r.stdout).checks;
    for (const name of ["node", "home folder", "daemon", "vault", "config", "connectors", "admin page"]) expect(checks.find((c) => c.name === name)?.ok, name).toBe(true);
    expect((await cli(["doctor"])).stdout).toMatch(/^ok {2} node:/m);
  });

  it("logs and audit show what happened without any key value", async () => {
    const logs = await cli(["logs", "--lines", "5", "--json"]);
    expect(JSON.parse(logs.stdout).lines.length).toBeGreaterThan(0);
    const audit = await cli(["audit", "--connector", "echo", "--effect", "admin", "--json"]);
    const rows = JSON.parse(audit.stdout) as Array<{ tool: string; note: string }>;
    expect(rows.map((r) => r.tool)).toContain("cli_secret_set");
    expect(audit.stdout).not.toContain("fakeEchoToken123456");
    expect((await cli(["audit", "--since", "1h"])).code).toBe(0);
    expect((await cli(["audit", "--since", "yesterday-ish"])).stderr).toContain("not a time");
    await cli(["stop"]);
  });
});

describe("cli: no daemon, installs and misuse", () => {
  const home = freshHome();
  const cli = (args: string[], stdin?: string) => runCli(home, args, stdin);

  it("status and stop with nothing running", async () => {
    const s = await cli(["status", "--json"]);
    expect(s.code).toBe(1);
    expect(JSON.parse(s.stdout)).toEqual({ running: false, next: [`${BRAND.cli} start`] });
    expect((await cli(["status"])).stdout).toContain("not running");
    expect((await cli(["stop"])).code).toBe(0);
    expect(existsSync(paths(home).daemonJson)).toBe(false);
  });

  it("install claude-desktop writes only the temp config and keeps other servers", async () => {
    writeFileSync(desktopConfig, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const r = await cli(["install", "claude-desktop", "--json"]);
    expect(r.code).toBe(0);
    const cfg = JSON.parse(readFileSync(desktopConfig, "utf8"));
    expect(cfg.mcpServers.other).toEqual({ command: "x" });
    expect(cfg.mcpServers[BRAND.serverName]).toEqual({ command: process.execPath, args: [SHIM_PATH] });
    expect(existsSync(`${desktopConfig}.bak`)).toBe(true);
  });

  it("misuse exits 2 with the next step; --json errors are JSON", async () => {
    const unknown = await cli(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain(`next: ${BRAND.cli} help`);
    expect((await cli(["secret"])).stderr).toContain("needs one of");
    expect((await cli(["secret", "set", "echo"])).code).toBe(2);
    expect((await cli(["logs", "--bogus"])).code).toBe(2);
    const j = await cli(["secret", "set", "echo", "nope", "--json"], "fakeValue123456\n");
    expect(JSON.parse(j.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("no credential field") });
    expect((await cli(["help"])).stdout).toContain("secret import <file>");
    const notHub = await cli(["server", "setup-code"]);
    expect(notHub.code).toBe(1);
    expect(notHub.stderr).toContain("not running in server mode");
    await cli(["stop"]);
  });
});

describe("cli: hub owner setup", () => {
  it("a fresh hub logs one setup code; server setup-code prints a new one that sets the owner password", async () => {
    const port = await freePort();
    const home = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n` });
    const cli = (args: string[], stdin?: string) => runCli(home, args, stdin);
    expect((await cli(["start"])).code).toBe(0);
    const log = join(home, "logs", "daemon.log");
    await waitFor(() => existsSync(log) && /Setup code: [2-9A-HJ-NP-Z]{8} \(valid 30 minutes; run "sonbal server setup-code" for a new one\)/.test(readFileSync(log, "utf8")), 10_000);
    const first = /Setup code: (\w{8})/.exec(readFileSync(log, "utf8"))![1]!;
    const r = await cli(["server", "setup-code", "--json"]);
    expect(r.code).toBe(0);
    const issued = JSON.parse(r.stdout) as { code: string; expires_in_s: number; replaces_password: boolean };
    expect(issued).toMatchObject({ expires_in_s: 1800, replaces_password: false });
    expect(readFileSync(log, "utf8")).not.toContain(issued.code);   // the log says a code was issued, not which
    const setup = (code: string) => fetch(`http://127.0.0.1:${port}/setup`, {
      method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ code, password: "a long fake owner password" }),
    });
    if (first !== issued.code) expect((await setup(first)).status).toBe(400);   // the newer code replaced it
    const done = await setup(issued.code);
    expect(done.status).toBe(200);
    expect(done.headers.get("set-cookie")).toMatch(/SameSite=Lax/);
    expect((await cli(["server", "setup-code"])).stdout).toContain("replaces the current owner password");
    expect(readFileSync(log, "utf8")).not.toContain("a long fake owner password");

    // Locked out from the internet: server set-password on the hub (over the pipe, value on stdin) gets the owner back.
    const login = (password: string) => fetch(`http://127.0.0.1:${port}/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ password }),
    });
    const oldCookie = String(done.headers.get("set-cookie")).split(";")[0]!;
    for (let i = 0; i < 5; i++) await login("wrong fake password");
    expect((await login("a long fake owner password")).status).toBe(429);
    const reset = await cli(["server", "set-password"], "fake password from the pipe\n");
    expect(reset.code).toBe(0);
    expect(reset.stdout).toContain("Owner password set");
    expect(reset.stdout + reset.stderr).not.toContain("fake password from the pipe");
    expect((await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie: oldCookie }, redirect: "manual" })).status).toBe(302);
    expect((await login("fake password from the pipe")).status).toBe(200);
    expect((await cli(["server", "set-password"], "short\n")).stderr).toContain("8 characters");
    expect(readFileSync(log, "utf8")).not.toContain("fake password from the pipe");
    await cli(["stop"]);
  });
});

describe("cli: redaction-check", () => {
  const home = freshHome();
  const cli = (args: string[], stdin?: string) => runCli(home, args, stdin);

  it("prints only the number of stored key occurrences, and {count} with --json", async () => {
    expect((await cli(["secret", "set", "echo", "token"], "fakeEchoToken123456\n")).code).toBe(0);
    const text = await cli(["redaction-check"], "a fakeEchoToken123456 b fakeEchoToken123456\n");
    expect(text.code).toBe(0);
    expect(text.stdout).toBe("2\n");
    expect(text.stdout + text.stderr).not.toContain("fakeEchoToken123456");
    const json = await cli(["redaction-check", "--json"], "nothing secret here");
    expect(JSON.parse(json.stdout)).toEqual({ count: 0 });
    const big = await cli(["redaction-check"], "x".repeat(3_100_000));
    expect(big.code).toBe(1);
    expect(big.stderr).toContain("in parts");
    await cli(["stop"]);
  });
});
