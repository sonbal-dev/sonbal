// When the daemon may exit: after idleMs with no open connection, no work in flight and no hold (a trade approval
// waiting for a person), unless always on.
// The idle time is read from config each time it starts counting, so a config change applies to the next wait.

/** setTimeout cannot wait longer than this; a larger delay would fire at once. */
const MAX_DELAY_MS = 2 ** 31 - 1;

export class Lifecycle {
  private connections = 0;
  private work = 0;
  private holds = 0;
  private generation = 0;   // a timer only fires if nothing happened since it was set
  private readonly setTimer: typeof setTimeout;

  /** Nothing is counted until start() or a first connection: the daemon does not exit as idle while starting up. */
  constructor(private readonly o: { idleMs: () => number; alwaysOn: () => boolean; onIdle(): void; setTimer?: typeof setTimeout }) {
    this.setTimer = o.setTimer ?? setTimeout;
  }

  /** Starts the idle count with nobody connected (a daemon nobody uses exits too). Call once daemon.json is written. */
  start(): void {
    this.schedule();
  }

  opened(): void {
    this.connections++;
    this.generation++;
  }

  closed(): void {
    if (this.connections > 0) this.connections--;
    this.schedule();
  }

  /** Counts `p` as in-flight work until it settles; returns a promise with the same outcome. */
  track<T>(p: Promise<T>): Promise<T> {
    this.work++;
    this.generation++;
    return p.finally(() => {
      this.work--;
      this.schedule();
    });
  }

  /**
   * Keeps the daemon from idling out until `p` settles, without counting it as in-flight work: a stop does not wait
   * for it (used for trade approvals that wait for a person; a restart settles them as expired).
   */
  hold<T>(p: Promise<T>): Promise<T> {
    this.holds++;
    this.generation++;
    return p.finally(() => {
      this.holds--;
      this.schedule();
    });
  }

  inflight(): number {
    return this.work;
  }

  private quiet(): boolean {
    return this.connections === 0 && this.work === 0 && this.holds === 0 && !this.o.alwaysOn();
  }

  private schedule(): void {
    if (!this.quiet()) return;
    const gen = ++this.generation;
    const ms = Math.min(Math.max(0, this.o.idleMs()), MAX_DELAY_MS);
    const t = this.setTimer(() => {
      if (gen === this.generation && this.quiet()) this.o.onIdle();
    }, ms);
    (t as { unref?: () => void }).unref?.();
  }
}
