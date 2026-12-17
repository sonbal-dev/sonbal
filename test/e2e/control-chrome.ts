// Branded Chrome for the browser-control e2e: started here on a temporary profile with --remote-debugging-pipe and
// --enable-unsafe-extension-debugging, the extension loaded with Extensions.loadUnpacked. On the pipe the test sends
// Browser.getVersion, Extensions.loadUnpacked and Target.getTargets, and never attaches to a page target: a Playwright
// launch (or any page attachment) would attach every tab and answer their dialogs, which is the gate's job under test.
//
// What the test must read from the browser itself (a tab's muted state, which window holds which tab, the pass window
// and its holder tab) it reads from the extension's own service worker (`worker`): a session on that worker target only,
// never on a page. It is attached once and kept, and detached before the daemon-stop case reads attachedTargets().
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

export interface PipeAnswer { result?: any; error?: { message: string } }

export interface TargetInfo { targetId: string; type: string; url: string; title: string; attached: boolean }

export interface ControlChrome {
  readonly pid: number | undefined;
  readonly profile: string;
  /** The extension's id once loaded. */
  extensionId: string;
  /** True while the process runs. */
  running(): boolean;
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<PipeAnswer>;
  /** Target.getTargets: every target of the browser. */
  targets(): Promise<TargetInfo[]>;
  /** The page targets some client (here: the extension's chrome.debugger) is attached to. */
  attachedTargets(): Promise<TargetInfo[]>;
  /** Evaluates `expression` (awaited, by value) in the extension's service worker. */
  worker(expression: string): Promise<any>;
  /** Detaches from the service worker (it is attached again on the next worker()). */
  leaveWorker(): Promise<void>;
  close(): Promise<void>;
}

export interface ControlChromeOptions {
  exe: string;
  profile: string;
  /** More command-line arguments (host-resolver rules, Safe Browsing's test switch, the UI language). */
  args?: string[];
  /** The profile's Default/Preferences before the start (HTTPS-First's balanced mode, content settings). */
  preferences?: Record<string, unknown>;
  /** The first tab's address: the user's own tab, which no session may see. */
  firstUrl?: string;
}

/** Starts branded Chrome over the DevTools pipe on `o.profile`. Nothing is attached; call loadExtension next. */
export function startControlChrome(o: ControlChromeOptions): ControlChrome {
  if (o.preferences) {
    mkdirSync(join(o.profile, "Default"), { recursive: true });
    writeFileSync(join(o.profile, "Default", "Preferences"), JSON.stringify(o.preferences));
  }
  const proc: ChildProcess = spawn(o.exe, [
    `--user-data-dir=${o.profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    "--no-first-run", "--no-default-browser-check", ...(o.args ?? []), o.firstUrl ?? "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const toChrome = proc.stdio[3] as Writable;
  const fromChrome = proc.stdio[4] as Readable;
  const waiting = new Map<number, (m: PipeAnswer) => void>();
  let buf = "";
  let seq = 0;
  fromChrome.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    for (let i; (i = buf.indexOf("\0")) >= 0;) {
      const m = JSON.parse(buf.slice(0, i)) as { id?: number } & PipeAnswer;
      buf = buf.slice(i + 1);
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); }
    }
  });
  fromChrome.on("error", () => {});
  toChrome.on("error", () => {});
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<PipeAnswer> => {
    if (proc.exitCode !== null) return Promise.resolve({ error: { message: "the browser exited" } });
    return new Promise((r) => {
      const id = ++seq;
      waiting.set(id, r);
      toChrome.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  };
  const targets = async (): Promise<TargetInfo[]> => ((await send("Target.getTargets")).result?.targetInfos ?? []) as TargetInfo[];
  let workerSession: string | undefined;
  const c: ControlChrome = {
    pid: proc.pid, profile: o.profile, extensionId: "", send, targets,
    running: () => proc.exitCode === null,
    async attachedTargets() { return (await targets()).filter((t) => t.type === "page" && t.attached); },
    async worker(expression) {
      if (!workerSession) {
        let id: string | undefined;
        for (let i = 0; i < 80 && !id; i++) {
          id = (await targets()).find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${c.extensionId}/`))?.targetId;
          if (!id) await sleep(250);
        }
        if (!id) throw new Error("the extension's service worker is not running");
        workerSession = (await send("Target.attachToTarget", { targetId: id, flatten: true })).result?.sessionId as string | undefined;
        if (!workerSession) throw new Error("could not attach to the extension's service worker");
      }
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, workerSession);
      if (r.error) throw new Error(r.error.message);
      if (r.result?.exceptionDetails) throw new Error(`worker: ${JSON.stringify(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text)}`);
      return r.result?.result?.value;
    },
    async leaveWorker() {
      if (!workerSession) return;
      const s = workerSession;
      workerSession = undefined;
      await send("Target.detachFromTarget", { sessionId: s });
    },
    async close() {
      if (proc.exitCode === null) {
        await Promise.race([send("Browser.close"), sleep(5_000)]);
        await Promise.race([exited, sleep(10_000)]);
      }
      if (proc.exitCode === null) proc.kill();
    },
  };
  return c;
}

/** Loads the unpacked extension in `dir` over the pipe: its id, or the browser's error. */
export async function loadExtension(c: ControlChrome, dir: string): Promise<string> {
  const r = await c.send("Extensions.loadUnpacked", { path: dir });
  if (r.error || typeof r.result?.id !== "string") throw new Error(`Extensions.loadUnpacked: ${r.error?.message ?? "no id"}`);
  c.extensionId = r.result.id;
  return c.extensionId;
}
