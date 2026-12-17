// The hub's own browser as another OS user (B5 Task 6, design 5 9.5 and 10.4, J15). In the :browser image the daemon runs
// as `node` and starts Chromium through one sudo rule as `sonbal-browser`, a user that cannot read the vault, the master
// key or the config in the data folder. Only the browser's folder is shared (group-owned; the folder itself 3770, sticky,
// so the browser's user cannot replace the daemon's entries in it). The daemon's own files stay in its state folder.
import { execFile } from "node:child_process";
import { chmodSync, chownSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRAND } from "../../brand.js";
import { SonbalError } from "../../core/types.js";

/** The user the browser runs as (set by the :browser image); unset: the browser runs as the daemon's own user. */
export const RUN_AS_ENV = `${BRAND.envPrefix}_BROWSER_RUN_AS`;

/** The root-owned launcher the sudo rule allows: it starts Chromium with the arguments it is given. */
export const LAUNCHER = `/usr/local/bin/${BRAND.cli}-chromium`;
/** The browser the launcher starts (docker/sonbal-chromium); web.browser.path does not change it. */
export const LAUNCHED_BROWSER = "/usr/bin/chromium";
/** The root-owned stop helper the same sudo rule allows: run as the browser's user, it ends that user's processes only. */
export const STOP_HELPER = `/usr/local/bin/${BRAND.cli}-chromium-stop`;

/** Under run-as, files the daemon makes are its own from the first one on (the vault, config migrations, logs). */
export function restrictUmask(env: NodeJS.ProcessEnv, umask: (mask: number) => number = (m) => process.umask(m)): void {
  if (env[RUN_AS_ENV] !== undefined && env[RUN_AS_ENV] !== "") umask(0o077);
}

/**
 * Where the browser's downloads folder for a run is made, and its mode. Under run-as the browser's user must write it: a
 * group folder (2770) in the shared browser folder (whose setgid bit gives it the group); otherwise a private temp folder.
 */
export function downloadsPlace(env: NodeJS.ProcessEnv, profile: string, temp: string): { parent: string; mode: number } {
  if (env[RUN_AS_ENV] !== undefined && env[RUN_AS_ENV] !== "") return { parent: dirname(profile), mode: 0o2770 };
  return { parent: temp, mode: 0o700 };
}

/**
 * Writes a file of the daemon's own, never through a link planted at its name (O_NOFOLLOW where the platform has it): a
 * link there fails with ELOOP instead of writing into what it points to.
 */
