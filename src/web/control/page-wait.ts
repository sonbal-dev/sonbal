// Page waits Sonbal polls itself (FC-08): text in the page, a truthy expression, an address, a CSS selector in a state.
// agent-browser holds its daemon for the whole of a wait and keeps the page's events in a 4,096-event buffer meanwhile;
// a page that loads at hundreds of network events a second (a chat app opening a conversation) overflows it within a long
// wait, and the engine loses the wait's answer. Polled here, every engine command stays short.
import { SonbalError } from "../../core/types.js";
import type { PageWait } from "./engines/ab-command.js";

/** agent-browser's own default for a wait without --timeout. */
export const PAGE_WAIT_DEFAULT_MS = 25_000;
export const PAGE_WAIT_POLL_MS = 100;
/** The most one probe may take: a page busy for longer is probed again. */
export const PAGE_WAIT_PROBE_MS = 5_000;

/** A probe's outcome: the value it returned, or the page's exception text. */
export type Probe = { value: unknown } | { exception: string };

export interface PageWaitDeps {
  /** Evaluates an expression in the tab (awaiting a promise), by value. A throw is a probe that could not run (a navigation): it is tried again. */
  evaluate(expression: string, timeoutMs: number): Promise<Probe>;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  /** When the command's time ends (epoch ms). */
  deadline: number;
}

/** Thrown when a selector is not one the page's querySelector takes: the engine's own wait runs instead. */
export class NotCssSelector extends Error {}

const SELECTOR_STATE = (sel: string): string =>
  `(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return "detached";` +
  `const r=e.getBoundingClientRect();const st=getComputedStyle(e);` +
  `return r.width>0&&r.height>0&&st.visibility!=="hidden"&&st.display!=="none"?"visible":"hidden"})()`;

/** The expression a wait probes the page with. */
export function probeExpression(w: PageWait): string {
  switch (w.mode) {
    case "text": return `(document.body?document.body.innerText:"").includes(${JSON.stringify(w.value)})`;
    case "fn": return `Promise.resolve((${w.value})).then((v)=>!!v)`;
    case "url": return "location.href";
    case "selector": return SELECTOR_STATE(w.value);
  }
}

/** A URL pattern as agent-browser takes it: a glob (`**` any characters, `*` any but `/`) over the whole address. */
export function urlMatches(pattern: string, url: string): boolean {
  if (pattern === url) return true;
  const re = pattern.split("**").map((part) => part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${re}$`).test(url);
}

function met(w: PageWait, value: unknown): boolean {
  switch (w.mode) {
    case "text":
    case "fn": return value === true;
    case "url": return typeof value === "string" && urlMatches(w.value, value);
    case "selector":
      if (w.state === "attached") return value === "visible" || value === "hidden";
      if (w.state === "detached") return value === "detached";
      if (w.state === "visible") return value === "visible";
      return value !== "visible";
  }
}

function output(w: PageWait, value: unknown): Record<string, unknown> {
  switch (w.mode) {
    case "text": return { text: w.value, waited: "text" };
    case "fn": return { waited: "fn" };
    case "url": return { url: value, waited: "url" };
    case "selector": return { selector: w.value, state: w.state, waited: "selector" };
  }
}

/** Polls the page until the wait is met; a timeout throws as agent-browser's own wait does. */
export async function waitInPage(w: PageWait, d: PageWaitDeps): Promise<Record<string, unknown>> {
  const start = d.now();
  const limit = w.timeoutMs ?? PAGE_WAIT_DEFAULT_MS;
  const end = Math.min(start + limit, d.deadline);
  const expression = probeExpression(w);
  for (;;) {
    if (d.signal?.aborted) throw d.signal.reason ?? new SonbalError("upstream_error", "the wait was cancelled");
    const left = end - d.now();
    let probe: Probe | undefined;
    try { probe = await d.evaluate(expression, Math.max(1, Math.min(PAGE_WAIT_PROBE_MS, left))); } catch { probe = undefined; }
    if (probe !== undefined) {
      if ("exception" in probe) {
        if (w.mode === "selector" && /SyntaxError|is not a valid selector/i.test(probe.exception)) throw new NotCssSelector(probe.exception);
        if (w.mode === "fn") throw new SonbalError("upstream_error", `the wait's expression threw: ${probe.exception}`, { next_steps: ["Check the expression of wait --fn, then call again."] });
      } else if (met(w, probe.value)) {
        return output(w, probe.value);
      }
    }
    const now = d.now();
    if (now >= end) {
      const waited = now - start;
      if (end < start + limit) {
        throw new SonbalError("upstream_error", `Wait timed out after ${waited}ms: the command's time ran out before the wait's ${limit} ms`, {
          next_steps: ["Give the call a larger timeout_ms, or the wait a smaller --timeout."],
        });
      }
      throw new SonbalError("upstream_error", `Wait timed out after ${limit}ms`);
    }
    await d.sleep(Math.min(PAGE_WAIT_POLL_MS, end - now), d.signal);
  }
}
