import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import type { Core } from "../../../src/core/index.js";
import { isPrivateIp } from "../../../src/core/netaddr.js";
import { SonbalError } from "../../../src/core/types.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { certKindOfNavError, collectFrames, countMeaningfulImages, FRAME_CONTENT_MS, FRAMES_MAX, HSTS_ADVICE, HSTS_REFUSAL, LocalRenderer, openReadTab, PASSABLE_CERT_ERRORS } from "../../../src/web/browser/renderer.js";
import { BrowserSession, HOLD_DEFERRED, type BrowserSessionOptions, type PlaywrightModule } from "../../../src/web/browser/session.js";
import { BLOCKED_BY_CHROME, MIN_RENDER_MS, StageLog, stageLabel, type CertKind, type RenderRequest } from "../../../src/web/render-types.js";
import { SAME_SITE_BUSY } from "../../../src/web/extension/wire.js";
import { HIDDEN_ATTR } from "../../../src/web/page-snapshot.js";
import { parseHTML } from "linkedom";
import { makeCa, makeLeaf } from "../../helpers/certs.js";
import { createServer as createHttps, type Server as HttpsServer } from "node:https";
import { cleanupEach, removeHome } from "../../helpers/cleanups.js";
import { testCore } from "../../helpers/test-core.js";
import { waitFor } from "../../helpers/wait.js";
import { blockAdminRequests } from "../../helpers/admin-block.js";
import { devPlaywright, loopbackIsPublic, cleanups, listen, PDF, html, sleep, Site, site, setup, req, lineSetup } from "./renderer-fixture.js";

