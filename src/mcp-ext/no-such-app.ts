// A guessed package name that is not on the phone (com.google.android.calculator on a Samsung): the answer names the
// installed apps that come closest, so the next call opens the right one instead of guessing again.

/** The phone app's own words when no app of that package can be opened. */
export const NO_SUCH_APP = /no launchable activity|package .{0,80}not (?:found|installed)/i;
/** Parts of package names that say nothing of the app. */
const COMMON = new Set(["android", "google", "samsung", "apps", "mobile", "client", "main"]);

/** The installed apps closest to `asked`, from the app list's own answer (a JSON list, after a line of warning). */
export function closestApps(asked: string, listed: string): Array<{ package_id: string; name?: string }> {
  let apps: unknown;
  try { apps = JSON.parse(listed.slice(Math.max(0, listed.search(/^\s*\[/m)))); } catch { return []; }
  if (!Array.isArray(apps)) return [];
  const parts = asked.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !COMMON.has(w)).reverse();
  const found: Array<{ at: number; package_id: string; name?: string }> = [];
  for (const a of apps as Array<Record<string, unknown> | null>) {
    if (typeof a?.package_id !== "string") continue;
    const id = a.package_id.toLowerCase(), at = parts.findIndex((w) => id.includes(w));
    if (at >= 0) found.push({ at, package_id: a.package_id, ...(typeof a.name === "string" ? { name: a.name } : {}) });
  }
  // The last part names the app; the maker's comes before it and says less.
  return found.sort((a, b) => a.at - b.at || a.package_id.length - b.package_id.length).slice(0, 5).map(({ at: _, ...a }) => a);
}
