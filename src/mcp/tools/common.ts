// Shared pieces of the core tools: the admin and daemon hooks they need, failure envelopes and request building.
import { nearest } from "../names.js";
import { KEY_EXPIRES } from "../../core/key-expiry.js";
import type { NodeRecord } from "../../server/nodes.js";
import type { Core } from "../../core/index.js";
import type { CallOptions } from "../../core/pipeline.js";
import { credentialsOf } from "../../core/site.js";
import { effectiveSpec, limitSpec, type UsageItem } from "../../core/limiter.js";
import { limiterName, profileBase, profileHost } from "../../connectors/profiles.js";
import { SonbalError, type CallerRequest, type Cause, type Envelope } from "../../core/types.js";
import type { ConnectorDef, InputField } from "../../connectors/schema.js";
import type { Session } from "../session.js";
import type { ToolCtx } from "../toolset.js";

/** What the core tools need from the admin server (Task 22 implements it). */
export interface AdminLinks {
  /**
   * A one-time link to a connector's key page. By default it makes a keys-only session (it may be handed to a client:
   * keys can be entered, trades not decided); `full` is for links the daemon opens itself or the CLI's `open`. `base`
   * replaces the admin page's own address (a hub builds an attached PC's links on the address that PC uses). `prefill`
   * fills non-secret fields of the page (field name -> value; a site sign-in's origins).
   */
  secretUrl(connector: string, profile?: string, fields?: string[], opts?: { full?: boolean; base?: string; prefill?: Record<string, string> }): string;
  /** A one-time link that starts an oauth2 connector's sign-in (same session rules as secretUrl). */
  connectUrl?(connector: string, profile?: string, opts?: { full?: boolean; base?: string }): string;
  open(url: string): Promise<boolean>;
  /** A one-time link to the admin page making a full session. Only the daemon and the CLI's `open` use it. */
  adminUrl(): string;
  /** This computer's own What an AI may do page (an attached PC's first page leads to its hub). */
  allowUrl?(): string;
  /** A one-time full-session link to the trade To do page, at approval `id` when given. Never handed to a client. */
  approvalUrl(id?: string): string;
}

/** What the status tool reports about the running daemon. */
export interface DaemonInfo { pid: number; version: string; started: number; sessions(): Session[]; /** Hub (server) mode: site sign-ins are never kept here, whichever session asks (J16). */ hub?: boolean }

export const DEFAULT_PROFILE = "default";
export { PROFILE_PATTERN } from "../../core/types.js";

export const ACCOUNT_FIELD: InputField = {
  type: "string", description: "Key profile; default when omitted.",
};

/** get / send: where the request leaves from (design 2026-12-19-session-auto-login). */
export const FROM_FIELD: InputField = {
  type: "string", enum: ["session", "direct"],
  description: "session: send from the connector's signed-in site tab in the user's Chrome (for addresses that need the site's sign-in); direct: from Sonbal. Default: the connector's session.default, else direct.",
};

/** Whether a get / send goes from the connector's site tab: `from`, else the connector's session.default. */
export function fromSession(core: Pick<Core, "registry">, a: Record<string, unknown>): { site?: true } {
  if (a.from === "session") return { site: true };
  if (a.from === "direct") return {};
  const id = typeof a.connector === "string" ? a.connector : "";
  return core.registry.get(id)?.def.session?.default === true ? { site: true } : {};
}

export function fail(error: string, cause: Cause, extra: Record<string, unknown> = {}): Envelope {
  return { ok: false, error, cause, ...extra };
}

