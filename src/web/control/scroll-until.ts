// `scroll until "<text>" [--selector <css>]`: a feed that loads as it is scrolled was read by guessing how far to scroll and
// looking again, call after call. The page scrolls itself here until it shows the text, or its end stays its end.
import { SonbalError } from "../../core/types.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";

export interface ScrollUntil { text: string; selector?: string }

/** One stretch of the search is this long, so the call's cancel and a page that went elsewhere are met in between. */
const STRETCH_MS = 2_500;
/** The end of the page is its end once nothing was added there for this long. */
const END_MS = 2_000;

/** `scroll until <text> [--selector <css>]`; undefined for the engine's own scroll; a string is what is wrong. */
export function scrollUntilOf(args: readonly string[]): ScrollUntil | string | undefined {
  if (args[0] !== "until") return undefined;
  const words: string[] = [];
  let selector: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--selector" || args[i] === "-s") {
      selector = args[++i];
      if (selector === undefined) return "scroll until: --selector needs a CSS selector";
    } else words.push(args[i]!);
  }
  const text = words.join(" ").replace(/\s+/g, " ").trim();
  return text === "" ? 'scroll until needs the text to look for: scroll until "Order 73"' : { text, ...(selector !== undefined ? { selector } : {}) };
}

/** Runs in the page (self-contained). `idle`: how long the end already stood when this stretch began. */
const SEARCH = `(async function (want, selector, ms, idle, endMs) {
  var norm = function (s) { return (s || "").replace(/\\s+/g, " "); };
  var box = selector ? document.querySelector(selector) : null;
  if (selector && !box) return { state: "no_box" };
  var page = document.scrollingElement || document.documentElement;
  var can = function (e) { return e.scrollHeight > e.clientHeight + 4; };
  if (!box) {
    box = page;
    if (!can(page)) {
      var best = 0;
      document.querySelectorAll("*").forEach(function (e) {
        if (!can(e) || e.clientHeight < 80) return;
        var o = getComputedStyle(e).overflowY;
        if ((o === "auto" || o === "scroll") && e.clientHeight * e.clientWidth > best) { best = e.clientHeight * e.clientWidth; box = e; }
      });
    }
  }
  var skip = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/;
  var find = function (el) {
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (skip.test(c.tagName) || !norm(c.textContent).includes(want)) continue;
      var r = find(c);
      if (r) return r;
    }
    var b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && el !== document.body && el !== document.documentElement ? el : null;
  };
  var sleep = function (n) { return new Promise(function (r) { setTimeout(r, n); }); };
  var start = performance.now(), still = start - idle, steps = 0;
  for (;;) {
    var root = box === page ? document.body : box;
    var hit = norm(root.textContent).includes(want) ? find(root) : null;
    if (hit) { hit.scrollIntoView({ block: "center", behavior: "instant" }); return { state: "found", steps: steps }; }
    var top = box.scrollTop, height = box.scrollHeight;
    box.scrollTo({ top: top + Math.max(40, box.clientHeight * 0.85), behavior: "instant" });
    await sleep(80);
    if (box.scrollTop !== top || box.scrollHeight !== height) { still = performance.now(); steps++; }
    else if (performance.now() - still >= endMs) return { state: "end", steps: steps };
    if (performance.now() - start >= ms) return { state: "more", steps: steps, idle: performance.now() - still };
  }
})`;

export async function scrollUntil(ts: ToolSession, tab: number, o: ScrollUntil, x: { signal: AbortSignal; deadline: number }): Promise<Record<string, unknown>> {
  const s = ts.session;
  let steps = 0, idle = 0;
  for (;;) {
    const left = x.deadline - s.clock.now();
    if (left < 200) throw new SonbalError("upstream_error", `the text ${JSON.stringify(o.text)} did not come within the command's time (${steps} scrolls down)`, { next_steps: ["The page stays where it is: the same command goes on from there. A larger timeout_ms gives it more time."] });
    const ms = Math.min(STRETCH_MS, left - 150);
    const r = await untilAborted(s.command(tab, "Runtime.evaluate", {
      expression: `${SEARCH}(${JSON.stringify(o.text)}, ${JSON.stringify(o.selector ?? null)}, ${ms}, ${idle}, ${END_MS})`, returnByValue: true, awaitPromise: true,
    }, { timeoutMs: ms + 5_000 }), x.signal) as { result?: { value?: { state?: string; steps?: number; idle?: number } } };
    const v = r?.result?.value ?? {};
    steps += v.steps ?? 0;
    if (v.state === "found") return { found: o.text, scrolls: steps };
    if (v.state === "no_box") throw new SonbalError("bad_request", `scroll until: nothing on the page matches ${o.selector ?? ""}`);
    if (v.state === "end") throw new SonbalError("upstream_error", `the page was scrolled to its end (${steps} scrolls) and does not show ${JSON.stringify(o.text)}`);
    idle = v.idle ?? 0;
  }
}
