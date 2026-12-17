// What `uninstall` removes of an install made by install.ps1 / install.sh: the program (<home>/app), its launcher
// (<home>/bin, the ~/.local/bin link) and the Node it downloaded (<home>/node), and on Windows the PATH entry the script added.
// With `purge` the whole home goes (keys, settings, audit log). Folders the running process lives in cannot be removed on
// Windows while it runs, so there a detached shell removes them a moment after this process exits.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { BRAND } from "../brand.js";

const inside = (file: string, dir: string): boolean => {
  const f = resolve(file).toLowerCase();
  const d = resolve(dir).toLowerCase();
  return f === d || f.startsWith(d + sep);
};

/** Removes the installed program (or the whole home with `purge`); `lines` says what was done. */
export function removeInstalledFiles(home: string, env: NodeJS.ProcessEnv, purge: boolean, platform: NodeJS.Platform = process.platform): { lines: string[] } {
  const lines: string[] = [];
  const dirs = (purge ? [home] : ["app", "bin", "node"].map((d) => join(home, d))).filter((d) => existsSync(d));
  const bin = join(home, "bin");
  if (platform === "win32") {
    // The PATH entry install.ps1 added (user scope).
    const ps = `$p=[Environment]::GetEnvironmentVariable('Path','User'); if ($p) { $n=($p -split ';' | Where-Object { $_ -and ($_.TrimEnd('\\') -ne '${bin.replace(/'/g, "''")}') }) -join ';'; if ($n -ne $p) { [Environment]::SetEnvironmentVariable('Path',$n,'User'); 'removed' } }`;
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    if ((r.stdout ?? "").includes("removed")) lines.push(`removed ${bin} from your PATH`);
  } else {
    const link = join(env.HOME || homedir(), ".local", "bin", BRAND.cli);
    try {
      if (lstatSync(link).isSymbolicLink() && inside(resolve(join(link, ".."), readlinkSync(link)), home)) { rmSync(link, { force: true }); lines.push(`removed ${link}`); }
    } catch { /* no link */ }
  }
  if (dirs.length === 0) { lines.push("no installed program files (not installed by the install script)"); return { lines }; }
  const busy = platform === "win32" && dirs.some((d) => inside(process.execPath, d) || inside(process.argv[1] ?? "", d));
  if (busy) {
    const rm = dirs.map((d) => `rmdir /s /q "${d}"`).join(" & ");
    spawn("cmd", ["/d", "/c", `ping -n 4 127.0.0.1 >nul & ${rm}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    lines.push(`removing ${dirs.join(", ")} in a moment (after this command exits)`);
  } else {
    for (const d of dirs) { rmSync(d, { recursive: true, force: true }); lines.push(`removed ${d}`); }
  }
  return { lines };
}
