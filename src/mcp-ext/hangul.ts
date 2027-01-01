// Some servers take a place only by its English name and answer a Korean one with somewhere else instead of an error:
// on 2027-01-01 오사카 gave the airport of Busan, 다낭 those of Seoul, and a hotel search for 부산 one hotel in Ulsan.
import type { ConnectorDef } from "../connectors/schema.js";
import { type Envelope, SonbalError } from "../core/types.js";

const HANGUL = /\p{Script=Hangul}/u;

/** The inputs of `tool` among `listed` ("tool.input") that were given in Korean letters. */
function inKorean(listed: readonly string[] | undefined, tool: string, args: Record<string, unknown>): [string, string][] {
  return Object.entries(args).filter((e): e is [string, string] => typeof e[1] === "string" && HANGUL.test(e[1]) && (listed ?? []).includes(`${tool}.${e[0]}`));
}

const said = (l: readonly [string, string][]): string => l.map(([k, v]) => `${k} "${v}"`).join(" and ");

/** Refuses, before anything is sent, a name this server is known to take for another place. */
export function refuseHangul(def: ConnectorDef, tool: string, args: Record<string, unknown>): void {
  const l = inKorean(def.hangul?.refuse, tool, args);
  if (l.length === 0) return;
  throw new SonbalError("bad_request", `${def.id} knows places by their English names only and would answer ${said(l)} with another city; nothing was sent`, {
    next_steps: [`call ${tool} again with the English name ("Osaka", "Da Nang", "Jeju") or the airport's or city's three-letter code (KIX, DAD, CJU) in ${l.map(([k]) => k).join(" and ")}`],
  });
}

/** The answer to a name this server often misses in Korean letters, with what to do when it did. */
export function noteHangul(env: Envelope, def: ConnectorDef, tool: string, args: Record<string, unknown>): Envelope {
  const l = inKorean(def.hangul?.note, tool, args);
  if (l.length === 0) return env;
  const why = `${def.id} misses many places by their Korean names (부산 gave one hotel of another city, 도쿄 none)`;
  return env.ok ? { ...env, note: [env.note, `${why}: if the rows are few or of another city than ${said(l)}, call again with the English name ("Busan", "Tokyo")`].filter(Boolean).join("; ") }
    : { ...env, next_steps: [`${why}: call again with the English name of ${said(l)}`, ...((env.next_steps as string[] | undefined) ?? [])] };
}
