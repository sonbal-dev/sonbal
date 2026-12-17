// The daemon-wide budget for answers held while they are put together (B2 Task 4, B1 triage row 14, ruling P5): the
// extension link's chunked answers and the dedicated browser's pipe messages that span more than one read. One answer may
// be up to 256 MB (design 5 6.2); several at once must not take the daemon's memory. An answer that would pass the total
// fails at once (nothing waits: its chunks are already arriving), its remaining chunks are dropped, and the link stays.

/** The most bytes of answers in assembly at once, all links and pipes together. */
export const ANSWERS_IN_FLIGHT_MAX = 512 * 1024 * 1024;
/** The failure of an answer the budget had no room for (`bad_request`: the caller may try again later). */
export const TOO_MANY_ANSWERS = "too many large answers at once; try again";

export class AnswerBudget {
  private held = 0;
  constructor(readonly max: number = ANSWERS_IN_FLIGHT_MAX) {}

  /** The bytes held now. */
  get inUse(): number { return this.held; }

  /** Holds `n` more bytes when they fit under `max`; false (nothing held) when they do not. */
  take(n: number): boolean {
    if (n <= 0) return true;
    if (this.held + n > this.max) return false;
    this.held += n;
    return true;
  }

  /** Gives back `n` bytes (an answer that was put together, failed or was dropped). */
  give(n: number): void { this.held = Math.max(0, this.held - n); }
}

/** The daemon's one budget, shared by the extension hub and the dedicated browser's pipe (each takes another for tests). */
export const ANSWERS = new AnswerBudget();
