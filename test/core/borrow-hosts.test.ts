// Residual review fixes: which hosts the default profile uses (same rule as resolveHost), and overrides of code
// built-ins keeping their profile -> host mapping.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { FAKE_KIS } from "../helpers/fixtures.js";
import { REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const head = (id: string, hosts: string, rest = ""): string => `sonbal: 1
id: ${id}
kind: http
hosts:
${hosts}
${rest}credentials:
  api_key: { label: Key, required: true, profiles: true }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.api_key}}" }
`;

const KEY = "fakeBorrowKey123456";

describe("NB1: the default profile's hosts follow resolveHost", () => {
  it("1. every host claimed by a named profile, no default host, no routes: testnet borrows nothing", async () => {
    const def = head("ex1", "  live: https://live.example.test\n  test: https://test.example.test", "profiles:\n  main: { host: live }\n  testnet: { host: test }\n");
    const core = await testCore({ user: { "ex1.yaml": def }, secrets: { "ex1.default.api_key": KEY } });
    expect(core.registry.borrowsDefault("ex1", "testnet", "api_key")).toBe(false);
    expect(core.vault.resolveField("ex1", "testnet", "api_key")).toBeUndefined();
    expect(core.vault.resolveField("ex1", "default", "api_key")?.value).toBe(KEY);
  });

  it("2. default host plus a paper host: paper borrows nothing", async () => {
    const def = head("ex2", "  default: https://real.example.test\n  paper: https://paper.example.test", "profiles:\n  paper: { host: paper }\n");
    const core = await testCore({ user: { "ex2.yaml": def }, secrets: { "ex2.default.api_key": KEY } });
    expect(core.registry.borrowsDefault("ex2", "paper", "api_key")).toBe(false);
    expect(core.vault.resolveField("ex2", "paper", "api_key")).toBeUndefined();
  });

  it("3. a profile on a host the default profile reaches through a route borrows", async () => {
    const def = head("ex3", "  spot: https://spot.example.test\n  futures: https://futures.example.test",
      "routes:\n  - { prefix: /spot/, host: spot }\n  - { prefix: /fut/, host: futures }\nprofiles:\n  sub: { host: spot }\n");
    const core = await testCore({ user: { "ex3.yaml": def }, secrets: { "ex3.default.api_key": KEY } });
    expect(core.registry.borrowsDefault("ex3", "sub", "api_key")).toBe(true);
    expect(core.vault.resolveField("ex3", "sub", "api_key")?.value).toBe(KEY);
  });

  it("4. a single host and a named profile without its own host: borrows", async () => {
    const def = head("ex4", "  only: https://only.example.test", "profiles:\n  team: { }\n");
    const core = await testCore({ user: { "ex4.yaml": def }, secrets: { "ex4.default.api_key": KEY } });
    expect(core.registry.borrowsDefault("ex4", "team", "api_key")).toBe(true);
    expect(core.vault.resolveField("ex4", "team", "api_key")?.value).toBe(KEY);
  });
});

describe("NB2: a code built-in override keeps its profile hosts", () => {
  const KIS_NO_PAPER = `sonbal: 1
id: kis
kind: http
hosts:
  real: https://openapi.koreainvestment.com:9443
  paper: https://openapivts.koreainvestment.com:29443
credentials:
  app_key: { label: App key, profiles: true }
  app_secret: { label: App secret, profiles: true }
`;
  const KIS_KEEPS_PAPER = KIS_NO_PAPER.replace("credentials:", "profiles:\n  paper: { host: paper }\ncredentials:");

  it("dropping profiles.paper is a load error naming the profile", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, user: { "kis.yaml": KIS_NO_PAPER }, secrets: FAKE_KIS });
    const err = core.registry.errors().find((e) => e.id === "kis");
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/paper/); expect(err!.message).toMatch(/new id/);
    expect(core.registry.get("kis")!.builtin).toBe(true);
  });

  it("remapping profiles.paper to the real host is refused too", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, user: { "kis.yaml": KIS_KEEPS_PAPER.replace("{ host: paper }", "{ host: real }") } });
    expect(core.registry.errors().find((e) => e.id === "kis")?.message).toMatch(/paper/);
  });

  it("an override that keeps paper's host loads", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, user: { "kis.yaml": KIS_KEEPS_PAPER } });
    expect(core.registry.errors().filter((e) => e.id === "kis")).toEqual([]);
    expect(core.registry.get("kis")!.builtin).toBe(false);
  });
});
