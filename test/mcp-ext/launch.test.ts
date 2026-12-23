import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";
import { AuditLog } from "../../src/core/audit.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import { Notices } from "../../src/core/notices.js";
import { Redactor } from "../../src/core/redact.js";
import { SecretBroker } from "../../src/core/secrets.js";
import { Vault } from "../../src/core/vault.js";
import type { SessionInfo } from "../../src/core/types.js";
import { buildLaunch } from "../../src/mcp-ext/launch.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { tmpHome } from "../helpers/tmp-home.js";

const key = randomBytes(32);
const mk: MasterKeyProvider = { kind: "env", load: async () => key, create: async () => key };
const session = { id: "s1", client: "test", route: "local" as const, capabilities: {} } as unknown as SessionInfo;
let vault: Vault; let broker: SecretBroker; let redactor: Redactor; let stateDir: string;

const def = (yaml: string) => {
  const { def, errors } = parseConnector(`sonbal: 1\nid: fx\nkind: mcp\ntitle: F\ncredentials:\n  token: { label: Token }\n${yaml}`, "fx");
  if (!def) throw new Error(JSON.stringify(errors));
  return def;
};

beforeEach(async () => {
  const p = tmpHome(), clock = fakeClock();
  redactor = new Redactor();
  vault = await Vault.open(p, mk, redactor, clock);
  const notices = new Notices(p, clock, async () => {});
  broker = new SecretBroker(vault, notices, new AuditLog(p, () => DEFAULT_CONFIG, redactor, clock), redactor, () => ["mcp:fx"]);
  stateDir = tmpDir("mcp-launch-");
});

const opts = (extra: Partial<Parameters<typeof buildLaunch>[1]> = {}) =>
  ({ broker, redactor, session, stateDir, baseEnv: { PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? "", SONBAL_HOME: "/x", SONBAL_X: "1", KEEP: "k" }, platform: process.platform, ...extra });

describe("buildLaunch", () => {
  it("resolves secrets in env and args and registers them with the redactor", async () => {
    await vault.set("fx", "default", "token", "s3cr3t-value-123", { source: "cli", secret: true });
    const l = await buildLaunch(def("transport: stdio\ncommand: node\nargs: [srv.mjs, \"--key={{secret.token}}\"]\nenv:\n  API_TOKEN: \"{{secret.token}}\"\n  KEEP: mine\n"), opts());
    expect(l).toMatchObject({ transport: "stdio", command: "node", args: ["srv.mjs", "--key=s3cr3t-value-123"], shell: false });
    if (l.transport !== "stdio") throw new Error("stdio");
    expect(l.env.API_TOKEN).toBe("s3cr3t-value-123");
    expect(redactor.redact("x s3cr3t-value-123 y")).not.toContain("s3cr3t-value-123");
    expect(l.env.PATH).toBe(process.env.PATH);
    expect(l.env.KEEP).toBe("mine");
    expect(l.env.SONBAL_X).toBeUndefined(); expect(l.env.SONBAL_HOME).toBeUndefined();
  });
  it("uses a folder of its own as the default cwd", async () => {
    const l = await buildLaunch(def("transport: stdio\ncommand: node\n"), opts());
    if (l.transport !== "stdio") throw new Error("stdio");
    expect(l.cwd).toBe(join(stateDir, "mcp", "fx")); expect(existsSync(l.cwd)).toBe(true);
  });
  it("starts .cmd commands through the shell on Windows", async () => {
    const bin = tmpDir("mcp-bin-");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(bin, "npx.cmd"), "@echo off\n"); writeFileSync(join(bin, "tool.exe"), "");
    const l = await buildLaunch(def("transport: stdio\ncommand: npx\n"), opts({ platform: "win32", baseEnv: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" } }));
    expect(l).toMatchObject({ shell: true });
    const plain = await buildLaunch(def("transport: stdio\ncommand: tool\n"), opts({ platform: "win32", baseEnv: { PATH: bin, PATHEXT: ".EXE;.CMD" } }));
    expect(plain).toMatchObject({ shell: false });
  });
  it("resolves headers and url of an http server", async () => {
    await vault.set("fx", "default", "token", "tok-abc-987", { source: "cli", secret: true });
    const l = await buildLaunch(def("transport: http\nurl: \"https://mcp.example.test/mcp?k={{secret.token}}\"\nheaders:\n  Authorization: \"Bearer {{secret.token}}\"\n"), opts());
    expect(l).toEqual({ transport: "http", url: "https://mcp.example.test/mcp?k=tok-abc-987", headers: { Authorization: "Bearer tok-abc-987" } });
  });
  it("a command that does not exist answers not_configured", async () => {
    await expect(buildLaunch(def("transport: stdio\ncommand: no-such-command-xyz\n"), opts()))
      .rejects.toMatchObject({ cause: "not_configured", message: expect.stringMatching(/no-such-command-xyz/) });
  });
  it("a missing key answers not_configured with the field and secret_request", async () => {
    await expect(buildLaunch(def("transport: stdio\ncommand: node\nenv:\n  T: \"{{secret.token}}\"\n"), opts()))
      .rejects.toMatchObject({ cause: "not_configured", message: expect.stringMatching(/fx\.token/), extra: { next_steps: [expect.stringMatching(/^secret_request\("fx"\) opens a page/)] } });
  });
});
