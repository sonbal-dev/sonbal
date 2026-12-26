// Per-call phase timings (design 2026-12-20 call-phases): each tool call gets one recorder; code on its way adds the
// milliseconds a phase took, and the call's audit record carries them as result.phases.
import { AsyncLocalStorage } from "node:async_hooks";

export const PHASES = ["wait_limit", "provider", "site_wait", "fetch", "render", "convert", "browser_start", "session_wait", "engine", "code", "filter", "relay"] as const;
export type Phase = (typeof PHASES)[number];
export type Phases = Partial<Record<Phase, number>>;

export class PhaseRecorder {
  private readonly ms: Phases = {};
  private readonly inRender: Record<string, number> = {};
  private readonly gaveUp: string[] = [];
  add(phase: Phase, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.ms[phase] = Math.round((this.ms[phase] ?? 0) + ms);
  }
  get(phase: Phase): number | undefined { return this.ms[phase]; }
  /** One part of the `render` phase (load, wait_text, scroll...): kept beside the phases, whose sum it does not change. */
  addStage(stage: string, ms: number): void { if (Number.isFinite(ms) && ms >= 0) this.inRender[stage] = Math.round((this.inRender[stage] ?? 0) + ms); }
  /** A browser that did not give the page, with why ("local: the page asks to sign in"): another may have, after it. */
  addTried(why: string): void { if (this.gaveUp.length < 6) this.gaveUp.push(why.slice(0, 200)); }
  tried(): string[] | undefined { return this.gaveUp.length > 0 ? [...this.gaveUp] : undefined; }
  stages(): Record<string, number> | undefined { return Object.keys(this.inRender).length > 0 ? { ...this.inRender } : undefined; }
  /** The phases taken so far, or undefined when none was. */
  snapshot(): Phases | undefined {
    return Object.keys(this.ms).length > 0 ? { ...this.ms } : undefined;
  }
}

/** A tool call's envelope carries its phases under this (not enumerable): a PC sends them to its hub with the answer. */
export const PHASES_OF: unique symbol = Symbol("phases");

/** Phases as they came over the wire, checked: known names, finite non-negative numbers; anything else is dropped. */
export function phasesFrom(v: unknown): Phases | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const out: Phases = {};
  for (const p of PHASES) {
    const ms = (v as Record<string, unknown>)[p];
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) out[p] = Math.round(ms);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const store = new AsyncLocalStorage<PhaseRecorder>();

/** Runs `fn` with a recorder of its own (a nested call, such as a batch item, gets its own and does not add to the outer one). */
export function withPhases<T>(rec: PhaseRecorder, fn: () => Promise<T>): Promise<T> {
  return store.run(rec, fn);
}

/**
 * The current call's recorder (a throwaway one outside a call). Take it at the start of work that may continue in another
 * call's async context (a queue that runs the next waiting call from the previous one's), and add to it directly.
 */
export function phases(): PhaseRecorder {
  return store.getStore() ?? new PhaseRecorder();
}

/** Times `fn` as `phase` of the current call; time it spent in the `inner` phases (added while it ran) is not counted twice. */
export async function timed<T>(phase: Phase, fn: () => Promise<T>, inner: readonly Phase[] = [], rec: PhaseRecorder = phases()): Promise<T> {
  const began = performance.now();
  const innerOf = (): number => inner.reduce((n, p) => n + (rec.get(p) ?? 0), 0);
  const innerBefore = innerOf();
  try { return await fn(); } finally { rec.add(phase, performance.now() - began - (innerOf() - innerBefore)); }
}
