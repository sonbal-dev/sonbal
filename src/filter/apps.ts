// Which app a call came from, as the context filter's settings name it: an attached PC by its name (every program on it),
// an app connected to a hub by the name it registered with, a program on a standalone PC by its MCP client name.
import type { SessionInfo } from "../core/types.js";

/** client: a session's name, or a browser session's key ("<route>|<name>", "hub:<route>|<name>" for a call the hub sent). */
export type Caller = Pick<SessionInfo, "client" | "route"> & { pc?: string };

/** A hub's label without what changes: "Muse (Meta AI) (7Fxs...)" -> "Muse (Meta AI)", "claude-code via Main" -> "Main". */
function named(label: string): string {
  const via = / via (.+)$/.exec(label);
  if (via) return via[1]!;
  return label.replace(/ \([^()]*\)?$/, "").trim() || label;
}

const KEY = /^(local|remote|attached|cli|admin)\|(.*)$/s;
/** A name without the route before it. Up to 0.1.20 "remote|Claude" (Claude in a PC's browser) stood in the lists beside "Claude". */
const plain = (name: string): string => KEY.exec(name)?.[2] ?? name;

/** A list of apps as it is meant and shown: each app once, by its own name. */
export function plainApps(apps: readonly string[]): string[] {
  const out = new Map<string, string>();
  for (const a of apps) { const n = a.startsWith("!") ? `!${plain(a.slice(1).trim())}` : plain(a.trim()); if (!out.has(n.toLowerCase())) out.set(n.toLowerCase(), n); }
  return [...out.values()];
}

export function appOf(c: Caller): string {
  // Before the PC's own name: a hub's app that drives this PC's browser is that app, not the PC.
  if (c.client.startsWith("hub:")) return named(plain(c.client.slice(4)));
  if (c.pc !== undefined) return c.pc;
  const key = KEY.exec(c.client);
  const [route, client] = key ? [key[1]!, key[2]!] : [c.route, c.client];
  return route === "local" ? client : named(client);
}

/** Whether a list of apps holds for one: "*" every app, "!name" takes one out, no list: every app. Case does not matter. */
export function onApp(apps: readonly string[] | undefined, app: string): boolean {
  if (apps === undefined || apps.length === 0) return true;
  const is = (p: string): boolean => p === "*" || plain(p.trim()).toLowerCase() === app.trim().toLowerCase();
  if (apps.some((a) => a.startsWith("!") && is(a.slice(1)))) return false;
  const only = apps.filter((a) => !a.startsWith("!"));
  return only.length === 0 || only.some(is);
}
