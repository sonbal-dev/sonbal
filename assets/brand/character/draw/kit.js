// What the pictures share: the colours, the brush's settings, and the drawings the README and the icons are made of.
const PALETTE = { bg: "transparent", shadow: "#EBCB84", line: "#3A2822", fur: "#A87350", dark: "#7C5039", bill: "#FFB13D", suit: "#5F8FCB", light: "#A9C6EA", metal: "#E4E8EA", blush: "#F08A72", frame: "#F4F1EA", scarf: "#E2614A", tool: "#E2614A", gold: "#FFC23D", hole: "#FFE9B8", paper: "#FFFDF7", glass0: "#DDF1F6", wool: "#9A7B52", hard: "#FFC23D", capc: "#3F4F7A", brim: "#2A3350", sky: "#CFE6F2", green: "#6FAE8B", board: "#FFD36B" };
const STYLE = { w: 1.8, swell: 0.7, wob: 0.6, off: 0.9, dry: 0.3, lineDry: 0.12, fillDry: 0.1 };
const MAIN = { c: PALETTE, style: STYLE, outfit: "jumpsuit", hat: "bandana", pocket: 1, hold: "raisewave" };

/** One of HELPERS at k pixels a unit, cut to its own box. */
function helperPicture(name, k, seed, w = STYLE.w) {
  const h = HELPERS[name], [x0, y0, wide, high] = h.box;
  return figure(100, { c: { ...PALETTE, suit: h.suit[0], light: h.suit[1], ...(h.scarf ? { scarf: h.scarf } : {}), ...h.more }, style: { ...STYLE, w }, seed, k, W: Math.round(wide * k), H: Math.round(high * k), ox: -x0 * k, oy: -y0 * k, alone: 1, scene: (api) => { turn(api, { ...h.o, shadow: false }); if (h.lines) api.brush(h.lines, 1.1, api.C.dark); } });
}

/** The app icon: the head on the cream ground. `radius` as a share of the side (0 where the system rounds it); `w` the line's weight, heavier for small sizes. */
function iconPicture(size, { radius = 0.23, w = 1.9, zoom = 1 } = {}) {
  const big = Math.max(size, 512), k = big / 104 * zoom, face = figure(big, { ...MAIN, hold: "none", style: { ...STYLE, w }, seed: 7, air: 1, k, W: big, H: big, ox: big / 2 - 62.5 * k, oy: big / 2 - 46.5 * k });
  const t = document.createElement("canvas"); t.width = t.height = size; const g = t.getContext("2d");
  g.beginPath(); g.roundRect(0, 0, size, size, size * radius); g.clip(); g.fillStyle = "#FFE9B8"; g.fillRect(0, 0, size, size);
  // Halved step by step: one large step leaves thin lines ragged.
  let from = face; while (from.width > size * 2) { const h = document.createElement("canvas"); h.width = h.height = Math.ceil(from.width / 2); const q = h.getContext("2d"); q.imageSmoothingQuality = "high"; q.drawImage(from, 0, 0, h.width, h.height); from = h; }
  g.imageSmoothingQuality = "high"; g.drawImage(from, 0, 0, size, size);
  return t;
}

/** The same face for a tab: the head alone in few flat shapes, its eyes and bill larger than life, or they are lost at 16 px. */
function tinyIcon(size) {
  const t = document.createElement("canvas"); t.width = t.height = size; const g = t.getContext("2d"), C = PALETTE; g.scale(size / 64, size / 64);
  const shape = (d, fill, line) => { const q = new Path2D(d); g.fillStyle = fill; g.fill(q); if (line) { g.strokeStyle = C.line; g.lineWidth = line; g.lineJoin = g.lineCap = "round"; g.stroke(q); } };
  g.beginPath(); g.roundRect(0, 0, 64, 64, 13); g.clip(); g.fillStyle = "#FFE9B8"; g.fillRect(0, 0, 64, 64);
  shape("M50 20C54 11 61 9 62 13C63 17 59 21 54 23Z", C.scarf, 3); shape("M53 23C59 24 63 28 61 31C58 33 54 30 51 26Z", C.scarf, 3);
  const HEAD = "M30 8C46 8 56 19 56 35C56 50 45 58 30 58S4 50 4 35C4 19 14 8 30 8Z";
  shape(HEAD, C.fur); g.save(); g.clip(new Path2D(HEAD)); shape("M0 0H64V25C44 19 16 19 0 26Z", C.scarf); shape("M0 26C16 19 44 19 64 25", "transparent", 3); g.restore(); shape(HEAD, "transparent", 3.6);
  for (const x of [17, 43]) { g.fillStyle = C.line; g.beginPath(); g.ellipse(x, 32, 3.9, 4.8, 0, 0, 7); g.fill(); if (size > 32) { g.fillStyle = "#fff"; g.beginPath(); g.arc(x + 1.2, 30.2, 1.5, 0, 7); g.fill(); } }
  shape("M30 36C36 36 46 39 46 45C46 50.500 39 52.500 30 52.500S14 50.500 14 45C14 39 24 36 30 36Z", C.bill, 3.2); if (size > 32) shape("M19 45.500C24 49 36 49 41 45.500", "transparent", 1.8);
  return t;
}

