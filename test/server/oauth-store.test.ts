import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Paths } from "../../src/core/paths.js";
import { Redactor } from "../../src/core/redact.js";
import { Vault } from "../../src/core/vault.js";
import { OAuthStore, type TokenPair } from "../../src/server/oauth/store.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const TTL = { access_s: 3600, refresh_days: 30 };
const DAY = 86_400_000;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const REQ = { client_id: "c1", redirect_uri: CALLBACK, code_challenge: "x".repeat(43), scope: "sonbal", resource: "https://hub.example.com/mcp" };

let home: Paths;
let clock: ReturnType<typeof fakeClock>;
let redactor: Redactor;
let masterKey: Buffer;
let warned: string[];

beforeEach(() => {
  home = tmpHome();
  clock = fakeClock();
  redactor = new Redactor();
  masterKey = randomBytes(32);
  warned = [];
});

async function open(): Promise<OAuthStore> {
  const vault = await Vault.open(home, { kind: "env", load: async () => masterKey, create: async () => masterKey }, redactor, clock);
  return OAuthStore.open(home, vault, redactor, clock, TTL, (m) => warned.push(m));
}

const serverFile = (name: string): string => join(home.state, "server", name);
const fileText = (name: string): string => (existsSync(serverFile(name)) ? readFileSync(serverFile(name), "utf8") : "");

async function connected(): Promise<{ s: OAuthStore; client_id: string; pair: TokenPair }> {
  const s = await open();
  const { client_id } = s.registerClient({ client_name: "Claude", redirect_uris: [CALLBACK], kind: "dcr" });
  return { s, client_id, pair: s.issue(client_id, "sonbal") };
}

