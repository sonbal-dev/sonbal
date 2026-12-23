// Writes every icon, drawn by assets/brand/character/draw, with the installed Chrome: node scripts/icons.mjs
//   assets/brand/icon-512.png               the app icon (it also goes into the desktop bundle)
//   extension/icons/icon-*.png              the browser extension
//   src/admin/icons.ts                      what the pages serve (/favicon.svg, /favicon.ico, /apple-touch-icon.png)
import { mkdirSync, writeFileSync } from "node:fs";
import { studio } from "../assets/brand/character/draw/studio.mjs";

const root = new URL("../", import.meta.url), { page, close } = await studio();
// What a tab or a toolbar shows (up to 32 px, and the SVG) is a face of its own; from 48 px it is the figure.
const SIZES = [[16], [32], [48, { w: 2.4, zoom: 1.05 }], [64], [128, {}], [180, { radius: 0 }], [512, {}]];
const [p16, p32, p48, p64, p128, p180, p512] = (await page.evaluate((l) => l.map(([n, o]) => (o ? iconPicture(n, o) : tinyIcon(n)).toDataURL("image/png")), SIZES)).map((u) => Buffer.from(u.split(",")[1], "base64"));
await close();
/** For whatever takes only an SVG: the 64 px picture in one. */
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><image width="64" height="64" href="data:image/png;base64,${p64.toString("base64")}"/></svg>`;

/** An .ico that holds PNGs. */
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let at = head.length;
  images.forEach(([size, data], i) => {
    const o = 6 + 16 * i;
    head.writeUInt8(size, o); head.writeUInt8(size, o + 1); head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6); head.writeUInt32LE(data.length, o + 8); head.writeUInt32LE(at, o + 12);
    at += data.length;
  });
  return Buffer.concat([head, ...images.map(([, data]) => data)]);
}
writeFileSync(new URL("assets/brand/icon-512.png", root), p512);
mkdirSync(new URL("extension/icons/", root), { recursive: true });
for (const [n, data] of [[16, p16], [32, p32], [48, p48], [128, p128]]) writeFileSync(new URL(`extension/icons/icon-${n}.png`, root), data);
writeFileSync(new URL("src/admin/icons.ts", root), `// Written by scripts/icons.mjs; do not edit.
/** The icon the pages' tabs show. */
export const FAVICON_SVG = ${JSON.stringify(svg)};
/** The same for whatever asks for /favicon.ico (16 and 32 px), base64. */
export const FAVICON_ICO = "${ico([[16, p16], [32, p32]]).toString("base64")}";
/** For a phone's home screen: 180 px, no transparent corners, base64. */
export const TOUCH_ICON_PNG = "${p180.toString("base64")}";
/** For an MCP client's list of servers: 48 px, base64. */
export const ICON_48_PNG = "${p48.toString("base64")}";
`);
