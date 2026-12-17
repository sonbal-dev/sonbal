// A plugin's plugin.yaml (design 3 section 8): what kind of extension it is, the file the runner loads, and the keys it
// needs (declared like a connector's credentials, kept in the vault under KEY_PREFIX + id).
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { CredentialDecl } from "../connectors/schema.js";

export const MANIFEST_FILE = "plugin.yaml";
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The vault connector id of a plugin's keys: `plugin-<id>`. */
export const KEY_PREFIX = "plugin-";
export const keyIdOf = (id: string): string => `${KEY_PREFIX}${id}`;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 120_000;

export const PLUGIN_USES = ["child_process", "worker", "addons", "wasi"] as const;
export type PluginUse = (typeof PLUGIN_USES)[number];

export interface PluginManifest {
  id: string;
  kind: "web_renderer";
  label: string;
  /** The entry file, relative to the plugin folder. */
  entry: string;
  keys: Record<string, CredentialDecl>;
  timeout_ms: number;
  /**
   * Where the plugin's requests to the site come from: "remote" (a service elsewhere, as Cloudflare's browsers) or "local"
   * (this computer's network, as a browser the plugin starts here). A site that blocked this network rests for "local" too.
   */
  network: "local" | "remote";
  /**
   * What the plugin needs beyond reading its own folder and the network, for policy.plugin_sandbox on: starting other
   * programs (a browser), worker threads, native addons, WASI. Without the sandbox everything is allowed anyway.
   */
  uses: PluginUse[];
}

const keyDecl = z.object({
  label: z.string().min(1).max(100), required: z.boolean().optional(), secret: z.boolean().optional(), help: z.string().max(500).optional(),
}).strict();

const schema = z.object({
  id: z.string().regex(PLUGIN_ID_PATTERN, "id must be 1 to 32 lowercase letters, digits and \"-\", starting with a letter or digit"),
  kind: z.literal("web_renderer", { message: "kind must be web_renderer (the only plugin kind so far)" }),
  label: z.string().min(1).max(80).optional(),
  entry: z.string().min(1),
  keys: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "key names are lowercase letters, digits and _"), keyDecl).optional(),
  timeout_ms: z.number().int().min(1_000).max(MAX_TIMEOUT_MS).optional(),
  network: z.enum(["local", "remote"]).optional(),
  uses: z.array(z.enum(PLUGIN_USES)).optional(),
}).strict();

export class ManifestError extends Error {}

/** Reads and checks `<dir>/plugin.yaml`; the entry must be a .mjs or .js file inside the folder. */
export function readManifest(dir: string, text: string): PluginManifest {
  let raw: unknown;
  try { raw = parse(text); } catch (e) { throw new ManifestError(`${MANIFEST_FILE} is not valid YAML (${(e as Error).message.split("\n")[0]})`); }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0]!;
    throw new ManifestError(`${MANIFEST_FILE}: ${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
  }
  const m = r.data;
  if (isAbsolute(m.entry) || relative(dir, join(dir, normalize(m.entry))).startsWith("..")) throw new ManifestError(`${MANIFEST_FILE}: entry must be a file inside the plugin folder`);
  if (!/\.(mjs|js)$/.test(m.entry)) throw new ManifestError(`${MANIFEST_FILE}: entry must be a .mjs or .js file (an ES module)`);
  const file = join(dir, m.entry);
  if (!existsSync(file) || !statSync(file).isFile()) throw new ManifestError(`${MANIFEST_FILE}: the entry file ${m.entry} is not in the folder`);
  return { id: m.id, kind: m.kind, label: m.label ?? m.id, entry: m.entry, keys: m.keys ?? {}, timeout_ms: m.timeout_ms ?? DEFAULT_TIMEOUT_MS, network: m.network ?? "local", uses: m.uses ?? [] };
}
