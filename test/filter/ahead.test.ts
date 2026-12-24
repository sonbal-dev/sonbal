// After a call the page is judged while the AI thinks (ControlSession.eraseAhead): which tabs, how often, and when it stops.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlSession } from "../../src/web/control/session.js";

function session(o: { page?: boolean; rules?: number } = {}): { s: ControlSession; looked: number[]; owned: Set<number> } {
  const looked: number[] = [], owned = new Set([1, 2]);
  const s = Object.create(ControlSession.prototype) as ControlSession;
  const own = (value: unknown): PropertyDescriptor => ({ value, writable: true, configurable: true });
  Object.defineProperties(s, {
    ahead: own(new Map()), state: own("live"), key: own({ client: "app" }),
    held: own(new Map([[1, { own: { how: "created" } }], [2, { own: { how: "taken" } }]])),
    host: own({ core: { filter: { cover: { page: o.page ?? true }, textRules: () => new Array(o.rules ?? 1).fill({}) } } }),
    owned: own(() => []), owns: own((t: number) => owned.has(t)), erase: own(async (t: number) => { looked.push(t); }),
  });
  return { s, looked, owned };
}

describe("judging a page ahead of the next command", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("looks at once and twice more; another call starts over", async () => {
    const { s, looked } = session();
    s.eraseAhead(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(looked).toEqual([1]);
    s.eraseAhead(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(looked).toEqual([1, 1, 1, 1]);
  });

  it("leaves alone the user's own tab, a tab that is gone, and every tab without a rule or with the setting off", async () => {
    const { s, looked, owned } = session();
    s.eraseAhead(2);
    s.eraseAhead(1);
    owned.delete(1);
    const off = session({ page: false }), none = session({ rules: 0 });
    off.s.eraseAhead(1);
    none.s.eraseAhead(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([looked, off.looked, none.looked]).toEqual([[], [], []]);
  });
});