describe.skipIf(!findBrowser())("LocalRenderer with the installed browser (4)", () => {
  /** A loopback https server with a hand-made certificate; `hits` counts the requests that got through TLS. */
  async function tls(kind: "expired" | "name" | "self" | "reset", o: { hsts?: boolean; onHit?: (path: string) => void } = {}): Promise<{ base: string; hits: string[] }> {
    const hits: string[] = [];
    const now = Date.now();
    const day = 86_400_000;
    if (kind === "reset") {   // a plain TCP listener that hangs up on the TLS hello
      const server = net.createServer((c) => c.destroy());
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
      cleanups.push(() => new Promise<void>((ok) => server.close(() => ok())));
      return { base: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
    }
    const ca = makeCa("W6 test root");
    const leaf = kind === "self"
      ? makeLeaf({ names: ["127.0.0.1"], selfSigned: true, notBefore: new Date(now - day), notAfter: new Date(now + 30 * day) })
      : makeLeaf({ names: [kind === "name" ? "other.example.test" : "127.0.0.1"], ca, notBefore: new Date(now - (kind === "expired" ? 30 : 1) * day), notAfter: new Date(now + (kind === "expired" ? -day : 30 * day)) });
    const server: HttpsServer = createHttps({ key: leaf.keyPem, cert: leaf.certPem }, (q, r) => {
      const u = new URL(q.url ?? "/", "https://x");
      hits.push(u.pathname);
      o.onHit?.(u.pathname);
      if (o.hsts) r.setHeader("strict-transport-security", "max-age=31536000");
      if (u.pathname === "/late") return html(r, "late");
      if (u.pathname === "/late-page") return html(r, "<title>late page</title><p>late page</p><script>setTimeout(() => { fetch('/late').catch(() => {}); }, 100)</script>");
      if (u.pathname === "/slow") return void setTimeout(() => html(r, "<title>slow tls</title><p>slow tls page</p>"), 2500);
      html(r, "<title>TLS page</title><p>read over a bad certificate</p>");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
    cleanups.push(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
    return { base: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
  }

  it("expired / name mismatch / self-signed pages are read with certificate set", async () => {
    const { renderer } = await setup();
    // The test root is not trusted by this browser, and Chrome then reports the authority first for all three (the
    // spike saw the same, the OS store is not touched); the DATE_INVALID and COMMON_NAME_INVALID mapping is in the table above.
    for (const kind of ["expired", "name", "self"] as const) {
      const s = await tls(kind);
      const r = await renderer.render(req(`${s.base}/`));
      expect(r, kind).toMatchObject({ kind: "html", title: "TLS page", certificate: "untrusted" });
      expect(r.html).toContain("read over a bad certificate");
    }
  }, 90_000);

  it("a page with a good connection has no certificate field", async () => {
    const { renderer } = await setup();
    const s = await site();
    expect((await renderer.render(req(`${s.base}/js`))).certificate).toBeUndefined();
  }, 60_000);

  it("another tab of the same browser does not ignore certificate errors meanwhile, nor after the read", async () => {
    const { renderer, session } = await setup({ textWaitMs: 8_000 });   // the read is still going on while the other tab loads
    const s = await tls("expired");
    const pending = renderer.render(req(`${s.base}/slow`));
    pending.catch(() => {});
    await waitFor(() => s.hits.includes("/slow"), 30_000);   // the second load (after the pass) reached the server
    const h = await session.get({ visible: false, lease: true });
    try {
      const other = await h.context.newPage();
      await expect(other.goto(`${s.base}/`, { timeout: 10_000 })).rejects.toThrow(/ERR_CERT_/);
      await other.close();
    } finally { h.release?.(); }
    expect(await pending).toMatchObject({ certificate: "untrusted", title: "slow tls" });
    const h2 = await session.get({ visible: false, lease: true });
    try {
      const after = await h2.context.newPage();
      await expect(after.goto(`${s.base}/`, { timeout: 10_000 })).rejects.toThrow(/ERR_CERT_/);
      await after.close();
    } finally { h2.release?.(); }
  }, 90_000);

  /** Records the order of Security.setIgnoreCertificateErrors sends (and anything `mark` adds) on the browser's tab sessions. */
  async function recordIgnore(session: BrowserSession): Promise<{ log: string[]; stop: () => void }> {
    const log: string[] = [];
    const h = await session.get({ visible: false, lease: true });
    const orig = h.context.newCDPSession.bind(h.context);
    (h.context as { newCDPSession: unknown }).newCDPSession = async (pg: Parameters<typeof orig>[0]) => {
      const cdp = await orig(pg);
      const send = cdp.send.bind(cdp) as (m: string, p?: unknown) => Promise<unknown>;
      (cdp as { send: unknown }).send = (m: string, p?: { ignore?: boolean }) => {
        if (m === "Security.setIgnoreCertificateErrors") log.push(p?.ignore ? "on" : "off");
        return send(m, p);
      };
      return cdp;
    };
    return { log, stop: () => { (h.context as { newCDPSession: unknown }).newCDPSession = orig; h.release?.(); } };
  }

  it("the ignore setting is turned off after a retry that timed out", async () => {
    const { renderer, session } = await setup();
    const s = await tls("self");
    const rec = await recordIgnore(session);
    try {
      const e = await renderer.render(req(`${s.base}/slow`, { timeout_ms: 1_000 })).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect(rec.log).toEqual(["on", "off"]);
    } finally { rec.stop(); }
  }, 60_000);

  it("the ignore setting is still on while a late same-origin subresource loads, and off at the end", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { onHit: (p) => { if (p === "/late") rec.log.push("late-hit"); } });
      const r = await renderer.render(req(`${s.base}/late-page`));
      expect(r.certificate).toBe("untrusted");
      expect(rec.log).toEqual(["on", "late-hit", "off"]);
    } finally { rec.stop(); }
  }, 60_000);

  it("a bad certificate on an HSTS host is not passed", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { hsts: true });
      const e = await renderer.render(req(`${s.base}/`)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect((e as SonbalError).message).toBe(HSTS_REFUSAL);
      expect((e as SonbalError).extra.next_steps).toEqual([HSTS_ADVICE]);   // not "call again"
      expect(rec.log).toEqual([]);
      expect(s.hits).toEqual(["/"]);   // the probe only
    } finally { rec.stop(); }
  }, 60_000);

  it("an http address that redirects to an HSTS host with a bad certificate is not passed (the probe asks the https host)", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { hsts: true });
      const { port } = await listen((_q, r) => { r.writeHead(302, { location: `${s.base}/` }); r.end(); });
      const e = await renderer.render(req(`http://127.0.0.1:${port}/start`)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect((e as SonbalError).message).toBe(HSTS_REFUSAL);
      expect(rec.log).toEqual([]);
      expect(s.hits).toEqual(["/"]);   // the probe only
    } finally { rec.stop(); }
  }, 60_000);

  it("an unlisted error (a page that answers with a reset) is not retried as a certificate pass", async () => {
    const { renderer } = await setup();
    const s = await tls("reset");
    const e = await renderer.render(req(`${s.base}/`)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).message).toMatch(/did not load/);
    expect((e as SonbalError).message).not.toMatch(/certificate/);
  }, 60_000);

  it("an aborted read fails at once and frees its host", async () => {
    const { renderer } = await setup();
    const s = await site();
    const ac = new AbortController();
    const pending = renderer.render(req(`${s.base}/slow?ms=8000&n=7`), ac.signal).catch((x: unknown) => x);
    await waitFor(() => s.starts.some((x) => x.path.includes("n=7")), 30_000);
    ac.abort();
    expect(await pending).toMatchObject({ cause: "unreachable" });
    const r = await renderer.render(req(`${s.base}/js`));
    expect(r.kind).toBe("html");
  }, 60_000);
});
