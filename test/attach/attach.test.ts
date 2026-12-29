// `attach` (plan Task 9): an in-process hub and PC. Pairing, sealed key migration with the clash rule, connector
// migration, the settings that differ, hub.url, autostart, and the pinned transport key (Review Focus 2).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stuck } from "../helpers/stuck-state.js";
import { attach, AttachError, keysOnHub, storeKeysOnHub, writeConfig, HUB_NS, linkCheck, pcCapabilities, PC_CAPABILITIES, pushLoginHosts, syncLoginHosts, type AttachOptions } from "../../src/attach/attach.js";
import { fakeAutostart, fakeAutostartFile } from "../../src/attach/autostart.js";
import { standaloneFile } from "../../src/attach/fallback.js";
import { MIRROR_MARKER, mirrorFile } from "../../src/attach/mirror.js";
import { BRAND } from "../../src/brand.js";
import { PUSH_BODY_MAX_BYTES, PUSH_DOMAINS_MAX } from "../../src/node-link.js";
import type { Core } from "../../src/core/index.js";
import { cliCommands, pcCommands } from "../../src/daemon/cli-commands.js";
import { secretSetTool } from "../../src/mcp/tools/secret-set.js";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { Session } from "../../src/mcp/session.js";
import type { AdminLinks } from "../../src/mcp/tools/common.js";
import { attachedMode } from "../../src/server/mode.js";
import { seal, sealContext, TransportKey } from "../../src/server/transport-key.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";
import { nodeHub, PUBLIC, type NodeHub } from "../helpers/node-hub.js";
import { ECHO, readAll, testCore } from "../helpers/test-core.js";

vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));
const MINE = `sonbal: 1
id: mine
kind: http
title: Mine
hosts: { default: https://mine.example.test }
credentials:
  api_key: { label: API key, required: true }
`;
const HUB_ECHO = "fakeHubEchoToken0001";
const PC_ECHO = "fakePcEchoToken12345";
const PC_FRED = "fakePcFredKey987654";
const PC_MINE = "fakePcMineKey555555";
const PC_VALUES = [PC_ECHO, PC_FRED, PC_MINE];
const COMMAND = ["/usr/bin/node", "/opt/sonbal/daemon.mjs", "--attached"];
const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };

let hub: NodeHub;
const cores: Core[] = [];
afterEach(async () => {
  await hub?.close();
  for (const c of cores.splice(0)) await c.close();
});

async function setup(o: { hubConfig?: string; pcConfig?: string } = {}) {
  hub = await nodeHub({ core: { user: { "echo.yaml": ECHO, "fred.yaml": FRED_EXAMPLE }, secrets: { "echo.default.token": HUB_ECHO }, ...(o.hubConfig ? { config: o.hubConfig } : {}) } });
  const pc = await testCore({
    user: { "echo.yaml": ECHO, "fred.yaml": FRED_EXAMPLE, "mine.yaml": MINE, "fromold.yaml": `${MIRROR_MARKER}\n${MINE.replace(/mine/g, "fromold")}` },
    secrets: { "echo.default.token": PC_ECHO, "fred.default.api_key": PC_FRED, "mine.default.api_key": PC_MINE },
    ...(o.pcConfig ? { config: o.pcConfig } : {}),
  });
  cores.push(pc);
  // Every request the PC sends, as sent (the body text), to check that no value crosses the link in the clear.
  const sent: Array<{ url: string; body: string }> = [];
  let beforeRequest: (url: string, body: string) => Promise<void> = async () => {};
  const recFetch: typeof fetch = async (input, init) => {
    const url = String(input), body = String(init?.body ?? "");
    await beforeRequest(url, body);
    sent.push({ url, body });
    return fetch(input, init);
  };
  const opts = (over: Partial<AttachOptions> = {}): AttachOptions => ({
    url: hub.base, code: hub.pairCode(), name: "Desk PC", keys: "keep", connectors: "move", overwrite: [], ...over,
  });
  const deps = { core: pc, autostart: fakeAutostart(pc.paths), autostartCommand: COMMAND, fetch: recFetch };
  return { pc, sent, opts, deps, onRequest: (f: typeof beforeRequest) => { beforeRequest = f; } };
}

const hubValue = (id: string): string | undefined => {
  const [c, p, f] = id.split(".");
  return hub.core.vault.resolveField(c!, p!, f!)?.value;
};

