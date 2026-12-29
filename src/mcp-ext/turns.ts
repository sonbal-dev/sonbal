// One session at a time on a server that has one screen (a phone), design 2026-12-24-phone-turns. A call that changes
// the screen takes the turn; another session's waits for it, in the order they came. A press made for a screen that
// another session changed since is not done: the session reads the screen again first.
import { type Clock, SonbalError } from "../core/types.js";
import { toolMatches } from "./module.js";

/** `turns` of a kind: mcp definition: its tools by what they do with the screen (* matches any characters). */
export interface TurnsDecl {
  /** The turn ends this long after the session's last call (default 20), or at once when the session ends. */
  idle_s?: number;
  /** Shows the screen: always done. */
  look: string[];
  /** Changes the screen whatever is on it (opens an app). */
  start: string[];
  /** Acts on what the session saw on the screen (a tap, typing). */
  press: string[];
}
export interface TurnTaker {
  key: string; client: string;
  /**
   * An app that connects over HTTP, and when this session of it began: such an app may open a new session in the middle
   * of its work (some do for every few calls), and that session goes on where the one before it stopped.
   */
  app?: string; since?: number;
}
export interface Turn {
  /** For the answer: another session is using the screen. */
  note?: string;
  /** ok: false when the tool failed; reached: false when the server never got the call. */
  leave(o?: { ok?: boolean; reached?: boolean }): void;
}

/**
 * Of the pauses in real work on a phone, one in thirteen was longer than this; one in thirty, longer than a minute (93
 * pauses, 2026-12). A turn lost in a pause costs a new look at the screen, never a wrong press.
 */
export const TURN_IDLE_S = 20;
/** How long a call waits for its turn: under the 50 s that the shortest-lived apps give an answer. */
const WAIT_MS = 40_000;
const POLL_MS = 1000;
const MAX_SEEN = 200;

interface Screen {
  holder?: TurnTaker; running: number; last: number;
  /** The holder's session is over: its turn ends with the call that still runs. */
  over?: boolean;
  /** Counts the calls that changed the screen; `actor` made the latest. `seen`: the count each session has seen. */
  acts: number; actor?: string; seen: Map<string, number>;
  /** The latest session of each app: its calls that still run, when its last one ended, and the count it has seen. */
  apps: Map<string, { key: string; running: number; last: number; saw: number }>;
  line: object[];
}

export class Turns {
  private readonly screens = new Map<string, Screen>();
  constructor(private readonly clock: Clock) {}

  async enter(id: string, decl: TurnsDecl, tool: string, who: TurnTaker, o: { signal?: AbortSignal; onWait?: (message: string) => void } = {}): Promise<Turn> {
    if (who.app === undefined) return this.take(id, decl, tool, who, o);
    const s = this.screen(id), mine = this.goOn(s, who, who.app);
    const done = (): void => { mine.running--; mine.last = this.clock.now(); mine.saw = Math.max(mine.saw, s.seen.get(who.key) ?? 0); };
    mine.running++;
    try {
      const turn = await this.take(id, decl, tool, who, o);
      return { ...turn, leave: (how) => { turn.leave(how); done(); } };
    } catch (e) { done(); throw e; }
  }

  /**
   * The record of `who`'s app. A session that began after the app's session before it had made its last call, and that
   * was not here yet, takes over that one's turn and what it has seen. Two chats of one app at the same time stay two.
   */
  private goOn(s: Screen, who: TurnTaker, app: string): { key: string; running: number; last: number; saw: number } {
    const old = s.apps.get(app);
    if (old?.key === who.key) return old;
    const mine = { key: who.key, running: 0, last: 0, saw: s.seen.get(who.key) ?? 0 };
    if (old !== undefined && old.running === 0 && who.since !== undefined && who.since >= old.last && !s.seen.has(who.key)) {
      this.saw(s, who, mine.saw = old.saw);
      if (s.holder?.key === old.key) { s.holder = who; s.over = false; }
      if (s.actor === old.key) s.actor = who.key;
    }
    s.apps.delete(app);
    s.apps.set(app, mine);
    if (s.apps.size > MAX_SEEN) s.apps.delete(s.apps.keys().next().value!);
    return mine;
  }