describe("OAuthStore", () => {
  it("a code is single use and expires after 60 s", async () => {
    const s = await open();
    const code = s.newCode(REQ);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(redactor.redact(code)).toBe("***");
    expect(s.takeCode(code)).toEqual({ ...REQ, expires: clock.now() + 60_000 });
    expect(s.takeCode(code)).toBeUndefined();

    const late = s.newCode(REQ);
    clock.advance(60_000);
    expect(s.takeCode(late)).toBeUndefined();
    const ok = s.newCode(REQ);
    clock.advance(59_999);
    expect(s.takeCode(ok)?.client_id).toBe("c1");
    expect(s.takeCode("not-a-code")).toBeUndefined();
    expect(fileText("grants.json")).not.toContain(code);
  });

  it("keeps at most 1000 codes pending, dropping the oldest", async () => {
    const s = await open();
    const first = s.newCode(REQ);
    const second = s.newCode(REQ);
    for (let i = 0; i < 999; i++) s.newCode(REQ);
    expect(s.takeCode(first)).toBeUndefined();
    expect(s.takeCode(second)).toBeDefined();
  });

  it("issue gives 32-byte random tokens; only HMAC hashes reach the disk; the values are registered with the redactor", async () => {
    const { s, client_id, pair } = await connected();
    expect(pair).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "sonbal" });
    for (const t of [pair.access_token, pair.refresh_token]) {
      expect(Buffer.from(t, "base64url")).toHaveLength(32);
      expect(redactor.redact(`Bearer ${t}`)).toBe("Bearer ***");
    }
    expect(pair.access_token).not.toBe(pair.refresh_token);
    const onDisk = fileText("grants.json") + fileText("clients.json");
    expect(fileText("grants.json")).not.toBe("");
    expect(onDisk).not.toContain(pair.access_token);
    expect(onDisk).not.toContain(pair.refresh_token);
    expect(s.access(pair.access_token)).toMatchObject({ client_id, scope: "sonbal" });
    expect(s.access(pair.refresh_token)).toBeUndefined();
    // the vault's token key never lands in plain files either
    const key = (await Vault.open(home, { kind: "env", load: async () => masterKey, create: async () => masterKey }, new Redactor(), clock))
      .kvGet("_internal.server", "token_key")!.value;
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(onDisk).not.toContain(key);
    expect(redactor.redact(key)).toBe("***");
  });

  it("refresh rotates: the new pair works, the old refresh token is invalid_grant", async () => {
    const { s, client_id, pair } = await connected();
    const grant = s.access(pair.access_token)!.grant;
    const next = s.refresh(pair.refresh_token, client_id);
    if (next === "invalid_grant") throw new Error("refresh failed");
    expect(next.refresh_token).not.toBe(pair.refresh_token);
    expect(next.scope).toBe("sonbal");
    expect(s.access(next.access_token)?.grant).toBe(grant);
    expect(s.access(pair.access_token)).toBeUndefined();
    expect(s.grants()).toHaveLength(1);
    expect(s.refresh(next.access_token, client_id)).toBe("invalid_grant");
    expect(s.refresh("garbage", client_id)).toBe("invalid_grant");
    clock.advance(61_000);
    expect(s.refresh(pair.refresh_token, client_id)).toBe("invalid_grant");
  });

  it("a refresh token presented by another client is invalid_grant and leaves the grant alone", async () => {
    const { s, client_id, pair } = await connected();
    expect(s.refresh(pair.refresh_token, "someone-else")).toBe("invalid_grant");
    expect(s.access(pair.access_token)).toBeDefined();
    expect(s.refresh(pair.refresh_token, client_id)).not.toBe("invalid_grant");
  });

  it("a refresh token used twice ends the whole grant (theft detection)", async () => {
    const { s, client_id, pair } = await connected();
    const r2 = s.refresh(pair.refresh_token, client_id);
    if (r2 === "invalid_grant") throw new Error("refresh failed");
    clock.advance(61_000); // past the grace for the previous token
    const ended: unknown[] = [];
    expect(s.refresh(pair.refresh_token, client_id, (g) => ended.push(g))).toBe("invalid_grant");
    // The caller hears which connection ended (no hash material), so it can record it.
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ client_id, scope: "sonbal" });
    expect(JSON.stringify(ended[0])).not.toMatch(/hash|refresh|access/);
    expect(s.access(r2.access_token)).toBeUndefined();
    expect(s.refresh(r2.refresh_token, client_id, (g) => ended.push(g))).toBe("invalid_grant");
    expect(ended).toHaveLength(1);   // an unknown token ends nothing and reports nothing
    expect(s.grants()).toEqual([]);
  });

  it("access tokens expire after access_s; refresh tokens after refresh_days without use, renewed on each use", async () => {
    const { s, client_id, pair } = await connected();
    clock.advance(3_599_999);
    expect(s.access(pair.access_token)).toBeDefined();
    clock.advance(1);
    expect(s.access(pair.access_token)).toBeUndefined();

    // used at day 29, the new refresh token lives 30 days from then
    clock.advance(29 * DAY);
    const r2 = s.refresh(pair.refresh_token, client_id);
    if (r2 === "invalid_grant") throw new Error("refresh failed");
    clock.advance(30 * DAY - 1);
    const r3 = s.refresh(r2.refresh_token, client_id);
    if (r3 === "invalid_grant") throw new Error("refresh failed");
    clock.advance(30 * DAY);
    expect(s.refresh(r3.refresh_token, client_id)).toBe("invalid_grant");
    expect(s.grants()).toEqual([]);
  });

  it("tokens survive reopening the store (same vault key)", async () => {
    const { client_id, pair } = await connected();
    const again = await open();
    expect(again.access(pair.access_token)).toMatchObject({ client_id, scope: "sonbal" });
    expect(again.client(client_id)?.client_name).toBe("Claude");
    const next = again.refresh(pair.refresh_token, client_id);
    expect(next).not.toBe("invalid_grant");

    // with a different vault key the stored hashes mean nothing: the store starts with no grants
    masterKey = randomBytes(32);
    home.vault = join(home.home, "vault2");
    mkdirSync(home.vault);
    const fresh = await open();
    expect(fresh.grants()).toEqual([]);
    expect(warned.join("\n")).toMatch(/token key/);
  });

  it("a token presented after a restart is registered with the redactor again", async () => {
    const { pair } = await connected();
    redactor = new Redactor();
    const again = await open();
    expect(redactor.has(pair.access_token)).toBe(false);
    again.access(pair.access_token);
    expect(redactor.redact(pair.access_token)).toBe("***");
  });

  it("rotated-out and revoked values leave the redactor; the live ones stay", async () => {
    const { s, client_id, pair } = await connected();
    const next = s.refresh(pair.refresh_token, client_id);
    if (next === "invalid_grant") throw new Error("refresh failed");
    expect(redactor.has(pair.access_token)).toBe(false);
    expect(redactor.has(pair.refresh_token)).toBe(false);
    expect(redactor.redact(next.access_token)).toBe("***");
    expect(redactor.redact(next.refresh_token)).toBe("***");
    s.revoke(next.access_token);
    expect(redactor.has(next.access_token)).toBe(false);
    expect(redactor.has(next.refresh_token)).toBe(false);

    const other = s.issue(client_id, "sonbal");
    s.revokeAll();
    expect(redactor.has(other.access_token)).toBe(false);
    expect(redactor.has(other.refresh_token)).toBe(false);
  });

  it("used, expired and dropped codes leave the redactor", async () => {
    const s = await open();
    const used = s.newCode(REQ);
    s.takeCode(used);
    expect(redactor.has(used)).toBe(false);
    const expired = s.newCode(REQ);
    clock.advance(60_000);
    s.newCode(REQ);
    expect(redactor.has(expired)).toBe(false);
    const pending = s.newCode(REQ);
    s.revokeAll();
    expect(redactor.has(pending)).toBe(false);
  });

  it("expired grants leave the redactor; values seen after a restart follow the same rules", async () => {
    const { s, client_id, pair } = await connected();
    clock.advance(30 * DAY);
    s.issue(client_id, "sonbal"); // a write prunes the expired grant
    expect(redactor.has(pair.access_token)).toBe(false);
    expect(redactor.has(pair.refresh_token)).toBe(false);

    const live = s.issue(client_id, "sonbal");
    redactor = new Redactor();
    const again = await open();
    again.access(live.access_token);
    expect(redactor.has(live.access_token)).toBe(true);
    const rotated = again.refresh(live.refresh_token, client_id);
    if (rotated === "invalid_grant") throw new Error("refresh failed");
    expect(redactor.has(live.access_token)).toBe(false);
    expect(redactor.has(rotated.refresh_token)).toBe(true);
  });

  it("the previous refresh token from the same client within 60 s refreshes normally (grace)", async () => {
    const { s, client_id, pair } = await connected();
    const r2 = s.refresh(pair.refresh_token, client_id);
    if (r2 === "invalid_grant") throw new Error("refresh failed");
    clock.advance(60_000);
    const r3 = s.refresh(pair.refresh_token, client_id);
    if (r3 === "invalid_grant") throw new Error("grace refresh failed");
    expect(r3.refresh_token).not.toBe(r2.refresh_token);
    expect(s.access(r3.access_token)).toBeDefined();
    expect(s.access(r2.access_token)).toBeUndefined();
    expect(s.grants()).toHaveLength(1);
    // r2 is now the previous one and still in grace; r1 is two rotations back
    expect(s.refresh(pair.refresh_token, client_id)).toBe("invalid_grant");
    expect(s.access(r3.access_token)).toBeUndefined();
    expect(s.grants()).toEqual([]);
  });

  it("the previous refresh token after 60 s, or from another client, does not get the grace", async () => {
    const { s, client_id, pair } = await connected();
    const r2 = s.refresh(pair.refresh_token, client_id);
    if (r2 === "invalid_grant") throw new Error("refresh failed");
    expect(s.refresh(pair.refresh_token, "someone-else")).toBe("invalid_grant");
    expect(s.access(r2.access_token)).toBeDefined();
    clock.advance(61_000);
    expect(s.refresh(pair.refresh_token, client_id)).toBe("invalid_grant");
    expect(s.access(r2.access_token)).toBeUndefined();
    expect(s.grants()).toEqual([]);
  });

  it("the grace survives reopening the store", async () => {
    const { client_id, pair } = await connected();
    const s = await open();
    const r2 = s.refresh(pair.refresh_token, client_id);
    if (r2 === "invalid_grant") throw new Error("refresh failed");
    clock.advance(30_000);
    expect((await open()).refresh(pair.refresh_token, client_id)).not.toBe("invalid_grant");
  });

  it("the 201st DCR client evicts the oldest one that never got a token", async () => {
    const s = await open();
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      ids.push(s.registerClient({ client_name: `app ${i}`, redirect_uris: [CALLBACK], kind: "dcr" }).client_id);
      clock.advance(1);
    }
    s.issue(ids[0]!, "sonbal");
    s.putCimdClient({ client_id: "https://app.example.com/client.json", redirect_uris: [CALLBACK], kind: "cimd", created: clock.now() });
    const late = s.registerClient({ client_name: "late", redirect_uris: [CALLBACK], kind: "dcr" });
    expect(s.client(ids[0]!)).toBeDefined(); // has a grant
    expect(s.client(ids[1]!)).toBeUndefined(); // oldest without one
    expect(s.client(ids[2]!)).toBeDefined();
    expect(s.client(late.client_id)).toBeDefined();
    expect(s.client("https://app.example.com/client.json")).toBeDefined(); // CIMD clients do not count
    const reopened = await open();
    expect(reopened.client(ids[1]!)).toBeUndefined();
    expect(reopened.client(late.client_id)?.kind).toBe("dcr");
  });

  it("when all 200 DCR clients have grants, the least recently used one goes, with its grants", async () => {
    const s = await open();
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) {
      ids.push(s.registerClient({ redirect_uris: [CALLBACK], kind: "dcr" }).client_id);
      clock.advance(1);
    }
    const pairs = ids.map((id) => s.issue(id, "sonbal"));
    clock.advance(1);
    s.issue(ids[0]!, "sonbal"); // ids[0] used last; ids[1] is now the least recently used
    s.registerClient({ redirect_uris: [CALLBACK], kind: "dcr" });
    expect(s.client(ids[0]!)).toBeDefined();
    expect(s.client(ids[1]!)).toBeUndefined();
    expect(s.access(pairs[1]!.access_token)).toBeUndefined();
    expect(s.access(pairs[2]!.access_token)).toBeDefined();
  });

  it("cached CIMD clients are forgotten after 24 h", async () => {
    const s = await open();
    const id = "https://app.example.com/client.json";
    s.putCimdClient({ client_id: id, client_name: "App", redirect_uris: [CALLBACK], kind: "cimd", created: clock.now() });
    clock.advance(DAY - 1);
    expect(s.client(id)?.client_name).toBe("App");
    clock.advance(1);
    expect(s.client(id)).toBeUndefined();
  });

  it("revokeGrant and revokeAll end access at once", async () => {
    const { s, client_id, pair } = await connected();
    const other = s.issue(client_id, "sonbal");
    expect(s.grants()).toHaveLength(2);
    s.revokeGrant(s.access(pair.access_token)!.grant);
    expect(s.access(pair.access_token)).toBeUndefined();
    expect(s.refresh(pair.refresh_token, client_id)).toBe("invalid_grant");
    expect(s.access(other.access_token)).toBeDefined();

    const code = s.newCode(REQ);
    s.revokeAll();
    expect(s.access(other.access_token)).toBeUndefined();
    expect(s.grants()).toEqual([]);
    expect(s.takeCode(code)).toBeUndefined();
    expect((await open()).access(other.access_token)).toBeUndefined();
  });

  it("revoke takes an access or a refresh token and ends that grant; unknown values do nothing", async () => {
    const { s, client_id, pair } = await connected();
    const other = s.issue(client_id, "sonbal");
    s.revoke("unknown");
    s.revoke(randomBytes(32).toString("base64url"));
    expect(s.grants()).toHaveLength(2);
    s.revoke(pair.refresh_token);
    expect(s.access(pair.access_token)).toBeUndefined();
    s.revoke(other.access_token);
    expect(s.refresh(other.refresh_token, client_id)).toBe("invalid_grant");
    expect(s.grants()).toEqual([]);
  });

  it("grants() lists connections without hash material; last_used is written at most once a minute", async () => {
    const { s, client_id, pair } = await connected();
    const created = clock.now();
    const [g] = s.grants();
    expect(g).toEqual({ id: expect.any(String), client_id, client_name: "Claude", scope: "sonbal", created, last_used: created });
    expect(JSON.stringify(s.grants())).not.toMatch(/hash/);

    const before = fileText("grants.json");
    clock.advance(30_000);
    s.access(pair.access_token);
    expect(s.grants()[0]!.last_used).toBe(created + 30_000);
    expect(fileText("grants.json")).toBe(before);
    clock.advance(30_000);
    s.access(pair.access_token);
    expect(fileText("grants.json")).not.toBe(before);
    expect((await open()).grants()[0]!.last_used).toBe(created + 60_000);

    clock.advance(10_000);
    s.access(pair.access_token);
    s.flush();
    expect((await open()).grants()[0]!.last_used).toBe(created + 70_000);
  });

  it("an unreadable file is set aside with a warning and the store starts empty", async () => {
    const { pair } = await connected();
    writeFileSync(serverFile("grants.json"), "{not json");
    writeFileSync(serverFile("clients.json"), JSON.stringify({ clients: "nope" }));
    const s = await open();
    expect(s.access(pair.access_token)).toBeUndefined();
    expect(s.grants()).toEqual([]);
    expect(warned.filter((w) => /grants\.json|clients\.json/.test(w))).toHaveLength(2);
    const aside = readdirSync(join(home.state, "server")).filter((f) => f.includes(".corrupt-"));
    expect(aside).toHaveLength(2);
    expect(readFileSync(join(home.state, "server", aside.find((f) => f.startsWith("grants"))!), "utf8")).toBe("{not json");
    // and it works afterwards
    const { client_id } = s.registerClient({ redirect_uris: [CALLBACK], kind: "dcr" });
    expect(s.access(s.issue(client_id, "sonbal").access_token)).toBeDefined();
  });

  it("a missing state folder is not an error", async () => {
    const s = await open();
    expect(s.grants()).toEqual([]);
    expect(warned).toEqual([]);
  });

  it("a personal token: one long-lived access token named by the owner, listed, refused after its days, ended by revokeGrant", async () => {
    const s = await open();
    const { token, grant } = s.issuePersonal("  Pickle  ", 30);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(redactor.has(token)).toBe(true);
    expect(grant).toMatchObject({ client_id: "personal", client_name: "Pickle", scope: "sonbal", personal: true, expires: clock.now() + 30 * DAY });
    expect(s.access(token)).toMatchObject({ client_id: "personal", scope: "sonbal", grant: grant.id });
    expect(s.grants()).toEqual([grant]);
    expect(fileText("grants.json")).not.toContain(token);
    expect(s.refresh(token, "personal")).toBe("invalid_grant");

    const again = await open();
    expect(again.access(token)).toMatchObject({ grant: grant.id });
    expect(again.grants()[0]).toMatchObject({ personal: true, client_name: "Pickle" });

    clock.advance(30 * DAY);
    expect(again.access(token)).toBeUndefined();
    expect(again.grants()).toEqual([]);

    const t2 = again.issuePersonal("Muse", 365);
    expect(again.revokeGrant(t2.grant.id)?.client_name).toBe("Muse");
    expect(again.access(t2.token)).toBeUndefined();
  });

  it("editing a personal token renames it and/or sets a new expiry from now; the token value stays; OAuth grants are not editable", async () => {
    const s = await open();
    const { token, grant } = s.issuePersonal("Pickle", 30);
    clock.advance(10 * DAY);
    const g = s.editPersonal(grant.id, { name: " Pickle phone ", days: 90 });
    expect(g).toMatchObject({ id: grant.id, client_name: "Pickle phone", personal: true, expires: clock.now() + 90 * DAY });
    expect(s.access(token)).toMatchObject({ grant: grant.id });
    expect((await open()).grants()[0]).toMatchObject({ client_name: "Pickle phone", expires: clock.now() + 90 * DAY });
    expect(s.editPersonal(grant.id, { name: "P2" })).toMatchObject({ client_name: "P2", expires: clock.now() + 90 * DAY });
    expect(() => s.editPersonal(grant.id, {})).toThrow(/name, days or scope/);
    expect(() => s.editPersonal(grant.id, { days: 0 })).toThrow(/days/);
    expect(() => s.editPersonal("nope", { name: "x" })).toThrow(/No personal token/);
    const { client_id } = await connected();
    const s2 = await open();
    const oauth = s2.grants().find((x) => x.client_id === client_id)!;
    expect(() => s2.editPersonal(oauth.id, { name: "x" })).toThrow(/No personal token/);
  });

  it("a personal token needs a name of 1-60 characters and 1-3650 whole days", async () => {
    const s = await open();
    for (const [name, days] of [["", 30], ["   ", 30], ["x".repeat(61), 30], ["ok", 0], ["ok", 3651], ["ok", 1.5]] as const) {
      expect(() => s.issuePersonal(name, days), `${name}/${days}`).toThrow(/name|days/);
    }
    expect(s.grants()).toEqual([]);
  });
});
