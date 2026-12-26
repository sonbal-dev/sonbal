import { describe, expect, it } from "vitest";
import { Asking, ASKING_MS, oneSite, isThinText, RICH_TEXT_CHARS, SETTLE_NOISY_MS, SETTLE_RICH_MS, SETTLE_QUIET_MS, THIN_TEXT_CHARS, waitForText } from "../../src/web/thin-page.js";

const text = (n: number): { text: string } => ({ text: "x".repeat(n) });

/** A fake clock: sleep advances it; read returns the next scripted snapshot. */
function harness<S extends { text: string; framed?: number }>(script: (S | undefined)[]) {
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

  it("an empty page that showed a dialog is given up soon; one that then fills is still read", async () => {
    const empty = harness([text(0)]);
    await waitForText(text(0), empty.read, empty.sleep, { now: empty.now, said: () => true });
    expect(empty.now()).toBeLessThanOrEqual(3_000);
    const fills = harness([text(0), text(0), text(5000)]);
    expect((await waitForText(text(0), fills.read, fills.sleep, { now: fills.now, said: () => true })).snap).toEqual(text(5000));
  });

  it("a sign-in page is taken once it stands still, whatever its script keeps asking; a page with as much text is waited for", async () => {
    const took = async (chars: number, signIn: boolean): Promise<number> => { const s = { ...text(chars), quietMs: 5_000, signIn }, h = harness([s]); await waitForText(s, h.read, h.sleep, { now: h.now, asking: () => true }); return h.now(); };
    expect(await took(400, true)).toBe(0);
    expect(await took(400, false)).toBeGreaterThanOrEqual(ASKING_MS);
    expect(await took(100, true)).toBeLessThanOrEqual(2_500);   // "Sign in", two fields and a button
    expect(await took(4_000, true)).toBeGreaterThanOrEqual(ASKING_MS);   // a page with a sign-in box in its header
  });

  it("a page with much text whose network never goes quiet is taken sooner than one with some", async () => {
    const took = async (n: number): Promise<number> => { const s = { ...text(n), quietMs: 0 }, h = harness([s]); await waitForText(s, h.read, h.sleep, { now: h.now }); return h.now(); };
    expect(await took(RICH_TEXT_CHARS)).toBe(SETTLE_RICH_MS);
    expect(await took(RICH_TEXT_CHARS - 1)).toBe(SETTLE_NOISY_MS);
  });

  it("a short page that waits for the answer to its own request is waited for, a long one is not, and no request for ever", async () => {
    const quiet = { ...text(1046), quietMs: 9_000 }, full = { ...text(14_665), quietMs: 100 };
    let open = true;
    const comes = harness([quiet, quiet, quiet, full, { ...full, quietMs: 2_000 }]);
    const r = await waitForText(quiet, async () => { const s = await comes.read(); if (s === full) open = false; return s; }, comes.sleep, { now: comes.now, asking: () => open });
    expect(r.snap.text).toHaveLength(14_665);
    const never = harness([quiet]);
    expect((await waitForText(quiet, never.read, never.sleep, { now: never.now, asking: () => true })).snap).toEqual(quiet);
    expect(never.now()).toBe(ASKING_MS);
    const long = { ...text(RICH_TEXT_CHARS), quietMs: 9_000 };
    expect(await waitForText(long, never.read, never.sleep, { asking: () => true })).toEqual({ snap: long, waited: false });
    expect(await waitForText(quiet, never.read, never.sleep, { asking: () => false })).toEqual({ snap: quiet, waited: false });
  });

  it("only requests to the page's own site count", () => {
    expect([oneSite("api.kakaocorp.com", "www.kakaocorp.com"), oneSite("api.shop.co.kr", "www.shop.co.kr"), oneSite("a.co.kr", "b.co.kr"), oneSite("www.google-analytics.com", "www.kakaocorp.com"), oneSite("", "")]).toEqual([true, true, false, false, false]);
    const a = new Asking(() => "www.kakaocorp.com");
    a.begin("1", "https://www.google-analytics.com/g/collect");
    expect(a.any).toBe(false);
    a.begin("2", "https://www.kakaocorp.com/api/milestones");
    expect(a.any).toBe(true);
    a.end("2");
    expect(a.any).toBe(false);
  });

  it("a short page whose large frame shows the text is not waited for to the end; one still loading is", async () => {
    const framed = { ...text(170), framed: 900 };
    const h = harness([framed]);
    expect(await waitForText(framed, h.read, h.sleep, { now: h.now })).toEqual({ snap: framed, waited: false });
    const comes = harness<{ text: string; framed?: number }>([text(170), framed]);
    expect((await waitForText<{ text: string; framed?: number }>(text(170), comes.read, comes.sleep, { now: comes.now })).snap).toEqual(framed);
    expect(comes.now()).toBeLessThanOrEqual(3_500);
    const small = harness([{ ...text(20), framed: 30 }]);
    await waitForText({ ...text(20), framed: 30 }, small.read, small.sleep, { now: small.now });
    expect(small.now()).toBeGreaterThanOrEqual(8_000);
    const says = { text: "문서를 불러오는 중입니다", framed: 900 }, busy = harness([says]);
    await waitForText(says, busy.read, busy.sleep, { now: busy.now });
    expect(busy.now()).toBeGreaterThanOrEqual(8_000);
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

  it("a few letters that keep changing on a page with text do not start the wait again; text that grows does", async () => {
    let t = 0, i = 0;
    const lens = [14_700, 14_721, 14_680, 14_710, 14_690, 14_700, 14_721, 14_680];
    const run = (grow: number) => waitForText<{ text: string; quietMs?: number }>({ text: "x".repeat(14_700), quietMs: 10 },
      async () => ({ text: "x".repeat(lens[i++ % lens.length]! + grow * i), quietMs: 10 }), async (ms) => { t += ms; }, { now: () => t });
    await run(0);
    expect(t).toBe(SETTLE_RICH_MS);
    t = 0; i = 0;
    await run(400);
    expect(t).toBe(8_000);
  });

  it("waits until the text arrives and its length stays the same for the stable time", async () => {
    const h = harness([text(0), text(3000), text(9000), text(9000), text(9000), text(9000), text(9000), text(12000)]);
    const r = await waitForText(text(0), h.read, h.sleep, { now: h.now, pollMs: 500, waitMs: 8000, stableMs: 2000 });
    expect(r.waited).toBe(true);
    expect(r.snap.text.length).toBe(9000);
    expect(h.reads).toEqual([500, 1000, 1500, 2000, 2500, 3000, 3500]);
  });

  it("a page with text that shows it is loading is waited for while its requests go on, past the usual wait (the ECB's list)", async () => {
    const at = (n: number, quietMs: number, loading: boolean) => ({ text: "x".repeat(n), quietMs, loading });
    const busy = Array.from({ length: 22 }, () => at(5000, 50, true));
    const h = harness([...busy, at(9000, 100, false), at(9000, 600, false), at(9000, 1100, false), at(9000, 1600, false)]);
    const r = await waitForText<{ text: string; quietMs?: number; loading?: boolean }>(at(5000, 50, true), h.read, h.sleep, { now: h.now });
    expect(r.snap.text.length).toBe(9000);
    // A mark that turns for ever on a quiet page does not hold the read.
    const q = harness([at(5000, 1500, true), at(5000, 2000, true), at(5000, 2500, true), at(5000, 3000, true)]);
    await waitForText<{ text: string; quietMs?: number; loading?: boolean }>(at(5000, 1000, true), q.read, q.sleep, { now: q.now });
    expect(q.reads.length).toBeLessThanOrEqual(3);
  });

  it("a loading page is waited for past that while new files keep coming, not while the same address is asked again (82 files one after another)", async () => {
    type S = { text: string; quietMs?: number; loading?: boolean; fetched?: number };
    const at = (n: number, loading: boolean, fetched: number): S => ({ text: "x".repeat(n), quietMs: 100, loading, fetched });
    const files = Array.from({ length: 56 }, (_, i) => at(5000, true, 40 + i));   // 28 s, a new file at each look
    const h = harness([...files, at(9000, false, 97)]);
    const r = await waitForText<S>(at(5000, true, 39), h.read, h.sleep, { now: h.now });
    expect(r.snap.text.length).toBe(9000);
    const polls = harness([at(5000, true, 40)]);
    await waitForText<S>(at(5000, true, 40), polls.read, polls.sleep, { now: polls.now });
    expect(polls.now()).toBe(15_000);
    const endless = harness(Array.from({ length: 200 }, (_, i) => at(5000, true, 40 + i)));
    await waitForText<S>(at(5000, true, 39), endless.read, endless.sleep, { now: endless.now });
    expect(endless.now()).toBe(35_000);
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
