// What the browser control files share: a raw CDP client that ignores dialogs, and what the desktop allows.
import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../../src/core/paths.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { CdpClient } from "../helpers/cdp-client.js";
import { client, sleep } from "./helpers.js";

export const chrome = findBrowser();
export const NO_CHROME = chrome?.kind !== "chrome" ? "no Google Chrome on this computer (branded Chrome is what users run)" : "";

/** True while the Windows desktop is locked (LogonUI runs): UI Automation cannot press then. */
export function desktopLocked(): boolean {
  if (process.platform !== "win32") return false;
  try {
    return execFileSync("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], { encoding: "utf8", windowsHide: true }).includes("LogonUI.exe");
  } catch { return false; }
}
export const uiaSkip = (): string => (process.platform !== "win32" ? "UI Automation is Windows only" : desktopLocked() ? "the desktop is locked: left for the user" : "");

/** Every line of the home's daemon logs. */
export const logText = (home: string): string => {
  const dir = paths(home).logs;
  try { return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n"); } catch { return ""; }
};

// ---- a raw CDP client that ignores dialogs, timing every call ----------------------------------------------------

export interface Tab { targetId: string; sessionId: string }

export class Raw {
  readonly calls: { method: string; ms: number }[] = [];
  private constructor(readonly c: CdpClient) {}
  static async connect(endpoint: string): Promise<Raw> { return new Raw(await CdpClient.connect(endpoint)); }
  get longest(): number { return Math.max(0, ...this.calls.map((x) => x.ms)); }
  get events(): CdpClient["events"] { return this.c.events; }
  async send(method: string, params?: object, sessionId?: string): Promise<any> {
    const t = Date.now();
    try {
      return await this.c.send(method, params, sessionId);
    } catch (e) {
      throw new Error(`${method}: ${e instanceof Error ? e.message : String(e)}`);
    } finally { this.calls.push({ method, ms: Date.now() - t }); }
  }
  /** A new tab of the session at `url`, attached (flat). */
  async tab(url: string): Promise<Tab> {
    const { targetId } = await this.send("Target.createTarget", { url });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async attach(targetId: string): Promise<Tab> {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async eval(t: Tab, expression: string, o: { gesture?: boolean } = {}): Promise<any> {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, ...(o.gesture ? { userGesture: true } : {}) }, t.sessionId);
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result?.value;
  }
  /** Polls `expression` until `ok` holds for its value: the value. */
  async until(t: Tab, expression: string, ok: (v: any) => boolean, ms = 15_000): Promise<any> {
    const end = Date.now() + ms;
    let last: unknown;
    for (;;) {
      try { last = await this.eval(t, expression); if (ok(last)) return last; } catch (e) { last = e instanceof Error ? e.message : e; }
      if (Date.now() > end) throw new Error(`${expression}: still ${JSON.stringify(last)} after ${ms} ms`);
      await sleep(150);
    }
  }
  close(): void { this.c.close(); }
}

export const ready = (r: Raw, t: Tab): Promise<unknown> => r.until(t, "document.readyState", (v) => v === "complete");

/** A field number: printed, and appended to CONTROL_E2E_FIELD_OUT when set (vitest keeps a passing test's output to itself). */
export function field(line: string): void {
  console.log(`[field] ${line}`);
  const out = process.env.CONTROL_E2E_FIELD_OUT;
  if (out) appendFileSync(out, `${new Date().toISOString()} ${line}\n`);
}
