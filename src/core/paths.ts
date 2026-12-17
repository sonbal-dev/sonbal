import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BRAND } from "../brand.js";

export type Paths = {
  home: string;
  config: string;
  connectors: string;
  /** User site rules for the web reader (`<home>/web/<id>.yaml`). */
  web: string;
  /** Optional modules downloaded on first use (`<home>/modules/<name>@<version>/`). */
  modules: string;
  /** The dedicated browser's own profile (`<home>/browser/profile`): its cookies and sign-ins, readable by the user only. */
  browserProfile: string;
  /** The installed browser extension's files (`<home>/extension`): the folder the user loads unpacked into their browser. */
  extensionDir: string;
  /** This install's dialog token for the extension's files (`<home>/state/extension-token`, see install.ts dialogToken). */
  extensionToken: string;
  vault: string;
  audit: string;
  auditBlobs: string;
  /** Installed plugins (`<home>/plugins/<id>`, design 3 section 8). */
  plugins: string;
  state: string;
  limits: string;
  workspace: string;
  logs: string;
  runtime: string;
  daemonJson: string;
  daemonLock: string;
  socket: string;
  notices: string;
};

/** Home folder: `<ENVPREFIX>_HOME` if set, otherwise `~/<homeDir>`. */
export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env[`${BRAND.envPrefix}_HOME`] || join(homedir(), BRAND.homeDir);
}

export function paths(home: string = homeDir()): Paths {
  const state = join(home, "state");
  const runtime = join(home, "runtime");
  return {
    home,
    config: join(home, "config.yaml"),
    connectors: join(home, "connectors"),
    web: join(home, "web"),
    modules: join(home, "modules"),
    browserProfile: join(home, "browser", "profile"),
    extensionDir: join(home, "extension"),
    extensionToken: join(state, "extension-token"),
    vault: join(home, "vault"),
    audit: join(home, "audit"),
    auditBlobs: join(home, "audit", "blobs"),
    plugins: join(home, "plugins"),
    state,
    limits: join(state, "limits"),
    workspace: join(home, "workspace"),
    logs: join(home, "logs"),
    runtime,
    daemonJson: join(state, "daemon.json"),
    daemonLock: join(state, "daemon.lock"),
    socket: join(runtime, "daemon.sock"),
    notices: join(state, "notices.jsonl"),
  };
}

export function ensureDirs(p: Paths): void {
  for (const d of [p.connectors, p.vault, p.audit, p.auditBlobs, p.state, p.limits, p.workspace, p.logs, p.runtime]) {
    mkdirSync(d, { recursive: true });
  }
}
