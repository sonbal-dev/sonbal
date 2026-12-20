// The language of the extension's own pages (the work window and the popup): Korean when the browser's UI language is
// Korean, English otherwise.
export type Lang = "ko" | "en";

export function langOf(language: string | undefined): Lang {
  return /^ko\b/i.test(language ?? "") ? "ko" : "en";
}
