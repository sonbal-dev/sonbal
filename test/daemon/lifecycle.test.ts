import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalStore } from "../../src/core/approvals.js";
import { Redactor } from "../../src/core/redact.js";
import type { Clock, Envelope } from "../../src/core/types.js";
import { holdWhilePending, STUCK_RUN_MS } from "../../src/daemon/approval-hold.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { tmpHome } from "../helpers/tmp-home.js";

afterEach(() => { vi.useRealTimers(); });

describe("Lifecycle", () => {
  it("idle exit only with no connections and no work", async () => {
    vi.useFakeTimers(); let idle = 0; const mk = (alwaysOn: boolean) => new Lifecycle({ idleMs: () => 1000, alwaysOn: () => alwaysOn, onIdle: () => idle++ });
    const l = mk(false); l.opened(); l.closed(); vi.advanceTimersByTime(1000); expect(idle).toBe(1);
    let done!: () => void; l.opened(); const work = l.track(new Promise<void>((r) => (done = r))); l.closed();
    vi.advanceTimersByTime(5000); expect(idle).toBe(1); done(); await work; vi.advanceTimersByTime(1000); expect(idle).toBe(2);
    const on = mk(true); on.opened(); on.closed(); vi.advanceTimersByTime(5000); expect(idle).toBe(2); vi.useRealTimers();
  });

  it("counts idle time only after start(): a daemon nobody connects to then exits after the idle time", () => {
    vi.useFakeTimers(); let idle = 0;
    const l = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => idle++ });
    vi.advanceTimersByTime(5000); expect(idle).toBe(0);   // still starting up (daemon.json not written yet)
    l.start();
    vi.advanceTimersByTime(999); expect(idle).toBe(0);
    vi.advanceTimersByTime(1); expect(idle).toBe(1);
  });

  it("a connection opened before the timer fires cancels it; the idle time restarts on the last close", () => {
    vi.useFakeTimers(); let idle = 0;
    const l = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => idle++ });
    l.start();
    vi.advanceTimersByTime(600); l.opened(); l.opened(); vi.advanceTimersByTime(600); expect(idle).toBe(0);
    l.closed(); vi.advanceTimersByTime(2000); expect(idle).toBe(0);   // one connection still open
    l.closed(); vi.advanceTimersByTime(999); expect(idle).toBe(0); vi.advanceTimersByTime(1); expect(idle).toBe(1);
  });

  it("counts in-flight work, also when it fails", async () => {
    const l = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
    let fail!: (e: Error) => void;
    const p = l.track(new Promise<void>((_, r) => (fail = r)));
    expect(l.inflight()).toBe(1);
    fail(new Error("boom"));
    await expect(p).rejects.toThrow("boom");
    expect(l.inflight()).toBe(0);
  });

  it("an idle time beyond the timer range does not fire at once", () => {
    vi.useFakeTimers(); let idle = 0;
    new Lifecycle({ idleMs: () => 100 * 24 * 3600 * 1000, alwaysOn: () => false, onIdle: () => idle++ }).start();
    vi.advanceTimersByTime(60_000); expect(idle).toBe(0);
  });

  it("a hold keeps the daemon from idling out but is not in-flight work (a stop does not wait for it)", async () => {
    vi.useFakeTimers(); let idle = 0;
    const l = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => idle++ });
    l.start();
    let release!: () => void;
    const held = l.hold(new Promise<void>((r) => (release = r)));
    expect(l.inflight()).toBe(0);
    vi.advanceTimersByTime(10_000); expect(idle).toBe(0);
    release(); await held;
    vi.advanceTimersByTime(999); expect(idle).toBe(0);
    vi.advanceTimersByTime(1); expect(idle).toBe(1);
  });
});

describe("no idle exit while an approval waits (design 6.1)", () => {
  async function setup() {
    vi.useFakeTimers();
    let idle = 0;
    const clock: Clock = { now: () => Date.now(), sleep: async (ms) => { vi.advanceTimersByTime(ms); } };
    const approvals = new ApprovalStore(tmpHome(), clock, new Redactor());
    const l = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => idle++ });
    holdWhilePending(approvals, (p) => l.hold(p), { now: () => Date.now() });
    l.start();
    const make = (run: () => Promise<Envelope> = async () => ({ ok: true })) => approvals.create({
      expires: Date.now() + 300_000, connector: "broker", tool: "send", session: { client: "test", route: "local" },
      description: { kind: "order", summary: "BUY 1" }, hash: "h",
    }, run);
    return { approvals, make, idle: () => idle };
  }
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it("held while pending; released when it is decided", async () => {
    const t = await setup();
    const a = t.make();
    vi.advanceTimersByTime(60_000); await flush(); expect(t.idle()).toBe(0);
    await t.approvals.decide(a.id, "reject", "admin");
    await flush();
    vi.advanceTimersByTime(999); expect(t.idle()).toBe(0);
    vi.advanceTimersByTime(1); expect(t.idle()).toBe(1);
  });

  it("held until an approved run finishes", async () => {
    const t = await setup();
    let finish!: (e: Envelope) => void;
    const a = t.make(() => new Promise<Envelope>((r) => (finish = r)));
    const decided = t.approvals.decide(a.id, "approve", "admin");
    vi.advanceTimersByTime(10_000); await flush(); expect(t.idle()).toBe(0);
    finish({ ok: true });
    await decided; await flush();
    vi.advanceTimersByTime(1000); expect(t.idle()).toBe(1);
  });

  it("an approved run that never ends stops holding the daemon 10 minutes after the expiry, with a warning", async () => {
    vi.useFakeTimers();
    let idle = 0;
    const warned: string[] = [];
    const clock: Clock = { now: () => Date.now(), sleep: async (ms) => { vi.advanceTimersByTime(ms); } };
    const approvals = new ApprovalStore(tmpHome(), clock, new Redactor());
    const l = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => idle++ });
    holdWhilePending(approvals, (p) => l.hold(p), { now: () => Date.now(), warn: (m) => warned.push(m) });
    l.start();
    const a = approvals.create({
      expires: Date.now() + 300_000, connector: "broker", tool: "send", session: { client: "test", route: "local" },
      description: { kind: "order", summary: "BUY 1" }, hash: "h",
    }, () => new Promise<Envelope>(() => {}));                         // a run that never ends
    void approvals.decide(a.id, "approve", "admin");
    await flush();
    vi.advanceTimersByTime(300_000 + STUCK_RUN_MS - 1000); await flush();
    expect(idle).toBe(0);
    expect(warned).toEqual([]);
    vi.advanceTimersByTime(2000); await flush();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/has not ended/);
    vi.advanceTimersByTime(1000); expect(idle).toBe(1);
  });

  it("released when nobody decides before it expires, without anyone reading the store", async () => {
    const t = await setup();
    const a = t.make();
    const b = t.make();
    vi.advanceTimersByTime(299_000); await flush(); expect(t.idle()).toBe(0);
    vi.advanceTimersByTime(2000); await flush();
    expect(t.approvals.get(a.id)!.status).toBe("expired");
    expect(t.approvals.get(b.id)!.status).toBe("expired");
    vi.advanceTimersByTime(1000); expect(t.idle()).toBe(1);
  });
});
