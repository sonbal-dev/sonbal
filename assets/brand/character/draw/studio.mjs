// A page of the installed Chrome with the drawing code in it. evaluate() runs there and may use what brush.js, turn.js, moves.js, logo.js and kit.js define.
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

export async function studio(viewport = { width: 1640, height: 900 }) {
  const browser = await chromium.launch({ channel: "chrome" }), page = await browser.newPage({ viewport });
  page.on("pageerror", (e) => { console.error(e.message); process.exitCode = 1; });
  await page.setContent("<body>");
  await page.addScriptTag({ content: ["brush.js", "turn.js", "moves.js", "logo.js", "kit.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n") });
  return { page, close: () => browser.close() };
}
