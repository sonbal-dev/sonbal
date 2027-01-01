// describe: everything an agent needs to use one connector: credentials (never values), profiles, limits, tools, examples.
import type { CatalogEntry, CatalogInfo } from "../../connectors/api.js";
import { catalogGroups, searchCatalog } from "../../connectors/catalog.js";
import type { RemoteTool } from "../../server/mcp-remote.js";
import { sourceOrder } from "../../connectors/bundle.js";
import type { LoadedConnector } from "../../connectors/registry.js";
import type { InputField } from "../../connectors/schema.js";
import type { Core } from "../../core/index.js";
import { keyExpiries } from "../../core/key-expiry.js";
import type { Envelope } from "../../core/types.js";
import { BRAND } from "../../brand.js";
import { takes } from "../../mcp-ext/schema-check.js";
import type { ToolSpec, Toolset } from "../toolset.js";
import { DEFAULT_PROFILE, fail } from "./common.js";
import { memberNeedingKeys, membersOf, profileEntries, unknownConnector, usageOf } from "./common.js";

const PLACEHOLDER: Record<string, unknown> = { string: "<value>", number: 0, integer: 0, boolean: true, array: [], object: {} };

/** An example argument object with the required inputs filled by placeholders. */
function exampleArgs(input: Record<string, InputField> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(input ?? {})) {
    if (!f.required) continue;
    const t = Array.isArray(f.type) ? f.type[0] : f.type;
    out[name] = f.enum?.[0] ?? PLACEHOLDER[t as string] ?? "<value>";
  }
  return out;
}

type ToolInfo = { name: string; description: string; effect: string; input: Record<string, InputField> } | { name: string; description: string; effect: string; takes: string; input_schema: string } | { name: string; summary: string; effect: string; args: string[] };

/** A hub: an MCP server on attached PCs, its PCs and tools; with a tool, that tool's input schema. */
function describeRemote(id: string, remote: RemoteTool[], toolArg: string | undefined): Envelope {
  const pcs = [...new Map(remote.map((r) => [r.node.id, { name: r.node.name, online: r.node.online, ...(r.node.last_seen !== undefined ? { last_seen: new Date(r.node.last_seen).toISOString() } : {}) }])).values()];
  if (toolArg !== undefined) {
    const t = remote.find((r) => r.name === toolArg || r.tool === toolArg);
    if (!t) return { ok: false, cause: "bad_request", error: `${id} has no tool ${toolArg}`, next_steps: [`describe("${id}") lists its tools`] };
    return { ok: true, data: { id, kind: "mcp", on_pcs: pcs, tool: { name: t.name, server_name: t.tool, description: t.description, effect: t.effect, listed: t.listed, input_schema: t.inputSchema, how: `use("${t.name}", {..., node: "<PC>"})` } } };
  }
  const tools = [...new Map(remote.map((r) => [r.name, { name: r.name, description: r.description, effect: r.effect, listed: r.listed, pcs: remote.filter((x) => x.name === r.name).map((x) => x.node.name) }])).values()];
  return { ok: true, data: { id, kind: "mcp", on_pcs: pcs, tools, how: `use("<name>", {args, node: "<PC>"}) runs a tool on that PC (default: the one this session last used); a PC that is off is never replaced by another.` } };
}

/** The inputs of a server's tool in one line. Searched for, its tools came with "input": {}, as if they took none (2027-01-01). */
const inputsOf = (schema: object): string => takes(schema, {}).replace(/^it takes /, "") || "nothing";

