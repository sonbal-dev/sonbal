// The return addresses an app asked for and the hub refused, kept for the Apps and PCs page: the owner who has just tried
// to connect an app allows its address there with one press, where they had to find it and write it into config.yaml.
//
// Anyone on the internet can register, so an entry is only a claim: it is kept in memory for an hour, a few at most, and
// changes nothing by itself. An allowed address still needs the owner's sign-in and approval for every app.
import { validExtraRedirect } from "./clients.js";

const KEEP_MS = 3_600_000, MOST = 5, NAME_MAX = 60;
/** Control characters and marks that change the reading direction, which could make a name or address read as another. */
const STRIP = /[\p{Cc}\p{Cf}]/gu, ODD = /[\p{Cc}\p{Cf}]/u;

export interface RefusedReturn { uri: string; /** What the app calls itself. */ name?: string; at: number }

export class RefusedReturns {
  private readonly seen = new Map<string, RefusedReturn>();
  constructor(private readonly clock: { now(): number }) {}

  /** Keeps the addresses that the owner could allow (https); the others can never be used. */
  note(uris: readonly string[], name?: unknown): void {
    const label = typeof name === "string" ? [...name.replace(STRIP, "").trim()].slice(0, NAME_MAX).join("") : "";
    for (const uri of uris.filter((u) => validExtraRedirect(u) && new URL(u).protocol === "https:" && !ODD.test(u)).slice(0, 2)) {
      this.seen.delete(uri);
      this.seen.set(uri, { uri, ...(label ? { name: label } : {}), at: this.clock.now() });
    }
    while (this.seen.size > MOST) this.seen.delete(this.seen.keys().next().value!);
  }

  /** The newest first. */
  list(): RefusedReturn[] {
    for (const [k, v] of this.seen) if (this.clock.now() - v.at >= KEEP_MS) this.seen.delete(k);
    return [...this.seen.values()].reverse();
  }

  drop(uri: string): void { this.seen.delete(uri); }
}