describe("attach", () => {
  it("pairs, pins the hub's key, moves keys sealed (the hub keeps a clashing one), moves own connectors and writes hub.url", async () => {
    const s = await setup({ hubConfig: "audit:\n  reads: full\nfiles:\n  dirs: [/hub/only]\n" });
    const r = await attach(s.opts(), s.deps);

    // Steps 2-3: the pairing is kept in the internal kv, with the hub's transport public key pinned.
    expect(s.pc.vault.kvGet(HUB_NS, "node_id")?.value).toBe(r.node_id);
    const token = s.pc.vault.kvGet(HUB_NS, "device_token")!.value;
    expect(hub.nodes.authenticate(token)?.name).toBe("Desk PC");
    expect(hub.nodes.authenticate(token)?.hub_url).toBe(hub.base);   // the address this PC uses: its links are built on it
    const pinned = JSON.parse(s.pc.vault.kvGet(HUB_NS, "hub_key")!.value);
    expect(pinned).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String), mlkem: expect.any(String) });

    // Step 4: fred moved; echo clashed (the hub's copy stays); mine waited for its connector (step 5) and then moved.
    expect(r.keys.moved.sort()).toEqual(["fred.default.api_key", "mine.default.api_key"]);
    expect(r.keys.clashes).toEqual(["echo.default.token"]);
    expect(r.keys.failed).toEqual([]);
    expect(hubValue("fred.default.api_key")).toBe(PC_FRED);
    expect(hubValue("mine.default.api_key")).toBe(PC_MINE);
    expect(hubValue("echo.default.token")).toBe(HUB_ECHO);
    // keep (the default): the PC copies stay.
    expect(r.keys.kept.sort()).toEqual(["echo.default.token", "fred.default.api_key", "mine.default.api_key"]);
    expect(s.pc.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);

    // Step 5: own connectors only (not one mirrored from an earlier hub); same-id ones are clashes.
    expect(r.connectors.moved).toEqual(["mine"]);
    expect(r.connectors.clashes.sort()).toEqual(["echo", "fred"]);
    expect(hub.core.registry.get("mine")).toBeDefined();
    expect(hub.core.registry.get("fromold")).toBeUndefined();

    // Step 6: the settings that differ (machine-local sections such as files.dirs are left out).
    expect(r.config_diff).toEqual(['audit.reads: this PC "summary", hub "full"']);
    // Step 7.
    expect(s.pc.config.get().hub.url).toBe(hub.base);
    expect(attachedMode(s.pc.config.get(), s.pc.vault)).toBe(true);
    // Step 8: the fake runner got the daemon command.
    expect(r.autostart).toBe("registered");
    expect(JSON.parse(readFileSync(fakeAutostartFile(s.pc.paths), "utf8"))).toEqual({ cmd: COMMAND });

    // Sealed on the wire: no key value, in any request the PC sent.
    const wire = s.sent.map((x) => x.body).join("\n");
    for (const v of PC_VALUES) expect(wire).not.toContain(v);
    expect(s.sent.filter((x) => x.body.includes('"secret-set-sealed"')).length).toBe(3);

    // No value, device token or pairing code in either side's log or audit records (redaction-check style).
    const code = s.sent.map((x) => JSON.parse(x.body)).find((b) => typeof b.code === "string")?.code as string;
    expect(readAll(hub.core.paths.logs)).toContain('PC "Desk PC" attached');
    expect(readAll(s.pc.paths.logs)).toContain(`attached to the hub at ${hub.base}`);
    for (const core of [s.pc, hub.core]) {
      const files = readAll(core.paths.logs) + readAll(core.paths.audit);
      for (const v of [...PC_VALUES, HUB_ECHO, token, code]) expect(files).not.toContain(v);
      expect(core.redactor.count(files)).toBe(0);
    }
    // The hub's audit has each action taken for the PC, under its name and route attached.
    const audit = await hub.core.audit.query({ limit: 100 });
    expect(audit.some((a) => a.tool === "cli_secret_set" && a.session.client === "Desk PC" && a.session.route === "attached")).toBe(true);
    expect(audit.some((a) => a.tool === "cli_connector_add" && a.connector === "mine")).toBe(true);
  });

  it("--overwrite replaces a clashing key and connector on the hub", async () => {
    const s = await setup();
    const r = await attach(s.opts({ overwrite: ["echo.default.token", "fred"] }), s.deps);
    expect(r.keys.clashes).toEqual([]);
    expect(r.keys.moved.sort()).toEqual(["echo.default.token", "fred.default.api_key", "mine.default.api_key"]);
    expect(hubValue("echo.default.token")).toBe(PC_ECHO);
    expect(r.connectors.moved.sort()).toEqual(["fred", "mine"]);
    expect(r.connectors.clashes).toEqual(["echo"]);
  });

  it("site sign-ins stay on this PC (J16): not sent, not a failure, listed under keys.kept with the reason; --keys move does not delete them", async () => {
    const SITE_PW = "fakeSitePassword987654";
    for (const keys of ["keep", "move"] as const) {
      const s = await setup();
      await s.pc.vault.set("site", "demo", "password", SITE_PW, { source: "tool", secret: true });
      const r = await attach(s.opts({ keys }), s.deps);
      expect(r.keys.failed, keys).toEqual([]);
      expect(r.keys.moved, keys).not.toContain("site.demo.password");
      expect(r.keys.kept, keys).toContain("site.demo.password: site sign-ins stay on this PC (J16)");
      expect(s.pc.vault.resolveField("site", "demo", "password")?.value, keys).toBe(SITE_PW);
      expect(hub.core.vault.list("site"), keys).toEqual([]);
      expect(s.sent.map((x) => x.body).join(" "), keys).not.toContain(SITE_PW);
      await hub.close();
      for (const c of cores.splice(0)) await c.close();
    }
  });

  it("--keys move deletes a PC copy only once the hub confirmed it", async () => {
    const s = await setup();
    const r = await attach(s.opts({ keys: "move" }), s.deps);
    expect(r.keys.moved.sort()).toEqual(["fred.default.api_key", "mine.default.api_key"]);
    expect(s.pc.vault.resolveField("fred", "default", "api_key")).toBeUndefined();
    expect(s.pc.vault.resolveField("mine", "default", "api_key")).toBeUndefined();
    // The clash was not taken by the hub, so the PC keeps its copy.
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
    expect(r.keys.kept).toEqual(["echo.default.token"]);
  });

  it("--keys move keeps a PC copy the hub refused", async () => {
    const s = await setup();
    // The hub refuses fred's key (as for a vault write that failed there).
    s.onRequest(async (_url, body) => {
      if (body.includes('"secret-set-sealed"') && body.includes('"fred"')) await hub.core.registry.remove("fred");
    });
    const r = await attach(s.opts({ keys: "move", connectors: "skip" }), s.deps);
    expect(r.keys.failed.some((f) => f.startsWith("fred.default.api_key: "))).toBe(true);
    expect(s.pc.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);
    expect(r.keys.kept).toContain("fred.default.api_key");
  });

  it("stops before sealing when the hub's transport key changed after pairing, and puts the earlier pairing back", async () => {
    const s = await setup();
    let hellos = 0;
    s.onRequest(async (url) => {
      // The hub's vault was rebuilt between pairing and the first sealing step: a new transport key pair.
      if (url.endsWith("/node/hello") && ++hellos === 2) await hub.core.vault.kvDelete("_internal.server", "transport_key");
    });
    const err = await attach(s.opts(), s.deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AttachError);
    expect((err as Error).message).toContain(`the hub's key changed; run \`sonbal attach ${hub.base}\` again`);
    expect(s.sent.some((x) => x.body.includes('"secret-set-sealed"'))).toBe(false);
    expect(hubValue("fred.default.api_key")).toBeUndefined();
    // Nothing of the new pairing stays: not attached, no hub.url, no autostart.
    expect(s.pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
    expect(s.pc.config.get().hub.url).toBe("");
    expect(existsSync(fakeAutostartFile(s.pc.paths))).toBe(false);
    expect(s.pc.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);
  });

  it("--keys move keeps every PC copy when a later step stops the attach", async () => {
    const s = await setup();
    // The hub goes away after the last key was confirmed, before step 6 answers.
    s.onRequest(async (_url, body) => {
      if (body.includes('"server-config-text"')) throw new TypeError("fetch failed");
    });
    const err = await attach(s.opts({ keys: "move" }), s.deps).catch((e: unknown) => e) as AttachError;
    expect(err).toBeInstanceOf(AttachError);
    expect(hubValue("fred.default.api_key")).toBe(PC_FRED);   // the hub had confirmed them...
    expect(s.pc.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);   // ...and the PC still has them
    expect(s.pc.vault.resolveField("mine", "default", "api_key")?.value).toBe(PC_MINE);
    expect(s.pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
    const node = hub.nodes.list()[0]!.id;
    expect(err.message).toContain(`sonbal server nodes --revoke ${node}`);
  });

  it("stops when the key in the pairing answer is not the one hello showed", async () => {
    const s = await setup();
    s.onRequest(async (url) => {
      if (url.endsWith("/node/pair")) await hub.core.vault.kvDelete("_internal.server", "transport_key");
    });
    const err = await attach(s.opts(), s.deps).catch((e: unknown) => e) as AttachError;
    expect(err.message).toContain("the hub's key changed");
    expect(err.message).toContain(`--revoke ${hub.nodes.list()[0]!.id}`);
    expect(s.pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
    expect(s.sent.some((x) => x.body.includes('"secret-set-sealed"'))).toBe(false);
  });

  it("a failed re-attach leaves the earlier attachment working (token, pinned key, hub.url)", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const before = ["device_token", "node_id", "hub_key"].map((k) => s.pc.vault.kvGet(HUB_NS, k)?.value);
    const second = await nodeHub();
    try {
      s.onRequest(async (url, body) => {
        if (url.startsWith(second.base) && body.includes('"server-config-text"')) throw new TypeError("fetch failed");
      });
      await expect(attach({ ...s.opts({ keys: "skip", connectors: "skip" }), url: second.base, code: second.pairCode() }, s.deps)).rejects.toThrow(/Attaching stopped/);
    } finally { await second.close(); }
    expect(["device_token", "node_id", "hub_key"].map((k) => s.pc.vault.kvGet(HUB_NS, k)?.value)).toEqual(before);
    expect(s.pc.config.get().hub.url).toBe(hub.base);
    // Still usable: a sealed command to the first hub passes the pin check and lands there.
    const cli = cliCommands(s.pc, links, undefined, pcCommands({ hubMode: false, fetch: s.deps.fetch }));
    const r = await cli({ sonbal: "cli", id: "1", command: "secret-set", args: { connector: "fred", field: "api_key", value: "fakeAgainFredKey1357" } } as never,
      new Session({ id: "cli", client: "sonbal", route: "cli", capabilities: {} }));
    expect(r).toMatchObject({ ok: true, result: { hub: hub.base } });
    expect(hubValue("fred.default.api_key")).toBe("fakeAgainFredKey1357");
  });

  it("while attached, issues and issues-resolve run on the hub (which holds this PC's records too)", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const failedId = await hub.core.audit.write({ session: { client: "claude.ai", id: "r1", route: "remote" }, tool: "get", connector: "kosis", effect: "read", result: { ok: false, cause: "plugin_error", error: "boom" } });
    const cli = cliCommands(s.pc, links, undefined, pcCommands({ hubMode: false, fetch: s.deps.fetch }));
    const session = new Session({ id: "cli", client: "sonbal", route: "cli", capabilities: {} });
    const call = (command: string, args: Record<string, unknown>) => cli({ sonbal: "cli", id: "1", command, args } as never, session);
    const rep = await call("issues", { since: "2000-01-01T00:00:00.000Z" }) as { ok: boolean; result: { source: string; failures: Array<{ example_id: string; category: string }> } };
    expect(rep.ok).toBe(true);
    expect(rep.result.source).toBe(`hub ${hub.base}`);
    expect(rep.result.failures).toEqual([expect.objectContaining({ example_id: failedId, category: "sonbal" })]);
    expect(await call("issues-resolve", { id: failedId, status: "fixed", note: "PR #1" })).toMatchObject({ ok: true, result: { resolved: failedId, hub: hub.base } });
    const after = await call("issues", { since: "2000-01-01T00:00:00.000Z" }) as { result: { failures: unknown[]; resolved: Array<{ resolved: { status: string; note: string } }> } };
    expect(after.result.failures).toEqual([]);
    expect(after.result.resolved).toEqual([expect.objectContaining({ resolved: expect.objectContaining({ status: "fixed", note: "PR #1" }) })]);
    expect(await call("issues-resolve", { id: "a_nope", status: "fixed" })).toMatchObject({ ok: false });
  });

  it("while attached, secret-set for a site sign-in stores on this PC and is never sent to the hub", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const sentBefore = s.sent.length;
    const cli = cliCommands(s.pc, links, undefined, pcCommands({ hubMode: false, fetch: s.deps.fetch }));
    const session = new Session({ id: "cli", client: "sonbal", route: "cli", capabilities: {} });
    const call = (command: string, args: Record<string, unknown>) => cli({ sonbal: "cli", id: "1", command, args } as never, session);
    expect(await call("secret-set", { connector: "site", field: "password", account: "demo", value: "fakeSitePassword987654" })).toMatchObject({ ok: true, result: { stored: "site.demo.password" } });
    expect(await call("secret-set", { connector: "site", field: "password", value: "fakeSitePassword987654" })).toMatchObject({ ok: false });
    expect(s.pc.vault.resolveField("site", "demo", "password")?.value).toBe("fakeSitePassword987654");
    expect(hub.core.vault.list("site")).toEqual([]);
    expect(s.sent.length).toBe(sentBefore);
    const list = await call("secret-list", { connector: "site" }) as { result: { secrets: Array<{ id: string }>; hub?: string } };
    expect(list.result.secrets.map((e) => e.id)).toEqual(["site.demo.password"]);
    expect(list.result.hub).toBeUndefined();
  });

  it("refuses a wrong pairing code without storing anything", async () => {
    const s = await setup();
    const err = await attach(s.opts({ code: "WRONGCOD" }), s.deps).catch((e: unknown) => e) as AttachError;
    expect(err.message).toMatch(/refused the pairing code/);
    expect(err.next.join(" ")).toMatch(/server pair-code/);
    expect(s.pc.vault.kvGet(HUB_NS, "device_token")).toBeUndefined();
  });

  it("re-attaching to another hub replaces the pairing and drops the earlier hub's copy and standalone period", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const first = s.pc.vault.kvGet(HUB_NS, "device_token")!.value;
    writeFileSync(mirrorFile(s.pc.paths), "{}\n");
    writeFileSync(standaloneFile(s.pc.paths), JSON.stringify({ since: 1 }));
    const second = await nodeHub();
    try {
      const r = await attach({ ...s.opts({ keys: "skip", connectors: "skip" }), url: second.base, code: second.pairCode() }, s.deps);
      expect(s.pc.config.get().hub.url).toBe(second.base);
      expect(second.nodes.authenticate(s.pc.vault.kvGet(HUB_NS, "device_token")!.value)?.id).toBe(r.node_id);
      expect(s.pc.vault.kvGet(HUB_NS, "device_token")!.value).not.toBe(first);
      expect(existsSync(mirrorFile(s.pc.paths))).toBe(false);
      expect(existsSync(standaloneFile(s.pc.paths))).toBe(false);
      // The earlier node was ended on the earlier hub: its token no longer works there.
      expect(r.previous).toMatchObject({ hub: hub.base, told: true });
      expect(hub.nodes.authenticate(first)).toBeUndefined();
    } finally { await second.close(); }
  });

  it("re-attaching when the earlier hub cannot be reached says so with the node to disconnect there", async () => {
    const s = await setup();
    const firstReport = await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const second = await nodeHub();
    try {
      await hub.kill();
      const r = await attach({ ...s.opts({ keys: "skip", connectors: "skip" }), url: second.base, code: second.pairCode() }, s.deps);
      expect(r.previous).toMatchObject({ hub: hub.base, node_id: firstReport.node_id, told: false, note: expect.stringMatching(/ECONNREFUSED/) });
    } finally { await second.close(); }
  });

  it("refuses a hub address with a path, and a PC that is a hub itself", async () => {
    const s = await setup();
    await expect(attach(s.opts({ url: `${hub.base}/admin` }), s.deps)).rejects.toThrow(/not a hub address/);
    const asHub = await testCore({ config: "server:\n  enabled: true\n" });
    cores.push(asHub);
    await expect(attach(s.opts(), { ...s.deps, core: asHub })).rejects.toThrow(/hub itself/);
  });
});

