import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { ECHO, REPO_CONNECTORS } from "../helpers/test-core.js";

const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=test", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=admin", approvalUrl: () => "http://127.0.0.1:7662/?t=approvals" };
const SPEC_URL = "https://spec.example.test/petstore.yaml";
const SPEC_YAML = `openapi: 3.0.0
info: { title: Pet Store, description: "Pets for sale. Second sentence." }
servers: [{ url: "https://pets.example.test/v1" }]
components: { securitySchemes: { k: { type: apiKey, in: header, name: X-Api-Key } } }
paths:
  /pets:
    get: { operationId: listPets, summary: List all pets, parameters: [{ name: limit, in: query }] }
  /pets/{petId}:
    get: { operationId: showPetById, summary: Info for a specific pet }
`;

async function client() {
  return connect({
    core: {
      builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      respond: (r) => (r.url.toString() === SPEC_URL ? { status: 200, text: SPEC_YAML, headers: { "content-type": "application/yaml" } } : { status: 404, text: "no" }),
    },
    register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }),
  });
}

describe("connector_add from_openapi", () => {
  it("makes the connector and its API list from the description, and remove deletes both", async () => {
    const c = await client();
    const r = parse(await c.call("connector_add", { id: "pets", from_openapi: SPEC_URL }));
    expect(r).toMatchObject({ ok: true, data: { id: "pets", operations: 2, hosts: { default: "https://pets.example.test" } } });
    expect(r.next_steps.join(" ")).toContain('secret_request("pets")');
    const file = r.data.source as string;
    expect(existsSync(file.replace(/\.yaml$/, ".apis.json"))).toBe(true);
    const d = parse(await c.call("describe", { connector: "pets", search: "specific pet" }));
    expect(JSON.stringify(d)).toContain("/v1/pets/{petId}");
    const gone = parse(await c.call("connector_remove", { id: "pets" }));
    expect(gone.ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.yaml$/, ".apis.json"))).toBe(false);
  });

  it("explains a description it cannot use and adds nothing", async () => {
    const c = await client();
    const r = parse(await c.call("connector_add", { id: "bad", from_openapi: "https://spec.example.test/missing.json" }));
    expect(r).toMatchObject({ ok: false });
    expect(r.error).toContain("Cannot read the OpenAPI description");
    expect(c.core.registry.get("bad")).toBeUndefined();
    const both = parse(await c.call("connector_add", { id: "x", from_openapi: SPEC_URL, definition: "a: 1" }));
    expect(both).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("find with the API map", () => {
  it("lists public APIs with no connector yet, with how to add one", async () => {
    const c = await client();
    const r = parse(await c.call("find", { query: "braket", kind: "map" }));
    const hit = r.data.find((e: { id: string }) => e.id === "amazonaws.com:braket");
    expect(hit).toMatchObject({ type: "map", usable: false, provider: "amazonaws.com" });
    expect(hit.how).toMatch(/^connector_add\(\{id: "amazonaws_braket", from_openapi: "https:\/\/api\.apis\.guru\/.+\.json"\}\)$/);
    expect(existsSync(join(REPO_CONNECTORS, "..", "map", "apis-guru.json"))).toBe(true);
  });
  it("leaves out providers that already have a connector", async () => {
    const c = await client();
    const mine = "sonbal: 1\nid: aws_mine\nkind: http\ntitle: Mine\nhosts: { default: \"https://braket.us-east-1.amazonaws.com\" }\n";
    expect(parse(await c.call("connector_add", { id: "aws_mine", definition: mine })).ok).toBe(true);
    const r = parse(await c.call("find", { query: "braket", kind: "map" }));
    expect(r.data.filter((e: { provider?: string }) => e.provider === "amazonaws.com")).toEqual([]);
  });
});
