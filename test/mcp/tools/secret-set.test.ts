import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { connect, text } from "../../helpers/mcp.js";

afterEach(() => { vi.unstubAllEnvs(); });

const PASSWORD = "fakeSitePassword987654";
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));

async function tc(route: "local" | "remote" | "attached" = "local", hub = false) {
  const links = { secretUrl: () => "http://127.0.0.1:1/", open: async () => true, adminUrl: () => "x", approvalUrl: () => "y" };
  let me: Awaited<ReturnType<typeof connect>> | undefined;
  me = await connect({ core: {}, route, register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session], hub }) });
  return me;
}

describe("secret_set for site sign-ins", () => {
  it("stores site.<name>.password, masks it at once and never echoes it", async () => {
    const s = await tc();
    const r = await s.call("secret_set", { connector: "site", field: "password", value: PASSWORD, account: "demo" });
    expect(parse(r).data).toEqual({ stored: "site.demo.password", value: "***" });
    expect(text(r)).not.toContain(PASSWORD);
    expect(s.core.vault.resolveField("site", "demo", "password")!.value).toBe(PASSWORD);
    expect(s.core.redactor.count(`x ${PASSWORD} y`)).toBe(1);
    expect(JSON.stringify(await s.core.audit.query({}))).not.toContain(PASSWORD);
  });

  it("origins are the user's: blocked_by_policy", async () => {
    const s = await tc();
    const r = parse(await s.call("secret_set", { connector: "site", field: "origins", value: "https://a.example", account: "demo" }));
    expect(r).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect(r.error).toContain("origins are set by the user on the key entry page");
    expect(s.core.vault.resolveField("site", "demo", "origins")).toBeUndefined();
  });

  it.each(["remote", "attached"] as const)("is refused on a %s session (J16) and stores nothing", async (route) => {
    const s = await tc(route);
    const r = parse(await s.call("secret_set", { connector: "site", field: "password", value: PASSWORD, account: "demo" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toContain("(J16)");
    expect(s.core.vault.list("site")).toEqual([]);
  });

  it("is refused on a hub without a screen even on its own local session (J16) and stores nothing", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const s = await tc("local", true);
    const r = parse(await s.call("secret_set", { connector: "site", field: "password", value: PASSWORD, account: "demo" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toContain("(J16)");
    expect(s.core.vault.list("site")).toEqual([]);
  });

  it("site:<name> points to the right form", async () => {
    const s = await tc();
    const r = parse(await s.call("secret_set", { connector: "site:demo", field: "password", value: PASSWORD }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error + JSON.stringify(r.next_steps)).toContain('connector "site" with account "demo"');
  });

  it("needs a valid site name in account", async () => {
    const s = await tc();
    expect(parse(await s.call("secret_set", { connector: "site", field: "password", value: PASSWORD }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_set", { connector: "site", field: "password", value: PASSWORD, account: "bad name" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_set", { connector: "site", field: "nope", value: PASSWORD, account: "demo" }))).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
