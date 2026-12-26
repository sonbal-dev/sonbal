import { describe, expect, it } from "vitest";
import { inspect } from "node:util";
import { hasPlaceholder, originAllowed, refOf, resolveText, type SecretRef } from "../../../src/web/control/secret-text.js";
import { SonbalError } from "../../../src/core/types.js";

const entries: Record<string, string> = {
  "site.demo.password": "Pw-demo-123456",
  "site.demo.totp": "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",   // RFC 6238 test seed "12345678901234567890"
  "kis.default.app_key": "kisAppKey-987654",
};
const vault = (state: "unlocked" | "locked" = "unlocked") => ({
  state, lockedReason: "test lock",
  resolveField: (c: string, p: string | undefined, f: string) => {
    const v = entries[`${c}.${p ?? "default"}.${f}`];
    return v === undefined ? undefined : { id: `${c}.${p}.${f}`, value: v, secret: true };
  },
});
const err = (f: () => unknown): SonbalError => { try { f(); } catch (e) { return e as SonbalError; } throw new Error("did not throw"); };

describe("refOf", () => {
  it("maps names to vault entries", () => {
    expect(refOf("demo.password")).toMatchObject({ id: "site.demo.password", kind: "site", site: "demo", field: "password" });
    expect(refOf("site.demo.totp")).toMatchObject({ id: "site.demo.totp", kind: "site", site: "demo", field: "totp" });
    expect(refOf("kis.default.app_key")).toMatchObject({ id: "kis.default.app_key", kind: "connector", field: "app_key" });
  });
  it.each(["a", "a.b.c.d", ""])("refuses %j", (n) => expect(err(() => refOf(n)).cause).toBe("bad_request"));
});

describe("hasPlaceholder", () => {
  it("sees malformed ones too", () => {
    expect(hasPlaceholder("x {{secret:a.b}}")).toBe(true);
    expect(hasPlaceholder("{{secret:bad")).toBe(true);
    expect(hasPlaceholder("{{ secret: a.b }}")).toBe(true);
    expect(hasPlaceholder("plain {{other}}")).toBe(false);
  });
});

describe("resolveText", () => {
  const deps = { vault: vault(), now: 59_000 };
  it("splits text and values and joins them", () => {
    const r = resolveText("pre-{{secret:demo.password}}-post", deps);
    expect(r.parts).toHaveLength(3);
    expect(r.text()).toBe("pre-Pw-demo-123456-post");
    expect(r.refs.map((x: SecretRef) => x.id)).toEqual(["site.demo.password"]);
  });
  it("hides values from JSON, inspect and copies of the parts", () => {
    const r = resolveText("{{secret:demo.password}}", deps);
    for (const s of [JSON.stringify(r), JSON.stringify(r.parts), inspect(r), inspect(r.parts), String(r)]) expect(s).not.toContain("Pw-demo");
  });
  it("a missing name fails naming it, nothing returned", () => {
    const e = err(() => resolveText("{{secret:demo.password}} {{secret:demo.nope}}", deps));
    expect(e.cause).toBe("secret_not_found");
    expect(e.message).toContain("demo.nope");
    expect(e.message).not.toContain("Pw-demo");
    expect(e.extra.next_steps).toEqual(['secret_request("site:demo")']);
    expect(err(() => resolveText("{{secret:zzz.default.key}}", deps)).extra.next_steps).toEqual([expect.stringMatching(/^secret_request\("zzz"\) opens a page/)]);
  });
  it("a missing name says which kind of entry it named, for a hub (B5 M5)", () => {
    expect(err(() => resolveText("{{secret:demo.nope}}", deps)).extra.secret_ref).toEqual({ kind: "site", site: "demo" });
    expect(err(() => resolveText("{{secret:site.other.password}}", deps)).extra.secret_ref).toEqual({ kind: "site", site: "other" });
    expect(err(() => resolveText("{{secret:zzz.default.key}}", deps)).extra.secret_ref).toEqual({ kind: "connector" });
  });
  it("a locked vault is vault_locked", () => {
    expect(err(() => resolveText("{{secret:demo.password}}", { vault: vault("locked"), now: 0 })).cause).toBe("vault_locked");
  });
  it("refuses a malformed placeholder", () => {
    const e = err(() => resolveText("{{ secret: demo.password }}", deps));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toContain("malformed secret placeholder");
    expect(err(() => resolveText("{{secret:demo.password", deps)).cause).toBe("bad_request");
  });
  it("an address where a site's name belongs is answered with the stored name", () => {
    const v = { ...vault(), state: "open", profiles: () => ["demo", "panel"], resolveField: (_c: string, p: string, f: string) => (f === "origins" && p === "panel" ? { id: "x", value: "https://www.panel.co.kr", secret: false } : undefined) } as never;
    for (const n of ["site.panel.co.kr", "panel.co.kr", "www.panel.co.kr"]) {
      expect(err(() => resolveText(`{{secret:${n}.password}}`, { vault: v, now: 0 })).message, n).toContain("write {{secret:panel.password}}");
    }
    expect(err(() => resolveText("{{secret:other.co.kr.password}}", { vault: v, now: 0 })).message).toContain("malformed");
  });
  it("names the near miss and the form it needs (a one-part name is the usual one)", () => {
    const m = err(() => resolveText("id {{secret:naver}} pw", deps)).message;
    expect(m).toContain('"{{secret:naver}}"');
    expect(m).toContain("{{secret:<site>.<field>}}");
  });
  it("a totp field becomes the RFC code", () => {
    const r = resolveText("{{secret:demo.totp}}", deps);
    expect(r.text()).toBe("287082");   // RFC 6238 appendix B, T=59, SHA1, 6 digits
    expect(r.refs[0]!.field).toBe("totp");
  });
});

