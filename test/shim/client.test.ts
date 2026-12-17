import { describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { DAEMON_OLDER_MESSAGE, INCOMPATIBLE_MESSAGE } from "../../src/daemon/connection.js";
import type { Welcome } from "../../src/daemon/wire.js";
import { daemonIsOlder } from "../../src/shim/client.js";
import { PROTOCOL, VERSION } from "../../src/version.js";

const welcome = (o: Partial<Welcome>): Welcome =>
  ({ [BRAND.formatKey]: "welcome", daemonVersion: VERSION, protocol: PROTOCOL, compatible: true, ...o }) as Welcome;

describe("daemonIsOlder", () => {
  it("is true for a lower protocol or the daemon's own 'older than this client' answer", () => {
    expect(daemonIsOlder(welcome({}))).toBe(false);
    expect(daemonIsOlder(welcome({ protocol: PROTOCOL - 1 }))).toBe(true);
    expect(daemonIsOlder(welcome({ compatible: false, message: DAEMON_OLDER_MESSAGE }))).toBe(true);
  });

  it("is false when this shim is the old part", () => {
    expect(daemonIsOlder(welcome({ protocol: PROTOCOL + 1, compatible: false, message: INCOMPATIBLE_MESSAGE }))).toBe(false);
  });
});
