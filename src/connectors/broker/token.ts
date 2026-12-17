// Access tokens of broker APIs that issue one from an app key and secret (DB Securities, Kiwoom, NH PLUG): kept in the
// vault kv with their expiry, reused until REUSE_MARGIN_S before it, one issuance in flight per key (concurrent first
// calls share it), and dropped only when the token a request carried is the one stored. KIS keeps its own copy of this
// logic (connectors/kis), which predates this module.
import type { ConnectorContext } from "../api.js";
import { SonbalError } from "../../core/types.js";

export const REUSE_MARGIN_S = 600;

export interface IssuedToken { token: string; lifetimeS: number }

const inflight = new Map<string, Promise<string>>();

/** Test only: forget the issuances in flight. */
export function resetBrokerTokens(): void { inflight.clear(); }

/**
 * The stored token for `key`, or a new one from `issue` (stored with secret: true and its expiry less the margin).
 * A caller that joins an issuance which failed because its starter gave up (cause unreachable) issues its own.
 */
export function brokerToken(ctx: ConnectorContext, key: string, issue: () => Promise<IssuedToken>): Promise<string> {
  const stored = ctx.kv.get(key);
  if (stored) return Promise.resolve(stored);
  const running = inflight.get(key);
  if (running) {
    return running.catch((e: unknown) => {
      if (!(e instanceof SonbalError && e.cause === "unreachable")) throw e;
      return ctx.kv.get(key) ?? start(ctx, key, issue);
    });
  }
  return start(ctx, key, issue);
}

function start(ctx: ConnectorContext, key: string, issue: () => Promise<IssuedToken>): Promise<string> {
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    const t = await issue();
    await ctx.kv.set(key, t.token, { secret: true, expiresAt: ctx.now() + Math.max(0, t.lifetimeS - REUSE_MARGIN_S) * 1000 });
    return t.token;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Drops the stored token only if it is the one a rejected request carried (a parallel call may have renewed it). */
export async function dropToken(ctx: ConnectorContext, key: string, carried: string | undefined): Promise<boolean> {
  const stored = ctx.kv.get(key);
  if (stored === undefined || carried === undefined || stored !== carried) return false;
  await ctx.kv.delete(key);
  return true;
}
