// Values a browser session holds (B3): a secret typed into a page, an autofilled login, a revealed account. They are
// masked in every answer, event, trace line and progress text until the session ends, then released: once the calls still
// running in the session have had their answers rendered (B3 M6, `pin`).
import type { Redactor } from "../../core/redact.js";

/** Makes each instance's holder unique: a session reopened under the same key (same id) while the old one closes must not share it. */
let instances = 0;

export class SessionSecrets {
  private readonly holder: string;
  private released = false;
  /** The session ended (release was called); the values go once no call pins them. */
  private ending = false;
  private pins = 0;
  private readonly values = new Set<string>();

  constructor(private readonly redactor: Redactor, sessionId: string) {
    this.holder = `session:${sessionId}:${++instances}`;
  }

  /** Masks `value` until the session ends. `masked` is false for a value too short to mask (under 6 characters). */
  hold(value: string, _why: "entered" | "autofill" | "login"): { masked: boolean } {
    if (this.released) return { masked: false };
    const masked = this.redactor.hold(value, this.holder);
    if (masked) this.values.add(value);
    return { masked };
  }

  /**
   * A call of the session runs (B3 M6): the values stay masked until the function returned is called, after the call's
   * answer was rendered, even when the session ends meanwhile. Each pin is let go once.
   */
  pin(): () => void {
    this.pins++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.pins--;
      if (this.ending && this.pins === 0) this.releaseNow();
    };
  }

  /** Ends the holding: values only this session held are no longer masked, once no running call pins them. */
  release(): void {
    this.ending = true;
    if (this.pins === 0) this.releaseNow();
  }

  private releaseNow(): void {
    if (this.released) return;
    this.released = true;
    this.redactor.release(this.holder);
    this.values.clear();
  }

  /** How many distinct values are held. */
  get size(): number { return this.values.size; }
}