export function writeOwnFile(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

/** Whether a process is there: one this user may not signal (EPERM, as sudo or the browser's user's) still is. */
export function isAlive(pid: number, kill: (pid: number, signal: 0) => unknown = (p, s) => process.kill(p, s)): boolean {
  try { kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; }
}

export interface EndRunAsDeps {
  kill(pid: number, signal: NodeJS.Signals): void;
  alive(pid: number): boolean;
  /** Runs the stop helper as `user`. */
  stop(user: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

const realEndDeps: EndRunAsDeps = {
  kill: (pid, signal) => { process.kill(pid, signal); },
  alive: (pid) => isAlive(pid),
  stop: (user) => new Promise((r) => { execFile("sudo", ["-n", "-u", user, STOP_HELPER], { timeout: 5_000 }, () => r()); }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Ends a browser started through sudo (`pid` is sudo's). SIGKILL would stop sudo alone and leave the browser (another user's
 * process, which the daemon cannot signal) running with the profile locked; SIGTERM is relayed by sudo to the browser. A
 * browser that has not ended within `waitMs` is ended by the stop helper, then sudo by SIGKILL.
 */
export async function endRunAsBrowser(pid: number, user: string, waitMs: number, deps: EndRunAsDeps = realEndDeps): Promise<void> {
  try { deps.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  for (let waited = 0; deps.alive(pid) && waited < waitMs; waited += 100) await deps.sleep(100);
  if (!deps.alive(pid)) return;
  await deps.stop(user);
  try { deps.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

const MASTER_KEY_VARIABLES = [`${BRAND.envPrefix}_MASTER_KEY`, `${BRAND.envPrefix}_MASTER_KEY_FILE`];
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * What to spawn for the browser. The env never holds the master key variables, whether or not run-as is set. With run-as,
 * the browser starts through `sudo -n -C 5 -u <user> <launcher>`: -C 5 keeps file descriptors 3 and 4 (the DevTools
 * pipe) open for the command, which the image's sudoers file allows for this one command (closefrom_override).
 */
export function browserLaunchCommand(exe: string, args: string[], env: NodeJS.ProcessEnv): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of MASTER_KEY_VARIABLES) delete clean[name];
  const user = env[RUN_AS_ENV];
  if (user === undefined || user === "") return { file: exe, args, env: clean };
  if (!USER_NAME.test(user)) throw new SonbalError("bad_request", `${RUN_AS_ENV} must be a plain user name (got ${JSON.stringify(user)})`);
  return { file: "sudo", args: ["-n", "-C", "5", "-u", user, LAUNCHER, ...args], env: clean };
}

export interface SharedProfileOps {
  chmod(path: string, mode: number): void;
  chown(path: string, gid: number): void;
  /** The group id of a group name, or undefined. */
  gidOf(group: string): number | undefined;
}

const realOps: SharedProfileOps = {
  chmod: (p, mode) => chmodSync(p, mode),
  chown: (p, gid) => chownSync(p, -1, gid),
  gidOf: (group) => {
    try {
      for (const line of readFileSync("/etc/group", "utf8").split("\n")) {
        const [name, , gid] = line.split(":");
        if (name === group && gid !== undefined && /^\d+$/.test(gid)) return Number(gid);
      }
    } catch { /* no group file */ }
    return undefined;
  },
};

/** The marker of a finished walk: in the daemon's own state folder, where the browser's user cannot write. */
const markerOf = (dir: string): string => join(dirname(dir), "state", "browser-shared-group");

/** Whether `dir` was already given to `group` by prepareSharedProfile. */
export function sharedProfileReady(dir: string, group: string): boolean {
  try { return readFileSync(markerOf(dir), "utf8").trim() === group; } catch { return false; }
}

/**
 * The folder the browser shares with the daemon. On every start the data folder becomes 0711 (the browser's user may pass
 * through it, not list it) and its other entries owner-only. Once (a marker records it), `dir` and everything under it get
 * the group: `dir` itself mode 3770 (sticky: the browser's user cannot replace the daemon's entries), the folders under it
 * 2770, the files group read and write. A volume whose files this user does not own fails with a clear message.
 */
export function prepareSharedProfile(dir: string, group: string, ops: SharedProfileOps = realOps): void {
  const gid = ops.gidOf(group);
  if (gid === undefined) throw new SonbalError("unreachable", `the hub's browser cannot share its profile: there is no group ${group} (the :browser image creates it)`);
  mkdirSync(dir, { recursive: true });   // a new volume has no browser folder yet
  const home = dirname(dir);
  ops.chmod(home, 0o711);
  // Everything else in the home (the vault, a key file, the config, the logs) is closed to the group and to others, on
  // every start: an entry an upgrade wrote or replaced since the last start is closed too.
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    const path = join(home, entry.name);
    if (path === dir || entry.isSymbolicLink()) continue;
    ops.chmod(path, entry.isDirectory() ? 0o700 : lstatSync(path).mode & 0o700);
  }
  if (sharedProfileReady(dir, group)) {
    ops.chmod(dir, 0o3770);   // a folder shared before the sticky bit gets it
    return;
  }
  const walk = (path: string, directory: boolean): void => {
    try {
      ops.chown(path, gid);
      ops.chmod(path, directory ? (path === dir ? 0o3770 : 0o2770) : (lstatSync(path).mode & 0o777) | 0o660);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") {
        throw new SonbalError("unreachable", `the hub's browser folder ${path} is not owned by this user, so it cannot be shared with the browser's group ${group}: give the volume's browser folder to this user once (chown -R) and start again`);
      }
      throw e;
    }
    if (!directory) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      walk(join(path, entry.name), entry.isDirectory());
    }
  };
  walk(dir, true);
  rmSync(join(dir, ".shared-group"), { force: true });   // an earlier version's marker, in the shared folder
  mkdirSync(dirname(markerOf(dir)), { recursive: true, mode: 0o700 });
  writeOwnFile(markerOf(dir), `${group}\n`);
}
