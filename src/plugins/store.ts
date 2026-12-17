// Installed plugins (design 3 section 8): the folders under paths.plugins, and when each was installed and confirmed
// (`state/plugins.json`). The folder is read on every list, so a plugin added by `plugin add` is seen at once.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeDurable } from "../core/durable.js";
import { MANIFEST_FILE, ManifestError, readManifest, type PluginManifest } from "./manifest.js";

/** A plugin folder holds at most this much (its own node_modules included). */
export const MAX_PLUGIN_BYTES = 300 * 1024 * 1024;

export interface InstalledPlugin { manifest: PluginManifest; dir: string; installed_at: string; confirmed_at?: string }
export interface BrokenPlugin { id: string; dir: string; error: string }

interface StateFile { [id: string]: { installed_at: string; confirmed_at?: string } }

export class PluginStore {
  constructor(private readonly root: string, private readonly stateFile: string, private readonly now: () => number = Date.now) {}

  private state(): StateFile {
    try { const s = JSON.parse(readFileSync(this.stateFile, "utf8")) as unknown; return typeof s === "object" && s !== null ? s as StateFile : {}; } catch { return {}; }
  }

  private save(s: StateFile): void { mkdirSync(dirname(this.stateFile), { recursive: true }); writeDurable(this.stateFile, `${JSON.stringify(s, null, 2)}\n`); }

  /** Installed plugins by install time, and the folders whose plugin.yaml does not load. */
  scan(): { plugins: InstalledPlugin[]; broken: BrokenPlugin[] } {
    const plugins: InstalledPlugin[] = [], broken: BrokenPlugin[] = [];
    if (!existsSync(this.root)) return { plugins, broken };
    const st = this.state();
    for (const name of readdirSync(this.root).sort()) {
      const dir = join(this.root, name);
      try {
        // A folder that went away while listing (another install's), or a broken link: not a plugin.
        if (!statSync(dir).isDirectory()) continue;
      } catch { continue; }
      try {
        const m = readManifest(dir, readFileSync(join(dir, MANIFEST_FILE), "utf8"));
        if (m.id !== name) throw new ManifestError(`its id is ${m.id}, but the folder is ${name}`);
        const s = st[name];
        plugins.push({ manifest: m, dir, installed_at: s?.installed_at ?? new Date(statSync(dir).mtimeMs).toISOString(), ...(s?.confirmed_at ? { confirmed_at: s.confirmed_at } : {}) });
      } catch (e) {
        broken.push({ id: name, dir, error: e instanceof Error ? e.message : String(e) });
      }
    }
    plugins.sort((a, b) => a.installed_at.localeCompare(b.installed_at) || a.manifest.id.localeCompare(b.manifest.id));
    return { plugins, broken };
  }

  get(id: string): InstalledPlugin | undefined { return this.scan().plugins.find((p) => p.manifest.id === id); }

  /** The id in `from`'s plugin.yaml, or undefined when it does not load (install says why). */
  peekId(from: string): string | undefined {
    try { return readManifest(from, readFileSync(join(from, MANIFEST_FILE), "utf8")).id; } catch { return undefined; }
  }

  /** Copies `from` (a folder with plugin.yaml) in as `<root>/<id>`. `replace`: an installed one of that id is replaced (it stays confirmed). */
  install(from: string, replace = false): { plugin: InstalledPlugin; replaced: boolean } {
    if (!existsSync(join(from, MANIFEST_FILE))) throw new ManifestError(`${from} has no ${MANIFEST_FILE}`);
    const m = readManifest(from, readFileSync(join(from, MANIFEST_FILE), "utf8"));
    const size = folderBytes(from);
    if (size > MAX_PLUGIN_BYTES) throw new ManifestError(`the folder is ${Math.round(size / 1048576)} MB; a plugin may be at most ${MAX_PLUGIN_BYTES / 1048576} MB`);
    const dir = join(this.root, m.id);
    const replaced = existsSync(dir);
    if (replaced && !replace) throw new ManifestError(`a plugin named ${m.id} is installed; remove it first or add with --replace`);
    // Copied next to the plugins folder (a read never lists it there), then renamed in: a read sees the old plugin or
    // the new one, never half of one.
    mkdirSync(this.root, { recursive: true });
    const staging = `${this.root}.staging`;
    mkdirSync(staging, { recursive: true });
    const tmp = join(staging, `${m.id}-${process.pid}-${this.now()}`);
    const old = `${tmp}-old`;
    cpSync(from, tmp, { recursive: true });
    if (replaced) renameSync(dir, old);
    renameSync(tmp, dir);
    rmSync(old, { recursive: true, force: true });
    const st = this.state();
    st[m.id] = { installed_at: new Date(this.now()).toISOString(), ...(replaced && st[m.id]?.confirmed_at ? { confirmed_at: st[m.id]!.confirmed_at! } : {}) };
    this.save(st);
    return { plugin: this.get(m.id)!, replaced };
  }

  remove(id: string): boolean {
    const dir = join(this.root, id);
    const had = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    const st = this.state();
    if (id in st) { delete st[id]; this.save(st); }
    return had;
  }

  confirm(id: string): InstalledPlugin {
    const p = this.get(id);
    if (!p) throw new ManifestError(`no plugin named ${id} is installed`);
    const st = this.state();
    st[id] = { installed_at: p.installed_at, confirmed_at: new Date(this.now()).toISOString() };
    this.save(st);
    return this.get(id)!;
  }
}

function folderBytes(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) n += folderBytes(p);
    else if (e.isFile()) n += statSync(p).size;
    if (n > MAX_PLUGIN_BYTES) return n;
  }
  return n;
}
