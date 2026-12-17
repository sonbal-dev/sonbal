import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROFILE_PATTERN } from "../../src/core/types.js";
import { credentialsOf, PAGE_ENTRY_NS, SITE_CREDENTIALS, SITE_NAME_PATTERN, SITE_NS, siteOrigins, siteOriginsIssues } from "../../src/core/site.js";
import { testCore } from "../helpers/test-core.js";

let core: Awaited<ReturnType<typeof testCore>>;
beforeEach(async () => { core = await testCore({}); });
afterEach(async () => { await core.close(); });

const setOrigins = (value: string, name = "demo") => core.vault.set(SITE_NS, name, "origins", value, { source: "tool", secret: false });

describe("site namespace", () => {
  it("credentialsOf(site) lists the four fields; a connector gives its own definition; an unknown id gives nothing", () => {
    const site = credentialsOf(core, "site")!;
    expect(Object.keys(site.credentials)).toEqual(["username", "password", "totp", "origins"]);
    expect(SITE_CREDENTIALS.username!.secret).toBe(true);
    expect(SITE_CREDENTIALS.origins!.secret).toBe(false);
    expect(SITE_CREDENTIALS.totp!.help).toBe("base32 seed or otpauth:// address");
    expect(credentialsOf(core, "no-such-connector")).toBeUndefined();
    expect(PAGE_ENTRY_NS).toBe("_page_entry");
  });

  it("SITE_NAME_PATTERN agrees with PROFILE_PATTERN", () => {
    expect(SITE_NAME_PATTERN.source).toBe(PROFILE_PATTERN.source);
    for (const n of ["demo", "a_b-1", "", "bad name", "a.b"]) expect(SITE_NAME_PATTERN.test(n), n).toBe(PROFILE_PATTERN.test(n));
  });

  it("siteOrigins normalizes, keeps wildcard patterns and drops other schemes with an issue", async () => {
    await setOrigins("https://WWW.Example.com/login?x=1\n*.Example.com, ftp://x\nhttps://www.example.com:443\nnot a url\n*.bad_host");
    expect(siteOrigins(core.vault, "demo")).toEqual(["https://www.example.com", "*.example.com"]);
    const issues = siteOriginsIssues(core.vault, "demo");
    expect(issues).toHaveLength(3);
    expect(issues[0]).toContain("ftp://x");
  });

  it("siteOrigins is empty without a stored value and never borrows another sign-in's origins", async () => {
    expect(siteOrigins(core.vault, "demo")).toEqual([]);
    await setOrigins("https://a.example", "default");
    expect(siteOrigins(core.vault, "demo")).toEqual([]);
    expect(siteOrigins(core.vault, "default")).toEqual(["https://a.example"]);
  });
});
