// Running one external MCP tool (design 7 section 6): the confirm gate, a trade's approval, the call with its time
// limit and progress, and the answer as an envelope. A read past its time answers unreachable; a write or trade past
// its time answers outcome_unknown, since the server may have done it.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BRAND } from "../brand.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Core } from "../core/index.js";
import type { ProgressUpdate } from "../core/pipeline.js";
import { type Envelope, SonbalError, type SessionInfo } from "../core/types.js";
import { absentOnPhone, filterPhone, heldOnPhone, parseScreen } from "../filter/phone.js";
import type { CatalogTool } from "./catalog.js";
import { WAITING_CONFIRM } from "./catalog.js";
import { noteHangul, refuseHangul } from "./hangul.js";
import { mcpEffect, mcpToolName, toolMatches } from "./module.js";
import { namedTools, toEnvelope } from "./result.js";
import { closestApps, NO_SUCH_APP } from "./no-such-app.js";
import { goOn, holderOf, pressNextTools, THEN, THEN_MAX } from "./press-next.js";
import { carriesScreen, screenAfter, withScreen } from "./screen-after.js";
import { McpCallLost, McpCallTimeout } from "./servers.js";

export const DEFAULT_TIMEOUT_S = 60;

/** The phone app's own words for a name that is not on the screen ("No on-screen node matches the selector"). */
const NO_SUCH = /\bno (?:on-?screen )?node matches/i;
/** Its words for a thing that takes no press itself: mostly the words of a row, where the row takes it. Nothing was pressed. */
const NOT_CLICKABLE = /\bis not clickable\b/i;

export interface McpRunContext {
  session: SessionInfo; progress?: (p: ProgressUpdate) => void; signal?: AbortSignal; resent?: boolean;
  /** Set by a PC running a hub's mcp.call: the hub's approval of this trade, so it is not asked again. */
  approvedBy?: string;
  /** A step of a sequence: the sequence adds the screen once, at its end. */
  inSequence?: boolean;
  /** Who takes turns on the server's screen, when not this session: the hub's session a job came from. */
  turnOf?: string;
  /** The same for the app behind that session, and when the session began (this machine's clock). */
  turnApp?: { app: string; since: number };
}

export async function runMcpTool(core: Core, def: ConnectorDef, t: CatalogTool, args: Record<string, unknown>, ctx: McpRunContext): Promise<Envelope> {
  try {
    refuseHangul(def, t.name, args);
    return noteHangul(await runChecked(core, def, t, args, ctx), def, t.name, args);
  } catch (e) {
    if (e instanceof SonbalError) return { ok: false, error: core.redactor.redact(e.message), cause: e.cause, source: `mcp:${def.id}`, endpoint: t.name, ...e.extra };
    throw e;
  }
}

