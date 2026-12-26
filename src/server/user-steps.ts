// The sign-ins that wait for the user, on the hub: each has an address of its own (/step/<id>) for ten minutes. The page
// opens for the signed-in owner only (admin/screens/step.ts); the id alone opens nothing.
import { randomBytes } from "node:crypto";
import type { Clock } from "../core/types.js";
import type { SessionKey } from "../web/control/session.js";
import { STEP_PATH } from "../node-link.js";

export const STEP_MS = 10 * 60_000;
export interface UserStep { id: string; nodeId: string; pc: string; key: SessionKey; tab: number; site: string; asks: string; until: number }

export class UserSteps {
  private readonly byId = new Map<string, UserStep>();
  /** `base`: the hub's address, which the links start with. */
  constructor(private readonly clock: Pick<Clock, "now">, readonly base = "") {}
  /** The step of a tab; one that waits already keeps its address and gets its ten minutes anew. */
  open(s: Omit<UserStep, "id" | "until">): UserStep {
    this.sweep();
    const old = [...this.byId.values()].find((x) => x.nodeId === s.nodeId && x.tab === s.tab && x.key.client === s.key.client && x.key.name === s.key.name);
    const step = { ...s, id: old?.id ?? randomBytes(16).toString("base64url"), until: this.clock.now() + STEP_MS };
    this.byId.set(step.id, step);
    return step;
  }
  get(id: string): UserStep | undefined { this.sweep(); return this.byId.get(id); }
  /** The user is at it: ten more minutes. */
  touch(id: string): void { const s = this.byId.get(id); if (s !== undefined) s.until = this.clock.now() + STEP_MS; }
  close(id: string): void { this.byId.delete(id); }
  private sweep(): void { for (const [id, s] of this.byId) if (s.until <= this.clock.now()) this.byId.delete(id); }
}

export const stepUrl = (steps: UserSteps, s: UserStep): string => `${steps.base.replace(/\/+$/, "")}${STEP_PATH}${s.id}`;
