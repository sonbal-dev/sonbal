import { describe, expect, it } from "vitest";
import { fromOpenApi } from "../../src/connectors/openapi.js";
import { registrableDomain, searchMap, suggestedId, type MapSource } from "../../src/connectors/map.js";

const OAS3 = {
  openapi: "3.0.0",
  info: { title: "Weather API", description: "Forecasts for any place. More text here." },
  servers: [{ url: "https://api.example.test/v1" }],
  externalDocs: { url: "https://docs.example.test" },
  components: { securitySchemes: { key: { type: "apiKey", in: "query", name: "appid" } } },
  security: [{ key: [] }],
  paths: {
    "/forecast/{city}": {
      parameters: [{ name: "city", in: "path", description: "**City** . Example: `Paris` ." }],
      get: { operationId: "getForecast", summary: "Daily forecast", tags: ["forecast"], parameters: [{ name: "days", in: "query", required: true, description: "How many days." }, { name: "X-Trace", in: "header" }] },
      post: { summary: "Store a forecast" },
    },
    "/alerts": { get: { description: "Active weather alerts in a region. Second sentence." } },
  },
};

describe("fromOpenApi", () => {
  it("makes a definition with the host, the key and notes, and an API list with fields", () => {
    const r = fromOpenApi(OAS3, { id: "weather", specUrl: "https://spec.example.test/openapi.json", today: "2026-12-14" });
    expect(r.definition).toMatchObject({
      id: "weather", kind: "http", title: "Weather API", docs: "https://docs.example.test",
      hosts: { default: "https://api.example.test" },
      credentials: { api_key: { required: true } },
      auth: [{ in: "query", name: "appid", value: "{{secret.api_key}}" }],
    });
    expect(String(r.definition.notes)).toContain("3 operations (2 GET)");
    expect(String(r.definition.notes)).toContain("Paths start with /v1");
    expect(r.catalog).toMatchObject({ as_of: "2026-12-14", docs: "https://docs.example.test" });
    const get = r.catalog.apis.find((a) => a.id === "getForecast")!;
    expect(get).toMatchObject({ method: "GET", path: "/v1/forecast/{city}", name: "Daily forecast", group: "forecast", fields: { city: "City. Example: Paris.*", days: "How many days.*" } });
    expect(get.fields).not.toHaveProperty("X-Trace");
    const alerts = r.catalog.apis.find((a) => a.path === "/v1/alerts")!;
    expect(alerts).toMatchObject({ id: "get_/alerts", name: "Active weather alerts in a region." });
  });

  it("reads Swagger 2 host and basePath, and bearer or OAuth as a pasted token", () => {
    const r = fromOpenApi({
      swagger: "2.0", info: { title: "Old" }, host: "old.example.test", basePath: "/api", schemes: ["https"],
      securityDefinitions: { o: { type: "oauth2", flow: "implicit" } },
      paths: { "/items": { get: { operationId: "list" } } },
    }, { id: "old", today: "2026-12-14" });
    expect(r.definition).toMatchObject({ hosts: { default: "https://old.example.test" }, auth: [{ in: "header", name: "Authorization", value: "Bearer {{secret.token}}" }] });
    expect(r.catalog.apis[0]).toMatchObject({ path: "/api/items" });
    expect(r.notes.join(" ")).toContain("OAuth 2");
  });

  it("resolves a relative server address against the spec's address, and needs no key when none is declared", () => {
    const r = fromOpenApi({ openapi: "3.1.0", info: {}, servers: [{ url: "/v2" }], paths: { "/x": { get: {} } } }, { id: "rel", specUrl: "https://host.example.test/spec.yaml", today: "2026-12-14" });
    expect(r.definition.hosts).toEqual({ default: "https://host.example.test" });
    expect(r.definition).not.toHaveProperty("credentials");
    expect(r.catalog.apis[0]!.path).toBe("/v2/x");
  });

  it("refuses what is not an OpenAPI description, one with no server, and one with no operations", () => {
    expect(() => fromOpenApi({ hello: 1 }, { id: "x", today: "2026-12-14" })).toThrow(/not an OpenAPI/);
    expect(() => fromOpenApi({ openapi: "3.0.0", paths: { "/a": { get: {} } } }, { id: "x", today: "2026-12-14" })).toThrow(/server address/);
    expect(() => fromOpenApi({ openapi: "3.0.0", servers: [{ url: "https://a.test" }], paths: {} }, { id: "x", today: "2026-12-14" })).toThrow(/no operations/);
  });
});

describe("API map search", () => {
  const src: MapSource = {
    file: "t.json", as_of: "2026-12-14", source: "test",
    apis: [
      { id: "weather.test:forecast", name: "Forecast API", about: "Weather forecasts.", categories: ["open_data"], provider: "weather.test", spec: "https://s/1.json" },
      { id: "binance.com", name: "Binance Weather", about: "Not really.", categories: [], provider: "binance.com", spec: "https://s/2.json" },
      { id: "other.test", name: "Other", about: "Has a weather word.", categories: [], provider: "other.test", spec: "https://s/3.json" },
    ],
  };
  it("needs every word, ranks names first, and skips providers that already have a connector", () => {
    const hits = searchMap("weather", new Set(["binance.com"]), [src]);
    expect(hits.map((h) => h.entry.id)).toEqual(["weather.test:forecast", "other.test"]);
    expect(searchMap("weather nothing", new Set(), [src])).toEqual([]);
  });
  it("names a connector id and a registrable domain", () => {
    expect(suggestedId(src.apis[0]!)).toBe("weather_forecast");
    expect(suggestedId({ ...src.apis[0]!, id: "1forge.com" })).toBe("_1forge");
    expect(registrableDomain("api.binance.com")).toBe("binance.com");
  });
});
