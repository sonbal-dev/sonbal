// The hub's `/node/*` routes for attached PCs (design 6.5). They sit beside `/mcp` in the admin server's handler, before
// the owner gate and the POST Origin rule: a PC is a program, so its requests carry no Origin and no cookie, only a
// device token (`Authorization: Bearer <token>`, checked against the hashes in the NodeStore).
//
//   POST /node/hello        no auth   {version?, protocol?} -> {hub_version, hub_build, node_protocol, compatible, message?, transport_key?, public_url?}
//   POST /node/pair         no auth   {code, name, version, capabilities, hub_url?} -> {node_id, device_token, transport_key}
//                           (hub_url: the hub's address as the PC uses it; links for that PC are built on it)
//   GET  /node/jobs         SSE: `job`, `mirror` and `ping` events (src/server/jobs.ts)
//   POST /node/jobs/<id>    {ok, data?, error?}: the PC's answer to a job
//   POST /node/ping         {} -> {ok:true}: a heartbeat from the PC (it counts as a signal)
//   POST /node/cli          {command, args}: the hub's own CLI command table, run for this PC (audited, route attached)
//   *    /node/mcp          the PC's relayed client sessions (Streamable HTTP, src/server/mcp-http.ts; route attached)
//   POST /node/audit        {records}: the PC's audit records of a standalone period, added once each under ids namespaced
//                           by this PC, with origin: <PC name> (AuditLog.importRecords) -> {ok, added, skipped, invalid}
//   POST /node/detach       {} -> {ok:true}: the calling PC leaves (its token is revoked and its stream closed; audited)
//   POST /node/push         {kind:"capabilities", capabilities, version?} replaces this PC's capability list (and version); {kind:"login_hosts", domains}
//                           records the sites it signed in to (audited as node_push) -> {ok:true}
//                           {kind:"home_link", sealed} hands over the PC's key for the home link -> {ok:true, hosts: [host:port]}
//   POST /node/filter      {press, client}: whether the hub's action filter rules let that PC's browser press a button -> Verdict
//                         or {texts, url, client}: what its text rules take out of a screen\'s texts -> {cuts, failed?}
// Any other `/node/*` path answers 404 once the token is checked.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BRAND } from "../brand.js";
import { pressOf } from "../filter/actions.js";
import type { Core } from "../core/index.js";
import { SonbalError } from "../core/types.js";
import { Session } from "../mcp/session.js";
import type { CliCall, CliResult } from "../daemon/wire.js";
import { BUILD, compatibleVersions, NODE_PROTOCOL, VERSION } from "../version.js";
import type { JobHub } from "./jobs.js";
import { AUDIT_UPLOAD_BYTES, AUDIT_UPLOAD_RECORDS, JOB_RESULT_MAX_BYTES, NODE_AUDIT_PATH, NODE_FILTER_PATH, NODE_MCP_CATALOG_PATH, NODE_MCP_PATH, NODE_PREFIX, NODE_PUSH_PATH, PUSH_BODY_MAX_BYTES, PUSH_DOMAINS_MAX } from "../node-link.js";
import { MCP_CATALOG_MAX_BYTES } from "../attach/mcp-jobs.js";
import type { NodeRecord, NodeStore } from "./nodes.js";
import { Bucket } from "./oauth/routes.js";
import { HOME_KEY_BYTES, HOME_SEAL_SLOT } from "../home-tls.js";
import type { HomeKeys } from "./home-link.js";
import { SealError, sealContext, type TransportKey } from "./transport-key.js";
import { errorText, isRecord } from "../core/util.js";

export { NODE_PREFIX };
export const PAIR_PER_MIN = 30;
const BODY_MAX = 4 * 1024 * 1024;
/** hello and pair take no token, so their bodies are small. */
const OPEN_BODY_MAX = 16 * 1024;
/** The texts of one screen (400,000 characters, up to 3 bytes each). */
const FILTER_BODY_MAX = 2 * 1024 * 1024;
const NAME_MAX = 64;
const CAPABILITIES_MAX = 32;
const CAPABILITY_MAX = 64;
const HUB_URL_MAX = 200;
const DOMAIN_MAX = 253;
/** A push lists at most this many domains in its audit record. */
const AUDIT_DOMAINS_MAX = 20;

