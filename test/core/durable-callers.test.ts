// Hub state and user files are written through writeDurable (temp file, fsync, rename, folder fsync), keeping their modes.
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stuck } from "../helpers/stuck-state.js";
import { Logger } from "../../src/core/log.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { NodeStore } from "../../src/server/nodes.js";
import { OAuthStore } from "../../src/server/oauth/store.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { writeDaemonFile } from "../../src/web/extension/install.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, REPO_CONNECTORS } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { tmpHome } from "../helpers/tmp-home.js";

vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
afterEach(() => { stuck.writes.length = 0; });

const userOnly = (f: string): void => { if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o600); };
const env = (key: Buffer) => ({ kind: "env" as const, load: async () => key, create: async () => key });

describe("durable writes of hub state", () => {
  it("the owner password file", async () => {
    const home = tmpHome();
    const o = new OwnerAccount(home, fakeClock(), new Logger(join(home.logs, "daemon.log"), new Redactor()));
    await o.setPassword(o.newSetupCode(), "a long enough password 1");
    const f = stuck.writes.find((w) => w.startsWith(home.state));
    expect(f).toBeDefined(); userOnly(f!);
  });

  it("the OAuth clients file", async () => {
    const home = tmpHome(); const clock = fakeClock(); const redactor = new Redactor(); const key = randomBytes(32);
    const s = await OAuthStore.open(home, await Vault.open(home, env(key), redactor, clock), redactor, clock, { access_s: 3600, refresh_days: 30 });
    stuck.writes.length = 0;
    s.registerClient({ client_name: "Test app", redirect_uris: ["http://127.0.0.1:9/cb"], kind: "dcr" });
    const f = stuck.writes.find((w) => w.startsWith(join(home.state, "server")));
    expect(f).toBeDefined(); userOnly(f!);
  });

  it("the attached PCs file", async () => {
    const home = tmpHome(); const clock = fakeClock(); const redactor = new Redactor(); const key = randomBytes(32);
    const n = await NodeStore.open(home, await Vault.open(home, env(key), redactor, clock), redactor, clock);
    stuck.writes.length = 0;
    n.pair(n.pairCode().code, { name: "pc", version: VERSION, capabilities: [] });
    const f = join(home.state, "server", "nodes.json");
    expect(stuck.writes).toContain(f); userOnly(f);
  });

  it("the extension's daemon file", () => {
    const dir = tmpDir("ext-");
    writeDaemonFile(dir, 1234, "s3cret-value");
    expect(stuck.writes.some((w) => w.startsWith(dir))).toBe(true);
    const f = stuck.writes.find((w) => w.startsWith(dir))!;
    userOnly(f);
  });
});

describe("durable writes of user files", () => {
  it("config set and connector_add", async () => {
    const links: AdminLinks = { secretUrl: () => "", open: vi.fn(async () => true), adminUrl: () => "", approvalUrl: () => "" };
    const s = await connect({
      core: { builtinDir: REPO_CONNECTORS, config: "timezone: UTC\n" },
      register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
    });
    stuck.writes.length = 0;
    const r = JSON.parse(text(await s.call("config", { action: "set", key: "policy.writes", value: "deny" })));
    expect(r.ok).toBe(true);
    expect(stuck.writes).toContain(s.core.paths.config);
    expect(s.core.registry.add("echo", ECHO)).toMatchObject({ ok: true });
    expect(stuck.writes).toContain(join(s.core.paths.connectors, "echo.yaml"));
  });
});