export function unknownConnector(id: string, core: Pick<Core, "registry">): Envelope {
  // The server instructions name categories (korea-public): one of them asked for as a connector is answered with its connectors.
  const members = core.registry.list().filter((c) => c.def.category === id);
  if (members.length > 0) {
    return fail(`"${id}" is a category, not a connector. Its connectors: ${members.map((c) => `${c.def.id} (${c.def.title})`).join(", ")}.`, "bad_request", {
      next_steps: [`Call again with one of these ids, or find({query: "", category: "${id}"}) for all their tools.`],
    });
  }
  const like = nearest(id, core.registry.list().map((c) => c.def.id));
  return fail(`No connector named "${id}".${like.length > 0 ? ` Did you mean ${like.join(" or ")}?` : ""}`, "bad_request", { next_steps: [`find("${id}") searches the available connectors.`] });
}

/** The pipeline request of get and send: optional parts are left out when not given. */
export function requestOf(a: Record<string, unknown>, method: string): CallerRequest {
  return {
    connector: String(a.connector), method, path: String(a.path),
    ...(a.params !== undefined ? { params: a.params as Record<string, unknown> } : {}),
    ...(a.body !== undefined ? { body: a.body } : {}),
    ...(a.headers !== undefined ? { headers: a.headers as Record<string, string> } : {}),
    ...(typeof a.account === "string" ? { account: a.account } : {}),
  };
}

/** The profiles a connector can be used with: the default one, those with keys and those its definition declares. */
export function profilesOf(core: Core, id: string): string[] {
  const declared = Object.keys(core.registry.get(id)?.def.profiles ?? {});
  return [...new Set([DEFAULT_PROFILE, ...core.vault.profiles(id), ...declared])].sort();
}

/**
 * The profiles describe lists: every declared one (with its host), then every other known profile that inherits a
 * declared profile's host by name (profile families, e.g. paper_fo -> paper) with `inherits`.
 */
export function profileEntries(core: Core, id: string): Array<{ name: string; host?: string; inherits?: string }> {
  const def = core.registry.get(id)?.def;
  if (!def) return [];
  const declared = Object.entries(def.profiles ?? {}).map(([name, p]) => ({ name, ...(p.host !== undefined ? { host: p.host } : {}) }));
  const family = profilesOf(core, id)
    .filter((p) => !Object.hasOwn(def.profiles ?? {}, p) && profileBase(def, p) !== p)
    .map((p) => ({ name: p, host: profileHost(def, p)!, inherits: profileBase(def, p) }));
  return [...declared, ...family];
}

/**
 * Limit window usage per profile. Limits are counted per key: a profile using another profile's key (the default's)
 * shows that profile's limiter, each item marked shared_with it. A malformed limit spec shows as no windows.
 */
export function usageOf(core: Core, id: string, standalone = false): Record<string, UsageItem[]> {
  const def = core.registry.get(id)?.def;
  if (!def) return {};
  const out: Record<string, UsageItem[]> = {};
  for (const p of profilesOf(core, id)) {
    // The spec of each profile: a profile of a declared (or inherited) host may have the host's own limit.
    // The same spec the pipeline uses for this session (halved when it is answered standalone, SessionInfo.standalone).
    const spec = effectiveSpec(limitSpec(core.config.get().limits, id, def.limits, profileHost(def, p)), def, standalone);
    const { name } = limiterName(def, p, (field) => core.vault.resolveField(id, p, field)?.id);
    try {
      const items = core.limiters.for(id, name, spec).usage();
      // shared_with: the profile whose key this one uses (its limiter too, unless this profile is on another host)
      out[p] = name === p ? items : items.map((u) => ({ ...u, shared_with: name.split("@")[0]! }));
    } catch { out[p] = []; }
    // Each rate-limit group of the key, as "<profile> <group>" (design 2026-12-21).
    for (const g of (def.limits?.groups ?? []).filter((x, i, all) => all.findIndex((y) => y.name === x.name) === i)) {
      // Told apart by path: a count for each service used so far. The group itself counts nothing.
      const parts = g.each === undefined ? [""] : core.limiters.partsOf(id, name, `g:${g.name}:`).map((k) => k.slice(`g:${g.name}`.length));
      for (const part of parts) try {
        out[`${p} ${g.name}${part}`] = core.limiters.for(id, name, effectiveSpec(g.enforce, def, standalone), { key: `g:${g.name}${part}`, label: `${id} ${g.name}${part} group` }).usage();
      } catch { out[`${p} ${g.name}${part}`] = []; }
    }
  }
  return out;
}

