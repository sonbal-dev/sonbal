// Going on by the words on the screen (design 2026-12-26-press-next), against invented phone screens.
import { describe, expect, it } from "vitest";
import { parseScreen, type Row } from "../../src/filter/phone.js";
import { goOn, named, regions, type Hands } from "../../src/mcp-ext/press-next.js";

type R = [id: string, text: string, bounds: string, flags: string];
const HEAD = "node_id\tclass\ttext\tdesc\tres_id\tbounds\tflags";
const screen = (rows: R[], pkg = "com.example.app", size = "1080x2400"): string =>
  [`screen:${size} density:420`, `--- window:1 type:APP pkg:${pkg} title:Example activity:x layer:0 ---`, HEAD, ...rows.map(([id, t, b, f]) => `${id}\tView\t${t}\t-\t-\t${b}\t${f}`)].join("\n");
const row = (id: string, t: string, y: number, x = 0, w = 1000): R[] => [[`node_${id}`, "-", `${x},${y},${x + w},${y + 100}`, "on,clk,ena"], [`node_${id}t`, t, `${x + 50},${y + 20},${x + 400},${y + 80}`, "on,ena"]];

/** A phone of screens: pressing a node goes where `go` says, scrolling moves through a list of pictures. */
function phone(start: string, go: Record<string, string>, scrolls: Record<string, string> = {}): { hands: Hands; done: string[]; at: () => string } {
  let now = start, t = 0;
  const done: string[] = [];
  return { done, at: () => now, hands: {
    look: async () => { t += 50; return now; }, shown: async (x) => x,
    press: async (r: Row) => { done.push(`press ${r.id}`); now = go[r.id] ?? now; return undefined; },
    scroll: async (r, d) => { done.push(`${d} ${r.id}`); now = scrolls[`${d} ${r.id} ${now}`] ?? now; return undefined; },
    now: () => t, sleep: async (ms) => { t += ms; },
  } };
}

describe("names on a screen", () => {
  it("takes the same words first, then the beginning, then a part; the row around the words is what is pressed", () => {
    const s = parseScreen(screen([...row("a", "Display settings", 300), ...row("b", "Display", 500), ...row("c", "Screen timeout", 700)]));
    expect(named(s, "display").map((x) => x.press.id)).toEqual(["node_b"]);
    expect(named(s, "Display s").map((x) => x.press.id)).toEqual(["node_a"]);
    expect(named(s, "timeout").map((x) => x.press.id)).toEqual(["node_c"]);
    expect(named(s, "battery")).toEqual([]);
  });
  it("leaves out the system's bars and what is not on the screen", () => {
    expect(named(parseScreen(screen(row("a", "Display", 300), "com.android.systemui")), "Display")).toEqual([]);
    expect(named(parseScreen(screen([["node_a", "Display", "0,3000,100,3100", "off,clk"]])), "Display")).toEqual([]);
  });
  it("finds both panes of a wide screen and the one list of a narrow one", () => {
    const wide = parseScreen(screen([["node_l", "-", "0,200,800,1800", "on,scr"], ["node_r", "-", "820,200,2000,1800", "on,scr"]], "com.example.app", "2000x1840"));
    expect(regions(wide).map((r) => r.id)).toEqual(["node_l", "node_r"]);
    const narrow = parseScreen(screen([["node_o", "-", "0,0,1080,2400", "on,scr"], ["node_i", "-", "0,200,1080,2300", "on,scr"]]));
    expect(regions(narrow).map((r) => r.id)).toEqual(["node_i"]);
  });
});

