// An example renderer plugin: one patchright browser for the plugin's process, a fresh context per page. It uses the
// installed Chrome when there is one (channel "chrome", what patchright recommends), else patchright's own Chromium
// (`npx patchright install chromium` in this folder). Headless by default; set PATCHRIGHT_HEADED=1 in Sonbal's
// environment to see the window. This is an example to copy: Sonbal's built-in renderers do not use it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

let browser;

async function launch(stateDir) {
  if (browser?.isConnected()) return browser;
  const { chromium } = await import("patchright");
  const headless = process.env.PATCHRIGHT_HEADED !== "1";
  mkdirSync(join(stateDir, "tmp"), { recursive: true });
  try {
    browser = await chromium.launch({ channel: "chrome", headless });
  } catch {
    browser = await chromium.launch({ headless });   // patchright's own Chromium
  }
  return browser;
}

const WAIT = { load: "load", domcontentloaded: "domcontentloaded", networkidle: "networkidle" };

export async function render(req, ctx) {
  const b = await launch(ctx.stateDir);
  const context = await b.newContext({ viewport: null });
  const close = () => context.close().catch(() => {});
  ctx.signal?.addEventListener("abort", close, { once: true });
  try {
    const page = await context.newPage();
    const res = await page.goto(req.url, { waitUntil: WAIT[req.wait?.until ?? "load"] ?? "load", timeout: Math.min(req.timeout_ms ?? 30_000, 60_000) });
    if (req.wait?.extra_ms) await page.waitForTimeout(Math.min(req.wait.extra_ms, 10_000));
    const html = await page.content();
    return { final_url: page.url(), status: res?.status() ?? 0, title: await page.title(), challenge: "none", kind: "html", html };
  } finally {
    await close();
  }
}