describe("linkCheck (design 6.10 at run time, before each job-stream connection)", () => {
  it("passes a compatible hub with the pinned key; refuses a changed key; leaves an unreachable hub to the stream", async () => {
    const { pc, opts, deps } = await setup();
    await attach(opts(), deps);
    expect(await linkCheck(pc, hub.base)).toEqual({ publicUrl: PUBLIC });
    await pc.vault.kvSet(HUB_NS, "hub_key", JSON.stringify({ kty: "EC", crv: "P-256", x: "AAAA", y: "BBBB" }));
    expect((await linkCheck(pc, hub.base)).refusal).toBe(`the hub's key changed; run \`${BRAND.cli} attach ${hub.base}\` again`);
    await hub.kill();
    expect(await linkCheck(pc, hub.base)).toEqual({});
  });

  it("refuses another minor version with the hub's update message", async () => {
    const pc = await testCore();
    cores.push(pc);
    hub = await nodeHub();
    const message = "This PC runs Sonbal 0.2.0 and the hub runs 0.1.0; update the hub to attach this PC.";
    const old: typeof fetch = async () => new Response(JSON.stringify({ hub_version: "0.1.0", node_protocol: 1, compatible: false, message }), { status: 200, headers: { "content-type": "application/json" } });
    expect(await linkCheck(pc, hub.base, old)).toEqual({ refusal: message });
  });
});

