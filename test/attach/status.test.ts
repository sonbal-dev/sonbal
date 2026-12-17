// The status an attached PC reports (`hub status`): state, link, last signal, hub version, relayed calls, standalone period.
import { afterEach, describe, expect, it } from "vitest";
import { HUB_NS } from "../../src/attach/attach.js";
import { hubStatus } from "../../src/attach/status.js";
import { BUILD, VERSION } from "../../src/version.js";
import { nodeHub, type NodeHub } from "../helpers/node-hub.js";
import { testCore } from "../helpers/test-core.js";

let hub: NodeHub | undefined;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  await hub?.close();
  hub = undefined;
});

async function pc(url: string) {
  const core = await testCore({ config: `hub:\n  url: ${url}\n` });
  closers.push(() => core.close());
  await core.vault.kvSet(HUB_NS, "node_id", "node-1");
  return core;
}

describe("hubStatus", () => {
  it("attached: the link, last signal, the hub's version and the relayed count", async () => {
    hub = await nodeHub();
    const core = await pc(hub.base);
    const s = await hubStatus({ core, jobs: () => ({ state: "up", lastSignal: Date.UTC(2026, 10, 20, 1, 0, 0) }), relayed: () => 7 });
    expect(s).toEqual({
      state: "attached", hub: hub.base, fallback: "local", node_id: "node-1", link: "up", last_signal: "2026-11-20T01:00:00.000Z", hub_version: VERSION, hub_build: BUILD, relayed: 7,
      local_sessions: 0,
    });
  });

  it("standalone: since and cause, and why the hub's version is missing", async () => {
    const core = await pc("http://127.0.0.1:9");
    const s = await hubStatus({
      core, jobs: () => ({ state: "down", lastSignal: undefined }), relayed: () => 0,
      fallback: { active: true, since: Date.UTC(2026, 10, 20, 2, 0, 0), cause: "ECONNREFUSED", localSessions: 2 }, timeoutMs: 1_000,
    });
    expect(s).toMatchObject({ state: "standalone", link: "down", standalone_since: "2026-11-20T02:00:00.000Z", cause: "ECONNREFUSED", relayed: 0, local_sessions: 2 });
    expect(s.hub_version).toBeUndefined();
    expect(s.hub_version_note).toMatch(/hub did not answer/);
  });

  it("a daemon that did not start attached says why: settings attached since (restart), a locked vault, or no pairing", async () => {
    const core = await pc("http://127.0.0.1:9");
    await core.vault.kvSet(HUB_NS, "device_token", "t".repeat(43));
    expect(await hubStatus({ core, attached: false, jobs: () => undefined, relayed: () => 0 })).toEqual({
      state: "not attached", hub: "http://127.0.0.1:9", relayed: 0, note: expect.stringMatching(/^attached in settings; restart the daemon/),
    });
    await core.vault.kvDelete(HUB_NS, "device_token");
    expect((await hubStatus({ core, attached: false, jobs: () => undefined, relayed: () => 0 })).note).toMatch(/holds no pairing.*attach http:\/\/127\.0\.0\.1:9/);
    const locked = { ...core, vault: Object.assign(Object.create(Object.getPrototypeOf(core.vault)), core.vault, { state: "locked", lockedReason: "the key file is missing" }) } as typeof core;
    expect((await hubStatus({ core: locked, attached: false, jobs: () => undefined, relayed: () => 0 })).note).toMatch(/vault was locked \(the key file is missing\) when the daemon started/);
  });

  it("not attached when hub.url is not set", async () => {
    const core = await testCore();
    closers.push(() => core.close());
    expect(await hubStatus({ core, jobs: () => undefined, relayed: () => 0 })).toEqual({ state: "not attached", relayed: 0 });
  });
});

describe("the build id", () => {
  it("is \"source\" from the TypeScript sources; the bundles carry the commit (build.mjs)", async () => {
    const { BUILD: b } = await import("../../src/version.js");
    expect(b).toBe("source");
  });
});