/** An external MCP server: its state, its tools (effect, listed), and one tool's whole input schema when asked. */
function describeMcp(core: Core, c: LoadedConnector, exposed: Array<{ name: string; tool: string }>, toolArg: string | undefined): Envelope {
  const { def } = c;
  const entry = core.mcpCatalog.get(def.id);
  const tools = exposed.map((e) => {
    const t = c.module.tools?.[e.tool];
    return { name: e.name, ...(t?.mcp && t.mcp.tool !== e.tool ? { server_name: t.mcp.tool } : {}), description: t?.description ?? "", effect: t?.effect ?? "write", listed: t?.mcp?.listed === true,
      // One in the client's tool list has its inputs there.
      ...(t?.mcp && !t.mcp.listed ? { takes: inputsOf(t.mcp.schema) } : {}) };
  });
  const usable = core.registry.usable(def.id);
  const base = {
    id: def.id, kind: def.kind, usable, title: def.title, category: def.category, docs: def.docs, notes: def.notes,
    trust: "user", source: c.source, transport: def.transport,
    server: { ...core.mcp.state(def.id), ...(core.mcpCatalog.needsConfirm(def.id) ? { waiting_confirmation: true } : {}) },
    ...(entry?.error !== undefined ? { tools_error: entry.error } : {}),
    ...(entry ? { tools_fetched_at: new Date(entry.fetched_at).toISOString() } : {}),
    timeout_s: def.timeout_s ?? 60, idle_minutes: def.idle_minutes ?? 0, remote: def.remote !== false,
    credentials: Object.entries(def.credentials ?? {}).map(([field, d]) => ({ field, label: d.label, required: d.required !== false })),
    effects: def.effects ?? [], exclude: def.exclude ?? [],
  };
  if (toolArg !== undefined) {
    const e = exposed.find((x) => x.name === toolArg) ?? exposed.find((x) => c.module.tools?.[x.tool]?.mcp?.tool === toolArg);
    const t = e ? c.module.tools?.[e.tool] : undefined;
    if (!e || !t?.mcp) {
      return { ok: false, cause: "bad_request", error: `${def.id} has no tool ${toolArg}${def.exclude?.includes(toolArg) ? " (it is excluded by the definition)" : ""}`, next_steps: [`describe("${def.id}") lists its tools`] };
    }
    const own = new Set(Object.keys((t.mcp.schema as { properties?: object }).properties ?? {}));
    const shadowed = ["fields", "where", "fmt", "max_chars", "save", "offset"].filter((k) => own.has(k));
    return {
      ok: true,
      data: {
        ...base, tool: {
          name: e.name, server_name: t.mcp.tool, description: t.description, effect: t.effect ?? "write", listed: t.mcp.listed,
          input_schema: t.mcp.schema,
          view_options: ["fields", "where", "fmt", "max_chars", "save", ...(t.effect === "read" ? ["offset"] : [])].filter((k) => !own.has(k)),
          ...(shadowed.length ? { note: `the tool's own ${shadowed.join(", ")} replace${shadowed.length === 1 ? "s" : ""} the view option of that name` } : {}),
          how: `use("${e.name}", {...})`,
        },
      },
    };
  }
  return {
    ok: true,
    ...(!usable ? { next_steps: [`secret_request("${def.id}") asks the user for the keys.`] } : {}),
    data: { ...base, tools, how: `use("<name>", {args}) runs a tool; describe("${def.id}", "<name>") shows its input schema. Tools with listed: true are in your tool list.` },
  };
}

