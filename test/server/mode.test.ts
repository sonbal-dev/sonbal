import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { Notices } from "../../src/core/notices.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";
import { attachedMode, hubUrl, listenAddress, noteVolumeKey, publicBase, serverMode } from "../../src/server/mode.js";

describe("server mode", () => {
  it("server mode comes from the flag or the setting; the public base drops a trailing slash", () => {
    expect(serverMode(DEFAULT_CONFIG, ["--server"])).toBe(true);
    expect(serverMode({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, enabled: true } }, [])).toBe(true);
    expect(serverMode(DEFAULT_CONFIG, [])).toBe(false);
    expect(publicBase({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, public_url: "https://sonbal.example.com/" } })).toBe("https://sonbal.example.com");
    expect(publicBase(DEFAULT_CONFIG)).toBeUndefined();
    // Origin form: the host is lower-cased and a default port dropped, so the resource is exactly what the user pastes.
    expect(publicBase({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, public_url: " https://Sonbal.Example.COM:443/ " } })).toBe("https://sonbal.example.com");
    expect(listenAddress(DEFAULT_CONFIG)).toEqual({ host: "0.0.0.0", port: 7662 });
    expect(listenAddress({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, listen: "[::1]:9000" } })).toEqual({ host: "::1", port: 9000 });
  });

  it("the volume-key notice is added once, only in server mode with a volume key", async () => {
    const p = tmpHome();
    const mk = () => new Notices(p, fakeClock(), async () => {});
    expect(await noteVolumeKey(mk(), false, "file")).toBe(false);
    expect(await noteVolumeKey(mk(), true, "secret-file")).toBe(false);
    expect(await noteVolumeKey(mk(), true, "file")).toBe(true);
    expect(await noteVolumeKey(mk(), true, "file")).toBe(false);   // a second start adds nothing
    expect(mk().list().filter((n) => n.kind === "server_master_key")).toHaveLength(1);
  });

  it("attached mode needs hub.url, no server mode and a device token", async () => {
    const p = tmpHome(), k = randomBytes(32);
    const vault = await Vault.open(p, { kind: "env", load: async () => k, create: async () => k }, new Redactor(), fakeClock());
    const hub = { ...DEFAULT_CONFIG, hub: { ...DEFAULT_CONFIG.hub, url: "https://Hub.Example.com/" } };
    expect(hubUrl(hub)).toBe("https://hub.example.com");
    expect(hubUrl(DEFAULT_CONFIG)).toBeUndefined();
    expect(attachedMode(hub, vault)).toBe(false);   // not paired yet
    await vault.kvSet("_internal.hub", "device_token", "fakeDeviceToken1234567890");
    expect(attachedMode(hub, vault)).toBe(true);
    expect(attachedMode(DEFAULT_CONFIG, vault)).toBe(false);   // no hub.url
    expect(attachedMode({ ...hub, server: { ...hub.server, enabled: true } }, vault)).toBe(false);   // a hub is never attached
  });
});
