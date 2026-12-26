// Plain pages: one sentence, and what to do next (design 2026-12-27-new-web).
import { BRAND } from "../../brand.js";
import { esc, text, type Lang } from "../pages.js";
import { bare, words } from "./frame.js";

export function messagePage(lang: Lang, title: string, nonce: string, detail?: string): string {
  return bare(lang, title, `<h1>${esc(title)}</h1>${detail === undefined ? "" : `<p class="mut">${esc(detail)}</p>`}<p><a class="btn" href="/services">${esc(words(lang)("Sonbal로 가기", `Go to ${BRAND.product}`))}</a></p>`, nonce);
}

export const unauthorizedPage = (lang: Lang, nonce: string): string => bare(lang, text(lang).unauthorized, `<h1>${esc(text(lang).unauthorized)}</h1><p class="mut">${esc(text(lang).open)}</p><pre>${esc(BRAND.cli)} open</pre>`, nonce);
