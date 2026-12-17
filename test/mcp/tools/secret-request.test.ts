import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminLinks } from "../../../src/mcp/tools/index.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { connect, text, type ConnectOptions, type Connected } from "../../helpers/mcp.js";

type SecretUrl = Parameters<AdminLinks["secretUrl"]>;
let seen: SecretUrl[];
let links: AdminLinks & { open: ReturnType<typeof vi.fn> };

/** The entry link as the admin server builds it (the path and query a one-time link leads to). */
function entryLink(...[connector, profile, fields, opts]: SecretUrl): string {
  const q = new URLSearchParams();
  if (profile !== undefined) q.set("profile", profile);
  if (fields?.length) q.set("fields", fields.join(","));
  for (const [f, v] of Object.entries(opts?.prefill ?? {})) q.set(`prefill_${f}`, v);
  return `http://127.0.0.1:7662/secrets/${encodeURIComponent(connector)}?${q}`;
}

async function tc(route: ConnectOptions["route"] = "local", hub = false): Promise<Connected> {
  let me: Connected | undefined;
  me = await connect({
    core: {},
    route,
    register: (ts, c) => registerCoreTools(ts, c, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session], hub }),
  });
  return me;
}
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));

beforeEach(() => {
  seen = [];
  links = {
    secretUrl: (...a) => { seen.push(a); return entryLink(...a); },
    open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/", approvalUrl: () => "http://127.0.0.1:7662/approvals",
  };
});

describe("secret_request for site sign-ins", () => {
  it("site:demo returns the entry link and opens it on a local session", async () => {
    const s = await tc();
    const r = parse(await s.call("secret_request", { connector: "site:demo" }));
    expect(r.ok).toBe(true);
    expect(r.data.url).toBe("http://127.0.0.1:7662/secrets/site?profile=demo");
    expect(r.data.opened).toBe(true);
    expect(r.data.fields_missing).toEqual(["username", "password"]);   // totp and origins are optional
    expect(links.open).toHaveBeenCalledTimes(1);
  });

  it("url passes only its origin as the origins prefill, never a path or query", async () => {
    const s = await tc();
    const r = parse(await s.call("secret_request", { connector: "site:demo", url: "https://www.example.com/login?next=/a" }));
    expect(r.data.url).toContain("prefill_origins=https%3A%2F%2Fwww.example.com");
    expect(r.data.url).not.toMatch(/login|next/);
    expect(JSON.stringify(seen)).not.toContain("next=");
  });

  it("fields limits the page; an unknown field is refused", async () => {
    const s = await tc();
    const r = parse(await s.call("secret_request", { connector: "site:demo", fields: ["password"] }));
    expect(r.data.fields_missing).toEqual(["password"]);
    expect(parse(await s.call("secret_request", { connector: "site:demo", fields: ["nope"] }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("bad names, bad urls, account and url on a connector are bad_request", async () => {
    const s = await tc();
    expect(parse(await s.call("secret_request", { connector: "site:bad name" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_request", { connector: "site:" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_request", { connector: "site:demo", url: "ftp://x.example" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(parse(await s.call("secret_request", { connector: "site:demo", account: "x" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(links.open).not.toHaveBeenCalled();
  });

  it.each(["remote", "attached"] as const)("is refused on a %s session with no page opened (J16)", async (route) => {
    const s = await tc(route);
    const r = parse(await s.call("secret_request", { connector: "site:demo" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toContain("site sign-ins are kept on the PC whose browser uses them (J16); call secret_request from a client on that PC");
    expect(links.open).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("is refused in hub mode even for the hub's own local session (J16)", async () => {
    const s = await tc("local", true);
    const r = parse(await s.call("secret_request", { connector: "site:demo" }));
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(r.error).toContain("(J16)");
    expect(links.open).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });
});
