// An isolated world of Sonbal's own in each frame of a tab (its child sessions' frames too): scripts there share the page's
// elements, and the page's own scripts neither see nor change them.
import type { ControlSession } from "./session.js";

interface FrameNode { frame?: { id?: unknown; loaderId?: unknown }; childFrames?: FrameNode[] }
export interface World { child?: string; root: boolean; contextId: number }
/** The worlds made before, by frame and document: one that is there still is not made again. */
export type WorldCache = Map<string, World>;
type Session = Pick<ControlSession, "command" | "frames">;

const framesOf = (n: FrameNode | undefined): Array<{ id: string; doc: string }> =>
  (typeof n?.frame?.id === "string" ? [{ id: n.frame.id, doc: String(n.frame.loaderId ?? "") }, ...(n.childFrames ?? []).flatMap(framesOf)] : []);

export async function evaluateIn(s: Session, tab: number, w: World, expression: string, timeoutMs: number): Promise<unknown> {
  const r = await s.command(tab, "Runtime.evaluate", { expression, contextId: w.contextId, returnByValue: true }, { ...(w.child !== undefined ? { child: w.child } : {}), timeoutMs }) as
    { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } } | undefined;
  if (r?.exceptionDetails !== undefined) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "the page's script failed");
  return r?.result?.value;
}

/** The world `name` of every frame, with `install` run in each new one; fails only where the tab's main frame does. */
export async function worldsOf(s: Session, tab: number, name: string, install: string, timeoutMs: number, cache?: WorldCache): Promise<World[]> {
  const alive = new Set<string>();
  const made = await Promise.all(s.frames(tab).map(async ({ child }): Promise<World[]> => {
    const send = (method: string, params: Record<string, unknown>): Promise<unknown> => s.command(tab, method, params, { ...(child !== undefined ? { child } : {}), timeoutMs });
    try {
      const frames = framesOf((await send("Page.getFrameTree", {}) as { frameTree?: FrameNode } | undefined)?.frameTree);
      const got = await Promise.all(frames.map(async ({ id, doc }, i): Promise<World | undefined> => {
        const key = `${child ?? ""}|${id}|${doc}`;
        alive.add(key);
        const known = cache?.get(key);
        if (known !== undefined) return known;
        try {
          const w = await send("Page.createIsolatedWorld", { frameId: id, worldName: name, grantUniveralAccess: false }) as { executionContextId?: unknown } | undefined;
          if (typeof w?.executionContextId !== "number") return undefined;
          const world: World = { ...(child !== undefined ? { child } : {}), root: child === undefined && i === 0, contextId: w.executionContextId };
          await evaluateIn(s, tab, world, install, timeoutMs);
          cache?.set(key, world);
          return world;
        } catch (e) { if (child === undefined && i === 0) throw e; return undefined; }
      }));
      return got.filter((w): w is World => w !== undefined);
    } catch (e) { if (child === undefined) throw e; return []; }
  }));
  if (cache !== undefined) for (const k of [...cache.keys()]) if (!alive.has(k)) cache.delete(k);
  return made.flat();
}