describe("the PC's CLI while attached", () => {
  const run = (core: Core, f: typeof fetch) => {
    const cli = cliCommands(core, links, undefined, pcCommands({ hubMode: false, fetch: f, autostart: (c) => fakeAutostart(c.paths) }));
    return (command: string, args: Record<string, unknown> = {}) =>
      cli({ sonbal: "cli", id: "1", command, args } as never, new Session({ id: "cli", client: "sonbal", route: "cli", capabilities: {} }));
  };

  it("secret list, secret set and connector list act on the hub; key values go sealed", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    // Not attached yet: the PC's own list.
    const before = await local("secret-list");
    expect(before.ok && (before.result as { secrets: Array<{ id: string }> }).secrets.map((x) => x.id).sort()).toEqual(["echo.default.token", "fred.default.api_key", "mine.default.api_key"]);

    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const list = await local("secret-list");
    expect(list).toMatchObject({ ok: true, result: { hub: hub.base } });
    expect((list.result as { secrets: Array<{ id: string }> }).secrets.map((x) => x.id)).toEqual(["echo.default.token"]);

    expect(await local("secret-check", { connector: "fred", field: "api_key" })).toMatchObject({ ok: true, result: { id: "fred.default.api_key", hub: hub.base } });
    const value = "fakeTypedFredKey2468";
    expect(await local("secret-set", { connector: "fred", field: "api_key", value })).toMatchObject({ ok: true, result: { stored: "fred.default.api_key", hub: hub.base } });
    expect(hubValue("fred.default.api_key")).toBe(value);
    expect(s.pc.vault.resolveField("fred", "default", "api_key")?.value).toBe(PC_FRED);   // the PC's own copy is untouched
    expect(s.sent.map((x) => x.body).join("\n")).not.toContain(value);

    const connectors = await local("connector-list");
    expect((connectors.result as { connectors: Array<{ id: string }> }).connectors.map((c) => c.id)).not.toContain("mine");
  });

  it("server tokens lists the hub's connected apps and personal tokens; issuing, editing and ending stay on the hub", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const made = hub.oauth.issuePersonal("Pickle", 30);
    const list = await local("server-tokens");
    expect(list).toMatchObject({ ok: true, result: { hub: hub.base } });
    expect((list.result as { grants: Array<Record<string, unknown>> }).grants).toEqual([expect.objectContaining({ id: made.grant.id, client: "Pickle (personal)", personal: true })]);
    expect(JSON.stringify(list)).not.toContain(made.token);
    for (const args of [{ new: "x" }, { edit: made.grant.id, name: "y" }, { revoke: made.grant.id }, { all: true }]) {
      const r = await local("server-tokens", args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      expect(JSON.stringify(r), JSON.stringify(args)).toMatch(/admin page/);
    }
    expect(hub.oauth.grants()).toEqual([expect.objectContaining({ id: made.grant.id, client_name: "Pickle" })]);
  });

  it("--local lists and deletes this PC's own key copies while attached; the hub's list names the copies kept here", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "keep", connectors: "skip" }), s.deps);
    const list = await local("secret-list");
    expect(list).toMatchObject({ ok: true, result: { hub: hub.base } });
    expect((list.result as { kept_on_this_pc: string[] }).kept_on_this_pc.sort()).toEqual(["echo.default.token", "fred.default.api_key", "mine.default.api_key"]);
    expect(JSON.stringify(list)).not.toContain(PC_FRED);   // names only

    const mine = await local("secret-list", { local: true });
    expect(mine).toMatchObject({ ok: true, result: { local: true } });
    expect(mine.result).not.toHaveProperty("hub");
    expect((mine.result as { secrets: Array<{ id: string }> }).secrets.map((x) => x.id).sort()).toEqual(["echo.default.token", "fred.default.api_key", "mine.default.api_key"]);

    expect(await local("secret-delete", { connector: "fred", field: "api_key", local: true })).toMatchObject({ ok: true, result: { deleted: 1, local: true } });
    expect(s.pc.vault.resolveField("fred", "default", "api_key")).toBeUndefined();
    expect(hubValue("fred.default.api_key")).toBe(PC_FRED);   // the hub's copy stays
    expect(await local("secret-delete", { connector: "echo", field: "token" })).toMatchObject({ ok: true, result: { deleted: 1, hub: hub.base } });
    expect(hubValue("echo.default.token")).toBeUndefined();
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
  });

  it("a detach that stops after the link was ended asks for a restart; one that stops before does not", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    const notAttached = await local("detach");
    expect(notAttached).toMatchObject({ ok: false, error: expect.stringMatching(/not attached/) });
    expect((notAttached.result as Record<string, unknown> | undefined)?.restart).toBeUndefined();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    s.pc.vault.kvDelete = async () => { throw new Error("disk full"); };
    const failed = await local("detach");
    expect(failed).toMatchObject({ ok: false, error: expect.stringMatching(/disk full/), result: { restart: true } });
  });

  it("secret import and connector add read the files on the PC and send their contents (values sealed)", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const env = join(s.pc.paths.home, "keys.env");
    writeFileSync(env, "SONBAL_SECRET_FRED_API_KEY=fakeEnvFredKey13579\nOTHER_DB_PASSWORD=fakeDbPassword4242\nEMPTY=\n");
    const imported = await local("secret-import", { file: env });
    expect(imported).toMatchObject({ ok: true, result: { stored: ["fred.default.api_key"], hub: hub.base } });
    expect((imported.result as { skipped: string[] }).skipped.sort()).toEqual(["EMPTY", "OTHER_DB_PASSWORD"]);
    expect(hubValue("fred.default.api_key")).toBe("fakeEnvFredKey13579");
    expect(s.sent.map((x) => x.body).join("\n")).not.toContain("fakeEnvFredKey13579");
    // Names went first; only the value the hub takes was sealed and sent: the unrelated one never left the PC.
    const calls = s.sent.map((x) => JSON.parse(x.body)).filter((b) => b.command === "secret-import-text");
    expect(calls.map((b) => b.args.names ?? null)).toEqual([["SONBAL_SECRET_FRED_API_KEY", "OTHER_DB_PASSWORD"], null]);
    expect(calls[1].args.entries.map((e: { name: string }) => e.name)).toEqual(["SONBAL_SECRET_FRED_API_KEY"]);

    const def = join(s.pc.paths.home, "extra.yaml");
    writeFileSync(def, MINE.replace(/mine/g, "extra"));
    expect(await local("connector-add", { path: def })).toMatchObject({ ok: true, result: { id: "extra", hub: hub.base } });
    expect(hub.core.registry.get("extra")).toBeDefined();
    expect(s.pc.registry.get("extra")).toBeUndefined();
    expect(await local("connector-remove", { id: "extra" })).toMatchObject({ ok: true, result: { hub: hub.base } });
    expect(hub.core.registry.get("extra")).toBeUndefined();
  });

  it("plugin add --bundled installs a plugin the hub carries, on the hub, and refuses other ids", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const r = await local("plugin-add-bundled", { id: "cloudflare-browser-run" });
    expect(r).toMatchObject({ ok: true, result: { id: "cloudflare-browser-run", hub: hub.base, keys_needed: ["account_id", "api_token"] } });
    expect(hub.core.plugins.store.scan().plugins.map((x) => x.manifest.id)).toContain("cloudflare-browser-run");
    expect(s.pc.plugins.store.scan().plugins).toEqual([]);
    for (const id of ["../connectors", "no-such-plugin"]) {
      const bad = await local("plugin-add-bundled", { id });
      expect(bad).toMatchObject({ ok: false });
      expect(String(bad.error)).toMatch(/bundled plugin/);
    }
  });

  it("secret delete acts on the hub", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    expect(await local("secret-delete", { connector: "echo", field: "token" })).toMatchObject({ ok: true, result: { deleted: 1, hub: hub.base } });
    expect(hubValue("echo.default.token")).toBeUndefined();
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
  });

  it("refuses to seal for a hub whose key changed", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    await hub.core.vault.kvDelete("_internal.server", "transport_key");
    const r = await local("secret-set", { connector: "fred", field: "api_key", value: "fakeTypedFredKey2468" });
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("the hub's key changed");
    expect(hubValue("fred.default.api_key")).toBeUndefined();
  });

  it("a pin from before hybrid sealing takes the hub's ML-KEM key and keys still arrive; a changed ML-KEM key is refused", async () => {
    const s = await setup();
    const local = run(s.pc, s.deps.fetch);
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const full = JSON.parse(s.pc.vault.kvGet(HUB_NS, "hub_key")!.value) as Record<string, string>;
    const { mlkem, ...old } = full;
    await s.pc.vault.kvSet(HUB_NS, "hub_key", JSON.stringify(old));
    expect(await local("secret-set", { connector: "fred", field: "api_key", value: "fakeTypedFredKey1357" })).toMatchObject({ ok: true });
    expect(hubValue("fred.default.api_key")).toBe("fakeTypedFredKey1357");
    expect(JSON.parse(s.pc.vault.kvGet(HUB_NS, "hub_key")!.value).mlkem).toBe(mlkem);
    // the P-256 point stays, the ML-KEM key is another one: refused like any changed key
    await hub.core.vault.kvDelete("_internal.server", "transport_key_mlkem");
    const r = await local("secret-set", { connector: "fred", field: "api_key", value: "fakeTypedFredKey2468" });
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("the hub's key changed");
    expect(hubValue("fred.default.api_key")).toBe("fakeTypedFredKey1357");
  });

  it("the hub refuses the plain secret-set and path commands over the link", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const token = s.pc.vault.kvGet(HUB_NS, "device_token")!.value;
    for (const command of ["secret-set", "secret-import", "connector-add"]) {
      const res = await fetch(`${hub.base}/node/cli`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ command, args: { connector: "fred", field: "api_key", value: "fakeTypedFredKey2468", file: "/etc/hosts", path: "/etc/hosts" } }),
      });
      expect(res.status).toBe(403);
    }
    expect(hubValue("fred.default.api_key")).toBeUndefined();
  });

  it("the hub refuses a sealed value replayed into another key slot", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const token = s.pc.vault.kvGet(HUB_NS, "device_token")!.value;
    const key = (await TransportKey.open(hub.core.vault, hub.core.redactor)).publicJwk();
    const sealed = await seal(key, "fakeReplayValue1234", sealContext("fred", "api_key"));
    const res = await fetch(`${hub.base}/node/cli`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ command: "secret-set-sealed", args: { connector: "echo", field: "token", sealed } }),
    });
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/sealed value of echo\.default\.token was refused/);
    expect(body.error).not.toContain("fakeReplayValue1234");
    expect(hubValue("echo.default.token")).toBe(HUB_ECHO);
  });
});

