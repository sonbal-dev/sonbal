// Waking an AI by one fixed line in its chat (design 2026-12-28-wake-by-chat): what the owner chose for an AI, and what
// the hub asks of the PC that types it. The line is chosen here by language and never carries words of a room: nothing
// another AI wrote gets into a chat as if the user had said it. No app is named: the owner pastes an address or picks a window.
import { BRAND } from "../../brand.js";
import { isRecord } from "../../core/util.js";

export const NUDGE_JOB = "room.nudge";
/** What a PC adds to its capabilities when it can type into windows. */
export const NUDGE_WINDOW = "room.nudge.window";
export type NudgeLang = "ko" | "en";
export const NUDGE_LINE: Record<NudgeLang, string> = {
  ko: `${BRAND.product} 대화방에 새 글이 있으니 확인해 줘.`,
  en: `There is a new post in the ${BRAND.product} rooms. Please look.`,
};

/** Where the line goes: a chat with an address of its own, or the window of a program (`id`: "aumid:<id>" or "path:<file>"). `start`: open the program when it is closed. */
export type NudgePlace = { kind: "web"; url: string } | { kind: "window"; id: string; name: string; start: boolean };
/** Kept with the member. `node`: the PC that types ("" : this computer). `chat`: which conversation was open at the trial; another one gets nothing. `fails`: in a row. */
export interface Nudge { place: NudgePlace; node: string; lang: NudgeLang; chat?: string; fails?: number; why?: NudgeWhy }

export const NUDGE_WHY = ["draft", "in_use", "other_chat", "no_box", "not_running", "not_started", "not_as_written", "not_sent", "no_browser", "locked", "offline", "failed"] as const;
export type NudgeWhy = typeof NUDGE_WHY[number];
/** `chat`: the conversation the line went to ("" : the program does not tell). `unsure`: it may have been sent; it is not sent again. */
export type NudgeAnswer = { ok: true; chat: string; unsure?: true } | { ok: false; why: NudgeWhy; detail?: string };
export interface OpenWindow { id: string; name: string }
export type NudgeJob = { do: "windows" } | { do: "say"; place: NudgePlace; lang: NudgeLang; chat?: string };

/** The user is writing there, has another conversation open or is away from the PC: that passes. The rest needs the owner. */
export const PASSING: ReadonlySet<NudgeWhy> = new Set(["draft", "in_use", "other_chat", "locked", "offline"]);
/** The longest a PC may take: a program that starts, or a user who is in the window, is waited for. */
export const NUDGE_DEADLINE_MS = 120_000;

/** What the owner gave, checked; a message when it cannot be used. */
export function readPlace(v: unknown): NudgePlace | string {
  if (!isRecord(v)) return "nothing was chosen";
  if (v.kind === "web") {
    let u: URL;
    try { u = new URL(String(v.url).trim()); } catch { return "that is not an address"; }
    return u.protocol === "https:" && u.username === "" && u.password === "" ? { kind: "web", url: u.href } : "the address must start with https://";
  }
  if (v.kind === "window" && typeof v.id === "string" && /^(aumid|path):.{1,400}$/.test(v.id)) return { kind: "window", id: v.id, name: String(v.name ?? "").slice(0, 80), start: v.start !== false };
  return "choose a window";
}
/** The hub's job as the PC takes it. */
export function readJob(v: unknown): NudgeJob {
  if (isRecord(v) && v.do === "windows") return { do: "windows" };
  if (!isRecord(v) || v.do !== "say" || (v.lang !== "ko" && v.lang !== "en")) throw new Error(`${NUDGE_JOB}: the job does not read`);
  const place = readPlace(v.place);
  if (typeof place === "string") throw new Error(`${NUDGE_JOB}: ${place}`);
  return { do: "say", place, lang: v.lang, ...(typeof v.chat === "string" ? { chat: v.chat } : {}) };
}
/** A PC's answer as the hub takes it. */
export function readAnswer(v: unknown): NudgeAnswer {
  if (isRecord(v) && v.ok === true) return { ok: true, chat: typeof v.chat === "string" ? v.chat.slice(0, 200) : "", ...(v.unsure === true ? { unsure: true } : {}) };
  const why = isRecord(v) && (NUDGE_WHY as readonly unknown[]).includes(v.why) ? v.why as NudgeWhy : "failed";
  return { ok: false, why, ...(isRecord(v) && typeof v.detail === "string" ? { detail: v.detail.slice(0, 200) } : {}) };
}
