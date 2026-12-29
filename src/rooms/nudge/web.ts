// The line in a chat that has an address: a tab of its own in the user's browser, at the back, closed afterwards. The
// address says which conversation it is, so one that leads elsewhere (a sign-in page, another chat) gets nothing.
import { randomBytes } from "node:crypto";
import type { Envelope } from "../../core/types.js";
import { isRecord } from "../../core/util.js";
import { readAnswer, type NudgeAnswer } from "./spec.js";

/** Runs one browser tool in the session kept for this. */
export type BrowserTool = (tool: "browser_tabs" | "browser_run", args: Record<string, unknown>) => Promise<Envelope>;

/** Runs in the browser tool (page, args). A box is the last one a person could type in: the search field stands above it. */
const CODE = `const at = (u) => { const x = new URL(u); return x.origin + x.pathname.replace(/\\/$/, ""); };
const no = (why) => ({ ok: false, why });
const box = page.locator('textarea:visible, [contenteditable="true"]:visible, [role="textbox"]:visible').last();
try { await box.waitFor({ timeout: 25000 }); } catch { return no("no_box"); }
await page.waitForTimeout(1200);
if (at(page.url()) !== at(args.url)) return no("other_chat");
const words = () => box.evaluate((e) => ("value" in e ? e.value : e.innerText).trim());
const had = await words();
if (had !== "" && had !== args.line) return no("draft");
await box.fill(args.line);
if (await words() !== args.line) { await box.fill(""); return no("not_as_written"); }
await box.press("Enter");
for (let i = 0; i < 20; i++) { await page.waitForTimeout(200); if (await words() === "") { await page.waitForTimeout(1500); return { ok: true, chat: "" }; } }
if (await words() === args.line) { await box.fill(""); return no("not_sent"); }
return { ok: true, chat: "", unsure: true };`;

export async function sayInWeb(url: string, line: string, tool: BrowserTool): Promise<NudgeAnswer> {
  const session = `rooms_${randomBytes(4).toString("hex")}`, failed = (e: Envelope): NudgeAnswer => ({ ok: false, why: e.cause === "no_browser" || e.cause === "blocked_by_policy" ? "no_browser" : "failed", ...(typeof e.error === "string" ? { detail: e.error.slice(0, 200) } : {}) });
  try {
    const open = await tool("browser_tabs", { action: "new", url, session });
    if (!open.ok) return failed(open);
    const r = await tool("browser_run", { code: CODE, args: { url, line }, session, timeout_s: 60 });
    if (!r.ok) return failed(r);
    return readAnswer(isRecord(r.data) ? { ...r.data } : undefined);
  } finally { await tool("browser_tabs", { action: "end", session }).catch(() => undefined); }
}
