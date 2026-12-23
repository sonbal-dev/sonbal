// The parts of the HTML converter the read pipeline needs without a DOM: the option and frame shapes and the frameset
// check. Kept apart from html.ts so the daemon bundle does not pull in linkedom, Readability and Turndown, which only
// the convert worker loads.

export interface HtmlSelect { main?: string; title?: string; imageAttr?: string[]; drop?: string[]; last?: string[];
  /** Links that run the page's own script: `onclick` with {name} holes, `href` the address made of them. */
  links?: Array<{ onclick: string; href: string }> }
/** A child frame's HTML as the user's own browser read it, by the frame's address. */
export interface HtmlFrame { url: string; html: string }

/** True when `html` holds a <frameset> tag outside comments. A plain string check, so it works without a DOM. */
export function isFrameset(html: string): boolean {
  return /<frameset[\s>]/i.test(html.replace(/<!--[\s\S]*?(?:-->|$)/g, ""));
}
