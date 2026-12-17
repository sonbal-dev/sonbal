// The PC name `attach` uses when --name is not given: the host name, cut to the 64 characters a hub accepts.
import { describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), hostname: () => `${"very-long-host-name-".repeat(5)}end` }));

describe("defaultPcName", () => {
  it("cuts a long host name to 64 characters", async () => {
    const { defaultPcName } = await import("../../src/cli/commands.js");
    const name = defaultPcName();
    expect(name).toHaveLength(64);
    expect(name.startsWith("very-long-host-name-")).toBe(true);
  });
});
