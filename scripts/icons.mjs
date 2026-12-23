// Writes every icon from assets/brand/mark.mjs, with the installed Chrome: node scripts/icons.mjs
//   assets/brand/icon.svg, icon-512.png     the app icon (icon-512.png also goes into the desktop bundle)
//   extension/icons/icon-*.png              the browser extension
//   src/admin/icons.ts                      what the pages serve (/favicon.svg, /favicon.ico, /apple-touch-icon.png)
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { icon, mark, ORANGE } from "../assets/brand/mark.mjs";

const root = new URL("../", import.meta.url);
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage();
async function png(size, svg) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}
const tiny = icon({ tiny: true, scale: 0.84, radius: 13 }), full = icon();
const [p16, p32, p48, p128, p180, p512] = await Promise.all([[16, tiny], [32, tiny], [48, full], [128, full], [180, icon({ radius: 0 })], [512, full]].reduce((all, [n, s]) => {
  const last = all.at(-1) ?? Promise.resolve();
  return [...all, last.then(() => png(n, s))];
}, []));
await browser.close();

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
writeFileSync(new URL("assets/brand/icon.svg", root), `${full}\n`);
writeFileSync(new URL("assets/brand/icon-512.png", root), p512);
mkdirSync(new URL("extension/icons/", root), { recursive: true });
for (const [n, data] of [[16, p16], [32, p32], [48, p48], [128, p128]]) writeFileSync(new URL(`extension/icons/icon-${n}.png`, root), data);
writeFileSync(new URL("src/admin/icons.ts", root), `// Written by scripts/icons.mjs from assets/brand/mark.mjs; do not edit.
/** The icon the pages' tabs show. */
export const FAVICON_SVG = ${JSON.stringify(tiny)};
/** The same for whatever asks for /favicon.ico (16 and 32 px), base64. */
export const FAVICON_ICO = "${ico([[16, p16], [32, p32]]).toString("base64")}";
/** For a phone's home screen: 180 px, no transparent corners, base64. */
export const TOUCH_ICON_PNG = "${p180.toString("base64")}";
/** For an MCP client's list of servers: 48 px, base64. */
export const ICON_48_PNG = "${p48.toString("base64")}";
/** The figure alone, for a page's own header; its load takes the text's colour. */
export const MARK_SVG = ${JSON.stringify(`<svg viewBox="0 0 64 64" aria-hidden="true">${mark(ORANGE, "currentColor")}</svg>`)};
`);
