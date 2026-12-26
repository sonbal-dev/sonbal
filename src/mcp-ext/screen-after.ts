// The screen after a press, in the press's own answer (design 2026-12-26-screen-after). Without it a model asked for the
// screen after every press: of 756 calls that apps sent to a phone, 278 were only that. The screen goes through the
// user's filter like one that was asked for.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Core } from "../core/index.js";
import type { Envelope, SessionInfo } from "../core/types.js";
import { filterPhone } from "../filter/phone.js";
import { mcpToolName, toolMatches } from "./module.js";
import { toEnvelope } from "./result.js";

/** Said in the description of each tool whose answer carries it. */
export const SCREEN_AFTER_NOTE = "The answer also has the screen as it is after this action, with its new node ids (screen_after): go on from it; no other call is needed to see the screen.";
/** A screen over this is cut, and the answer says so (the longest of 51 on a real phone was 8,900 characters). */
const MAX_CHARS = 20_000;
const WAIT_MS = 5_000, LOOK_MS = 15_000;

/** Whether a tool of `def` answers with the screen after it. */
export function carriesScreen(def: ConnectorDef, tool: string): boolean {
  return def.screen_after !== undefined && def.turns !== undefined && toolMatches([...def.turns.start, ...def.turns.press], tool);
}

export interface ScreenCtx { session: SessionInfo; signal?: AbortSignal }

/**
 * What an answer gets after a press: `screen_after`, or a note on how to look when the screen could not be read (the
 * press itself is done either way). Nothing when the server has no such tool, the caller may not read, or it gave up.
 */
export async function screenAfter(core: Core, def: ConnectorDef, ctx: ScreenCtx): Promise<{ screen_after?: string; note?: string }> {
  const decl = def.screen_after, tools = core.mcpCatalog.get(def.id)?.tools ?? [];
  const named = (pattern: string | undefined): string | undefined => (pattern === undefined ? undefined : tools.find((t) => toolMatches([pattern], t.name))?.name);
  const look = named(decl?.look);
  if (decl === undefined || look === undefined || ctx.signal?.aborted === true) return {};
  if (ctx.session.denies?.({ connector: def.id, path: "/", effect: "read" }) !== undefined) return {};
  const signal = ctx.signal ? { signal: ctx.signal } : {};
  const ask = async (tool: string, args: Record<string, unknown>, timeoutMs = LOOK_MS): Promise<CallToolResult> =>
    (await core.mcp.call(def.id, tool, args, { timeoutMs, session: ctx.session, ...signal })).result;
  const wait = named(decl.wait), args = decl.args ?? {};
  // A screen that never comes to rest (a video) is read as it is.
  if (wait !== undefined) await ask(wait, decl.wait_args ?? {}, WAIT_MS).catch(() => undefined);
  let why: string;
  try {
    let env: Envelope = toEnvelope(await ask(look, args), { connector: def.id, tool: look, restarted: false });
    if (def.filter === "phone") env = await filterPhone(core, look, args, env, { session: ctx.session, ask, ...signal });
    if (env.ok) {
      const text = typeof env.data === "string" ? env.data : JSON.stringify(env.data);
      const said = Array.isArray(env.notes) && env.notes.length > 0 ? { note: (env.notes as string[]).join(" ") } : {};
      return text.length <= MAX_CHARS ? { screen_after: text, ...said }
        : { screen_after: `${text.slice(0, MAX_CHARS)}\n[cut: ${MAX_CHARS} of ${text.length} characters; ${mcpToolName(def.id, look)}({}) gives the whole screen]`, ...said };
    }
    why = String(env.error ?? "no answer");
  } catch (e) { why = e instanceof Error ? e.message : String(e); }
  return { note: `This action was done, but the screen after it could not be read (${core.redactor.redact(why).slice(0, 200)}): call ${mcpToolName(def.id, look)}({}) to see it.` };
}

/** `env` of a press with the screen after it. */
export function withScreen(env: Envelope, s: { screen_after?: string; note?: string }): Envelope {
  return {
    ...env,
    ...(s.screen_after !== undefined ? { screen_after: s.screen_after } : {}),
    ...(s.note !== undefined ? { note: [env.note, s.note].filter(Boolean).join(" ") } : {}),
  };
}

/** What a step of a sequence did to a screen: the connector whose screen it changed, or that it showed that screen. */
export function screenStep(core: Core, name: string): { def: ConnectorDef; pressed: boolean } | undefined {
  for (const { def } of core.registry.list()) {
    if (def.screen_after === undefined || !name.startsWith(`${def.id}_`)) continue;
    const tool = core.mcpCatalog.get(def.id)?.tools.find((t) => mcpToolName(def.id, t.name) === name)?.name;
    if (tool === undefined) continue;
    if (carriesScreen(def, tool)) return { def, pressed: true };
    if (toolMatches([def.screen_after.look], tool)) return { def, pressed: false };
  }
  return undefined;
}