/** A hub address a PC sends at pairing: an http(s) origin (no path, no credentials), or undefined. */
function originOrUndefined(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length > HUB_URL_MAX) return undefined;
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.origin === v ? v : undefined;
  } catch { return undefined; }
}

/**
 * The hub CLI commands a device token may run through /node/cli (controller ruling R8), each with the check on its args.
 * A device token must not reset the owner password, mint or revoke devices or apps, send plaintext key values, or make
 * the hub read its own disk (path arguments are read on the PC and sent as contents, by variants added with that work).
 */
export const NODE_CLI_ALLOWED: Readonly<Record<string, (args: Record<string, unknown>) => boolean>> = {
  status: () => true,
  "secret-check": () => true,
  "secret-list": () => true,
  "secret-delete": () => true,
  "secret-expiry": () => true,
  "connector-list": () => true,
  "connector-remove": () => true,
  "connector-test": () => true,
  // Only plugins the hub's own image carries, by id: no code or path comes from the PC.
  "plugin-add-bundled": () => true,
  "redaction-check": () => true,
  // The issues report and marking one handled (the PC is the owner's; the record says it came from that PC).
  issues: () => true,
  "issues-resolve": () => true,
  "server-nodes": (a) => a.revoke === undefined,
  // Listing only: issuing, editing and ending connections stay with the owner (admin page or the hub's own CLI).
  "server-tokens": (a) => a.revoke === undefined && a.all !== true && a.new === undefined && a.edit === undefined,
  // The contents variants (plan ruling 3): key values sealed to this hub's transport key, files read on the PC.
  "secret-set-sealed": () => true,
  "secret-import-text": () => true,
  "connector-add-def": () => true,
  // The hub's config text, for the settings an attaching PC lists as different (the settings copy carries it anyway).
  "server-config-text": () => true,
};

export interface NodeRoutesOptions {
  core: Core;
  /** Undefined when the store could not open; `unavailable` is the reason shown. */
  store?: NodeStore;
  unavailable?: string;
  jobs: JobHub;
  transportKey: () => Promise<TransportKey>;
  /** Serves `/node/mcp` for an authenticated PC (nodeMcp in src/server/mcp-http.ts); absent: 503. */
  mcp?: (req: IncomingMessage, res: ServerResponse, node: NodeRecord) => Promise<void>;
  /** Runs one hub CLI command (the table in src/daemon/cli-commands.ts). Late-bound: the table needs the admin links. */
  cli: (c: CliCall, s: Session) => Promise<CliResult>;
  /** Counts a request as work in flight until it ends (not used for the long-lived job stream). */
  track?: <T>(p: Promise<T>) => Promise<T>;
  /** True once the daemon is stopping: requests then get 503. */
  stopping?: () => boolean;
  hubVersion?: string;
  /** The encrypted home link: where the PCs' keys go, and the hub's addresses on its own network (server.lan_hosts). */
  home?: { keys: HomeKeys; hosts: () => string[] };
  /** server.public_url's origin, told to PCs in /node/hello (a PC opens hub pages on it as well as on its hub.url). */
  publicBase?: string;
}

export type NodeRoutes = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>;

class Refused extends Error {
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

/** Which side must update, for two versions that cannot be attached. */
export function updateMessage(pc: string, hub: string): string {
  const parse = (v: string): number[] => v.split(/[-+]/)[0]!.split(".").map((n) => Number(n));
  const [a = 0, b = 0] = parse(pc), [c = 0, d = 0] = parse(hub);
  const pcOlder = a !== c ? a < c : b < d;
  return pcOlder
    ? `This PC runs ${BRAND.product} ${pc} and the hub runs ${hub}; update this PC to attach.`
    : `This PC runs ${BRAND.product} ${pc} and the hub runs ${hub}; update the hub to attach this PC.`;
}

function readBody(req: IncomingMessage, max = BODY_MAX): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > max) { over = true; chunks.length = 0; reject(new Refused(413, "Request body too large.")); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!over) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

