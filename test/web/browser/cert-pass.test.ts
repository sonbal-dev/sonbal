// cert-pass.ts (B1 Task 17a, F11): the HSTS probe moved out of LocalRenderer (its network cases stay in
// renderer.test.ts, unchanged) and certificateAction, the dedicated window's per-error certificate decision (Task 20).
import { createServer as createHttps } from "node:https";
import { createServer as createTcp } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { certificateAction, HSTS_PRELOADED_TLDS, hstsHost } from "../../../src/web/browser/cert-pass.js";
import { makeLeaf } from "../../helpers/certs.js";

// Every request the probe makes (node:https request, passed through to the real one).
const requests = vi.hoisted(() => [] as string[]);
vi.mock("node:https", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:https")>();
  const request = ((...a: Parameters<typeof real.request>) => { requests.push(String(a[0])); return real.request(...a); }) as typeof real.request;
  return { ...real, request, default: { ...real, request } };
});

describe("certificateAction (the dedicated window's per-error decision, Task 20 I2)", () => {
  const allowed = new Set(["passed.example"]);
  it("lets through only a passable error of a host passed in the tab", () => {
    expect(certificateAction(allowed, "https://passed.example/a", "ERR_CERT_AUTHORITY_INVALID")).toEqual({ action: "continue", code: "net::ERR_CERT_AUTHORITY_INVALID", host: "passed.example" });
    expect(certificateAction(allowed, "https://PASSED.example:8443/", "net::ERR_CERT_DATE_INVALID").action).toBe("continue");
  });
  it("cancels another host, an unpassable code, and anything unreadable", () => {
    expect(certificateAction(allowed, "https://other.example/", "ERR_CERT_AUTHORITY_INVALID")).toEqual({ action: "cancel", code: "net::ERR_CERT_AUTHORITY_INVALID", host: "other.example" });
    expect(certificateAction(allowed, "https://sub.passed.example/", "ERR_CERT_AUTHORITY_INVALID").action).toBe("cancel");
    expect(certificateAction(allowed, "https://passed.example/", "ERR_CERT_REVOKED").action).toBe("cancel");
    expect(certificateAction(allowed, "https://passed.example/", "ERR_CERT_WEAK_KEY").action).toBe("cancel");
    expect(certificateAction(allowed, "not a url", "ERR_CERT_AUTHORITY_INVALID").action).toBe("cancel");
    expect(certificateAction(new Set(), "https://passed.example/", "ERR_CERT_AUTHORITY_INVALID").action).toBe("cancel");
  });
});

