// One-time addresses for files too large to go through a tool call: 15 minutes, one use, one file of one member.
import { randomBytes } from "node:crypto";
import type { Who } from "./store.js";

export const FILE_LINK_PATH = "/room-file/";
export const LINK_MS = 15 * 60_000;
const LINKS_MAX = 500;

export type FileLink = { until: number; who: Who } & ({ put: { room: string; name: string; post: { text: string; to?: Who[]; all?: boolean; private?: boolean; reply?: string; summary?: string } } } | { get: string });

export class FileLinks {
  private readonly links = new Map<string, FileLink>();
  /** Where the hub is reached from outside; set by the admin server. */
  base?: () => string;
  constructor(private readonly now: () => number) {}

  make(link: { who: Who } & ({ put: Extract<FileLink, { put: unknown }>["put"] } | { get: string })): string | undefined {
    if (this.base === undefined) return undefined;
    for (const [k, l] of this.links) if (l.until <= this.now() || this.links.size >= LINKS_MAX) this.links.delete(k);
    const token = randomBytes(24).toString("base64url");
    this.links.set(token, { ...link, until: this.now() + LINK_MS } as FileLink);
    return `${this.base()}${FILE_LINK_PATH}${token}`;
  }
  /** The link behind a token, used up now. */
  use(token: string, kind: "put" | "get"): FileLink | undefined {
    const l = this.links.get(token);
    if (l === undefined || !(kind in l)) return undefined;
    this.links.delete(token);
    return l.until > this.now() ? l : undefined;
  }
}
