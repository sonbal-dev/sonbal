// Draws every picture of the character: node assets/brand/character/draw/render.mjs
// Uses the installed Chrome. No image is downloaded and no model draws anything: it is all in the files beside this one.
import { mkdirSync, writeFileSync } from "node:fs";
import { studio } from "./studio.mjs";

const out = new URL("../", import.meta.url), { page, close } = await studio();

const pictures = await page.evaluate(() => {
  const k = 4.6;
  const of = (o, more = {}, lines) => figure(100, { c: { ...PALETTE, ...more }, style: STYLE, seed: 7, k, W: 180 * k, H: 138 * k, ox: 22 * k, oy: 6 * k, alone: 1, scene: (api) => { turn(api, o); if (lines) api.brush(lines, 1.1, api.C.dark); } });
  // The empty border off, so that each picture can be placed by its own edge.
  const trim = (cv) => { const w = cv.width, h = cv.height, d = cv.getContext("2d").getImageData(0, 0, w, h).data; let x0 = w, y0 = h, x1 = 0, y1 = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } const t = document.createElement("canvas"); t.width = x1 - x0 + 9; t.height = y1 - y0 + 9; t.getContext("2d").drawImage(cv, 4 - x0, 4 - y0); return t; };
  const views = { front: [0], "right-front": [45], right: [90], "right-back": [135], back: [180], "left-back": [225], left: [270], "left-front": [315], above: [25, 38], below: [-25, -32], top: [0, 90], bottom: [0, -90] };
  const sets = {
    main: { main: figure(640, { ...MAIN, seed: 7 }), logo: logoPicture(640) },
    views: Object.fromEntries(Object.entries(views).map(([n, [yaw, pitch]]) => [n, of({ yaw, pitch })])),
    moves: Object.fromEntries(MOVES.map(([n, o]) => [n, of(o)])),
    helpers: Object.fromEntries(Object.entries(HELPERS).map(([n, h]) => [{ seek: "detective", keep: "guard", run0: "chart-runner", run1: "coin-pusher", run2: "paper-pilot" }[n], of({ ...h.o, shadow: false }, { suit: h.suit[0], light: h.suit[1], ...(h.scarf ? { scarf: h.scarf } : {}), ...h.more }, h.lines)])),
  };
  return Object.entries(sets).flatMap(([set, l]) => Object.entries(l).map(([name, cv]) => [set, name, trim(cv).toDataURL("image/png")]));
});
for (const [set, name, url] of pictures) { mkdirSync(new URL(`${set}/`, out), { recursive: true }); writeFileSync(new URL(`${set}/${name}.png`, out), Buffer.from(url.split(",")[1], "base64")); }

// One sheet with all of them.
const row = (set, h) => `<h2>${set}</h2><div>${pictures.filter(([s]) => s === set).map(([, n, u]) => `<figure><img src="${u}" style="height:${h}px"><figcaption>${n}</figcaption></figure>`).join("")}</div>`;
await page.setContent(`<style>body{margin:32px;background:#FFE9B8;color:#3A2822;font:600 18px system-ui}h2{margin:20px 0 4px}div{display:flex;flex-wrap:wrap;gap:18px 34px;align-items:flex-end}figure{margin:0;text-align:center}</style>${row("main", 380)}${row("views", 215)}${row("moves", 215)}${row("helpers", 230)}`);
await page.waitForTimeout(300);
await page.screenshot({ path: decodeURIComponent(new URL("sheet.png", out).pathname.replace(/^\/(\w:)/, "$1")), fullPage: true });
await close();
console.log(`${pictures.length} pictures and sheet.png`);
