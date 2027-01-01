import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Paths } from "../../src/core/paths.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { NodeStore } from "../../src/server/nodes.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const INFO = { name: "office-pc", version: "0.4.0", capabilities: ["read_file", "save_file"] };

let home: Paths;
let clock: ReturnType<typeof fakeClock>;
let redactor: Redactor;
let masterKey: Buffer;
let warned: string[];

beforeEach(() => {
  home = tmpHome();
  clock = fakeClock();
  redactor = new Redactor();
  masterKey = randomBytes(32);
  warned = [];
});

async function open(): Promise<NodeStore> {
  const vault = await Vault.open(home, { kind: "env", load: async () => masterKey, create: async () => masterKey }, redactor, clock);
  return NodeStore.open(home, vault, redactor, clock, (m) => warned.push(m));
}
const file = (): string => join(home.state, "server", "nodes.json");

describe("NodeStore", () => {
  it("a code pairs once and a second use fails", async () => {
    const s = await open();
    const { code, expires } = s.pairCode();
    expect(code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(expires).toBe(clock.now() + 600_000);
    const r = s.pair(code, INFO);
    expect(r.node_id).toBeTruthy();
    expect(r.device_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(() => s.pair(code, INFO)).toThrow("pairing code is wrong or expired");
  });

  it("a new code replaces the old one", async () => {
    const s = await open();
    const a = s.pairCode().code;
    const b = s.pairCode().code;
    expect(() => s.pair(a, INFO)).toThrow("pairing code is wrong or expired");
    expect(s.pair(b, INFO).node_id).toBeTruthy();
  });

  it("a code fails after 10 minutes", async () => {
    const s = await open();
    const { code } = s.pairCode();
    clock.advance(600_000);
    expect(() => s.pair(code, INFO)).toThrow("pairing code is wrong or expired");
  });

  it("5 wrong tries void the code", async () => {
    const s = await open();
    const { code } = s.pairCode();
    for (let i = 0; i < 5; i++) expect(() => s.pair("WRONGCOD", INFO)).toThrow("pairing code is wrong or expired");
    expect(() => s.pair(code, INFO)).toThrow("pairing code is wrong or expired");
  });

  it("without a code nothing pairs", async () => {
    const s = await open();
    expect(() => s.pair("ABCDEFGH", INFO)).toThrow("pairing code is wrong or expired");
  });

  it("authenticate finds the node by token and refuses a revoked one", async () => {
    const s = await open();
    const { node_id, device_token } = s.pair(s.pairCode().code, INFO);
    const n = s.authenticate(device_token);
    expect(n?.id).toBe(node_id);
    expect(n?.name).toBe("office-pc");
    expect(s.authenticate("x".repeat(43))).toBeUndefined();
    expect(s.authenticate("")).toBeUndefined();
    expect(s.revoke(node_id)).toBe(true);
    expect(s.revoke(node_id)).toBe(false);
    expect(s.authenticate(device_token)).toBeUndefined();
    expect(s.list()).toEqual([]);
  });

  it("seen updates the record", async () => {
    const s = await open();
    const { node_id } = s.pair(s.pairCode().code, INFO);
    s.seen(node_id, { last_seen: 5, last_request: "get x", version: "0.4.1", capabilities: [] });
    expect(s.list()[0]).toMatchObject({ last_seen: 5, last_request: "get x", version: "0.4.1", capabilities: [] });
  });

  it("keeps the programs of a PC: a new one when it connects, a known one only when it calls", async () => {
    const s = await open(), id = s.pair(s.pairCode().code, INFO).node_id, names = (): string[] => s.list()[0]!.programs!.map((p) => p.name);
    s.used(id, "claude-code", false); const first = clock.now(); clock.advance(1000); s.used(id, "claude-code", false);
    expect(s.list()[0]!.programs).toEqual([{ name: "claude-code", last: first }]);
    s.used(id, "dsh", true); clock.advance(1000); s.used(id, "claude-code", true); expect(names()).toEqual(["claude-code", "dsh"]);
    s.flush(); expect((await open()).list()[0]!.programs).toHaveLength(2);
    clock.advance(91 * 86_400_000); s.used(id, "new", true); expect(names()).toEqual(["new"]);
    for (let i = 0; i < 40; i++) s.used(id, `p${i}`, true); expect(names()).toHaveLength(30);
    s.used(id, "  ", true); s.used("nobody", "x", true); expect(names()[0]).toBe("p39");
  });
  it("seen never throws a disk error into the PC's request: it warns, and tries again a minute later", async () => {
    const s = await open();
    const { node_id } = s.pair(s.pairCode().code, INFO);
    rmSync(file()); mkdirSync(file());   // a folder in its place: the file cannot be replaced
    clock.advance(61_000);
    expect(() => s.seen(node_id, { last_seen: clock.now() })).not.toThrow();
    expect(warned.filter((w) => w.includes("saving attached PC times"))).toHaveLength(1);
    s.seen(node_id, { last_seen: clock.now() });   // within the minute: no new try, no new warning
    expect(warned.filter((w) => w.includes("saving attached PC times"))).toHaveLength(1);
    expect(s.list()[0]!.last_seen).toBe(clock.now());
  });

  it("the file holds no token value and the token is redacted", async () => {
    const s = await open();
    const { device_token } = s.pair(s.pairCode().code, INFO);
    s.flush();
    expect(existsSync(file())).toBe(true);
    expect(readFileSync(file(), "utf8")).not.toContain(device_token);
    expect(redactor.redact(device_token)).toBe("***");
  });

  it("a restart keeps the nodes", async () => {
    const s = await open();
    const { node_id, device_token } = s.pair(s.pairCode().code, INFO);
    s.flush();
    const t = await open();
    expect(t.list().map((n) => n.id)).toEqual([node_id]);
    expect(t.authenticate(device_token)?.id).toBe(node_id);
  });

  it("an unreadable file is moved aside with a warning, not dropped silently", async () => {
    mkdirSync(join(home.state, "server"), { recursive: true });
    writeFileSync(file(), "{ not json");
    const s = await open();
    expect(s.list()).toEqual([]);
    expect(warned.join(String.fromCharCode(10))).toMatch(/nodes\.json is unreadable.*moved to .*corrupt-.*must pair again/);
    expect(readdirSync(join(home.state, "server")).some((f) => f.startsWith("nodes.json.corrupt-"))).toBe(true);
  });

  it("dropped records are reported", async () => {
    mkdirSync(join(home.state, "server"), { recursive: true });
    writeFileSync(file(), JSON.stringify({ version: 1, nodes: [{ id: 1 }] }));
    await open();
    expect(warned.join(String.fromCharCode(10))).toMatch(/1 unreadable record/);
  });

  it("malformed info does not burn the code", async () => {
    const s = await open();
    const { code } = s.pairCode();
    expect(() => s.pair(code, { name: "", version: "1", capabilities: [] })).toThrow("required");
    expect(s.pair(code, INFO).node_id).toBeTruthy();
  });
});