  private async take(id: string, decl: TurnsDecl, tool: string, who: TurnTaker, o: { signal?: AbortSignal; onWait?: (message: string) => void }): Promise<Turn> {
    const s = this.screen(id), idleMs = (decl.idle_s ?? TURN_IDLE_S) * 1000;
    const press = toolMatches(decl.press, tool);
    if (!press && !toolMatches(decl.start, tool)) {
      const other = this.other(s, who, idleMs);
      const own = s.holder?.key === who.key;
      if (own) s.running++;
      const at = s.acts, look = toolMatches(decl.look, tool);
      return {
        ...(look && other ? { note: `another session (${other.client}) is using this screen now: what you see is its work, and a press of yours waits until it is done` } : {}),
        leave: ({ ok = true } = {}) => {
          if (look && ok) this.saw(s, who, at);
          if (own) { s.running--; s.last = this.clock.now(); }
        },
      };
    }
    await this.wait(s, who, idleMs, tool, o);
    if (press && s.actor !== undefined && s.actor !== who.key && s.acts > (s.seen.get(who.key) ?? 0)) {
      // The server's prefix (android_, or android_<slug>_) is what stands before the part the pattern names.
      const part = decl.press.find((p) => p.startsWith("*") && tool.endsWith(p.slice(1)))?.slice(1) ?? "";
      const look = decl.look[0]?.replace("*", part !== "" ? tool.slice(0, -part.length) : "") ?? "the tool that shows the screen";
      throw new SonbalError("not_executed", `another session changed the screen since you last read it; ${tool} was not done`, {
        next_steps: [`read the screen again (${look}), open your app again if another one is showing, then press what you see there`],
      });
    }
    const before = { holder: s.holder, last: s.last, actor: s.actor };
    s.holder = who;
    s.over = false;
    s.actor = who.key;
    s.running++;
    this.saw(s, who, ++s.acts);
    return {
      leave: ({ reached = true } = {}) => {
        s.running--;
        s.last = this.clock.now();
        if (!reached && s.running === 0 && before.holder?.key !== who.key && s.holder?.key === who.key) Object.assign(s, before);
      },
    };
  }

  /** A session ended: its turn on every screen is over (a call of it that still runs is waited for). */
  end(key: string): void {
    for (const s of this.screens.values()) {
      if (s.holder?.key === key) s.over = true;
      s.seen.delete(key);
    }
  }

  private screen(id: string): Screen {
    let s = this.screens.get(id);
    if (!s) this.screens.set(id, s = { running: 0, last: 0, acts: 0, seen: new Map(), apps: new Map(), line: [] });
    return s;
  }

  private saw(s: Screen, who: TurnTaker, acts: number): void {
    const n = Math.max(acts, s.seen.get(who.key) ?? 0);
    s.seen.delete(who.key);
    s.seen.set(who.key, n);
    if (s.seen.size > MAX_SEEN) s.seen.delete(s.seen.keys().next().value!);
  }

  /** The other session whose turn it is, if any. */
  private other(s: Screen, who: TurnTaker, idleMs: number): TurnTaker | undefined {
    if (s.holder === undefined || s.holder.key === who.key) return undefined;
    return s.running > 0 || (s.over !== true && this.clock.now() - s.last < idleMs) ? s.holder : undefined;
  }

  private async wait(s: Screen, who: TurnTaker, idleMs: number, tool: string, o: { signal?: AbortSignal; onWait?: (message: string) => void }): Promise<void> {
    // The session whose turn it is never lines up behind those waiting for it to end.
    if (s.holder?.key === who.key && (s.running > 0 || this.clock.now() - s.last < idleMs)) return;
    const place = {}, until = this.clock.now() + WAIT_MS;
    s.line.push(place);
    try {
      for (let told = false; ;) {
        const other = this.other(s, who, idleMs);
        if (other === undefined && s.line[0] === place) return;
        const now = this.clock.now(), name = other?.client ?? "another session";
        if (o.signal?.aborted || now >= until) {
          const left = s.running > 0 ? 15 : Math.max(1, Math.ceil((s.last + idleMs - now) / 1000));
          throw new SonbalError("not_executed", `another session (${name}) is using this screen; ${tool} was not done`, {
            retry_in_s: left,
            next_steps: [`send the same call again in ${left} s: it waits for its turn by itself`, `if this goes on, tell the user that ${name} is using it, and ask whether to wait`],
          });
        }
        if (!told) { told = true; o.onWait?.(`waiting: another session (${name}) is using this screen`); }
        await this.clock.sleep(Math.min(POLL_MS, until - now));
      }
    } finally {
      s.line.splice(s.line.indexOf(place), 1);
    }
  }
}
