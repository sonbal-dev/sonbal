import { expect, it } from "vitest";
import { sendMirrorTo, startMirrorBroadcast } from "../../src/server/mirror.js";
import type { JobHub } from "../../src/server/jobs.js";
import { testCore } from "../helpers/test-core.js";

// A PC's catalog changed the hub's registry, the hub sent every PC its settings, and a PC that changed sent its catalog again.
it("settings that did not change are not broadcast again", async () => {
  const core = await testCore();
  const sent: unknown[] = [];
  const due: Array<() => void> = [];
  const timers = { every: () => () => {}, after: (fn: () => void) => { due.push(fn); return () => { due.splice(due.indexOf(fn), 1); }; } };
  const stop = startMirrorBroadcast(core, { broadcast: (_e: string, d: unknown) => { sent.push(d); } } as unknown as JobHub, timers as never);
  const fire = (): void => { core.registry.exposureChanged(); for (const f of due.splice(0)) f(); };
  fire(); expect(sent).toHaveLength(1);
  fire(); expect(sent).toHaveLength(1);
  await core.locks.set("files.save", true);
  fire(); expect(sent).toHaveLength(2);
  // A PC that connected between a change and its undoing holds another copy: the next broadcast goes out.
  await core.locks.set("files.save", false);
  sendMirrorTo(core, () => {});
  await core.locks.set("files.save", true);
  fire(); expect(sent).toHaveLength(3);
  stop(); await core.close();
});
