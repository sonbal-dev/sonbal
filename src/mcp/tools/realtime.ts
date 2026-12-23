// realtime_subscribe, realtime_read, realtime_list, realtime_stop (design 8 section 6.3): stream quotes, trades and
// the account's own fills over the providers' WebSockets. The daemon keeps the connection; reads take what came since
// the last read. On an attached PC these calls run on the hub like any other, where the keys are.
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import type { Envelope } from "../../core/types.js";
import { IDLE_DEFAULT_S, IDLE_MAX_S, realtimeHub, WAIT_MAX_S } from "../../realtime/hub.js";
import type { ToolSpec } from "../toolset.js";
import { fail } from "./common.js";

const asFail = (e: unknown): Envelope => {
  if (e instanceof SonbalError) return fail(e.message, e.cause, e.extra as Record<string, unknown>);
  throw e;
};

/** Events are the provider's rows: with where they came from, so that they are shown as a provider's answer is (a table). */
const said = (core: Core, data: Record<string, unknown>): Envelope => ({
  ok: true, source: core.registry.get(String(data.connector))?.def.title ?? String(data.connector),
  endpoint: `WebSocket ${String(data.connector)} ${String(data.channel)}`, data,
});

const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : []);

export function realtimeTools(core: Core): ToolSpec[] {
  const hub = () => realtimeHub(core);
  return [
    {
      name: "realtime_subscribe",
      description: "Start streaming a realtime channel of a connector (describe(connector) lists its realtime channels): live trades, quotes, "
        + "order books, or with account=<profile> the account's own orders and fills. The daemon keeps the WebSocket and buffers what comes; "
        + "read it with realtime_read. Read-only: it never places orders.",
      input: {
        connector: { type: "string", required: true },
        channel: { type: "string", required: true, description: "A realtime channel of the connector." },
        keys: { type: ["array", "string"], items: { type: "string" }, description: "Symbols or markets, e.g. [\"KRW-BTC\"] or [\"005930\"]; an account channel takes none." },
        account: { type: "string", description: "The profile whose keys are used; required for account channels." },
        idle_s: { type: "number", description: `End the subscription after this many seconds without a read (default ${IDLE_DEFAULT_S}, at most ${IDLE_MAX_S}).` },
        collect_s: { type: "number", description: `Gather for this many seconds (at most ${WAIT_MAX_S}), answer the events and end the subscription. fields, where and fmt shape them; what an answer cuts stays readable for an hour with realtime_read (cursor: 0).` },
      },
      readOnly: true,
      view: true,
      viewOmit: ["offset"],   // another part would be another collection: realtime_read pages what was kept
      auditArgs: ["connector", "channel", "keys", "account", "idle_s", "collect_s"],
      async handler(a, t) {
        try {
          const sub = await hub().subscribe({
            connector: String(a.connector ?? ""), channel: String(a.channel ?? ""), keys: keysOf(a.keys),
            ...(a.account !== undefined ? { account: String(a.account) } : {}),
            ...(a.idle_s !== undefined ? { idleS: Number(a.idle_s) } : {}), session: t.session.info,
          });
          if (a.collect_s !== undefined) {
            const data = await hub().collect(sub, Number(a.collect_s));
            return { ...said(core, data), ...((data.events as unknown[]).length > 0 ? { next_steps: [`realtime_read {"subscription": "${sub.id}", "cursor": 0} reads these events again (kept for an hour), with fields, where or save.`] } : {}) };
          }
          return {
            ok: true,
            data: { subscription: sub.id, connector: sub.connector, profile: sub.profile, channel: sub.channel, keys: sub.keys, cursor: 0, idle_s: sub.idleS },
            next_steps: [`realtime_read {"subscription": "${sub.id}", "wait_s": 5} returns what has come; realtime_stop it when done.`],
          };
        } catch (e) { return asFail(e); }
      },
    },
    {
      name: "realtime_read",
      description: "Events of a realtime subscription after the cursor, oldest first; wait_s waits for the first new event. kind gap marks a time the connection was down (nothing from then is missing silently); dropped "
        + "counts events pushed out of the buffer before they were read. Read-only.",
      input: {
        subscription: { type: "string", required: true },
        cursor: { type: "number", description: "Read events after this sequence number (default: after the last read)." },
        wait_s: { type: "number", description: `Wait up to this many seconds for a new event (default 0, at most ${WAIT_MAX_S}).` },
        max: { type: "number", description: "At most this many events (default 500)." },
      },
      readOnly: true,
      view: true,
      auditArgs: ["subscription", "cursor", "wait_s", "max"],
      async handler(a) {
        try {
          return said(core, await hub().read(String(a.subscription ?? ""), {
              ...(a.cursor !== undefined ? { cursor: Number(a.cursor) } : {}),
              ...(a.wait_s !== undefined ? { waitS: Number(a.wait_s) } : {}),
              ...(a.max !== undefined ? { max: Number(a.max) } : {}),
            }));
        } catch (e) { return asFail(e); }
      },
    },
    {
      name: "realtime_list",
      description: "The realtime subscriptions and their connections (open, connecting, down), with how many events wait unread.",
      input: {},
      readOnly: true,
      async handler() { return { ok: true, data: hub().list() }; },
    },
    {
      name: "realtime_stop",
      description: "End a realtime subscription (or \"all\"); its connection closes when nothing else uses it.",
      input: { subscription: { type: "string", required: true, description: "A subscription id, or \"all\"." } },
      readOnly: true,
      auditArgs: ["subscription"],
      async handler(a) {
        try { return { ok: true, data: { stopped: hub().stop(String(a.subscription ?? "")) } }; } catch (e) { return asFail(e); }
      },
    },
  ];
}