async function readJson(req: IncomingMessage, max = BODY_MAX): Promise<Record<string, unknown>> {
  const text = await readBody(req, max);
  if (text.trim() === "") return {};
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new Refused(400, "The body is not valid JSON."); }
  if (!isRecord(v)) throw new Refused(400, "The body must be a JSON object.");
  return v;
}

export function createNodeRoutes(o: NodeRoutesOptions): NodeRoutes {
  const hubVersion = o.hubVersion ?? VERSION;
  const pairBucket = new Bucket(PAIR_PER_MIN, o.core.clock);

  /** Answers are redacted; the pairing answer alone is not (it carries the token it hands out, which the redactor already knows). */
  const json = (res: ServerResponse, status: number, v: unknown, headers: Record<string, string> = {}, redact = true): void => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
    res.end(redact ? o.core.redactor.redact(JSON.stringify(v)) : JSON.stringify(v));
  };
  const fail = (res: ServerResponse, e: unknown): void => {
    if (res.headersSent) { res.destroy(); return; }
    if (e instanceof Refused) return json(res, e.status, { ok: false, error: e.message }, e.headers);
    o.core.log.error(`node request failed: ${errorText(e)}`);
    json(res, 500, { ok: false, error: "Internal error." });
  };

  const audit = async (node: Pick<NodeRecord, "id" | "name">, tool: string, note: string, result?: { ok: boolean; error?: string }): Promise<void> => {
    try {
      await o.core.audit.write({
        session: { client: node.name, id: node.id, route: "attached" }, tool, effect: "admin", note,
        ...(result ? { result: { ok: result.ok, ...(result.error ? { error: result.error } : {}) } } : {}),
      });
    } catch (e) {
      o.core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  };

  async function hello(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const version = typeof body.version === "string" ? body.version : undefined;
    const protocol = typeof body.protocol === "number" ? body.protocol : undefined;
    let compatible = true;
    let message: string | undefined;
    if (protocol !== undefined && protocol !== NODE_PROTOCOL) {
      compatible = false;
      message = protocol > NODE_PROTOCOL ? "This PC speaks a newer link protocol; update the hub to attach this PC." : "This PC speaks an older link protocol; update this PC to attach.";
    } else if (version !== undefined && !compatibleVersions(version, hubVersion)) {
      compatible = false;
      message = updateMessage(version, hubVersion);
    }
    // The transport public key, so a PC can check it is still the one it pinned at pairing before it seals a key value.
    // A locked vault leaves it out (the PC then sends nothing sealed).
    let transportKey: JsonWebKey | undefined;
    try { transportKey = (await o.transportKey()).publicJwk(); } catch { /* locked: left out */ }
    return {
      hub_version: hubVersion, hub_build: BUILD, node_protocol: NODE_PROTOCOL, compatible, ...(message ? { message } : {}), ...(transportKey ? { transport_key: transportKey } : {}),
      ...(o.publicBase !== undefined ? { public_url: o.publicBase } : {}),
    };
  }

  async function pair(store: NodeStore, req: IncomingMessage): Promise<Record<string, unknown>> {
    // The bucket is taken before the body is read: a flood costs no memory.
    const wait = pairBucket.take();
    if (wait !== undefined) throw new Refused(429, `Too many pairing attempts (at most ${PAIR_PER_MIN} a minute); try again in ${wait} s.`, { "retry-after": String(wait) });
    const body = await readJson(req, OPEN_BODY_MAX);
    const { code, name, version, capabilities } = body;
    const hubUrl = originOrUndefined(body.hub_url);
    if (body.hub_url !== undefined && hubUrl === undefined) throw new Refused(400, `hub_url must be the hub's http(s) origin (at most ${HUB_URL_MAX} characters).`);
    if (typeof code !== "string" || typeof name !== "string" || typeof version !== "string" || !Array.isArray(capabilities) || !capabilities.every((c) => typeof c === "string")) {
      throw new Refused(400, "code, name, version and capabilities are required.");
    }
    if (name === "" || name.length > NAME_MAX || /[\x00-\x1f\x7f]/.test(name)) throw new Refused(400, `name must be 1 to ${NAME_MAX} characters without control characters.`);
    if (capabilities.length > CAPABILITIES_MAX || capabilities.some((c: string) => c === "" || c.length > CAPABILITY_MAX)) {
      throw new Refused(400, `capabilities may list at most ${CAPABILITIES_MAX} entries of 1 to ${CAPABILITY_MAX} characters.`);
    }
    if (!compatibleVersions(version, hubVersion)) throw new Refused(409, updateMessage(version, hubVersion));
    // The key first: a locked vault must not use up the code.
    let key: TransportKey;
    try { key = await o.transportKey(); } catch (e) {
      o.core.log.error(`pairing: the transport key is unavailable: ${errorText(e)}`);
      throw new Refused(503, "The hub's vault is locked, so it cannot pair a PC now. It works again once the vault opens.");
    }
    let paired: { node_id: string; device_token: string };
    try {
      paired = store.pair(code, { name, version, capabilities: capabilities as string[], ...(hubUrl !== undefined ? { hub_url: hubUrl } : {}) });
    } catch (e) {
      if (e instanceof SonbalError) throw new Refused(e.cause === "bad_request" ? 403 : 400, e.message);
      throw e;
    }
    o.core.log.info(`PC "${name}" attached (node ${paired.node_id})`);
    await audit({ id: paired.node_id, name }, "node_pair", `paired a PC (version ${version}, capabilities: ${capabilities.join(", ") || "none"})`);
    return { ok: true, ...paired, transport_key: key.publicJwk() };
  }

  async function runCli(node: NodeRecord, body: Record<string, unknown>): Promise<CliResult> {
    if (typeof body.command !== "string" || body.command === "") throw new Refused(400, "command is required.");
    const args = isRecord(body.args) ? body.args : {};
    if (!Object.hasOwn(NODE_CLI_ALLOWED, body.command) || !NODE_CLI_ALLOWED[body.command]!(args)) {
      const why = "this command is not available to an attached PC";
      await audit(node, "node_cli", `refused hub command ${body.command} for this PC`, { ok: false, error: why });
      throw new Refused(403, `${body.command}: ${why}. Run it on the hub.`);
    }
    const id = randomUUID();
    const session = new Session({ id, client: node.name, route: "attached", capabilities: {} });
    const call = { [BRAND.formatKey]: "cli", id, command: body.command, args } as CliCall;
    const r = await o.cli(call, session);
    // One generic record per command, so reads and failures are on file too; commands that change something add their own.
    await audit(node, "node_cli", `ran hub command ${body.command} for this PC`, { ok: r.ok, ...(r.error ? { error: r.error } : {}) });
    return r;
  }

  /** The PC leaves: its token stops working and its stream closes (the same effect as `server nodes --revoke`). */
  async function detach(store: NodeStore, node: NodeRecord, req: IncomingMessage): Promise<Record<string, unknown>> {
    await readBody(req);
    store.revoke(node.id);
    o.jobs.drop(node.id);
    o.core.log.info(`PC "${node.name}" (node ${node.id}) detached itself from the hub`);
    await audit(node, "node_detach", `this PC detached itself from the hub (node ${node.id}); its token no longer works`);
    return { ok: true };
  }

  /** The PC's records from its time on its own, merged into the hub's audit log; the upload itself is audited too. */
  async function importAudit(node: NodeRecord, req: IncomingMessage): Promise<Record<string, unknown>> {
    const body = await readJson(req, AUDIT_UPLOAD_BYTES);
    if (!Array.isArray(body.records)) throw new Refused(400, "records must be a list.");
    if (body.records.length > AUDIT_UPLOAD_RECORDS) throw new Refused(413, `At most ${AUDIT_UPLOAD_RECORDS} records per upload.`);
    const r = await o.core.audit.importRecords(body.records, node);
    await audit(node, "node_audit", `imported ${r.added} audit record(s) this PC made on its own (${r.skipped} already on file, ${r.invalid} malformed)`,
      { ok: r.invalid === 0, ...(r.invalid > 0 ? { error: `${r.invalid} malformed record(s) refused` } : {}) });
    return { ok: true, ...r };
  }

  /** A PC tells the hub what it can do now, or which sites it signed in to (design 6.5). */
  async function push(store: NodeStore, node: NodeRecord, req: IncomingMessage): Promise<Record<string, unknown>> {
    const body = await readJson(req, PUSH_BODY_MAX_BYTES);
    if (body.kind === "capabilities") {
      const c = body.capabilities;
      if (!Array.isArray(c) || !c.every((x) => typeof x === "string") || c.length > CAPABILITIES_MAX || c.some((x: string) => x === "" || x.length > CAPABILITY_MAX)) {
        throw new Refused(400, `capabilities may list at most ${CAPABILITIES_MAX} entries of 1 to ${CAPABILITY_MAX} characters.`);
      }
      const version: unknown = body.version;
      if (version !== undefined && (typeof version !== "string" || !/^\d+\.\d+\.\d+[\w.+-]{0,20}$/.test(version))) {
        throw new Refused(400, "version is a release number such as 0.1.12.");
      }
      store.seen(node.id, { capabilities: c as string[], ...(typeof version === "string" ? { version } : {}) });
      o.jobs.announceChange();   // the browser tools' list follows the PCs' capabilities
      await audit(node, "node_push", `this PC refreshed its capabilities (${c.length})`);
      return { ok: true };
    }
    if (body.kind === "login_hosts") {
      const d = body.domains;
      if (!Array.isArray(d) || !d.every((x) => typeof x === "string") || d.length > PUSH_DOMAINS_MAX || d.some((x: string) => x === "" || x.length > DOMAIN_MAX)) {
        throw new Refused(400, `domains may list at most ${PUSH_DOMAINS_MAX} names of 1 to ${DOMAIN_MAX} characters.`);
      }
      await o.core.loginHosts.add(d as string[], `node:${node.id}`);
      await audit(node, "node_push", `this PC reported ${d.length} signed-in site(s)${d.length <= AUDIT_DOMAINS_MAX ? `: ${(d as string[]).join(", ")}` : ""}`);
      return { ok: true };
    }
    if (body.kind === "home_link" && o.home) {
      // The PC's key for the encrypted home link, sealed to this hub's transport key and bound to this PC.
      let key: Buffer;
      try { key = Buffer.from((await o.transportKey()).open(body.sealed, sealContext(HOME_SEAL_SLOT, node.id)), "base64url"); }
      catch (e) { if (e instanceof SealError) throw new Refused(422, `The home link key was not taken: ${e.message}.`); throw e; }
      if (key.length !== HOME_KEY_BYTES) throw new Refused(422, `The home link key was not taken: it is not ${HOME_KEY_BYTES} bytes.`);
      o.home.keys.set(node.id, key);
      return { ok: true, hosts: o.home.hosts() };
    }
    throw new Refused(400, 'kind must be "capabilities", "login_hosts" or "home_link".');
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const method = req.method ?? "GET";
    // Work under way ends well: a PC's answer to a job it was given, and the filter that answer goes through, still get in.
    if (o.stopping?.() && !(method === "POST" && (path.startsWith(`${NODE_PREFIX}jobs/`) || path === `${NODE_PREFIX}filter`))) throw new Refused(503, `${BRAND.product} is stopping; try again in a moment.`);
    const store = o.store;
    if (path === `${NODE_PREFIX}hello` || path === `${NODE_PREFIX}pair`) {
      if (method !== "POST") throw new Refused(405, "Use POST.", { allow: "POST" });
      if (path.endsWith("hello")) return json(res, 200, await hello(await readJson(req, OPEN_BODY_MAX)));
      if (!store) throw new Refused(503, `Attaching a PC is unavailable: ${o.unavailable ?? "the node store did not open"}. It works again once the vault opens and the daemon restarts.`);
      return json(res, 200, await pair(store, req), {}, false);
    }
    if (!store) throw new Refused(503, `Attached PCs are unavailable: ${o.unavailable ?? "the node store did not open"}. They work again once the vault opens and the daemon restarts.`);
    const m = /^Bearer ([^\s]+)$/i.exec(String(req.headers.authorization ?? ""));
    const node = m ? store.authenticate(m[1]!) : undefined;
    if (!node) throw new Refused(401, "A valid device token is required.", { "www-authenticate": 'Bearer error="invalid_token"' });
    // A POST to /node/mcp is the PC's client at work: the PC with the latest one is the one a person used last (jobs.pick).
    const relayed = path === NODE_MCP_PATH && method === "POST";
    store.seen(node.id, { last_seen: o.core.clock.now(), ...(relayed ? { last_request: new Date(o.core.clock.now()).toISOString() } : {}) });
    o.jobs.touch(node.id);

    if (path === NODE_MCP_PATH) {
      if (!o.mcp) throw new Refused(503, "Relaying MCP sessions is unavailable on this hub right now.");
      return o.mcp(req, res, node);
    }

    if (path === `${NODE_PREFIX}jobs` && method === "GET") { o.jobs.connect(node, res); return; }
    const answer = /^\/node\/jobs\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (answer && method === "POST") {
      const body = await readJson(req, JOB_RESULT_MAX_BYTES);
      if (!o.jobs.result(node.id, answer[1]!, body)) throw new Refused(404, "No such job (it may have finished already).");
      return json(res, 200, { ok: true });
    }
    if (path === `${NODE_PREFIX}ping` && method === "POST") { await readBody(req); return json(res, 200, { ok: true }); }
    if (path === `${NODE_PREFIX}cli` && method === "POST") return json(res, 200, await runCli(node, await readJson(req)));
    if (path === NODE_AUDIT_PATH && method === "POST") return json(res, 200, await importAudit(node, req));
    if (path === `${NODE_PREFIX}detach` && method === "POST") return json(res, 200, await detach(store, node, req));
    if (path === NODE_FILTER_PATH && method === "POST") {
      const body = await readJson(req, FILTER_BODY_MAX);
      const client = typeof body.client === "string" && body.client !== "" ? body.client.slice(0, 300) : node.name;
      if (Array.isArray(body.texts)) {
        if (typeof body.url !== "string" || !body.texts.every((x): x is string => typeof x === "string")) throw new Refused(400, "texts (strings) and url are required.");
        const gone = new AbortController();
        res.once("close", () => { if (!res.writableEnded) gone.abort(); });
        return json(res, 200, { ...await o.core.filter.pieces({ texts: body.texts, url: body.url, session: { id: node.id, client, route: "attached", capabilities: {}, pc: node.name }, signal: gone.signal }) });
      }
      if (body.settings === true) return json(res, 200, { settings: o.core.filter.forPc() });
      const press = pressOf(body.press);
      if (press === undefined) throw new Refused(400, "press is required.");
      // Always this hub's own decision: a hub has no `remote`.
      return json(res, 200, await o.core.filter.press(press, { id: node.id, client, route: "attached", capabilities: {}, pc: node.name }));
    }
    if (path === NODE_PUSH_PATH && method === "POST") return json(res, 200, await push(store, node, req));
    if (path === NODE_MCP_CATALOG_PATH && method === "POST") {
      if (!o.core.hubMcp) throw new Refused(503, "This hub does not take MCP server lists right now.");
      const body = await readJson(req, MCP_CATALOG_MAX_BYTES).catch((e: unknown) => {
        throw e instanceof Refused && e.status === 413 ? new Refused(413, `The MCP server list is larger than ${MCP_CATALOG_MAX_BYTES} bytes; the PC trims it to fit.`) : e;
      });
      let servers: number;
      try { servers = o.core.hubMcp.setCatalog(node.id, body).servers.length; } catch (e) { throw new Refused(400, e instanceof Error ? e.message : String(e)); }
      await audit(node, "node_push", `this PC sent its MCP server list (${servers} server(s))`);
      return json(res, 200, { ok: true });
    }
    throw new Refused(404, "Not found.");
  }

  return (req, res, path) => {
    const run = handle(req, res, path).catch((e: unknown) => fail(res, e));
    // The job stream lives as long as the PC stays; counting it as work would hold the daemon's stop for the whole drain time.
    // /node/mcp counts its own requests (its GET stream is just as long-lived).
    return path === `${NODE_PREFIX}jobs` || path === NODE_MCP_PATH ? run : (o.track ? o.track(run) : run);
  };
}
