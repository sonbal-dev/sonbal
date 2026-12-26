// What a page of the admin site is given besides its data, for tests that render one without a server.
import type { Frame } from "../../src/admin/ui/frame.js";

export const frameOf = (lang: "en" | "ko", more: Partial<Frame> = {}): Frame => ({ lang, nonce: "n", at: "settings", waiting: 0, unread: 0, hub: false, full: true, ...more });
export const shell = { states: {} };
/** A To do page without anything on it. */
export const nothing = { pending: [], history: [], notices: [], rows: [], plugins: [], grants: [], extensions: 0 };
