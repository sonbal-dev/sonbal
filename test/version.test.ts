import { describe, expect, it } from "vitest";
import { FAKE_VERSION_ENV, linkVersion, NODE_PROTOCOL, compatibleVersions, VERSION } from "../src/version.js";

describe("version rule", () => {
  it("needs the same minor on 0.x and the same major after", () => {
    expect(compatibleVersions("0.3.1", "0.3.9")).toBe(true);
    expect(compatibleVersions("0.3.1", "0.4.0")).toBe(false);
    expect(compatibleVersions("1.2.0", "1.9.0")).toBe(true);
    expect(compatibleVersions("1.2.0", "2.0.0")).toBe(false);
    expect(compatibleVersions("0.3.1-beta.1", "0.3.2")).toBe(true);
    expect(compatibleVersions("nonsense", "0.3.2")).toBe(false);
    // 0.2 speaks the link of 0.1: a hub that is updated first keeps its older PCs. A PC newer than the hub is not known to it.
    expect(compatibleVersions("0.1.0", "0.2.0")).toBe(true);
    expect(compatibleVersions("0.1.21", "0.2.3")).toBe(true);
    expect(compatibleVersions("0.0.9", "0.2.0")).toBe(false);
    expect(compatibleVersions("0.99.0", "0.2.0")).toBe(false);
  });
  it("the node protocol is 1", () => { expect(NODE_PROTOCOL).toBe(1); });
});

describe("the version reported over the PC-to-hub link", () => {
  it(`is VERSION unless ${FAKE_VERSION_ENV} (test-only) replaces it`, () => {
    expect(linkVersion({})).toBe(VERSION);
    expect(linkVersion({ [FAKE_VERSION_ENV]: "" })).toBe(VERSION);
    expect(linkVersion({ [FAKE_VERSION_ENV]: "0.99.0" })).toBe("0.99.0");
  });
});
