// The extension's dialog token (see DIALOG_TOKEN_SLOT). No imports: the dialogs content script bundles this file into
// every page's own world, and nothing there may name the product.

/**
 * The slot in the built dialogs.js and background.js that installing the files fills with this install's dialog token
 * (install.ts). A copy that was not installed keeps the slot, which isDialogToken refuses, so it marks and answers nothing.
 */
export const DIALOG_TOKEN_SLOT = "@@DIALOG_TOKEN@@";
/**
 * The slot that installing fills with the key the page keeps its dialog list under: `_` and the last 12 digits of the
 * install's token (install.ts). A slot of its own, not a slice of DIALOG_TOKEN_SLOT in the code: a bundler that
 * evaluated that slice would fix the key before the token is filled in.
 */
export const DIALOG_KEY_SLOT = "@@DIALOG_KEY@@";
/** The key a token's install fills DIALOG_KEY_SLOT with. */
export const dialogKeyOf = (token: string): string => `_${token.slice(-12)}`;
/** A dialog token: 24 hex digits, random per install, kept in the home. Never compare with DIALOG_TOKEN_SLOT (installing replaces every copy of it). */
export const isDialogToken = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{24}$/.test(v);
