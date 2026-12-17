import type { Clock } from "../../src/core/types.js";

/** A clock whose sleep never waits: it moves time forward and records the request. */
export function fakeClock(start = 1_700_000_000_000): Clock & { slept: number[]; advance(ms: number): void } {
  let t = start;
  const slept: number[] = [];
  return {
    slept,
    now: () => t,
    advance(ms) {
      t += ms;
    },
    async sleep(ms) {
      slept.push(ms);
      t += ms;
    },
  };
}