describe("originAllowed", () => {
  const site = refOf("demo.password");
  const conn = refOf("kis.default.app_key");
  const base = { checkOrigin: false, origins: ["https://www.example.com"], pageEntry: false };
  it("check off: ok, with a hint away from the usual origin", () => {
    expect(originAllowed("https://evil.test", site, base)).toEqual({ ok: true, hint: "this entry is usually used on https://www.example.com" });
    expect(originAllowed("https://www.example.com", site, base)).toEqual({ ok: true });
  });
  it("check on: a site entry needs a listed origin", () => {
    const r = originAllowed("https://evil.test", site, { ...base, checkOrigin: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.cause).toBe("origin_mismatch");
      expect(r.error.extra.next_steps).toEqual(["add the origin on the admin page (Services → site sign-ins → demo)"]);
    }
    expect(originAllowed("https://www.example.com", site, { ...base, checkOrigin: true }).ok).toBe(true);
  });
  it("check on: a connector key needs the page entry", () => {
    const o = { checkOrigin: true, origins: [], pageEntry: false };
    const r = originAllowed("https://a.test", conn, o);
    expect(!r.ok && r.error.cause).toBe("origin_mismatch");
    expect(originAllowed("https://a.test", conn, { ...o, pageEntry: true }).ok).toBe(true);
  });
  it("wildcards match https hosts and subdomains only", () => {
    const o = { checkOrigin: true, origins: ["*.example.com"], pageEntry: false };
    expect(originAllowed("https://login.example.com", site, o).ok).toBe(true);
    expect(originAllowed("https://example.com", site, o).ok).toBe(true);
    expect(originAllowed("https://example.com.evil.test", site, o).ok).toBe(false);
    expect(originAllowed("http://login.example.com", site, o).ok).toBe(false);
  });
  it("a stored origin is compared as an origin (case, trailing slash)", () => {
    const o = { checkOrigin: true, origins: ["HTTPS://WWW.Example.com/", "*.Example.org"], pageEntry: false };
    expect(originAllowed("https://www.example.com", site, o).ok).toBe(true);
    expect(originAllowed("https://a.example.org", site, o).ok).toBe(true);
  });
  it("an exact origin matches scheme, host and port", () => {
    const o = { checkOrigin: true, origins: ["http://127.0.0.1:8080"], pageEntry: false };
    expect(originAllowed("http://127.0.0.1:8080", site, o).ok).toBe(true);
    expect(originAllowed("http://127.0.0.1:8081", site, o).ok).toBe(false);
    expect(originAllowed("https://127.0.0.1:8080", site, o).ok).toBe(false);
    expect(originAllowed("not a url", site, o).ok).toBe(false);
  });
});
