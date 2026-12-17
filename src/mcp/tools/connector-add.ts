// connector_add: writes a connector definition into the user's folder; it takes effect at once.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Core } from "../../core/index.js";
import type { ToolSpec } from "../toolset.js";
import { READ_FILE_MAX_BYTES } from "../../node-link.js";
import { SonbalError } from "../../core/types.js";
import { fail, sessionPc } from "./common.js";
import { parse as parseYaml } from "yaml";
import { fromOpenApi } from "../../connectors/openapi.js";
import { readUrl } from "../../web/read.js";

const READ_JOB_DEADLINE_MS = 15_000;

const NOTE = "New tools appear after the client refreshes its list (tools/list_changed sent); until then call them with use(\"<name>\", {...}).";

export function connectorAddTool(core: Core): ToolSpec {
  return {
    name: "connector_add",
    description: "Add or replace a user connector from its definition (YAML text or an object), a YAML file path, or an OpenAPI description (from_openapi: "
      + "its address, as find() gives for an API with no connector; the connector and its API list are made from it). See help(\"connector-format\"). "
      + "It is active immediately. Errors name the line.",
    input: {
      id: { type: "string", required: true, description: "Connector id: lowercase letters, digits and underscores. Must match the id in the definition." },
      definition: { type: ["string", "object"], description: "The definition as YAML text or as an object." },
      path: { type: "string", description: "Absolute path of a YAML definition file (~ is the home folder), instead of definition." },
      from_openapi: { type: "string", description: "Address (http/https) of an OpenAPI 3 or Swagger 2 description (JSON or YAML), instead of definition: makes the connector (hosts, how the key is sent) and its API list." },
    },
    readOnly: false,
    auditArgs: ["id", "path", "from_openapi"],
    async handler(a, t) {
      const id = String(a.id);
      const given = [a.definition, a.path, a.from_openapi].filter((v) => v !== undefined).length;
      if (given !== 1) {
        return fail("Give exactly one of definition, path and from_openapi.", "bad_request", { next_steps: [`help("connector-format") shows the format.`] });
      }
      if (typeof a.from_openapi === "string") return fromSpec(core, id, a.from_openapi, t.session.info);
      let definition: string | Record<string, unknown>;
      const route = t.session.info.route;
      if (typeof a.path === "string" && route !== "local" && route !== "cli" && route !== "admin" && route !== "attached") {
        return fail("A remote session cannot read a file on the user's computer.", "bad_request", { next_steps: ["Pass the definition as text instead of path."] });
      }
      if (typeof a.path === "string" && route === "attached") {
        // The path is on the PC the session came from: that PC reads it (and only it, and only this path).
        const pc = sessionPc(core, t.session, "read_file");
        if (pc === undefined || core.nodeJobs === undefined) {
          return fail("The PC that sent this call is not reachable to read the file.", "unreachable", { next_steps: ["Pass the definition as text instead of path, or retry when the PC is connected."] });
        }
        try {
          const r = await core.nodeJobs.send(pc.id, "read_file", { path: a.path, max_bytes: READ_FILE_MAX_BYTES }, READ_JOB_DEADLINE_MS);
          const got = typeof r === "object" && r !== null ? (r as { text?: unknown }).text : undefined;
          if (typeof got !== "string" || Buffer.byteLength(got, "utf8") > READ_FILE_MAX_BYTES) throw new Error("the PC sent no file text");
          definition = got;
        } catch (e) {
          const cause = e instanceof SonbalError ? e.cause : "upstream_error";
          return fail(`Cannot read ${a.path} on the PC: ${e instanceof Error ? e.message : String(e)}`, cause);
        }
      } else if (typeof a.path === "string") {
        const file = resolve(/^~(?=$|[\\/])/.test(a.path) ? join(homedir(), a.path.slice(1)) : a.path);
        try { definition = readFileSync(file, "utf8"); } catch (e) {
          return fail(`Cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`, "bad_request");
        }
      } else {
        definition = a.definition as string | Record<string, unknown>;
      }
      const r = core.registry.add(id, definition);
      if (!r.ok) {
        const where = (e: { line?: number; message: string }): string => (e.line !== undefined ? `line ${e.line}: ${e.message}` : e.message);
        return fail(`Connector ${id} was not added: ${r.errors.map(where).join("; ")}`, "bad_request", {
          errors: r.errors, next_steps: [`Fix the definition and call connector_add again; help("connector-format") shows the format.`],
        });
      }
      const required = Object.values(core.registry.get(id)?.def.credentials ?? {}).some((c) => c.required !== false);
      return {
        ok: true,
        data: { id, source: r.source, tools: r.tools, warnings: r.warnings },
        note: NOTE,
        ...(required && !core.registry.usable(id) ? { next_steps: [`secret_request("${id}") asks the user for the keys.`] } : {}),
      };
    },
  };
}

/** connector_add with from_openapi: reads the description like read_url (this network, the site's turn), converts and adds it. */
async function fromSpec(core: Core, id: string, address: string, session: Parameters<typeof readUrl>[2]) {
  let text: string;
  try {
    const r = await readUrl(core, { url: address, render: "never", via: "auto", mode: "full", images: "none", max_images: 0, fresh: true, save_original: true }, session);
    if (!r.original) throw new Error("the address gave no file");
    text = Buffer.from(r.original.bytes).toString("utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    const cause = e instanceof SonbalError ? e.cause : "upstream_error";
    return fail(`Cannot read the OpenAPI description at ${address}: ${e instanceof Error ? e.message : String(e)}`, cause, { next_steps: ["Check the address (find() gives it for map entries), or pass the definition by hand."] });
  }
  let spec: unknown;
  try { spec = /^\s*[{[]/.test(text) ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 100 }); } catch (e) {
    return fail(`The file at ${address} is neither JSON nor YAML: ${e instanceof Error ? e.message : String(e)}`, "bad_request");
  }
  let made: ReturnType<typeof fromOpenApi>;
  try { made = fromOpenApi(spec, { id, specUrl: address, today: new Date(core.clock.now()).toISOString().slice(0, 10) }); } catch (e) {
    return fail(`No connector was made from ${address}: ${e instanceof Error ? e.message : String(e)}`, "bad_request", { next_steps: [`Write the definition by hand (help("connector-format")).`] });
  }
  const r = core.registry.add(id, made.definition, made.catalog);
  if (!r.ok) {
    return fail(`Connector ${id} was not added: ${r.errors.map((e) => e.message).join("; ")}`, "bad_request", { errors: r.errors });
  }
  const required = Object.values(core.registry.get(id)?.def.credentials ?? {}).some((c) => c.required !== false);
  const ops = made.catalog.apis.length;
  return {
    ok: true,
    data: { id, source: r.source, from_openapi: address, operations: ops, hosts: made.definition.hosts, warnings: [...made.notes, ...r.warnings] },
    note: `Made from the OpenAPI description: describe("${id}", search: "<words>") lists its ${ops} operations; get("${id}", <path>, {...}) calls one. Check the definition in ${r.source} if a call fails.`,
    ...(required && !core.registry.usable(id) ? { next_steps: [`secret_request("${id}") asks the user for the key.`] } : {}),
  };
}
