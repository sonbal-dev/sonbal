import { describe, expect, it } from "vitest";
import { isThinText, SETTLE_NOISY_MS, SETTLE_QUIET_MS, THIN_TEXT_CHARS, waitForText } from "../../src/web/thin-page.js";

const text = (n: number): { text: string } => ({ text: "x".repeat(n) });

/** A fake clock: sleep advances it; read returns the next scripted snapshot. */
function harness(script: ({ text: string } | undefined)[]) {
  let t = 0;
  const reads: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; },
    read: async () => { reads.push(t); return script.length > 1 ? script.shift() : script[0]; },
    reads,
  };
}

describe("thin pages", () => {
  it("counts short text as thin", () => {
    expect(isThinText("")).toBe(true);
    expect(isThinText("x".repeat(THIN_TEXT_CHARS - 1))).toBe(true);
    expect(isThinText("x".repeat(THIN_TEXT_CHARS))).toBe(false);
  });

  it("counts a short page that says it is still loading as thin, a long one as content", () => {
    const menus = "검색필터 나의 메뉴 주문 장바구니 ".repeat(30);
    expect(isThinText(`${menus} 데이터를 로딩 중입니다.`)).toBe(true);
    expect(isThinText(`${menus} Loading...`)).toBe(true);
    expect(isThinText(menus)).toBe(false);
    expect(isThinText(`${"An article. ".repeat(400)} 로딩 중`)).toBe(false);
  });

  it("returns a page with text at once, reading nothing more, when its network is quiet or not known", async () => {
    const h = harness([text(5000)]);
    const r = await waitForText(text(1000), h.read, h.sleep, { now: h.now });
    expect(r).toEqual({ snap: text(1000), waited: false });
    const quiet = { text: "x".repeat(1000), quietMs: SETTLE_QUIET_MS };
    expect(await waitForText(quiet, h.read, h.sleep, { now: h.now })).toEqual({ snap: quiet, waited: false });
    expect(h.reads).toEqual([]);
  });

  it("reads a page with text again while its data requests still finish (a shop's home filling in its sections)", async () => {
    const busy = (n: number, quietMs: number) => ({ text: "x".repeat(n), quietMs });
    const h = harness([busy(1500, 100), busy(9000, 200), busy(9000, 700), busy(9000, 900), busy(12000, 900)]);
    const r = await waitForText<{ text: string; quietMs?: number }>(busy(1500, 50), h.read, h.sleep, { now: h.now });
    expect(r.waited).toBe(true);
    expect(r.snap.text.length).toBe(9000);
    expect(h.reads).toEqual([500, 1000, 1500, 2000]);   // settled once its length held for SETTLE_STABLE_MS with quiet
  });

  it("takes a page with text whose network never goes quiet once its text holds for SETTLE_NOISY_MS", async () => {
    const h = harness([{ text: "x".repeat(4000), quietMs: 10 } as { text: string }]);
    const r = await waitForText<{ text: string; quietMs?: number }>({ text: "x".repeat(4000), quietMs: 10 }, h.read, h.sleep, { now: h.now });
    expect(r.waited).toBe(true);
    expect(h.now()).toBe(SETTLE_NOISY_MS);
  });

  it("waits until the text arrives and its length stays the same for the stable time", async () => {
    const h = harness([text(0), text(3000), text(9000), text(9000), text(9000), text(9000), text(9000), text(12000)]);
    const r = await waitForText(text(0), h.read, h.sleep, { now: h.now, pollMs: 500, waitMs: 8000, stableMs: 2000 });
    expect(r.waited).toBe(true);
    expect(r.snap.text.length).toBe(9000);
    expect(h.reads).toEqual([500, 1000, 1500, 2000, 2500, 3000, 3500]);
  });

  it("text that keeps changing is waited for until the end of the wait", async () => {
    let n = 1000;
    const h = harness([text(0)]);
    const r = await waitForText(text(0), async () => { h.reads.push(0); return text(n += 100); }, h.sleep, { now: h.now, pollMs: 500, waitMs: 3000, stableMs: 1000 });
    expect(h.now()).toBe(3000);
    expect(r.snap.text.length).toBe(1600);
  });

  it("keeps waiting while the page's data requests still finish (a skeleton with text)", async () => {
    const skel = (n: number, quietMs: number) => ({ text: "x".repeat(n), quietMs });
    const h = harness([skel(2000, 100), skel(2000, 50), skel(2000, 100), skel(20000, 200), skel(20000, 900), skel(20000, 900)]);
    const r = await waitForText<{ text: string; quietMs?: number }>(text(0), h.read, h.sleep, { now: h.now, pollMs: 500, waitMs: 8000, stableMs: 1000 });
    expect(r.snap.text.length).toBe(20000);
    expect(h.reads).toHaveLength(6);
  });

  it("gives up after the wait and keeps the last snapshot (a page that is thin by nature)", async () => {
    const h = harness([text(10)]);
    const r = await waitForText(text(10), h.read, h.sleep, { now: h.now, pollMs: 500, waitMs: 2000 });
    expect(r.snap.text.length).toBe(10);
    expect(h.now()).toBe(2000);
    expect(h.reads).toHaveLength(4);
  });

  it("skips reads that land mid-navigation", async () => {
    const h = harness([undefined, text(4000), text(4000)]);
    const r = await waitForText(text(0), h.read, h.sleep, { now: h.now, pollMs: 500 });
    expect(r.snap.text.length).toBe(4000);
  });

  it("stops when told to (a download started)", async () => {
    const h = harness([text(0)]);
    let stop = false;
    const r = await waitForText(text(0), async () => { stop = true; return h.read(); }, h.sleep, { now: h.now, stop: () => stop });
    expect(r.waited).toBe(true);
    expect(h.reads).toHaveLength(1);
  });
});