/** The members of a bundle as describe and status show them: title and usable, or known: false for an unavailable id. */
export function membersOf(core: Core, def: ConnectorDef): Array<{ id: string; title?: string; known?: false; usable: boolean }> {
  return (def.members ?? []).map((m) => {
    const c = core.registry.get(m);
    return c ? { id: m, title: c.def.title, usable: core.registry.usable(m) } : { id: m, known: false as const, usable: false };
  });
}

/** The first member of a bundle that is active, not usable and declares required keys: where secret_request helps. */
export function memberNeedingKeys(core: Core, def: ConnectorDef): string | undefined {
  return (def.members ?? []).find((m) => {
    const d = core.registry.get(m)?.def;
    return d !== undefined && !core.registry.usable(m) && Object.values(d.credentials ?? {}).some((c) => c.required !== false);
  });
}

/** Credential fields still without a value for a profile (vault.resolveField decides what may come from the default profile). */
export function missingFields(core: Core, id: string, profile: string | undefined, fields?: string[]): string[] {
  // The optional key expiry date is not a missing key.
  const names = fields ?? Object.keys(credentialsOf(core, id)?.credentials ?? {}).filter((f) => f !== KEY_EXPIRES);
  return names.filter((f) => core.vault.resolveField(id, profile ?? DEFAULT_PROFILE, f) === undefined);
}

/** A file for an attached session's PC to write (`save_file` job): `text` is JSON of the answer, or base64 of an original's bytes. */
export interface PcSaveJob { name: string; ext: string; text: string; encoding?: "base64" }

/**
 * Has the session's own PC write a file with its own save rules (a `save_file` job) and returns the PC's summary of it.
 * Nothing is written on the hub. Throws SonbalError (no PC reachable, a refusal, an answer without a summary).
 */
export async function saveOnSessionPc(core: Core, session: { info: { route: string; node?: string } }, job: PcSaveJob, deadlineMs: number): Promise<{ saved: string; pc: string; result: unknown }> {
  const pc = sessionPc(core, session, "save_file");
  if (pc === undefined) {
    throw new SonbalError("unreachable", "The PC that sent this call is not reachable to write the file.", {
      next_steps: ["Retry when the PC is connected, or page with offset=next_offset instead."],
    });
  }
  const result = await core.nodeJobs!.send(pc.id, "save_file", job, deadlineMs);
  if (typeof result !== "object" || result === null || typeof (result as { saved?: unknown }).saved !== "string") {
    throw new SonbalError("upstream_error", "the PC answered the save without a file summary");
  }
  return { saved: (result as { saved: string }).saved, pc: pc.name, result };
}

/**
 * The attached PC that made this call, when it can take a job of `kind` now (connected, listing the kind, recently
 * heard from). Never another PC: a path, a file or a page opening belongs to the machine the session came from.
 */
export function sessionPc(core: Core, session: { info: { route: string; node?: string } }, kind: "open_url" | "read_file" | "save_file" | "browser.open"): NodeRecord | undefined {
  const node = session.info.node;
  if (session.info.route !== "attached" || node === undefined) return undefined;
  const picked = core.nodeJobs?.pick(kind, node);
  return picked?.id === node ? picked : undefined;
}

/** The `call` option of a pipeline request made for the tracked call `t` runs in: its ids go into the audit records. */
export function callOption(t: Pick<ToolCtx, "call" | "sequenceId">): { call?: NonNullable<CallOptions["call"]> } {
  const h = t.call;
  if (h === undefined) return {};
  return { call: { id: h.id, ...(t.sequenceId !== undefined ? { sequence: t.sequenceId } : {}), ...(h.same ? { same_as: h.same.id } : {}), late: () => h.answered } };
}
