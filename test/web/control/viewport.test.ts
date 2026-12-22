// set device: a phone's size, touch and user agent, by its name in any case; an unknown name lists those like it.
import { describe, expect, it } from "vitest";
import type { ToolSession } from "../../../src/web/control/tool-session.js";
import { emulate, emulationOf, type Device } from "../../../src/web/control/viewport.js";

const phone = (width: number): Device => ({ userAgent: `UA ${width}`, viewport: { width, height: 800 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
const devices = async (): Promise<Record<string, Device>> => ({ "iPhone 14": phone(390), "iPhone 14 landscape": phone(800), "iPhone 15": phone(393), "Pixel 7": phone(412) });

describe("set device", () => {
  const sent: Array<[string, unknown]> = [];
  const ts = { session: { command: async (_t: number, method: string, params: unknown) => { sent.push([method.slice(method.indexOf(".") + 1), params]); return {}; } } } as unknown as ToolSession;
  it("sends the device's size, touch and user agent", async () => {
    const r = await emulate(ts, 1, emulationOf(["device", "iphone 14"]) as never, { timeoutMs: 1000, devices });
    expect(r.output).toEqual({ device: "iPhone 14", width: 390, height: 800, scale: 3 });
    expect(sent).toEqual([
      ["setDeviceMetricsOverride", { width: 390, height: 800, deviceScaleFactor: 3, mobile: true }],
      ["setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }], ["setUserAgentOverride", { userAgent: "UA 390" }],
    ]);
  });
  it("an unknown name sends nothing and names the ones like it", async () => {
    sent.length = 0;
    await expect(emulate(ts, 1, { set: "device", name: "iPhone 99" }, { timeoutMs: 1000, devices })).rejects.toMatchObject({
      cause: "bad_request", extra: { next_steps: [expect.stringContaining("iPhone 14, iPhone 15."), expect.any(String)] },
    });
    expect(sent).toEqual([]);
  });
  it("set offline on and off", async () => {
    sent.length = 0;
    for (const [args, on] of [[["offline"], true], [["offline", "off"], false]] as const) {
      expect((await emulate(ts, 1, emulationOf([...args]) as never, { timeoutMs: 1000, devices })).output).toEqual({ offline: on });
      expect(sent.at(-1)).toEqual(["emulateNetworkConditions", { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }]);
    }
    expect(emulationOf(["offline", "maybe"])).toBe("set offline takes on or off");
  });
  it("leaves the other settings to the engine", () => { expect(emulationOf(["media", "dark"])).toBeUndefined(); });
});
