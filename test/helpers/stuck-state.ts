// For tests of "a damaged state file that cannot be set aside stays untouched": used from vi.mock factories
// (`vi.mock("node:fs", async (l) => (await import("../helpers/stuck-state.js")).stuckFs(await l()))` and the same for
// "durable.js" with stuckDurable). While `stuck.on`, readDurable reports every file as left in place and (while `stuck.copyFails`) copies aside fail
// with EPERM; while `stuck.rmFails`, rmSync of a .bak fails with EBUSY; `stuck.writes` records the paths writeDurable was called with and `stuck.synced` the folders syncDir was (always, stuck or not).
import type * as nodeFs from "node:fs";

export const stuck = { on: false, copyFails: true, rmFails: false, writes: [] as string[], synced: [] as string[] };
const eperm = (): Error => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

export function stuckFs(real: typeof nodeFs): typeof nodeFs {
  return {
    ...real,
    copyFileSync: (...a: Parameters<typeof real.copyFileSync>) => {
      if (stuck.on && stuck.copyFails && String(a[1]).includes(".corrupt-")) throw eperm();
      return real.copyFileSync(...a);
    },
    rmSync: (...a: Parameters<typeof real.rmSync>) => {
      if (stuck.rmFails && String(a[0]).endsWith(".bak")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return real.rmSync(...a);
    },
  };
}

type Durable = typeof import("../../src/core/durable.js");
export function stuckDurable(real: Durable): Durable {
  return {
    ...real,
    writeDurable: (...a: Parameters<Durable["writeDurable"]>) => { stuck.writes.push(String(a[0])); return real.writeDurable(...a); },
    syncDir: (dir: string) => { stuck.synced.push(dir); return real.syncDir(dir); },
    readDurable: ((path: string, o: Parameters<Durable["readDurable"]>[1]) => {
      if (!stuck.on) return real.readDurable(path, o);
      o.onRepair?.({ file: path, kind: "reset", corrupt: path, at: "", text: "left in place" });
      return { state: "reset" };
    }) as Durable["readDurable"],
  };
}