async function runChecked(core: Core, def: ConnectorDef, t: CatalogTool, given: Record<string, unknown>, ctx: McpRunContext): Promise<Envelope> {
  const catalog = core.mcpCatalog.get(def.id)?.tools ?? [];
  const tools = pressNextTools(def, catalog, t.name), next = given[THEN] === undefined ? undefined : tools;
  const { [THEN]: asked, ...rest } = given, args = next === undefined ? given : rest;
  const names = next === undefined ? [] : asked as string[];
  if (next !== undefined && (!Array.isArray(asked) || asked.length > THEN_MAX || asked.some((n) => typeof n !== "string" || n.trim() === ""))) {
    throw new SonbalError("bad_request", `${THEN} is a list of at most ${THEN_MAX} names, each the words shown on what to press; nothing was done.`);
  }
  if (core.mcpCatalog.needsConfirm(def.id)) {
    throw new SonbalError("blocked_by_policy", `${def.id} is ${WAITING_CONFIRM}`, { next_steps: [`confirm ${def.id} on the ${BRAND.product} admin page (To do)`] });
  }
  const effect = mcpEffect(def, t), own = args;
  const timeoutMs = (def.timeout_s ?? DEFAULT_TIMEOUT_S) * 1000;
  // A phone's other tools, for the filter: its screen before a press, the further parts of a long screen.
  const ask = async (tool: string, a: Record<string, unknown>): Promise<CallToolResult> =>
    (await core.mcp.call(def.id, tool, a, { timeoutMs, session: ctx.session, ...(ctx.signal ? { signal: ctx.signal } : {}) })).result;
  const phone = def.filter === "phone";
  const run = async (tool: CatalogTool = t, args: Record<string, unknown> = own): Promise<Envelope> => {
    const t = tool;
    try {
      const wait = phone && t.name.endsWith("wait_for_node");
      const held = !phone ? undefined : (wait ? undefined : await absentOnPhone(core, t.name, args, { session: ctx.session, ask })) ?? await heldOnPhone(core, t.name, args, { session: ctx.session, ask });
      if (held !== undefined) return { ...held, source: `mcp:${def.id}`, endpoint: t.name };
      const { result, restarted } = await core.mcp.call(def.id, t.name, args, {
        timeoutMs, session: ctx.session,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.progress ? { onProgress: (message: string) => ctx.progress!({ progress: 0, message }) } : {}),
      });
      // What a wait saw appear is looked at once it is there.
      const unseen = wait && result.isError !== true ? await absentOnPhone(core, t.name, args, { session: ctx.session, ask }) : undefined;
      if (unseen !== undefined) return { ...unseen, source: `mcp:${def.id}`, endpoint: t.name };
      const names = new Map((core.mcpCatalog.get(def.id)?.tools ?? []).filter((x) => !toolMatches(def.exclude, x.name)).map((x) => [x.name, mcpToolName(def.id, x.name)]));
      const env = namedTools(toEnvelope(result, { connector: def.id, tool: t.name, restarted, read: effect === "read" }), names, t.name);
      return phone ? await filterPhone(core, t.name, args, env, { session: ctx.session, ask, ...(ctx.signal ? { signal: ctx.signal } : {}) }) : env;
    } catch (e) {
      if (e instanceof McpCallTimeout && effect !== "read") {
        throw new SonbalError("outcome_unknown", `${def.id} did not answer ${t.name} within ${timeoutMs / 1000} s; it may have done it`, {
          next_steps: [`check the state before sending ${t.name} again`],
        });
      }
      if (e instanceof McpCallLost && effect !== "read") {
        throw new SonbalError("outcome_unknown", `${e.message}; ${t.name} may have been done`, { next_steps: [`check the state before sending ${t.name} again`, ...((e.extra.next_steps as string[] | undefined) ?? [])] });
      }
      throw e;
    }
  };
  /** An app that is not there: with the installed ones closest to its name. The list goes through the same checks as a call of its own. */
  const appNotThere = async (e: Envelope): Promise<Envelope> => {
    const list = catalog.find((x) => x.name === t.name.replace(/open_app$/, "list_apps"));
    if (!phone || e.ok || list === undefined || !t.name.endsWith("open_app") || typeof own.package_id !== "string" || !NO_SUCH_APP.test(String(e.error))) return e;
    const all = await run(list, {}).catch(() => undefined), near = all?.ok === true ? closestApps(own.package_id, String(all.data ?? "")) : [];
    const look = `${mcpToolName(def.id, list.name)}({"name_query": "<the app's name as the phone shows it, in its language>"}) gives the package id`;
    return { ...e, ...(near.length > 0 ? { closest_apps: near } : {}),
      next_steps: near.length > 0 ? [`open the one that is meant by its package_id in closest_apps; if it is none of them, ${look}`] : [look] };
  };
  /** The press; one of the words in a row or button goes to the row or button that holds them. */
  const pressed = async (look: string, a: Record<string, unknown>): Promise<Envelope> => {
    const e = await appNotThere(await run());
    if (e.ok || typeof own.node_id !== "string" || !NOT_CLICKABLE.test(String(e.error))) return e;
    const holder = holderOf(parseScreen(String(toEnvelope(await ask(look, a), { connector: def.id, tool: look, restarted: false }).data ?? "")), own.node_id);
    return holder === undefined ? e : run(t, { ...own, node_id: holder.id });
  };
  /** The press, then `names`: each through the same checks as a press of its own (the filter, the time limit). */
  const further = async (tools: NonNullable<typeof next>): Promise<Envelope> => {
    const o = { session: ctx.session, ask, ...(ctx.signal ? { signal: ctx.signal } : {}) }, look = def.screen_after!.args ?? {};
    const see = async (): Promise<string> => {
      const e = toEnvelope(await ask(tools.look, look), { connector: def.id, tool: tools.look, restarted: false });
      if (!e.ok) throw new Error(`the screen could not be read (${core.redactor.redact(String(e.error)).slice(0, 200)})`);
      return String(e.data ?? "");
    };
    const step = async (tool: string, a: Record<string, unknown>): Promise<string | undefined> => { const e = await run(catalog.find((x) => x.name === tool)!, a); return e.ok ? undefined : String(e.error ?? "no answer"); };
    const before = names.length > 0 ? await see().catch(() => "") : "";
    let first = await pressed(tools.look, look), opened: string | undefined = before, todo = names;
    if (!first.ok) {
      // Words that are not on the screen as it is may stand further down: they are scrolled to, like a name of `then`.
      // Words that take no press themselves are pressed as such a name is: what holds them takes it.
      const below = tools.scroll !== undefined && NO_SUCH.test(String(first.error));
      if (args.by !== "text" || typeof args.value !== "string" || !(below || NOT_CLICKABLE.test(String(first.error)))) return first;
      first = { ok: true, data: below ? "scrolled to it and pressed it" : "pressed what holds these words", source: `mcp:${def.id}`, endpoint: t.name }; opened = undefined; todo = [args.value, ...names];
    }
    if (todo.length === 0) return first;
    const notes: string[] = [];
    let went: Awaited<ReturnType<typeof goOn>>;
    try {
      went = await goOn({
        look: see,
        shown: async (text) => { const e = phone ? await filterPhone(core, tools.look, look, { ok: true, data: text }, o) : { ok: true, data: text }; if (Array.isArray((e as Envelope).notes)) for (const n of (e as Envelope).notes as string[]) if (!notes.includes(n)) notes.push(n); return String(e.data ?? ""); },
        press: async (row) => (/\bclk\b/.test(row.flags) || tools.tap === undefined || row.bounds === undefined ? step(tools.press, { node_id: row.id })
          : step(tools.tap, { x: Math.round((row.bounds.left + row.bounds.right) / 2), y: Math.round((row.bounds.top + row.bounds.bottom) / 2) })),
        scroll: async (row, direction) => (tools.scroll === undefined ? "it has no tool to scroll with" : step(tools.scroll, { node_id: row.id, direction })),
        now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        step: (what) => ctx.progress?.({ progress: 0, message: what }), stopped: () => ctx.signal?.aborted === true,
      }, todo, opened);
    } catch (e) {
      if (e instanceof SonbalError && e.cause !== "outcome_unknown") throw e;
      throw new SonbalError("outcome_unknown", `${opened === undefined ? "" : `${t.name} was done, but `}going on by the words on the screen broke off: ${e instanceof Error ? e.message : String(e)}`, { next_steps: [`call ${mcpToolName(def.id, tools.look)}({}) to see where the screen stands`] });
    }
    const beside = { pressed: went.done, screen_after: went.screen, ...(notes.length > 0 ? { notes } : {}) };
    if (went.why === undefined) return { ...first, ...beside };
    return { ok: false, cause: "upstream_error", source: `mcp:${def.id}`, endpoint: t.name, error: `${[...(opened === undefined ? [] : [`${t.name} was done`]), ...went.done.map((d) => `"${d}" was pressed`)].map((x) => `${x}. `).join("")}Stopped before "${went.stopped_at}": ${went.why}`,
      ...beside, next_steps: ["go on from the screen in screen_after; do not repeat what was done"] };
  };
  const shown = async (): Promise<Envelope> => {
    if (tools !== undefined && (names.length > 0 || (args.by === "text" && ctx.inSequence !== true))) {
      const e = await further(tools);
      if (e.screen_after !== undefined || !e.ok) return e;
      return ctx.inSequence === true ? e : withScreen(e, await screenAfter(core, def, { session: ctx.session, ...(ctx.signal ? { signal: ctx.signal } : {}) }));
    }
    const env = tools === undefined ? await appNotThere(await run()) : await pressed(tools.look, def.screen_after?.args ?? {});
    return env.ok && ctx.inSequence !== true && carriesScreen(def, t.name) ? withScreen(env, await screenAfter(core, def, { session: ctx.session, ...(ctx.signal ? { signal: ctx.signal } : {}) })) : env;
  };
  const taken = async (): Promise<Envelope> => {
    if (def.turns === undefined) return shown();
    const app = ctx.turnApp ?? (ctx.session.app !== undefined && ctx.session.since !== undefined ? { app: ctx.session.app.grant, since: ctx.session.since } : {});
    const turn = await core.mcpTurns.enter(def.id, def.turns, t.name, { key: ctx.turnOf ?? ctx.session.id, client: core.redactor.redact(ctx.session.client) || "an app", ...app }, {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.progress ? { onWait: (message: string) => ctx.progress!({ progress: 0, message }) } : {}),
    });
    try {
      const env = await shown();
      turn.leave({ ok: env.ok === true || env.screen_after !== undefined });
      return turn.note !== undefined ? { ...env, note: [env.note, turn.note].filter(Boolean).join(" ") } : env;
    } catch (e) {
      turn.leave({ ok: false, reached: !(e instanceof SonbalError && (e.cause === "unreachable" || e.cause === "not_configured" || e.cause === "vault_locked")) });
      throw e;
    }
  };
  if (effect === "trade" && ctx.approvedBy === undefined) return core.pipeline.approveToolTrade({ connector: def.id, tool: t.name, args, session: ctx.session, progress: ctx.progress, run: () => run() });
  return taken();
}