describe("pcCapabilities", () => {
  it("lists only what this PC can do: web.fetch always, browser.* with a browser or a paired extension, browser.own with an extension", async () => {
    const pc = await testCore();
    cores.push(pc);
    const none = () => undefined;
    const found = () => ({ path: "/opt/chrome", kind: "chrome" as const });
    expect(pcCapabilities(pc, none, "linux")).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert"]);
    expect(pcCapabilities(pc, found, "linux")).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert", "browser.read", "browser.open"]);
    const paired = { config: pc.config, extension: { paired: () => true } };
    expect(pcCapabilities(paired, none, "linux")).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert", "browser.read", "browser.open", "browser.own"]);
    expect(pcCapabilities(pc, none, "win32")).toEqual([...PC_CAPABILITIES, "web.fetch", "web.convert", "room.nudge", "room.nudge.window"]);
  });
});

describe("the PC's signed-in sites on the hub", () => {
  /** A hub that records every push body and answers 200 (or `status`). */
  function recordingLink(status = 200) {
    const bodies: { raw: string; json: { kind: string; domains: string[] } }[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const raw = String(init.body);
      bodies.push({ raw, json: JSON.parse(raw) as { kind: string; domains: string[] } });
      return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: "no" }), { status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return { link: { base: "http://hub.example.test", token: "t", fetch: f }, bodies };
  }

  it("on connect the PC sends every sign-in it recorded itself, also ones from before (not the hub's or another PC's)", async () => {
    const pc = await testCore();
    cores.push(pc);
    await pc.loginHosts.add(["www.bank.example.co.kr", "mail.example.com"], "local");
    await pc.loginHosts.add(["other.example.net"], "node:x");
    const { link, bodies } = recordingLink();
    await syncLoginHosts(link, pc.loginHosts);
    expect(bodies.map((b) => b.json)).toEqual([{ kind: "login_hosts", domains: ["example.co.kr", "example.com"] }]);
    // Nothing recorded: nothing sent.
    const empty = await testCore();
    cores.push(empty);
    const none = recordingLink();
    await syncLoginHosts(none.link, empty.loginHosts);
    expect(none.bodies).toEqual([]);
  });

  it("a list larger than one push body is split by bytes and count, and every domain arrives", async () => {
    const long = (i: number): string => `${"a".repeat(60)}-${i}.example.com`;
    const domains = Array.from({ length: 700 }, (_, i) => long(i));
    const { link, bodies } = recordingLink();
    await pushLoginHosts(link, domains);
    expect(bodies.length).toBeGreaterThan(1);
    for (const b of bodies) {
      expect(Buffer.byteLength(b.raw)).toBeLessThanOrEqual(PUSH_BODY_MAX_BYTES);
      expect(b.json.domains.length).toBeLessThanOrEqual(PUSH_DOMAINS_MAX);
    }
    expect(bodies.flatMap((b) => b.json.domains)).toEqual(domains);
    // Short names: the count limit splits them.
    const short = Array.from({ length: 450 }, (_, i) => `s${i}.kr`);
    const s = recordingLink();
    await pushLoginHosts(s.link, short);
    expect(s.bodies.map((b) => b.json.domains.length)).toEqual([200, 200, 50]);
  });

  it("a refused push stops there with the hub's reason", async () => {
    const { link, bodies } = recordingLink(400);
    await expect(pushLoginHosts(link, ["a.example.com", "b.example.com"])).rejects.toThrow(/refused the login_hosts update \(HTTP 400\)/);
    expect(bodies).toHaveLength(1);
  });
});

