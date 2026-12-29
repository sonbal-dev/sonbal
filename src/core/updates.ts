// New version notice (design docs/design/2026-12-21-update-notice.md). The latest public release is asked for only
// when Sonbal is used, at most once a day (the day's check is kept on disk, so a restart does not ask again), and only
// by a hub or a standalone PC: an attached PC's calls go to its hub, which adds the hint. Nothing is sent but the
// request for the public release number. A failure (offline, rate limited) waits for the next day.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { errorText } from "./util.js";

/** The public repository's latest release. */
export const RELEASES_URL = "https://api.github.com/repos/sonbal-dev/sonbal/releases/latest";

const RELEASES_PAGE = "https://github.com/sonbal-dev/sonbal/releases";

interface Saved { checked_day?: string; latest?: string; url?: string; hinted_day?: string; seen?: string }

export interface UpdateInfo {
  current: string;
  latest?: string;
  url?: string;
  /** A release newer than this install. */
  newer: boolean;
  checked_day?: string;
  /** Hub: attached PCs older than the hub. */
  older_pcs?: Array<{ name: string; version: string }>;
}

export interface UpdateCheckOptions {
  file: string;
  now: () => number;
  current: string;
  /** config updates.check (and not an attached PC). */
  enabled: () => boolean;
  fetchLatest: () => Promise<{ version: string; url: string }>;
  log: { warn(message: string): void };
  /** Hub: its attached PCs older than it. */
  olderPcs?: () => Array<{ name: string; version: string }>;
}

/** -1, 0 or 1; a leading v and anything after the three numbers are ignored. */
export function compareVersions(a: string, b: string): number {
  const nums = (v: string): number[] => (v.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
  const x = nums(a), y = nums(b);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

export class UpdateCheck {
  private saved: Saved;
  private running: Promise<void> | undefined;

  constructor(private readonly o: UpdateCheckOptions) {
    this.saved = {};
    try { this.saved = JSON.parse(readFileSync(o.file, "utf8")) as Saved; } catch { /* first run */ }
  }

  private day(): string { return new Date(this.o.now()).toISOString().slice(0, 10); }

  private save(): void {
    try {
      const tmp = `${this.o.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.saved));
      renameSync(tmp, this.o.file);
    } catch (e) {
      this.o.log.warn(`saving the update check to ${this.o.file} failed: ${errorText(e)}`);
    }
  }

  /** A call came in: asks for the latest release in the background if today's check was not made. Never throws. */
  touch(): Promise<void> {
    if (this.running) return this.running;
    if (!this.o.enabled() || this.saved.checked_day === this.day()) return Promise.resolve();
    this.saved.checked_day = this.day();
    this.save();
    this.running = this.o.fetchLatest()
      .then((r) => { this.saved.latest = r.version.replace(/^v/, ""); this.saved.url = r.url; this.save(); })
      .catch((e: unknown) => this.o.log.warn(`checking for a newer Sonbal release failed (tried again tomorrow): ${errorText(e)}`))
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  info(): UpdateInfo {
    const latest = this.saved.latest;
    const older = this.o.olderPcs?.() ?? [];
    return {
      current: this.o.current,
      ...(latest !== undefined ? { latest } : {}),
      ...(this.saved.url !== undefined ? { url: this.saved.url } : {}),
      newer: latest !== undefined && compareVersions(latest, this.o.current) > 0,
      ...(this.saved.checked_day !== undefined ? { checked_day: this.saved.checked_day } : {}),
      ...(older.length > 0 ? { older_pcs: older } : {}),
    };
  }

  /** For the admin page: the release newer than this install; `seen` once the user had it on the To do page. */
  waiting(): { version: string; current: string; url: string; seen: boolean } | undefined {
    const { latest, url = "" } = this.saved;
    if (latest === undefined || !this.o.enabled() || compareVersions(latest, this.o.current) <= 0) return undefined;
    return { version: latest, current: this.o.current, url: url.startsWith("https://github.com/") ? url : RELEASES_PAGE, seen: this.saved.seen === latest };
  }
  seen(): void {
    if (this.waiting()?.seen !== false) return;
    this.saved.seen = this.saved.latest!;
    this.save();
  }

  /** The day's one line for a tool answer: a newer release, PCs older than the hub. Undefined when nothing to say or said today. */
  hint(): string | undefined {
    if (this.saved.hinted_day === this.day()) return undefined;
    const i = this.info();
    const parts: string[] = [];
    if (i.newer) parts.push(`Sonbal ${i.latest} is out (this one is ${i.current})${i.url ? `: ${i.url}` : ""}; tell the user, who updates when they choose.`);
    if (i.older_pcs) parts.push(`PCs older than this hub (${i.current}): ${i.older_pcs.map((p) => `${p.name} ${p.version}`).join(", ")}.`);
    if (parts.length === 0) return undefined;
    this.saved.hinted_day = this.day();
    this.save();
    return parts.join(" ");
  }
}
