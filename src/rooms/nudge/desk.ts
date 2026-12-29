// Who types the line: this computer (Sonbal on its own, or a PC doing its hub's job), or for a hub one of its PCs.
import { randomBytes } from "node:crypto";
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { errorText, isRecord } from "../../core/util.js";
import { untracked } from "../../attach/browser-jobs.js";
import { Session } from "../../mcp/session.js";
import { settleCall, type Toolset } from "../../mcp/toolset.js";
import type { JobHub } from "../../server/jobs.js";
import { NUDGE_DEADLINE_MS, NUDGE_JOB, NUDGE_LINE, NUDGE_WINDOW, PASSING, readAnswer, readJob, type NudgeAnswer, type NudgeJob, type OpenWindow } from "./spec.js";
import { sayInWeb, type BrowserTool } from "./web.js";
import { openWindows, sayInWindow, screenLocked } from "./window.js";

/** The computers that can type, and what they are asked. `id` "" is this computer. */
export interface Desk {
  /** `windows`: it can also type into a program's window. */
  pcs(): { id: string; name: string; windows: boolean }[];
  windows(pc: string): Promise<OpenWindow[]>;
  say(pc: string, job: Extract<NudgeJob, { do: "say" }>): Promise<NudgeAnswer>;
}

const TOOL_MS = 70_000;

/** Does a job on this computer; one at a time, so two lines never meet in one window. */
export function nudgeHere(core: Core, toolset: Pick<Toolset, "run">, platform: NodeJS.Platform = process.platform, win = { openWindows, sayInWindow, screenLocked }): (raw: unknown) => Promise<unknown> {
  const tool: BrowserTool = async (name, args) => {
    const session = new Session({ id: "rooms", client: "rooms", route: "local", via: "hub", capabilities: {} }), settle: (() => void)[] = [];
    try { return await toolset.run(name, args, { session, requestId: `nudge_${randomBytes(6).toString("hex")}`, resent: false, call: untracked(TOOL_MS, TOOL_MS), settle }); } finally { settleCall(settle); }
  };
  let line: Promise<unknown> = Promise.resolve();
  const one = <T>(f: () => Promise<T>): Promise<T> => { const r = line.then(f); line = r.catch(() => undefined); return r; };
  // A place that did not work while the screen was locked is left alone until it is unlocked.
  const shut = new Set<string>(), locked = async (): Promise<boolean> => platform === "win32" && await win.screenLocked().catch(() => false);
  return async (raw) => {
    const job = readJob(raw);
    if (job.do === "windows") return { windows: platform === "win32" ? await win.openWindows() : [] };
    return one(async (): Promise<NudgeAnswer> => {
      const text = NUDGE_LINE[job.lang], p = job.place, key = p.kind === "web" ? p.url : p.id;
      if (shut.has(key) && await locked()) return { ok: false, why: "locked" };
      shut.delete(key);
      const r: NudgeAnswer = p.kind === "web" ? await sayInWeb(p.url, text, tool) : platform === "win32" ? await win.sayInWindow(p, text, job.chat) : { ok: false, why: "failed", detail: "programs are typed into on Windows only" };
      if (r.ok || (r.why !== "locked" && (PASSING.has(r.why) || !await locked()))) return r;
      shut.add(key);
      return { ok: false, why: "locked" };
    }).then((r) => { void core.audit.write({ session: { client: "rooms", id: "rooms", route: "local" }, tool: "room_nudge", effect: "admin", note: `${job.place.kind} ${r.ok ? (r.unsure ? "sent, not certain" : "sent") : r.why}` }).catch((e: unknown) => core.log.error(`audit write for room_nudge failed: ${errorText(e)}`)); return r; });
  };
}
export function deskHere(core: Core, toolset: Pick<Toolset, "run">, name: string): Desk {
  const run = nudgeHere(core, toolset);
  return {
    pcs: () => [{ id: "", name, windows: process.platform === "win32" }],
    windows: async () => (await run({ do: "windows" }) as { windows: OpenWindow[] }).windows,
    say: async (_pc, job) => readAnswer(await run(job)),
  };
}
export function deskOfHub(jobs: Pick<JobHub, "online" | "send">): Desk {
  return {
    pcs: () => jobs.online().filter((n) => n.capabilities.includes(NUDGE_JOB)).map((n) => ({ id: n.id, name: n.name, windows: n.capabilities.includes(NUDGE_WINDOW) })),
    windows: async (pc) => { const r = await jobs.send(pc, NUDGE_JOB, { do: "windows" }, 30_000); return isRecord(r) && Array.isArray(r.windows) ? r.windows as OpenWindow[] : []; },
    say: async (pc, job) => {
      try { return readAnswer(await jobs.send(pc, NUDGE_JOB, job, NUDGE_DEADLINE_MS)); }
      // Without an answer it may have been typed: it is not typed again.
      catch (e) { return e instanceof SonbalError && e.cause === "unreachable" ? (e.extra?.not_sent === true ? { ok: false, why: "offline" } : { ok: true, chat: "", unsure: true }) : { ok: false, why: "failed", detail: errorText(e).slice(0, 200) }; }
    },
  };
}