/** A bundle has no hosts or keys of its own: it shows its members, which hold them, and its tools. */
function describeBundle(core: Core, c: LoadedConnector, tools: ToolInfo[], first: { name: string; tool: string } | undefined): Envelope {
  const { def } = c;
  const usable = core.registry.usable(def.id);
  const keysFor = usable ? undefined : memberNeedingKeys(core, def);
  const use = c.module.sourceUse ?? { ordered: true, how: "" };
  const entry = def.category !== undefined ? `sources.${def.category}` : "sources.<category>";
  // The configured order as the bundle's tools will use it: members only, the rest in sources_ignored.
  const conf = core.config.get().sources;
  const configured = def.category !== undefined && Object.hasOwn(conf, def.category);
  const order = use.ordered && configured ? sourceOrder((m) => core.registry.get(m)?.def, conf, def.id, def.category!, []) : undefined;
  const sourceText = use.ordered
    ? `${use.how ? `${use.how} ` : ""}Its tools try their sources (members only) in order and answer from the first that succeeds; a source that failed or was skipped before is named in tried. `
      + `${entry} in the config file changes the order.`
    : `${use.how} ${entry} in the config file has no effect on this bundle.`;
  const warnings = !use.ordered && configured
    ? [`${entry} is set in the config file but has no effect: ${def.id} does not read its members in a configured order (see source_order).`]
    : undefined;
  return {
    ok: true,
    ...(keysFor !== undefined ? { next_steps: [`secret_request("${keysFor}") asks the user for the keys of ${keysFor}, a member of ${def.id}.`] } : {}),
    data: {
      id: def.id, kind: def.kind, usable, title: def.title, category: def.category, docs: def.docs, notes: def.notes,
      trust: c.builtin ? "builtin" : "user", source: c.source, overrides_builtin: c.overridesBuiltin,
      members: membersOf(core, def),
      ...(order !== undefined ? { sources_config: [...order], ...(order.ignored ? { sources_ignored: order.ignored } : {}) } : {}),
      source_order: sourceText,
      ...(warnings ? { warnings } : {}),
      tools,
      ...(tools.some((x) => "summary" in x) ? { tools_note: `These tools are in your tool list with their full description and inputs; describe("${def.id}", tool: "<name>") shows one here in full.` } : {}),
      examples: first ? [{ tool: first.name, args: exampleArgs(c.module.tools?.[first.tool]?.input) }] : [],
    },
  };
}

const SEARCH_MAX = 25, TOOLS_FOUND_MAX = 8;

/** describe(connector, search): the catalog functions matching the words, best first; of a connector without such a list, its tools. */
function describeSearch(id: string, catalog: readonly CatalogEntry[] | undefined, search: string, info: CatalogInfo | undefined, tools: readonly Extract<ToolInfo, { description: string }>[]): Envelope {
  if (!catalog?.length) {
    const words = search.toLowerCase().split(/[\s,_-]+/).filter(Boolean), named = (x: ToolInfo): number => words.filter((w) => x.name.toLowerCase().includes(w)).length;
    const found = words.length === 0 ? [] : tools.filter((x) => words.every((w) => `${x.name} ${x.description}`.toLowerCase().includes(w))).sort((a, b) => named(b) - named(a));
    if (found.length > 0) {
      return { ok: true, data: { id, search, matched: found.length, shown: Math.min(found.length, TOOLS_FOUND_MAX), tools: found.slice(0, TOOLS_FOUND_MAX),
        ...(found.length > TOOLS_FOUND_MAX ? { hint: "Add words to narrow the list." } : {}) } };
    }
    return fail(`${id} has no list of API functions to search, and no tool of its own matches "${search}"; its docs and examples are in describe("${id}").`, "bad_request", {
      next_steps: [`describe {"connector": "${id}"} without search.`],
    });
  }
  const hits = searchCatalog(catalog, search);
  return {
    ok: true,
    data: {
      id, search, matched: hits.length, shown: Math.min(hits.length, SEARCH_MAX),
      ...(info ? { list: info } : {}),
      apis: hits.slice(0, SEARCH_MAX).map((h) => h.entry),
      ...(hits.length === 0 ? { hint: `Nothing matched every word. Try fewer or other words, or see the groups in describe("${id}").` } : {}),
      ...(hits.length > SEARCH_MAX ? { hint: "Add words to narrow the list." } : {}),
      fields_note: "A field label ending in * is required."
        + (info?.as_of ? ` The list is as of ${info.as_of}; the provider may have changed a function since: its doc (or the list's docs) has the current form.` : ""),
    },
  };
}

