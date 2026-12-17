// The daemon's plugins (design 3 section 8): the store, one runner per plugin (started on first use), and the plugin
// renderers in the order read_url tries them.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SonbalError } from "../core/types.js";
import type { Core } from "../core/index.js";
import { PluginRenderer } from "../web/plugin-renderer.js";
import { PluginRunner } from "./runner.js";
import { PluginStore, type InstalledPlugin } from "./store.js";

export class Plugins {
  readonly store: PluginStore;
  private readonly runners = new Map<string, { runner: PluginRunner; installed_at: string; sandboxed: boolean }>();

  constructor(private readonly core: Core, o: { host?: string } = {}) {
    this.store = new PluginStore(core.paths.plugins, join(core.paths.state, "plugins.json"), () => core.clock.now());
    this.host = o.host;
  }
  private readonly host: string | undefined;

  /** The plugin's runner; a plugin installed again (another install time) gets a new process. */
  runnerOf(p: InstalledPlugin): PluginRunner {
    const id = p.manifest.id;
    // Removed or replaced since the read listed it: no process is started for a folder that is gone.
    if (!existsSync(join(p.dir, p.manifest.entry))) throw new SonbalError("unreachable", `plugin ${id} was removed or is being replaced; read again`, { retry_in_s: 1 });
    const sandboxed = this.core.config.get().policy.plugin_sandbox === "on";
    const known = this.runners.get(id);
    // A changed policy.plugin_sandbox starts the process again under the new rule.
    if (known && known.installed_at === p.installed_at && known.sandboxed === sandboxed) return known.runner;
    void known?.runner.kill();
    const runner = new PluginRunner(id, join(p.dir, p.manifest.entry), join(this.core.paths.state, "plugins", id), this.host,
      sandboxed ? { dir: p.dir, uses: p.manifest.uses } : undefined);
    this.runners.set(id, { runner, installed_at: p.installed_at, sandboxed });
    return runner;
  }

  /** The plugin renderers: web.renderers first in its order, then the rest by install time. */
  renderers(): PluginRenderer[] {
    const { plugins } = this.store.scan();
    const first = this.core.config.get().web.renderers;
    const rank = (p: InstalledPlugin): number => { const i = first.indexOf(p.manifest.id); return i < 0 ? first.length : i; };
    return [...plugins].sort((a, b) => rank(a) - rank(b)).map((p) => new PluginRenderer(this.core, p, this));
  }

  /** Stops a removed plugin's process. */
  async stop(id: string): Promise<void> { const r = this.runners.get(id); this.runners.delete(id); await r?.runner.kill(); }

  close(): void { for (const { runner } of this.runners.values()) void runner.kill(); this.runners.clear(); }
}