const YAML = ["files:", "  save: listed", ""].join(String.fromCharCode(10));
describe("writeConfig", () => {
  it("writes config.yaml through writeDurable and reloads it", async () => {
    const core = await testCore(); cores.push(core);
    stuck.writes.length = 0;
    writeConfig(core, YAML);
    expect(stuck.writes).toContain(core.paths.config);
    expect(readFileSync(core.paths.config, "utf8")).toBe(YAML);
    expect(core.config.get().files.save).toBe("listed");
  });
});

describe("an attached PC keeps connector keys on the hub only", () => {
  it("stores and clears keys on the hub, sealed, and leaves the PC's vault alone", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    expect(keysOnHub(s.pc)).toBe(true);
    s.sent.length = 0;
    const NEW = "NewEchoToken0123456789";
    await storeKeysOnHub(s.pc, "echo", "default", [["token", NEW]], [], s.deps.fetch);
    expect(hubValue("echo.default.token")).toBe(NEW);
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);   // untouched
    expect(s.sent.some((r) => r.body.includes(NEW))).toBe(false);                     // sealed on the wire
    await storeKeysOnHub(s.pc, "echo", "default", [], ["token"], s.deps.fetch);
    expect(hubValue("echo.default.token")).toBeUndefined();
  });

  it("a hub that cannot be reached stores nothing anywhere and says so", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    await hub.kill();
    const err = await storeKeysOnHub(s.pc, "echo", "default", [["token", "Another0123456789abc"]], [], s.deps.fetch).catch((e: unknown) => e) as AttachError;
    expect(err).toBeInstanceOf(AttachError);
    expect(err.unreachable).toBe(true);
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
  });

  it("a hub that is starting behind its proxy is not called a wrong address; any other page there is", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const asked = async (status: number): Promise<AttachError> => await storeKeysOnHub(s.pc, "echo", "default", [["token", "Another0123456789abc"]], [],
      (async () => new Response("<html>Bad gateway</html>", { status })) as typeof fetch).catch((e: unknown) => e) as AttachError;
    for (const status of [502, 503, 504]) {
      const err = await asked(status);
      expect(err.message, String(status)).toContain("starting or not running");
      expect(err.message).not.toContain("check the address");
      expect(err.unreachable).toBe(true);
    }
    expect((await asked(200)).message).toContain("check the address");
  });

  it("secret_set on an attached PC stores on the hub, not in the PC's vault", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    const tool = secretSetTool(s.pc);
    const session = new Session({ id: "t", client: "test", route: "local", capabilities: {} });
    const NEW = "ViaToolEcho0123456789";
    const env = await tool.handler({ connector: "echo", field: "token", value: NEW }, { session, meta: {} } as never) as { ok: boolean; data?: Record<string, unknown> };
    expect(env, JSON.stringify(env)).toMatchObject({ ok: true, data: { stored: "echo.default.token", on: "hub" } });
    expect(hubValue("echo.default.token")).toBe(NEW);
    expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
  });

  it("the PC's own key entry page stores on the hub; a hub that does not answer stores nothing", async () => {
    const s = await setup();
    await attach(s.opts({ keys: "skip", connectors: "skip" }), s.deps);
    let port = 0;
    const admin = createAdmin(s.pc, new Toolset(s.pc), { port: () => port, open: async () => true });
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
    port = started.port;
    try {
      const cookie = String((await fetch(admin.links.adminUrl(), { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
      const post = (values: Record<string, string>) => fetch(`http://127.0.0.1:${port}/api/secrets`, {
        method: "POST", headers: { origin: `http://127.0.0.1:${port}`, cookie, "content-type": "application/json" }, body: JSON.stringify({ connector: "echo", values }),
      });
      const NEW = "PageEcho0123456789abc";
      const r = await post({ token: NEW });
      expect(r.status, await r.clone().text()).toBe(200);
      expect(hubValue("echo.default.token")).toBe(NEW);
      expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
      await hub.kill();
      const down = await post({ token: "Another0123456789abcd" });
      expect(down.status).toBe(503);
      expect(s.pc.vault.resolveField("echo", "default", "token")?.value).toBe(PC_ECHO);
    } finally {
      started.server.closeAllConnections();
      await new Promise<void>((done) => started.server.close(() => done()));
    }
  });

  it("a PC that is not attached keeps its keys itself", async () => {
    const pc = await testCore();
    cores.push(pc);
    expect(keysOnHub(pc)).toBe(false);
  });
});

