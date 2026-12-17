// No idle exit while a trade approval waits (design 6.1): each approval holds the daemon from the moment it is made
// until it reaches a final status (rejected, expired, executed, failed). An approved one holds until its run ends.
import type { Approval, ApprovalStore } from "../core/approvals.js";

/** Past the expiry, so the store's own check (by its clock) finds it due. */
const AFTER_EXPIRY_MS = 50;
/** An approved run that has not ended this long after the approval's expiry stops holding the daemon (with a warning). */
export const STUCK_RUN_MS = 10 * 60_000;
/** setTimeout cannot wait longer than this; a larger delay would fire at once. */
const MAX_DELAY_MS = 2 ** 31 - 1;

const settled = (a: Approval): boolean => a.status !== "pending" && a.status !== "approved";

/**
 * `hold` keeps the daemon alive until its promise settles (Lifecycle.hold). The store expires approvals lazily, when
 * read, so a timer at each expiry reads it; the "changed" event then releases the hold.
 */
export function holdWhilePending(
  approvals: ApprovalStore,
  hold: (p: Promise<void>) => unknown,
  o: { now(): number; warn?: (message: string) => void; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout },
): void {
  const setTimer = o.setTimer ?? setTimeout;
  const clearTimer = o.clearTimer ?? clearTimeout;
  const open = new Map<string, { release(): void; timer?: ReturnType<typeof setTimeout> }>();

  const release = (id: string): void => {
    const h = open.get(id);
    if (!h) return;
    open.delete(id);
    if (h.timer !== undefined) clearTimer(h.timer);
    h.release();
  };

  const arm = (a: Approval): void => {
    const h = open.get(a.id);
    if (!h) return;
    // Pending: wake at its expiry. Approved: its run is under way and its change to executed or failed releases it;
    // wake once more at the emergency cap, so a run that never ends cannot keep the daemon up for ever.
    const at = a.status === "approved" ? a.expires + STUCK_RUN_MS : a.expires + AFTER_EXPIRY_MS;
    const ms = Math.min(Math.max(0, at - o.now()), MAX_DELAY_MS);
    h.timer = setTimer(() => {
      h.timer = undefined;
      const now = approvals.get(a.id);   // expires it when due; the "changed" listener releases it
      if (!now || settled(now)) { release(a.id); return; }
      if (now.status === "approved" && o.now() >= now.expires + STUCK_RUN_MS) {
        o.warn?.(`approval ${a.id}: its approved run has not ended ${Math.round(STUCK_RUN_MS / 60_000)} min after the approval expired; the daemon no longer waits for it before an idle exit`);
        release(a.id);
        return;
      }
      arm(now);
    }, ms);
    (h.timer as { unref?: () => void }).unref?.();
  };

  approvals.on("changed", (a) => { if (settled(a)) release(a.id); });
  approvals.on("pending", (a) => {
    if (open.has(a.id)) return;
    let done!: () => void;
    const p = new Promise<void>((resolve) => { done = resolve; });
    open.set(a.id, { release: done });
    hold(p);
    arm(a);
  });
}
