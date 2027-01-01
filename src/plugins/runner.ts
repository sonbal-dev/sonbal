// Runs one plugin in its own Node child process (design 1 decision 6, design 3 section 8): started on first use, a call
// that outlasts its limit kills the process (the next call starts a new one), and a process that exits fails its calls.
// Keys go to the child with each call only.
import { fork, type ChildProcess } from "node:child_process";
import { killTree } from "../core/kill-tree.js";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "../brand.js";
import type { PluginUse } from "./manifest.js";
import type { CallMessage, PluginErrorShape, ReadyMessage, ReplyMessage } from "./protocol.js";

/** The bundled host next to the daemon's bundle (dist/plugin-host.mjs, build.mjs). Tests bundle host.ts themselves. */
export const PLUGIN_HOST_FILE = "plugin-host.mjs";
export const defaultHostFile = (): string => join(dirname(fileURLToPath(import.meta.url)), PLUGIN_HOST_FILE);

/** A plugin's failure: what it said, masked by the caller; `cause` and `retry_in_s` when the plugin gave them. */
export class PluginCallError extends Error {
  constructor(message: string, readonly shape: PluginErrorShape & { kind: "plugin" | "timeout" | "crash" | "start" }) { super(message); }
}

/** Where a path really is. Under the permission model Node also reads every link on the way and is refused: behind one (macOS's /var, a linked home) no plugin started. */
const resolved = (p: string): string => { if (process.platform === "win32") return p; try { return realpathSync(p); } catch { return p; } };
/**
 * Node's permission model for a sandboxed plugin (policy.plugin_sandbox on): it reads the host and its own folder,
 * writes only its state folder, uses the network (a renderer fetches pages), and gets child processes, workers, addons
 * or WASI only when its plugin.yaml lists them in `uses`. Node documents this as a guard against mistakes and common
 * leaks, not as a security boundary against hostile code. Node 22 has the experimental flag and no network rule.
 */
export function sandboxArgs(host: string, dir: string, stateDir: string, uses: readonly PluginUse[], flags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags): string[] {
  const args = [flags.has("--permission") ? "--permission" : "--experimental-permission",
    `--allow-fs-read=${host}`, `--allow-fs-read=${dir}`, `--allow-fs-read=${stateDir}`, `--allow-fs-write=${stateDir}`];
  if (flags.has("--allow-net")) args.push("--allow-net");
  const flag: Record<PluginUse, string> = { child_process: "--allow-child-process", worker: "--allow-worker", addons: "--allow-addons", wasi: "--allow-wasi" };
  for (const u of uses) args.push(flag[u]);
  return args;
}

/** How long the process may take to load its entry and say it is ready. */
const START_MS = 15_000;

export class PluginRunner {
  private child: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private next = 1;
  private readonly calls = new Map<number, { child: ChildProcess; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private stderr = "";

  constructor(
    private readonly id: string, private readonly entry: string, private readonly stateDir: string, private readonly host: string = defaultHostFile(),
    /** policy.plugin_sandbox on: the process runs under Node's permission model with only these allowances. */
    private readonly sandbox?: { dir: string; uses: readonly PluginUse[] },
  ) {}

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    mkdirSync(this.stateDir, { recursive: true });
    const at = this.sandbox ? resolved : (p: string): string => p;
    const child = fork(at(this.host), [at(this.entry)], {
      // Its own state folder, not the plugin folder: a process working in a folder keeps Windows from removing it.
      cwd: at(this.stateDir), execArgv: this.sandbox ? sandboxArgs(at(this.host), at(this.sandbox.dir), at(this.stateDir), this.sandbox.uses) : [], windowsHide: true, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
      // Nothing of the daemon's environment that names its own home or keys; the plugin gets its keys per call.
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith(`${BRAND.envPrefix}_`))),
    });
    this.child = child;
    this.stderr = "";
    child.stderr?.on("data", (d: Buffer) => { this.stderr = (this.stderr + d.toString("utf8")).slice(-2000); });
    this.ready = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => { reject(new PluginCallError(`plugin ${this.id} did not start in ${START_MS / 1000} s`, { message: "start timeout", kind: "start" })); void this.kill(); }, START_MS);
      child.on("message", (raw: unknown) => {
        const m = raw as ReadyMessage | ReplyMessage;
        if ("ready" in m) { clearTimeout(t); resolve(); return; }
        const c = this.calls.get(m.id);
        if (!c) return;
        this.calls.delete(m.id);
        if (m.ok) c.resolve(m.result);
        else c.reject(new PluginCallError(m.error?.message ?? "the plugin failed", { ...(m.error ?? { message: "failed" }), kind: "plugin" }));
      });
      child.on("exit", (code, sig) => {
        clearTimeout(t);
        const why = `plugin ${this.id} stopped (${sig ?? `exit code ${code}`})${this.stderr.trim() ? `: ${lastLine(this.stderr)}` : ""}`;
        reject(new PluginCallError(why, { message: why, kind: "start" }));
        for (const [id, c] of this.calls) {
          if (c.child !== child) continue;   // a call of the process that replaced this one
          this.calls.delete(id);
          c.reject(new PluginCallError(why, { message: why, kind: "crash" }));
        }
        if (this.child === child) { this.child = undefined; this.ready = undefined; }
      });
      child.on("error", () => { /* exit follows */ });
    });
    this.ready.catch(() => { /* reported to the caller */ });
    return this.ready;
  }

  /** Calls `method` with `params` and this call's keys; rejects with PluginCallError. */
  async call(method: "render", params: unknown, keys: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    await this.start();
    signal?.throwIfAborted();   // the read ended while the process started
    const child = this.child;
    if (!child) throw new PluginCallError(`plugin ${this.id} is not running`, { message: "not running", kind: "crash" });
    const id = this.next++;
    return new Promise<unknown>((resolve, reject) => {
      const done = (): void => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); };
      const t = setTimeout(() => {
        this.calls.delete(id);
        done();
        reject(new PluginCallError(`plugin ${this.id} did not answer in ${Math.round(timeoutMs / 1000)} s; it was restarted`, { message: "timeout", kind: "timeout" }));
        void this.kill();   // a hung plugin may hold anything: the next call gets a fresh process
      }, timeoutMs);
      const onAbort = (): void => {
        this.calls.delete(id);
        done();
        try { child.send({ id, cancel: true }); } catch { /* gone */ }
        reject(signal!.reason instanceof Error ? signal!.reason : Object.assign(new Error("the read was cancelled"), { name: "AbortError" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.calls.set(id, { child, resolve: (v) => { done(); resolve(v); }, reject: (e) => { done(); reject(e); } });
      child.send({ id, method, params, keys, stateDir: this.sandbox ? resolved(this.stateDir) : this.stateDir } satisfies CallMessage);
    });
  }

  /** Stops the process; resolves once it has exited (at most 5 s), so its files can be removed. */
  kill(): Promise<void> {
    const c = this.child;
    this.child = undefined;
    this.ready = undefined;
    // On Windows kill() ends the host only; what the plugin started (a browser) would stay: killTree ends the tree.
    return c ? killTree(c) : Promise.resolve();
  }

  get running(): boolean { return this.child !== undefined; }
}

const lastLine = (s: string): string => s.trim().split(/\r?\n/).pop()!.slice(0, 300);