describe("going on", () => {
  const LIST: R = ["node_list", "-", "0,200,1080,2300", "on,scr"];
  const display = screen(row("t", "Screen timeout", 400)), timeout = screen(row("x", "30 seconds", 400));
  const home = screen([LIST, ...row("w", "Wi-Fi", 300), ...row("d", "Display", 500)]);

  it("presses one after another and gives the last screen", async () => {
    const p = phone(home, { node_d: display, node_t: timeout });
    const r = await goOn(p.hands, ["Display", "Screen timeout"]);
    expect(r).toEqual({ done: ["Display", "Screen timeout"], screen: timeout });
    expect(p.done).toEqual(["press node_d", "press node_t"]);
  });
  it("scrolls down to a name further on, and up when it is above", async () => {
    const top = screen([LIST, ...row("w", "Wi-Fi", 300)]), end = screen([LIST, ...row("d", "Display", 900)]);
    const p = phone(top, { node_d: display }, { [`down node_list ${top}`]: end });
    expect((await goOn(p.hands, ["Display"])).done).toEqual(["Display"]);
    const q = phone(end, { node_w: timeout }, { [`up node_list ${end}`]: top });
    expect((await goOn(q.hands, ["Wi-Fi"])).done).toEqual(["Wi-Fi"]);
  });
  it("a name that is nowhere presses nothing, ends in a few seconds and names what is there", async () => {
    const p = phone(home, {});
    const r = await goOn(p.hands, ["Printer", "Add"]);
    expect(r).toMatchObject({ done: [], stopped_at: "Printer", screen: home });
    expect(r.why).toMatch(/Wi-Fi \| Display/);
    expect(p.done.some((d) => d.startsWith("press"))).toBe(false);
    // A list without an end: the search is ended by time.
    let n = 0;
    const endless = phone(home, {});
    endless.hands.scroll = async () => { n++; (endless.hands as { look: Hands["look"] }).look = async () => { await endless.hands.sleep(100); return screen([LIST, ...row(`e${n}`, `Item ${n}`, 300)]); }; return undefined; };
    const t0 = endless.hands.now();
    await goOn(endless.hands, ["Printer"]);
    expect(endless.hands.now() - t0).toBeLessThan(9_000);
  });
  it("a nearly equal name is told, not pressed, and not scrolled past", async () => {
    const p = phone(screen([LIST, ...row("f", "Font size and style", 300)]), {});
    const r = await goOn(p.hands, ["Font size & style", "Font"]);
    expect(p.done).toEqual([]);
    expect(r.why).toContain("Font size and style");
    expect(r.why).toContain('then: ["Font"]');
  });
  it("a name that stands twice is not guessed", async () => {
    const p = phone(screen([...row("a", "Delete", 300), ...row("b", "Delete", 600)]), {});
    const r = await goOn(p.hands, ["Delete"]);
    expect(p.done).toEqual([]);
    expect(r.why).toMatch(/2 times.*node_a.*node_b/);
  });
  it("stops when another app comes to the front while it scrolls", async () => {
    const p = phone(home, {}, { [`down node_list ${home}`]: screen(row("z", "Printer", 300), "com.other.app") });
    const r = await goOn(p.hands, ["Printer"]);
    expect(r.why).toMatch(/Another app/);
    expect(p.done).toEqual(["down node_list"]);
  });
  it("a press that changed nothing ends the way: the next name may stand there for another reason", async () => {
    const p = phone(home, {});
    const r = await goOn(p.hands, ["Display", "Wi-Fi"]);
    expect(p.done).toEqual(["press node_d"]);
    expect(r).toMatchObject({ done: ["Display"], stopped_at: "Wi-Fi", why: expect.stringMatching(/changed nothing/) });
  });
  it("waits for a press to show before it looks for the next name", async () => {
    const p = phone(home, {});
    let looks = 0;
    const same = screen([LIST, ...row("w", "Wi-Fi", 300), ...row("d", "Display", 500), ...row("s", "Loading", 700)]);
    p.hands.press = async (r) => { p.done.push(r.id); looks = 0; const was = p.hands.look; p.hands.look = async () => { await was(); return r.id === "node_d" ? (++looks < 4 ? home : looks < 6 ? same : display) : timeout; }; return undefined; };
    expect((await goOn(p.hands, ["Display", "Screen timeout"])).done).toEqual(["Display", "Screen timeout"]);
  });
});