/** What stands behind the helper in the README's first picture: a browser window, and on it what Sonbal reaches. */
const windowScene = ({ both, brush, fill, erase, C }) => {
  const F = "M-22 -8C20 -9.500 100 -9.500 142 -8C147 -8 149.500 -5 149.500 0C150.500 30 150.500 60 149.500 84C149.500 89 147 91.500 142 91.500C100 93 20 93 -22 91.500C-27 91.500 -29.500 89 -29.500 84C-30.500 60 -30.500 30 -29.500 0C-29.500 -5 -27 -8 -22 -8Z"; both(F, C.paper, 1.1);
  fill("M-31 -10H151V6.500C100 5.500 20 5.500 -31 6.500Z", C.suit, F); brush("M-29.500 6.500C20 5.500 100 5.500 149.500 6.500", .9); for (const [q, col] of [[-21, C.scarf], [-13, C.gold], [-5, C.frame]]) both(`M${q} -4C${q + 2.500} -4 ${q + 3} -2.500 ${q + 3} -1S${q + 2.500} 2 ${q} 2S${q - 3} .5 ${q - 3} -1S${q - 2.500} -4 ${q} -4Z`, col, .6); 
  // in the window: a picture on the left, a page with a button being pressed on the right
  brush("M8 -1H138", 1.500, C.light);
  both("M-25 13C-17 12.500 -9 12.500 -1.500 13C-1 20 -1 28 -1.500 35C-9 35.500 -17 35.500 -25 35C-25.500 28 -25.500 20 -25 13Z", C.sky, .7); fill("M-24.500 34.500L-17 24L-11.500 30L-7 25.500L-2 34.500Z", C.green); brush("M-24 34L-17 24L-11.500 30L-7 25.500L-2.500 33.500", .6);
  both("M-7.500 16C-5.800 16 -5 17.200 -5 18.500S-5.800 21 -7.500 21S-10 19.800 -10 18.500S-9.200 16 -7.500 16Z", C.gold, .5); brush("M-24 43H-6M-24 50H-1M-24 57H-10", .9);
  brush("M108 17H141M108 24H134", .9); both("M110 31C119 30.500 131 30.500 140 31C143.500 31.500 143.500 41 140 41.500C131 42 119 42 110 41.500C106.500 41 106.500 31.500 110 31Z", C.scarf, .75); brush("M116 36.300H129", 1, C.paper);
  both("M132 36L132.500 52.500L136.500 48.800L139.500 55L143 53.300L140 47.300L145.300 46.800Z", C.paper, .85); brush("M124 63H143M127 70H143", .9);
  // on the window: homes, coins, prices, papers, flights
  both("M-21 -27C-13 -27.500 -4 -27.500 4 -27C4.500 -21 4.500 -15 4 -9C-4 -8.700 -13 -8.700 -21 -9C-21.500 -15 -21.500 -21 -21 -27Z", C.paper, .85); both("M-26 -25.500L-8.500 -42L9 -25.500C-2 -24.700 -15 -24.700 -26 -25.500Z", C.scarf, .9);
  both("M-6 -20H0V-9H-6Z", C.suit, .65); both("M-17 -20.500H-10.500V-14.500H-17Z", C.gold, .6);
  for (const [cx, cy] of [[20.500, -11.500], [21.500, -16.500], [20, -21.500], [21, -26.500]]) both(`M${cx - 8} ${cy - 1.500}C${cx - 8} ${cy - 4} ${cx + 8} ${cy - 4} ${cx + 8} ${cy - 1.500}V${cy + 1.500}C${cx + 8} ${cy + 4} ${cx - 8} ${cy + 4} ${cx - 8} ${cy + 1.500}Z`, C.gold, .7);
  both("M33.500 -43C48 -43.700 66 -43.700 80.500 -43C81.200 -32 81.200 -20 80.500 -9C66 -8.500 48 -8.500 33.500 -9C32.800 -20 32.800 -32 33.500 -43Z", C.board, .95);
  for (const [q, t, e, o2, cl, col] of [[41, -28, -13, -25, -16.500, C.suit], [49, -34, -17, -31, -21, C.scarf], [57, -31, -15, -27, -19, C.suit], [65, -38, -21, -35, -25, C.scarf], [73, -40.500, -26, -38, -29, C.scarf]]) { brush(`M${q} ${t}V${e}`, .7); both(`M${q - 2.600} ${o2}H${q + 2.600}V${cl}H${q - 2.600}Z`, col, .6); }
  both("M88 -42.500L105.500 -44L112 -38L114 -10.500L90.500 -8.800Z", C.paper, .9); both("M105.500 -44L106 -37.500L112 -38Z", C.light, .6); brush("M93 -34.500L102 -35.200M93.500 -28.500L107.500 -29.600M94 -22.500L108 -23.600", .8); both("M106.500 -20C109 -20 110.500 -18.300 110.500 -16.200S109 -12.500 106.500 -12.500S102.700 -14.100 102.700 -16.200S104 -20 106.500 -20Z", C.green, .6);
  both("M119 -26C127 -26.500 139 -26.500 147 -26C147.400 -23.500 145.500 -21.500 145.500 -18S147.400 -12 147 -9C139 -8.600 127 -8.600 119 -9C118.600 -12 120.500 -14 120.500 -17.500S118.600 -23.500 119 -26Z", C.sky, .85); brush("M137.500 -24.500V-22M137.500 -19V-16.500M137.500 -13.500V-11", .6);
  both("M123.500 -15.500L126 -16.500L128.500 -17L125.500 -22L127.800 -22.500L132.500 -18.200C134.500 -18.900 136 -18.500 135.600 -17.300C135.200 -16.200 133.500 -15.800 131.500 -15.300L129.500 -10.800L127.600 -10.600L127.900 -14.800L124.800 -13.900Z", C.suit, .5);
};