describe("hstsHost", () => {
  const deps = (o: Partial<{ isPrivateHost: (h: string) => Promise<boolean>; adminError: (u: string) => unknown; denyPrivate: boolean }> = {}) => ({
    isPrivateHost: vi.fn(o.isPrivateHost ?? (async () => false)), adminError: vi.fn(o.adminError ?? (() => undefined)), denyPrivate: o.denyPrivate ?? false,
  });

  /** A port nothing listens on (a probe there fails at once with ECONNREFUSED). */
  const closedPort = async (): Promise<number> => {
    const srv = createTcp();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;
    await new Promise<void>((r) => srv.close(() => r()));
    return port;
  };
  /** A self-signed https server on 127.0.0.1 that sends Strict-Transport-Security or not. */
  const tlsSite = async (sts: boolean): Promise<{ url: URL; close: () => Promise<void> }> => {
    const day = 86_400_000, now = Date.now();
    const c = makeLeaf({ names: ["127.0.0.1"], selfSigned: true, notBefore: new Date(now - day), notAfter: new Date(now + 30 * day) });
    const srv = createHttps({ cert: c.certPem, key: c.keyPem }, (_q, res) => { res.writeHead(200, sts ? { "strict-transport-security": "max-age=600" } : {}); res.end("ok"); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    return { url: new URL(`https://127.0.0.1:${(srv.address() as AddressInfo).port}/`), close: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }) };
  };

  it("is not HSTS, without a request, for an http address, the admin page and a private host", async () => {
    requests.length = 0;
    expect(await hstsHost(new URL("http://plain.example/"), deps())).toEqual({ hsts: false });
    const admin = deps({ adminError: () => new Error("admin") });
    expect(await hstsHost(new URL("https://127.0.0.1:7662/"), admin)).toEqual({ hsts: false });
    expect(admin.adminError).toHaveBeenCalledWith("https://127.0.0.1:7662/");
    const priv = deps({ isPrivateHost: async () => true });
    expect(await hstsHost(new URL("https://nas.example/"), priv)).toEqual({ hsts: false });
    expect(priv.isPrivateHost).toHaveBeenCalledWith("nas.example");
    expect(requests).toEqual([]);
  });

  it("HSTS_PRELOADED_TLDS: the whole-TLD entries of Chromium's preload list, among them .app, .bank, .dev, .foo, .insurance, .new and .page", () => {
    for (const tld of [".app", ".bank", ".dev", ".foo", ".insurance", ".new", ".page"]) expect(HSTS_PRELOADED_TLDS).toContain(tld);
    expect(HSTS_PRELOADED_TLDS.every((t) => /^\.[a-z0-9-]+$/.test(t))).toBe(true);
    expect(new Set(HSTS_PRELOADED_TLDS).size).toBe(HSTS_PRELOADED_TLDS.length);
    expect(HSTS_PRELOADED_TLDS).not.toContain(".com");
  });

  it("a host under a preloaded TLD is HSTS without a probe (any case, a trailing dot, the TLD itself), before the private-address check", async () => {
    requests.length = 0;
    const d = deps({ isPrivateHost: async () => true });
    for (const u of ["https://site.dev/", "https://A.B.Page:8443/x", "https://shop.bank./", "https://app/"]) expect(await hstsHost(new URL(u), d), u).toEqual({ hsts: true });
    expect(d.isPrivateHost).not.toHaveBeenCalled();
    // Not a preloaded TLD: a label that only ends like one, or one in the middle.
    expect(await hstsHost(new URL("https://site.devx/"), deps({ isPrivateHost: async () => true }))).toEqual({ hsts: false });
    expect(await hstsHost(new URL("https://dev.example/"), deps({ isPrivateHost: async () => true }))).toEqual({ hsts: false });
    expect(requests).toEqual([]);
  });

  it("the probe's answer: the header → HSTS; no header → not HSTS; neither is unchecked", async () => {
    const withSts = await tlsSite(true);
    const without = await tlsSite(false);
    try {
      expect(await hstsHost(withSts.url, deps())).toEqual({ hsts: true });
      expect(await hstsHost(without.url, deps())).toEqual({ hsts: false });
      expect(await hstsHost(without.url, deps(), undefined, { strict: true })).toEqual({ hsts: false });
    } finally { await withSts.close(); await without.close(); }
  });

  it("a probe that fails (an error, or the caller's abort) is not HSTS by default, reported as unchecked; with strict it counts as HSTS", async () => {
    const url = new URL(`https://127.0.0.1:${await closedPort()}/`);
    requests.length = 0;
    expect(await hstsHost(url, deps())).toEqual({ hsts: false, unchecked: true });
    expect(requests).toHaveLength(1);
    expect(await hstsHost(url, deps(), undefined, { strict: true })).toEqual({ hsts: true, unchecked: true });
    expect(await hstsHost(url, deps(), undefined, { strict: false })).toEqual({ hsts: false, unchecked: true });
    const socks: Socket[] = [];
    const silent = createTcp((sock) => { socks.push(sock); sock.on("error", () => {}); });   // accepts, never answers the handshake
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    try {
      const hung = new URL(`https://127.0.0.1:${(silent.address() as AddressInfo).port}/`);
      const later = new AbortController();
      const probing = hstsHost(hung, deps(), later.signal, { strict: true });
      setTimeout(() => later.abort(), 50);
      expect(await probing).toEqual({ hsts: true, unchecked: true });
    } finally { for (const x of socks) x.destroy(); await new Promise<void>((r) => silent.close(() => r())); }
  });
});
