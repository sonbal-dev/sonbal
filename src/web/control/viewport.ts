// `set viewport`, `set device` and `set offline`: Sonbal sends these to Chrome itself. agent-browser (0.44, 0.45) sets them but its daemon
// ends before it answers, so the command read as failed although the page had changed; its `set offline` answers
// "Target closed" after it worked.
import { SonbalError } from "../../core/types.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

export type Emulation =
  | { set: "viewport"; width: number; height: number; scale?: number }
  | { set: "device"; name: string }
  | { set: "offline"; on: boolean }
  /** The window's own size, screen, touch and user agent again. */
  | { set: "reset" };

export interface Device { userAgent: string; viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile: boolean; hasTouch: boolean }

const SIDE_MAX = 10_000;

/** The arguments of `set`: an emulation, a sentence on what is wrong with it, or undefined for another setting. */
export function emulationOf(args: readonly string[]): Emulation | string | undefined {
  const [what, ...rest] = args;
  if (what === "offline") {
    if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== "on" && rest[0] !== "off")) return "set offline takes on or off";
    return { set: "offline", on: rest[0] !== "off" };
  }
  if (what !== "viewport" && what !== "device") return undefined;
  if (rest.length === 1 && rest[0] === "reset") return { set: "reset" };
  if (what === "device") return rest.length > 0 ? { set: "device", name: rest.join(" ") } : 'set device takes a name, e.g. set device "iPhone 14", or reset';
  const [w, h, s] = rest.map(Number);
  const side = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n > 0 && n <= SIDE_MAX;
  if (rest.length < 2 || rest.length > 3 || !side(w) || !side(h) || (s !== undefined && !(s > 0 && s <= 10))) {
    return "set viewport takes a width and a height in px and an optional scale, e.g. set viewport 390 844 3, or reset";
  }
  return { set: "viewport", width: w, height: h, ...(s !== undefined ? { scale: s } : {}) };
}

/** The device by its name, in any case; an unknown one names those like it. */
function deviceNamed(all: Record<string, Device>, name: string): [string, Device] {
  const want = name.trim().toLowerCase();
  const names = Object.keys(all);
  const hit = names.find((n) => n.toLowerCase() === want);
  if (hit !== undefined) return [hit, all[hit]!];
  const first = want.split(/\s+/)[0] ?? "";
  const like = names.filter((n) => !/landscape/i.test(n) && first !== "" && n.toLowerCase().includes(first));
  const shown = (like.length > 0 ? like : ["iPhone 14", "Pixel 7", "Galaxy S9+", "iPad Mini"].filter((n) => names.includes(n))).slice(-12);
  throw new SonbalError("bad_request", `no device is named ${JSON.stringify(name)}; nothing was done.`, { next_steps: [`Devices: ${shown.join(", ")}.`, "set viewport <width> <height> sets a size of your own."] });
}

export async function emulate(ts: ToolSession, tab: number, e: Emulation, o: { signal?: AbortSignal; timeoutMs: number; devices: () => Promise<Record<string, Device>> }): Promise<{ output: Record<string, unknown>; hints?: string[] }> {
  const send = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    untilAborted(ts.session.command(tab, method, params, { timeoutMs: o.timeoutMs }), o.signal);
  if (e.set === "reset") {
    await send("Emulation.clearDeviceMetricsOverride", {});
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await send("Emulation.setUserAgentOverride", { userAgent: "" });
    return { output: { reset: true } };
  }
  if (e.set === "offline") {
    await send("Network.enable", {});
    await send("Network.emulateNetworkConditions", { offline: e.on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    return { output: { offline: e.on } };
  }
  if (e.set === "viewport") {
    // 0: the screen's own scale, so a screenshot is as sharp as the window's.
    await send("Emulation.setDeviceMetricsOverride", { width: e.width, height: e.height, deviceScaleFactor: e.scale ?? 0, mobile: false });
    return { output: { width: e.width, height: e.height, ...(e.scale !== undefined ? { scale: e.scale } : {}) } };
  }
  const [name, d] = deviceNamed(await untilAborted(o.devices(), o.signal), e.name);
  await send("Emulation.setDeviceMetricsOverride", { ...d.viewport, deviceScaleFactor: d.deviceScaleFactor, mobile: d.isMobile });
  await send("Emulation.setTouchEmulationEnabled", { enabled: d.hasTouch, ...(d.hasTouch ? { maxTouchPoints: 5 } : {}) });
  await send("Emulation.setUserAgentOverride", { userAgent: d.userAgent });
  return { output: { device: name, ...d.viewport, scale: d.deviceScaleFactor }, hints: ["Reload the page (reload) so it is served and laid out for this device."] };
}
