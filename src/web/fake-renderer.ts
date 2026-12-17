// A test-only renderer, chosen by RENDERER_ENV=fake (the attach end-to-end test sets it on a PC): every address is
// "rendered" as one fixed page without a browser, and the dedicated window's opens are recorded instead of shown, so a
// test can follow a read or a browser_open to the machine that served it. Any other value is ignored with a warning,
// like MODULE_REGISTRY_ENV; nothing but a test sets it.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRAND } from "../brand.js";
import type { Paths } from "../core/paths.js";
import type { Renderer, RenderRequest, RenderResult } from "./render-types.js";

/** The environment variable that selects the fake renderer (tests only). */
export const RENDERER_ENV = `${BRAND.envPrefix}_RENDERER`;
export const FAKE_RENDERER_ID = "fake";
/** A sentence of the fixed page, for tests to look for. */
export const FAKE_PAGE_TEXT = "This page was rendered by the test renderer.";

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Answers every address with the same page (its address in it), status 200, no bot check. */
export class FakeRenderer implements Renderer {
  readonly id = FAKE_RENDERER_ID;
  readonly label = "the test renderer";

  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    signal?.throwIfAborted();
    // Long enough (over 600 characters of text) to read as a page that needs no further browser.
    const filler = "The text below stands in for what a browser would show after the page's scripts ran. ".repeat(8);
    const html = `<!DOCTYPE html><html><head><title>Test renderer page</title></head><body><main><h1>Test renderer page</h1>`
      + `<p>${FAKE_PAGE_TEXT}</p><p>Address: ${escapeHtml(req.url)}</p><p>${filler}</p></main></body></html>`;
    return { final_url: req.url, status: 200, title: "Test renderer page", challenge: "none", kind: "html", html };
  }
}

/**
 * Whether RENDERER_ENV selects the fake renderer. Only the exact value "fake" does, and `warn` is told so either way:
 * a daemon reading with it gives no real page.
 */
export function fakeRendererSelected(env: NodeJS.ProcessEnv, warn: (msg: string) => void): boolean {
  const v = env[RENDERER_ENV];
  if (v === undefined || v === "") return false;
  if (v !== "fake") {
    warn(`${RENDERER_ENV} is ignored: it is for tests only and takes only the value "fake"`);
    return false;
  }
  warn(`${RENDERER_ENV}=fake: pages are rendered by a test renderer that answers one fixed page (tests only)`);
  return true;
}

/** Where the fake dedicated window records each address it was asked to show, one JSON line `{ts, url}`. */
export const fakeWindowFile = (p: Paths): string => join(p.state, "window-opened-fake.jsonl");

/** A dedicated window that records the addresses it is asked to show (with the fake renderer). */
export function fakeWindow(p: Paths): { open(url: string): Promise<{ url: string; downloads: string }> } {
  const file = fakeWindowFile(p);
  return {
    async open(url) {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), url })}\n`, "utf8");
      return { url, downloads: "" };
    },
  };
}
