// A provider that cuts every connection. OpenDART did so after about 1,000 requests in a minute (2026-12-25), and 800 more
// calls, each tried three times, went on knocking for eight minutes: a block like this has no answer that says so. So when
// CUTS_MAX requests to a host in a row had their connection reset, reads stop there for a while: 30 s first, then longer
// each time the first request after it is cut again. Any answer ends it. Reads only: an order or its cancel always goes out.
import { BRAND } from "../brand.js";

export const CUTS_MAX = 9;
/** How long reads stop, by how often it happened without an answer in between. */
export const HOLD_S = [30, 120, 600, 1_800] as const;

export class ConnectionCuts {
  private readonly hosts = new Map<string, { cuts: number; holds: number; until: number }>();
  constructor(private readonly now: () => number) {}

  answered(host: string): void { this.hosts.delete(host); }

  /** A request to `host` had its connection reset. */
  cut(host: string): void {
    const h = this.hosts.get(host) ?? { cuts: 0, holds: 0, until: 0 };
    this.hosts.set(host, h);
    h.cuts++;
    // Those already under way when it stopped are not new signs.
    if (h.until > this.now() || h.cuts < CUTS_MAX) return;
    h.until = this.now() + HOLD_S[Math.min(h.holds, HOLD_S.length - 1)]! * 1000;
    h.holds++;
  }

  /** Seconds reads to `host` still wait; undefined when they go out. */
  held(host: string): number | undefined {
    const left = (this.hosts.get(host)?.until ?? 0) - this.now();
    return left > 0 ? Math.ceil(left / 1000) : undefined;
  }
}

/** The failure of a read that was not sent. */
export function cutFailure(host: string, seconds: number): { error: string; next_steps: string[] } {
  return {
    error: `${host} cut the last ${CUTS_MAX} connections in a row, so ${BRAND.product} sends it nothing for another ${seconds} s: it may have blocked this network for too many requests`,
    next_steps: [
      `Wait retry_in_s before calling again; more calls would make a block longer.`,
      "If you were sending many calls, send fewer: ask for lists instead of one call per item, and leave time between calls.",
      "Read the same from an alternative meanwhile, and say so.",
    ],
  };
}
