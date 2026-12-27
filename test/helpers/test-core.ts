// Shared test core: a full createCore() on a temporary home with a fixed master key, a fake fetch,
// a fake clock and a silent notifier. Never touches the repo's built-in connectors unless asked.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { createCore, type Core } from "../../src/core/index.js";
import type { MasterKeyProvider } from "../../src/core/masterkey.js";
import type { Notifier } from "../../src/core/notices.js";
import type { Paths } from "../../src/core/paths.js";
import type { CallOptions } from "../../src/core/pipeline.js";
import type { Clock, FetchLike, SessionInfo } from "../../src/core/types.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import type { ProfileOf } from "../../src/web/extension/hub.js";
import type { Renderer } from "../../src/web/render-types.js";
import { fakeClock } from "./clock.js";
import { fakeFetch, type Recorded } from "./fake-fetch.js";
import { tmpHome } from "./tmp-home.js";
import { tmpDir } from "./tmp-dir.js";

export { ECHO, ECHO2, BROKER } from "./fixtures.js";

export const TEST_SESSION: SessionInfo = { id: "test", client: "vitest", route: "local", capabilities: {} };
export const GET: CallOptions = { tool: "get", session: TEST_SESSION, mode: "get" };
export const SEND: CallOptions = { tool: "send", session: TEST_SESSION, mode: "send" };

/** The repo's connectors/ folder (built-in definitions). */
export const REPO_CONNECTORS: string = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "connectors");

const FIXED_KEY = Buffer.alloc(32, 7);
const fixedKey = (k: Buffer): MasterKeyProvider => ({ kind: "env", load: async () => k, create: async () => k });

function put(dir: string, files: Record<string, string> | undefined): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files ?? {})) {
    const f = join(dir, name);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  }
}

/** Every file under `dir`, recursively, concatenated ("" if missing). */
export function readAll(dir: string): string {
  let names: string[];
  try { names = readdirSync(dir); } catch { return ""; }
  let out = "";
  for (const n of names.sort()) {
    const f = join(dir, n);
    try {
      out += statSync(f).isDirectory() ? readAll(f) : readFileSync(f, "utf8");
    } catch { /* vanished */ }
  }
  return out;
}

/** A fetch that always throws Error(message(url, init)). */
export function throwingFetch(message: (url: string, init: { headers: Record<string, string> }) => string): FetchLike {
  return async (url, init) => { throw new Error(message(url, init)); };
}

export interface TestCoreOptions {
  fetch?: FetchLike; lookup?: LookupFn; respond?: Parameters<typeof fakeFetch>[0]; clock?: Clock; secrets?: Record<string, string>;
  user?: Record<string, string>; builtin?: Record<string, string>; builtinDir?: string; builtinModules?: Record<string, ConnectorModule>;
  config?: string; lockedVault?: boolean; home?: Paths; masterKey?: MasterKeyProvider; pluginHost?: string;
  /** How long a trade waits for a decision inside the call (default 0: needs_approval at once). */
  approvalWaitMs?: number;
  /** How often a waiting trade reports progress (default: the core default). */
  approvalProgressMs?: number;
  /** The desktop notifier (default: silent). */
  notifier?: Notifier;
  /** The web reader's renderers (default: none, so no test starts a real browser by accident). */
  renderers?: Renderer[] | ((core: Core) => Renderer[]);
  /** The profile a newly paired extension runs in (default: none, so no test reads the user's real browser profile). */
  browserProfileOf?: ProfileOf;
}

/**
 * home + masterKey reopen the same state ("restart"). Without fetch, fakeFetch(respond) is used and its requests returned.
 * secrets: "<connector>.<profile>.<field>" -> value, stored after connectors load; a field counts as secret unless the
 * connector declares `secret: false` for it.
 */
export async function testCore(o: TestCoreOptions = {}): Promise<Core & { requests: Recorded[] }> {
  const home = o.home ?? tmpHome();
  const clock = o.clock ?? fakeClock();
  put(home.connectors, o.user);
  if (o.config !== undefined) writeFileSync(home.config, o.config);
  let builtinDir = o.builtinDir;
  if (builtinDir === undefined) {
    builtinDir = tmpDir("builtin-");
    put(builtinDir, o.builtin);
  }
  const fake = o.fetch ? undefined : fakeFetch(o.respond);
  const requests: Recorded[] = fake ? fake.requests : [];
  const masterKey = o.masterKey ?? fixedKey(FIXED_KEY);
  const open = (mk: MasterKeyProvider) => createCore({
    paths: home, fetch: o.fetch ?? fake!.fetch, ...(o.lookup ? { lookup: o.lookup } : {}), clock, masterKey: mk, notifier: o.notifier ?? (async () => {}),
    builtinDir: builtinDir!, builtinModules: o.builtinModules ?? {}, approvalWaitMs: o.approvalWaitMs ?? 0,
    ...(o.approvalProgressMs !== undefined ? { approvalProgressMs: o.approvalProgressMs } : {}),
    renderers: typeof o.renderers === "function" ? o.renderers : () => (o.renderers as Renderer[] | undefined) ?? [],
    browserProfileOf: o.browserProfileOf ?? (() => undefined), ...(o.pluginHost ? { pluginHost: o.pluginHost } : {}),
  });

  let core = await open(masterKey);
  const values = Object.entries(o.secrets ?? {}).map(([id, value]) => {
    const [connector, profile, ...rest] = id.split(".");
    const field = rest.join(".");
    if (!connector || !profile || !field) throw new Error(`secret id must be <connector>.<profile>.<field>: ${id}`);
    const decl = core.registry.get(connector)?.def.credentials;
    const secret = decl && Object.hasOwn(decl, field) ? decl[field]!.secret ?? true : true;
    return { connector, profile, field, value, source: "cli" as const, secret };
  });
  if (values.length > 0) await core.vault.setAll(values);
  if (o.lockedVault) {
    await core.close();
    core = await open(fixedKey(Buffer.alloc(32, 9)));
  }
  core.rooms.faceNet = undefined;   // no test asks a real site for an icon
  return Object.assign(core, { requests });
}