export function describeTool(core: Core, toolset?: Pick<Toolset, "own">): ToolSpec {
  return {
    name: "describe",
    description: "Describe one connector: what it is, which keys it needs and which are registered (never their values), "
      + "limits, its tools with their effect, and example calls.",
    input: {
      connector: { type: "string", required: true, description: "Connector id, e.g. from find." },
      tool: { type: "string", description: "One of the connector's tools (its listed name, or an MCP server's own name): shows it in full." },
      search: { type: "string", description: "Words to look up in the connector's list of API functions (name, id, path, group, fields; Korean or English), e.g. \"체결 내역\" or \"balance\": answers the matching functions with their path, method, id and request fields. A connector without such a list: its matching tools." },
    },
    readOnly: true,
    auditArgs: ["connector", "tool", "search"],
    async handler(a, t) {
      const id = String(a.connector);
      if (core.registry.get(id)?.def.kind === "mcp") await core.mcpCatalog.asked(id);   // a list that failed: look again now
      const c = core.registry.get(id);
      if (!c) {
        // A hub: an MCP server on an attached PC.
        const remote = (core.hubMcp?.tools(t.session.info) ?? []).filter((r) => r.connector === id);
        if (remote.length > 0) return describeRemote(id, remote, typeof a.tool === "string" ? a.tool : undefined);
        const own = toolset?.own(id);
        if (own !== undefined) return { ok: true, data: { id, kind: "tool", tool_of: `${BRAND.product} itself, no connector`, effect: own.readOnly ? "read" : "write", description: own.description, input: own.input, call: `call ${id} directly; if it is not in your tool list, use("${id}", {args})` } };
        return unknownConnector(id, core);
      }
      const { def } = c;
      const stored = core.vault.list(id);
      const exposed = core.registry.exposedTools().filter((e) => e.id === id);
      const toolArg = typeof a.tool === "string" ? a.tool : undefined;
      const full = (e: { name: string; tool: string }): Extract<ToolInfo, { description: string }> => {
        const t = c.module.tools?.[e.tool];
        if (t?.mcp) return { name: e.name, description: t.description ?? "", effect: t.effect ?? "write", takes: inputsOf(t.mcp.schema), input_schema: `describe("${id}", "${e.name}") shows what each of these means` };
        return { name: e.name, description: t?.description ?? "", effect: t?.effect ?? "read", input: t?.input ?? {} };
      };
      if (typeof a.search === "string") return describeSearch(id, c.module.catalog, a.search, c.module.catalogInfo, exposed.map(full));
      // A tool already in the client's tool list carries its description and inputs there: here it is named with its
      // first sentence and argument names only, and describe(id, tool) gives it in full (nothing is lost, only not said twice).
      const exposure = core.config.get().tools.exposure;
      const listed = exposure === "all" || (exposure === "auto" && core.registry.usable(id));
      const picked = toolArg !== undefined && def.kind !== "mcp" ? exposed.filter((e) => e.name === toolArg || e.tool === toolArg) : exposed;
      if (toolArg !== undefined && def.kind !== "mcp" && picked.length === 0) {
        return fail(`${id} has no tool ${toolArg}.`, "bad_request", { next_steps: [`describe("${id}") lists its tools.`] });
      }
      const short = listed && toolArg === undefined;
      const tools = picked.map((e) => {
        const f = full(e);
        if (!short) return f;
        const first = /^[\s\S]*?[.;](?=\s|$)/.exec(f.description)?.[0] ?? f.description;
        return { name: f.name, summary: first, effect: f.effect, args: "input" in f ? Object.keys(f.input) : [] };
      });
      const examples: Array<{ tool: string; args: Record<string, unknown> }> = [];
      if (def.kind === "bundle") return describeBundle(core, c, tools, exposed[0]);
      if (def.kind === "mcp") return describeMcp(core, c, exposed, typeof a.tool === "string" ? a.tool : undefined);
      if (def.health) {
        const h = def.health;
        const send = h.method !== undefined && h.method.toUpperCase() !== "GET";
        examples.push({
          tool: "get",
          args: {
            connector: id, path: h.path,
            ...(h.params ? { params: h.params } : {}), ...(send ? { method: h.method } : {}), ...(h.json !== undefined ? { body: h.json } : {}),
            ...(h.headers ? { headers: h.headers } : {}), ...(h.account ? { account: h.account } : {}),
          },
        });
      }
      const first = exposed[0];
      if (first) examples.push({ tool: first.name, args: exampleArgs(c.module.tools?.[first.tool]?.input) });
      const usable = core.registry.usable(id);
      const needsKey = Object.values(def.credentials ?? {}).some((d) => d.required !== false);
      return {
        ok: true,
        ...(!usable && needsKey ? { next_steps: [`secret_request("${id}") asks the user for the keys.`] } : {}),
        data: {
          id, kind: def.kind, usable, title: def.title, category: def.category, docs: def.docs, notes: def.notes,
          trust: c.builtin ? "builtin" : "user", source: c.source, overrides_builtin: c.overridesBuiltin,
          hosts: def.hosts, money: def.money === true,
          credentials: Object.entries(def.credentials ?? {}).map(([field, d]) => ({
            field, label: d.label, required: d.required !== false, secret: d.secret !== false, help: d.help,
            registered_profiles: stored.filter((e) => e.field === field).map((e) => e.profile).sort(),
          })),
          profiles: profileEntries(core, id),
          ...(keyExpiries(core, id).length ? { key_expiry: keyExpiries(core, id) } : {}),
          ...(def.oauth2 ? {
            oauth: {
              paths: def.oauth2.paths ?? ["(every path)"], ...(def.oauth2.scopes?.length ? { scopes: def.oauth2.scopes } : {}),
              profiles: [...new Set([DEFAULT_PROFILE, ...stored.map((e) => e.profile)])].sort().map((p) => ({ profile: p, ...core.oauth.status(id, p) })),
              ...(core.oauth.callback ? { callback_url: core.oauth.callback() } : {}),
              how: `oauth_connect("${id}") opens the provider's sign-in for the user; requests on these paths then carry the user's token.`,
            },
          } : {}),
          ...(!def.oauth2 && core.oauth.signsIn(id) ? {
            oauth: {
              ...(def.oauth !== false && def.oauth?.scopes?.length ? { scopes: def.oauth.scopes } : {}),
              profiles: [{ profile: DEFAULT_PROFILE, ...core.oauth.status(id, DEFAULT_PROFILE) }],
              ...(core.oauth.callback ? { callback_url: core.oauth.callback() } : {}),
              how: `This MCP server asks for the user's sign-in (OAuth): oauth_connect("${id}") opens it; Sonbal registers itself with the server and renews the token.`,
            },
          } : {}),
          ...(c.module.realtime ? {
            realtime: {
              channels: c.module.realtime.channels.map((ch) => ({ name: ch.name, description: ch.description, ...(ch.keyless ? {} : { keys: ch.keys }), ...(ch.account ? { account: true } : {}) })),
              ...(c.module.realtime.notes ? { notes: c.module.realtime.notes } : {}),
              how: `realtime_subscribe {"connector": "${id}", "channel": "<name>", "keys": [...]}, then realtime_read.`,
            },
          } : {}),
          limits: {
            enforce: def.limits?.enforce, ...(def.limits?.hosts ? { hosts: def.limits.hosts } : {}),
            ...(def.limits?.groups?.length ? { groups: def.limits.groups } : {}),
            ...(c.module.catalog?.some((e) => e.limit !== undefined) ? { per_api: "Functions of the API list with their own limit show it as limit in describe(connector, search)." } : {}),
            documented: def.limits?.documented,
            usage: usageOf(core, id, t.session.info.standalone !== undefined),
          },
          ...(c.module.catalog?.length ? {
            api_catalog: {
              count: c.module.catalog.length, ...(c.module.catalogInfo ?? {}), groups: catalogGroups(c.module.catalog),
              how: `describe {"connector": "${id}", "search": "<words>"} lists matching functions (path, method, id, request fields); call them with get or send.`,
            },
          } : {}),
          tools,
          ...(short && tools.length > 0 ? { tools_note: `These tools are in your tool list with their full description and inputs; describe("${id}", tool: "<name>") shows one here in full.` } : {}),
          examples, effects: def.effects ?? [],
          ...(def.paginate ? { paginate: { ...def.paginate, use: "all: true on get or a read tool of this connector fetches every page (max_pages, default 50)." } } : {}),
        },
      };
    },
  };
}
