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
    // Seen on a real phone: once the title folded away, the frame that does not move lies exactly on the list.
    const folded = parseScreen(screen([["node_o", "-", "0,0,1080,2400", "on,scr"], ["node_i", "-", "0,0,1080,2400", "on,scr"]]));
    expect(regions(folded).map((r) => r.id)).toEqual(["node_i"]);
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
    expect(endless.hands.now() - t0).toBeLessThan(12_000);
  });
  it("finds the last row of the left list on a slow phone with two panes, though the right pane is long too", async () => {
    // As measured on a real unfolded phone: a look takes 0.8 s, a scroll 0.4 s.
    let t = 0, left = 0, right = 0, opened = false;
    const part = (id: string, x: number, page: number, last: string[]): R[] => [[`node_${id}`, "-", `${x},200,${x + 800},1800`, "on,scr"], ...[0, 1, 2].flatMap((n) => row(`${id}${page}${n}`, page === 4 && last[n] ? last[n]! : `${id} ${page} ${n}`, 300 + n * 200, x, 700))];
    const hands: Hands = {
      look: async () => { t += 800; return opened ? timeout : screen([...part("r", 820, right, []), ...part("l", 0, left, ["Accessibility", "About phone"])], "com.example.app", "2000x1840"); },
      shown: async (x) => x, press: async (r) => { t += 400; opened = r.id === "node_l41"; return undefined; },
      scroll: async (r, d) => { t += 400; const by = d === "down" ? 1 : -1; if (r.id === "node_l") left = Math.min(4, Math.max(0, left + by)); else right = Math.min(9, Math.max(0, right + by)); return undefined; },
      now: () => t, sleep: async (ms) => { t += ms; },
    };
    const r = await goOn(hands, ["About phone"]);
    expect(r.done).toEqual(["About phone"]);
  });
  it("asks the filter only about a screen that has the name, and about the others together when nothing is found", async () => {
    const pages = [0, 1, 2, 3].map((n) => screen([LIST, ...row(`p${n}`, `Page ${n}`, 300)])), end = screen([LIST, ...row("d", "Display", 900)]);
    const way = Object.fromEntries(pages.map((x, i) => [`down node_list ${x}`, pages[i + 1] ?? end])), asked: string[] = [];
    const p = phone(pages[0]!, { node_d: display }, way); p.hands.shown = async (x) => { asked.push(x); return x; };
    expect((await goOn(p.hands, ["Display"])).done).toEqual(["Display"]);
    expect(asked).toEqual([pages[0], end, display]);
    // What the filter takes out is in no answer, also not in the names that were passed over.
    const q = phone(pages[0]!, {}, way); q.hands.shown = async (x) => x.replaceAll("Page 2", "[removed]");
    const r = await goOn(q.hands, ["Printer"]);
    expect(r.why).toContain("Page 1 | [removed] | Page 3"); expect(JSON.stringify(r)).not.toContain("Page 2");
  });
  it("two apps side by side are not an app that came to the front, and what a press opened is searched before the list beside it", async () => {
    const pane = (id: string, pkg: string, x: number, rows: R[]): string => [`--- window:${id} type:APPLICATION pkg:${pkg} title:t activity:a layer:0 focused:true ---`, HEAD, ...[[`node_${id}`, "-", `${x},200,${x + 800},1800`, "on,scr"] as R, ...rows].map(([i, t, b, f]) => `${i}\tView\t${t}\t-\t-\t${b}\t${f}`)].join("\n");
    const bar = `--- window:9 type:SYSTEM pkg:com.example.launcher title:unknown layer:3 focused:false ---\n${HEAD}\nnode_bar\tView\tTaskbar\t-\t-\t0,1700,2000,1840\ton,clk`;
    const list = pane("l", "com.example.settings", 0, [...row("a", "Sound", 300, 0, 700), ...row("b", "About phone", 500, 0, 700)]);
    const wide = (right: string, swapped = false): string => ["screen:2000x1840 density:420", bar, ...(swapped ? [list, right] : [right, list])].join("\n");
    const first = wide(pane("r", "com.example.settings", 820, row("s", "Volume", 300, 820, 700))), about = wide(pane("r", "com.example.device", 820, row("m", "Model", 300, 820, 700)));
    const lower = wide(pane("r", "com.example.device", 820, row("i", "Software", 300, 820, 700)), true);
    const p = phone(first, { node_b: about, node_i: timeout }, { [`down node_r ${about}`]: lower });
    expect((await goOn(p.hands, ["About phone", "Software"], home)).done).toEqual(["About phone", "Software"]);
    expect(p.done).toEqual(["press node_b", "down node_r", "press node_i"]);
  });
  it("a row under a floating button is pressed itself, not the button that lies on its words", async () => {
    // The places of a real settings list: its search button floats over the last row.
    const float: R[] = [["node_find", "-", "153,1828,702,1945", "on,clk,ena"], ["node_findt", "Search", "248,1855,566,1918", "on,ena"]], list: R = ["node_list", "-", "54,676,802,1968", "on,scr"];
    const at = (y: number): string => screen([list, ["node_b", "-", `76,${y},780,${y + 117}`, "on,clk,ena"], ["node_bt", "Battery", `208,${y + 28},319,${y + 88}`, "on,ena"], ...float]);
    const p = phone(at(1817), { node_b: timeout, node_find: screen(row("s", "Recent searches", 300)) });
    expect((await goOn(p.hands, ["Battery"])).done).toEqual(["Battery"]);
    expect(p.done).toEqual(["press node_b"]);
    expect(named(parseScreen(at(1817)), "Search").map((x) => x.press.id)).toEqual(["node_find"]);
  });
  it("a thing that got a new id between the look and the press is looked for again and pressed once", async () => {
    let drawn = 0; const p = phone(home, {}), pressed: string[] = [];
    p.hands.look = async () => (pressed.length > 0 ? display : screen([LIST, ...row(`d${drawn}`, "Display", 500)]));
    p.hands.press = async (r) => { if (r.id !== "node_d1") { drawn = 1; return `Node '${r.id}' not found in accessibility tree`; } pressed.push(r.id); return undefined; };
    expect((await goOn(p.hands, ["Display"])).done).toEqual(["Display"]);
    expect(pressed).toEqual(["node_d1"]);
    const gone = phone(home, {}); let tries = 0; gone.hands.press = async () => { tries++; return "Node 'x' not found in accessibility tree"; };
    expect((await goOn(gone.hands, ["Display"])).why).toContain("could not be pressed"); expect(tries).toBe(3);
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
  it("on a wide screen a place that is open already is gone on from: what it holds stands beside the list", async () => {
    // Seen on an unfolded phone: Settings opens where it was left, so the press on its list changes nothing.
    const list: R = ["node_list", "-", "0,0,747,2184", "on,scr"], left = [...row("u", "Useful features", 700, 0, 740), ...row("w", "Wi-Fi", 300, 0, 740)];
    const inside = screen([list, ...left, ...row("m", "Motions", 500, 800)], "com.example.app", "1968x2184");
    const p = phone(inside, {});
    expect(await goOn(p.hands, ["Useful features", "Motions"])).toMatchObject({ done: ["Useful features", "Motions"] });
    expect(p.done).toEqual(["press node_u", "press node_m"]);
    // A name in the list itself stands there for another reason, also here.
    expect(await goOn(phone(inside, {}).hands, ["Useful features", "Wi-Fi"])).toMatchObject({ done: ["Useful features"], why: expect.stringMatching(/changed nothing/) });
    // Nearly the name: said, not pressed.
    expect(await goOn(phone(inside, {}).hands, ["Useful features", "Motion"])).toMatchObject({ done: ["Useful features", "Motions"] });
    expect(await goOn(phone(inside, {}).hands, ["Useful features", "Motionz"])).toMatchObject({ done: ["Useful features"], why: expect.stringMatching(/nearest name on the screen is "Motions"/) });
  });
  it("waits for a press to show before it looks for the next name", async () => {
    const p = phone(home, {});
    let looks = 0;
    const same = screen([LIST, ...row("w", "Wi-Fi", 300), ...row("d", "Display", 500), ...row("s", "Loading", 700)]);
    p.hands.press = async (r) => { p.done.push(r.id); looks = 0; const was = p.hands.look; p.hands.look = async () => { await was(); return r.id === "node_d" ? (++looks < 4 ? home : looks < 6 ? same : display) : timeout; }; return undefined; };
    expect((await goOn(p.hands, ["Display", "Screen timeout"])).done).toEqual(["Display", "Screen timeout"]);
  });
});
