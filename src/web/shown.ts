// What a read's answer shows of its own work: every character here is one less for the page.
import { STAGES_SEP } from "./render-types.js";
import type { Step } from "./read/base.js";

/** The steps of a read that worked, without how long each stage of the browser took (the audit's phases and stages have the times). */
export const stepsShown = (steps: readonly Step[]): Step[] => steps.map(({ stages: _times, ...s }) => {
  const at = s.detail?.indexOf(STAGES_SEP) ?? -1;
  return at < 0 ? s : { ...s, detail: s.detail!.slice(0, at) };
});

/** An address with its letters as they are read (한국 for %ED%95%9C%EA%B5%AD), when it is still the same address. */
export function addressShown(url: string): string {
  if (!/%[89A-F]/i.test(url)) return url;
  try {
    const plain = decodeURI(url);
    return !/[\s"<>\\^`{|}\u0000-\u001f\u007f-\u00a0\u200b-\u200f\u2028-\u202e\ufeff]/.test(plain) && new URL(plain).href === new URL(url).href ? plain : url;
  } catch { return url; }
}
