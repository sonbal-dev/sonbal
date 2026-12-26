// The read pipeline on a hub (W4; design 3 6.3, design 4 section 7): a page that needs a browser is rendered on an
// attached PC through a `browser.read` job. Fake PCs on a real JobHub answer the jobs; a fake renderer stands in for the
// hub's own browser; a loopback site answers the direct reads.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { globalFetch } from "../../src/core/http.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import { SonbalError, type FetchLike, type SessionInfo } from "../../src/core/types.js";
import { JobHub, type JobTimers } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { HUB_SIDE_ADDRESS, NO_PC_ADVICE, NO_PC_ONLINE, PC_NO_BROWSER } from "../../src/web/pc-renderer.js";
import { fetchImage } from "../../src/web/image.js";
import { HTTP_NOTE, IMAGES_NO_TEXT, NO_TEXT, ownSignInAdvice, PC_SIDE_REFUSAL, readUrl, SITE_REFUSED, type ReadArgs } from "../../src/web/read.js";
import { SAME_SITE_BUSY } from "../../src/web/extension/wire.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { fakeClock } from "../helpers/clock.js";
import { fakePc, type Answer, type SeenJob } from "../helpers/fake-pc.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { blockAdminRequests } from "../helpers/admin-block.js";

const PARA = "This paragraph was put on the page by its scripts, long enough to read as the real content of the page. ";
const RENDERED = `<html><head><title>Rendered app</title></head><body><article><h1>Rendered app</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
const SPA = '<html><head><title>App</title></head><body><div id="root"></div><img src="/logo.png" width="320" height="200"><noscript>You need to enable JavaScript to run this app.</noscript><script>render()</script></body></html>';
const ARTICLE = `<html><head><title>Plain article</title></head><body><article><h1>Plain article</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
const LOGIN = '<html><body><form><input name="id"><input type="password" name="pw"></form></body></html>';
const BOT = "<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>";

type Handler = (q: IncomingMessage, s: ServerResponse) => void;
const html = (body: string, status = 200): Handler => (_q, s) => { s.writeHead(status, { "content-type": "text/html; charset=utf-8" }); s.end(body); };
const server = createServer((q, s) => {
  const path = new URL(q.url!, "http://x").pathname;
  if (path.startsWith("/blank")) return html("<html><body><div></div></body></html>")(q, s);
  if (path.startsWith("/spa")) return html(SPA)(q, s);
  if (path === "/protected") return html(BOT, 403)(q, s);
  if (path === "/article") return html(ARTICLE)(q, s);
  if (path === "/to-local") { s.writeHead(302, { location: `http://127.0.0.1:${port}/article` }); s.end(); return; }
  s.writeHead(404); s.end();
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); });

/** *.example.test is the loopback site. */
const siteFetch: FetchLike = (url, init) => {
  const u = new URL(url);
  if (u.hostname.endsWith(".example.test")) { u.hostname = "127.0.0.1"; u.port = String(port); }
  return globalFetch(u.toString(), init);
};
/** Every name resolves to a public address (the deny checks pass). */
const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url, render: "auto", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });
const attachedTo = (node: string): SessionInfo => ({ ...TEST_SESSION, route: "attached", node });
const REMOTE: SessionInfo = { ...TEST_SESSION, route: "remote" };
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError);
  return e as SonbalError;
};

const BROWSER_PC = ["notify", "open_url", "save_file", "read_file", "browser.read", "browser.open", "web.fetch"];
const OWN_PC = [...BROWSER_PC, "browser.own"];
/** A PC's answer with this page, read in `via` ("extension" or "local"). */
const pcPage = (h: string, via = "extension") => (job: SeenJob): Answer =>
  ({ ok: true, data: { via, final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: h } });

/** The hub's own browser (a fake). */
class HubBrowser implements Renderer {
  readonly id = "local";
  readonly label = "this computer's browser";
  readonly calls: RenderRequest[] = [];
  constructor(public answer: (req: RenderRequest) => RenderResult | Promise<RenderResult>) {}
  async render(req: RenderRequest): Promise<RenderResult> { this.calls.push(req); return this.answer(req); }
}
const hubPage = (h: string) => (req: RenderRequest): RenderResult => ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: h });
const hubFails = (): never => { throw new SonbalError("unreachable", "the hub's browser crashed"); };

/**
 * Job timers on the core's fake clock: a job's deadline passes at once (the clock moves on by it) unless the PC answered
 * first, which a fake PC does in a microtask. The deadlines asked for are recorded.
 */
function quickTimers(clock: ReturnType<typeof fakeClock>): { timers: JobTimers; deadlines: number[] } {
  const deadlines: number[] = [];
  return {
    deadlines,
    timers: {
      every: () => () => {},
      after(fn, ms) {
        deadlines.push(ms);
        let live = true;
        setImmediate(() => { if (live) { clock.advance(ms); fn(); } });
        return () => { live = false; };
      },
    },
  };
}

async function hub(o: { hubBrowser?: HubBrowser; config?: string; lookup?: LookupFn } = {}) {
  const clock = fakeClock();
  const core = await testCore({
    fetch: siteFetch, clock, renderers: o.hubBrowser ? [o.hubBrowser] : [],
    ...(o.config ? { config: o.config } : {}), ...(o.lookup ? { lookup: o.lookup } : {}),
  });
  const { timers, deadlines } = quickTimers(clock);
  const jobs = new JobHub({ clock, timers });
  core.nodeJobs = jobs;
  const pc = (id: string, answer: (job: SeenJob) => Answer, n: Partial<NodeRecord> = {}) =>
    fakePc(jobs, id, answer, { name: `PC-${id}`, capabilities: BROWSER_PC, ...n });
  return { core, clock, jobs, deadlines, pc };
}

describe("readUrl on a hub renders on an attached PC", () => {
  it("an attached session's page that needs a browser is rendered on its PC", async () => {
    const { core, pc } = await hub({ config: "network:\n  private_addresses: deny\n", lookup: publicLookup });
    const a = pc("A", pcPage(RENDERED), { capabilities: OWN_PC });
    const progress: string[] = [];
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"), { onProgress: (m) => progress.push(m) });
    expect(res.via).toBe("pc");
    expect(res.title).toBe("Rendered app");
    expect(res.markdown).toContain(PARA.trim());
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: true, detail: expect.stringMatching(/^200 text\/html, \d+ bytes; on PC-A with extension$/) });
    expect(a.jobs).toHaveLength(1);
    expect(a.jobs[0]!.kind).toBe("browser.read");
    expect(a.jobs[0]!.args).toMatchObject({ url: "http://site.example.test/spa", deny_private: true, max_bytes: expect.any(Number) });
    expect(a.jobs[0]!.args.timeout_ms as number).toBeLessThanOrEqual(60_000);
    expect(a.jobs[0]!.args.max_bytes as number).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(progress).toContain("reading site.example.test in your PC (PC-A)");
    await core.close();
  });

  it("the PC job carries the time left for the browser step, not an epoch, and the PC's stages come back in the step", async () => {
    const { core, pc } = await hub();
    const a = pc("A", (job) => ({ ok: true, data: { via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: RENDERED, stages: [{ stage: "load", ms: 800 }, { stage: "collect", ms: 60 }] } }), { capabilities: OWN_PC });
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    const left = a.jobs[0]!.args.deadline_in_ms as number;
    expect(left).toBeGreaterThan(60_000);
    expect(left).toBeLessThanOrEqual(85_000);   // the read budget less the 5 s margin: a duration, far below an epoch
    const step = res.steps.find((x) => x.step === "render" && x.via === "pc")!;
    expect(step.stages).toEqual([{ stage: "load", ms: 800 }, { stage: "collect", ms: 60 }]);
    expect(step.detail).toMatch(/; stages: load 0\.8 s, html 0\.1 s$/);
    await core.close();
  });

  it("a site that asked the hub's browser to sign in and was read by the user's goes straight there for an hour, while a PC is online", async () => {
    const own = new HubBrowser(hubPage(LOGIN));
    const { core, clock, pc } = await hub({ hubBrowser: own });
    const a = pc("A", pcPage(RENDERED));
    const read = async (n: number) => await readUrl(core, args(`http://site.example.test/spa${n}`), TEST_SESSION);
    expect((await read(1)).title).toBe("Rendered app");
    const second = await read(2);
    expect(second.title).toBe("Rendered app");
    expect([own.calls.length, a.jobs.length]).toEqual([1, 2]);
    expect(second.steps).toContainEqual(expect.objectContaining({ step: "render", via: "local", ok: false, detail: expect.stringContaining("asked that browser to sign in") }));
    clock.advance(60 * 60_000 + 1);
    core.nodeJobs = undefined;   // no PC left: the hub's own browser is asked again
    await read(3).catch(() => undefined);
    expect(own.calls.length).toBe(2);
    await core.close();
  });

  it("a PC's dedicated window is named in the step, and a file it got arrives as bytes", async () => {
    const { core, pc } = await hub();
    pc("A", pcPage(RENDERED, "local"));
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringMatching(/; on PC-A with dedicated window$/) }));
    await core.close();
    const f = await hub();
    f.pc("A", (job) => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "file",
      file: { name: "notes.txt", mime: "text/plain", base64: Buffer.from("plain text from the PC").toString("base64") },
    } }));
    const file = await readUrl(f.core, args("http://site.example.test/spa", { save_original: true }), attachedTo("A"));
    expect(file.via).toBe("pc");
    expect(file.markdown).toContain("plain text from the PC");
    expect(Buffer.from(file.original!.bytes).toString()).toBe("plain text from the PC");
    await f.core.close();
  });

  it("a hub read through a PC's dedicated window gets the frames' text", async () => {
    const { core, pc } = await hub();
    pc("A", (job) => ({ ok: true, data: {
      via: "local", final_url: job.args.url, status: 200, challenge: "none", kind: "html",
      html: '<html><head><title>Framed</title></head><body><iframe src="/inner"></iframe></body></html>',
      frames: [{ url: "http://site.example.test/inner", html: "<p>DEDICATED WINDOW FRAME TEXT</p>" }],
    } }));
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(res.markdown).toContain("DEDICATED WINDOW FRAME TEXT");
    await core.close();
  });

  it("a PC's content image count makes an image-only page a success; a PC that sends none leaves it a failure", async () => {
    const { core, pc } = await hub();
    const answer = (extra: object) => (job: SeenJob): Answer => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: "<html><body></body></html>", ...extra,
    } });
    pc("A", answer({ meaningfulImages: 2 }));
    const res = await readUrl(core, args("http://site.example.test/blank"), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.notes).toContain(IMAGES_NO_TEXT);
    pc("A", answer({}));
    const e = await failure(readUrl(core, args("http://site.example.test/blank", { fresh: true }), attachedTo("A")));
    expect(e.message).toContain(NO_TEXT);
    await core.close();
  });

  it("a PC's notes (frames that did not answer) reach the read's notes", async () => {
    const { core, pc } = await hub();
    pc("A", (job) => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html",
      html: `<html><body><p>${"A page with words in it. ".repeat(20)}</p></body></html>`, notes: ["1 frame did not answer in 3 s"],
    } }));
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.notes).toContain("1 frame did not answer in 3 s");
    await core.close();
  });

  it("a PC's passed warning (W6 Task 20) gives the HTTP note on top; a malformed one is dropped", async () => {
    for (const [passed, top] of [[{ kind: "https_first" }, true], [{ kind: "safe_browsing" }, false]] as const) {
      const { core, pc } = await hub();
      pc("A", (job) => ({ ok: true, data: {
        via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html", warningPassed: passed,
        html: `<html><body><p>${"A page with words in it. ".repeat(20)}</p></body></html>`,
      } }));
      const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
      expect(res.via).toBe("pc");
      expect(res.notes[0] === HTTP_NOTE).toBe(top);
      await core.close();
    }
  });

  it("a PC's refused flag and over-long notes are carried and capped", async () => {
    const { core, pc } = await hub();
    pc("A", (job) => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 403, challenge: "unresolved", kind: "html", refused: true,
      html: "<html><body>Access Denied</body></html>", notes: Array.from({ length: 40 }, () => "n".repeat(900)),
    } }));
    const e = await failure(readUrl(core, args("http://site.example.test/spa"), attachedTo("A")));
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, detail: expect.stringContaining(SITE_REFUSED) }));
    await core.close();
  });

  it("a malformed or oversized answer from the PC fails its step and is never taken as a page", async () => {
    const { core, pc } = await hub();
    pc("A", (job) => ({ ok: true, data: { via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html" } }));
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, detail: expect.stringMatching(/malformed/) }));
    await core.close();
    const big = await hub();
    big.pc("A", (job) => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "file",
      file: { name: "big.bin", mime: "application/octet-stream", base64: "A".repeat(28 * 1024 * 1024) },
    } }));
    const r2 = await readUrl(big.core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(r2.via).toBe("direct");
    expect(r2.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, detail: expect.stringMatching(/larger than/) }));
    await big.core.close();
  });

  it("a remote session renders on the PC used most recently, preferring one with browser.own", async () => {
    const { core, jobs, pc } = await hub();
    const b = pc("B", pcPage(RENDERED), { last_request: "2026-11-26T10:00:00.000Z" });
    const c = pc("C", pcPage(RENDERED), { last_request: "2026-11-26T09:00:00.000Z", capabilities: OWN_PC });
    const d = pc("D", pcPage(RENDERED), { last_request: "2026-11-26T11:00:00.000Z", capabilities: ["notify"] });
    const first = await readUrl(core, args("http://site.example.test/spa"), REMOTE);
    expect(first.via).toBe("pc");
    expect(first.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringContaining("on PC-C") }));
    expect([b.jobs.length, c.jobs.length, d.jobs.length]).toEqual([0, 1, 0]);
    jobs.drop("C");
    const second = await readUrl(core, args("http://site.example.test/spa", { fresh: true }), REMOTE);
    expect(second.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringContaining("on PC-B") }));
    expect([b.jobs.length, c.jobs.length, d.jobs.length]).toEqual([1, 1, 0]);
    await core.close();
  });

  it("a sign-in domain recorded for PC-B goes to PC-B first, even from PC-A's session", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcPage(RENDERED));
    const b = pc("B", pcPage(RENDERED));
    await core.loginHosts.add(["club.example.test"], "node:B");
    const res = await readUrl(core, args("http://club.example.test/spa"), attachedTo("A"));
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringContaining("on PC-B") }));
    expect(b.jobs).toHaveLength(1);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("the hub's own browser comes before another PC for a remote session, and an attached session's own PC comes before the hub's browser", async () => {
    const local = new HubBrowser(hubFails);
    const { core, pc } = await hub({ hubBrowser: local });
    const a = pc("A", pcPage(RENDERED));
    const remote = await readUrl(core, args("http://site.example.test/spa"), REMOTE);
    expect(remote.via).toBe("pc");
    const renders = remote.steps.filter((s) => s.step === "render").map((s) => `${s.via}:${s.ok}`);
    expect(renders).toEqual(["local:false", "pc:true"]);
    expect(local.calls).toHaveLength(1);
    expect(a.jobs).toHaveLength(1);
    local.answer = hubPage(RENDERED);
    const att = await readUrl(core, args("http://site.example.test/spa2"), attachedTo("A"));
    expect(att.via).toBe("pc");
    expect(local.calls).toHaveLength(1);
    expect(a.jobs).toHaveLength(2);
    await core.close();
  });

  it("a PC that does not answer within timeout_ms + 15 s fails its step with the last-signal text, and the next renderer runs", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc, deadlines } = await hub({ hubBrowser: local });
    const a = pc("A", () => "silent");
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(a.jobs).toHaveLength(1);
    expect(deadlines).toEqual([(a.jobs[0]!.args.timeout_ms as number) + 15_000]);
    expect(res.via).toBe("local");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: expect.stringMatching(/^the PC did not answer \(last signal \d+ s ago\)$/) });
    expect(local.calls).toHaveLength(1);
    await core.close();
  });

  it("a PC's sign-in page ends the loop with the sign-in advice", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    pc("A", pcPage(LOGIN));
    const url = "http://site.example.test/spa";
    const e = await failure(readUrl(core, args(url), attachedTo("A")));
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(e.extra.next_steps).toContain(ownSignInAdvice(url));
    expect(e.extra.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "upstream_error", detail: "still a sign-in page in the browser" });
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a PC whose browser skipped the read because the site stayed busy is a skip: the hub's browser is tried next", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    pc("A", () => ({ ok: false, error: SAME_SITE_BUSY, cause: "unreachable", extra: { skip: true, extension: "busy" } }));
    const res = await readUrl(core, args("http://site.example.test/spa", { via: "browser" }), attachedTo("A"));
    expect(res.via).toBe("local");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: `the PC could not do it: ${SAME_SITE_BUSY}` });
    expect(local.calls).toHaveLength(1);
    await core.close();
  });

  it("an old PC's refusal (no cause) stays upstream_error and the next renderer runs", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    pc("A", () => ({ ok: false, error: "the same site is being read; try again in a moment" }));
    const res = await readUrl(core, args("http://site.example.test/spa", { via: "browser" }), attachedTo("A"));
    expect(res.via).toBe("local");
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, cause: "upstream_error" }));
    await core.close();
  });

  it("a remote session with no PC online gets NO_PC_ONLINE in steps and the server HTML with a note", async () => {
    const { core } = await hub();
    const res = await readUrl(core, args("http://site.example.test/spa"), REMOTE);
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: NO_PC_ONLINE });
    expect(res.markdown.startsWith(`> Note: rendering failed (pc: ${NO_PC_ONLINE}); this is the server HTML only.`)).toBe(true);
    expect(res.next_steps).toContain(NO_PC_ADVICE);
    // Without a direct read, the failure says to start an attached PC.
    const e = await failure(readUrl(core, args("http://site.example.test/protected"), REMOTE));
    expect(e.message).toContain(NO_PC_ONLINE);
    expect(e.extra.next_steps).toContain(NO_PC_ADVICE);
    await core.close();
  });

  it("the extension paired on the hub's own machine reads for its apps, never for an attached PC's session; on a server it is no step while unpaired", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const { hubRenderers } = await import("../../src/web/pc-renderer.js");
    const core = await testCore();
    core.nodeJobs = new JobHub({ clock: core.clock });
    const ids = (s: SessionInfo): string[] => hubRenderers(core, s, "spa.example.test").map((r) => r.id);
    core.renderers = [{ id: "extension", render: async () => { throw new Error("unused"); } } as unknown as Renderer];
    expect(ids(REMOTE)).not.toContain("extension");
    core.extension.paired = () => true;
    expect(ids(REMOTE)).toEqual(["extension"]);
    expect(ids(TEST_SESSION)[0]).toBe("extension");
    expect(ids(attachedTo("n1"))).not.toContain("extension");
    core.extension.paired = () => false;
    vi.unstubAllEnvs();
    expect(ids(REMOTE)).toEqual(["extension"]);   // a PC: its step says how to install it
  });

  it("an attached PC without browser.read gets PC_NO_BROWSER", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcPage(RENDERED), { capabilities: ["notify", "web.fetch"] });
    const res = await readUrl(core, args("http://site.example.test/spa"), attachedTo("A"));
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: PC_NO_BROWSER });
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("via pc keeps only the PC; via local keeps only the hub's browser", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    const a = pc("A", pcPage(RENDERED));
    const viaPc = await readUrl(core, args("http://site.example.test/spa", { via: "pc" }), REMOTE);
    expect(viaPc.via).toBe("pc");
    expect(local.calls).toHaveLength(0);
    const viaLocal = await readUrl(core, args("http://site.example.test/spa", { via: "local" }), REMOTE);
    expect(viaLocal.via).toBe("local");
    expect(a.jobs).toHaveLength(1);
    await core.close();
  });

  it("a PC's read that went to the hub's admin page is refused, and frames on it are dropped", async () => {
    const ADMIN = "https://hub.example.test";
    const { core, pc } = await hub();
    core.selfOrigins = new Set([ADMIN]);
    blockAdminRequests(core);
    pc("A", () => ({ ok: true, data: { via: "extension", final_url: `${ADMIN}/`, status: 200, challenge: "none", kind: "html", html: RENDERED } }));
    const res = await readUrl(core, args("http://site.example.test/spa"), REMOTE);
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "blocked_by_policy", detail: expect.stringMatching(/^https:\/\/hub\.example\.test is the hub's .* admin page; the page being read went there on PC-A/) });
    await core.close();
    const f = await hub();
    f.core.selfOrigins = new Set([ADMIN]);
    blockAdminRequests(f.core);
    const page = `<html><head><title>Framed</title></head><body><article><h1>Framed</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}`
      + `<iframe src="${ADMIN}/settings"></iframe><iframe src="https://ok.example.test/f"></iframe></article></body></html>`;
    f.pc("A", (job) => ({ ok: true, data: {
      via: "extension", final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: page,
      frames: [{ url: `${ADMIN}/settings`, html: "<p>ADMIN SETTINGS TEXT</p>" }, { url: "https://ok.example.test/f", html: "<p>FRAME OK TEXT</p>" }],
    } }));
    const framed = await readUrl(f.core, args("http://site.example.test/spa"), REMOTE);
    expect(framed.via).toBe("pc");
    expect(framed.markdown).toContain("FRAME OK TEXT");
    expect(framed.markdown).not.toContain("ADMIN SETTINGS TEXT");
    await f.core.close();
  });

  it("a remote session's local or private address is never rendered on a PC", async () => {
    const { core, pc } = await hub();
    const b = pc("B", pcPage(RENDERED));
    const res = await readUrl(core, args(`http://127.0.0.1:${port}/spa`), REMOTE);
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "blocked_by_policy", detail: HUB_SIDE_ADDRESS });
    expect(b.jobs).toHaveLength(0);
    // via pc too: the refusal, no job.
    const viaPc = await readUrl(core, args(`http://127.0.0.1:${port}/spa`, { via: "pc", fresh: true }), REMOTE);
    expect(viaPc.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, detail: HUB_SIDE_ADDRESS }));
    expect(b.jobs).toHaveLength(0);
    await core.close();
  });

  it("an attached session read in the hub's browser is refused when the page went to a PC-side address there; such frames are dropped", async () => {
    const local = new HubBrowser(() => ({ final_url: "http://192.168.0.1/", status: 200, challenge: "none", kind: "html", html: RENDERED }));
    const { core } = await hub({ hubBrowser: local });
    const e = await failure(readUrl(core, args("http://site.example.test/spa"), attachedTo("A")));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toBe(`${PC_SIDE_REFUSAL} (the page went to 192.168.0.1 in this computer's browser)`);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "bad_request", detail: "the page went to 192.168.0.1 in the browser (an address on the hub's network)" });
    const page = `<html><head><title>Framed</title></head><body><article><h1>Framed</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}`
      + '<iframe src="http://192.168.0.1/status"></iframe><iframe src="https://ok.example.test/f"></iframe></article></body></html>';
    local.answer = (req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: page,
      frames: [{ url: "http://192.168.0.1/status", html: "<p>ROUTER STATUS TEXT</p>" }, { url: "https://ok.example.test/f", html: "<p>FRAME OK TEXT</p>" }] });
    const framed = await readUrl(core, args("http://site.example.test/spa2"), attachedTo("A"));
    expect(framed.via).toBe("local");
    expect(framed.markdown).toContain("FRAME OK TEXT");
    expect(framed.markdown).not.toContain("ROUTER STATUS TEXT");
    // The hub's own sessions keep their LAN frames (the hub's network is theirs).
    const mine = await readUrl(core, args("http://site.example.test/spa3"), REMOTE);
    expect(mine.markdown).toContain("ROUTER STATUS TEXT");
    await core.close();
  });

  it("via pc is refused where there is no hub", async () => {
    const core = await testCore({ fetch: siteFetch });
    const e = await failure(readUrl(core, args("http://site.example.test/spa", { via: "pc" }), TEST_SESSION));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toMatch(/hub/);
    await core.close();
  });
});

/** A PC's `web.fetch` answer: this page (the PC followed any redirects itself). */
const pcFetch = (body: string | Uint8Array, o: { status?: number; type?: string; redirects?: string[]; finalUrl?: string; extra?: Record<string, unknown> } = {}) =>
  (job: SeenJob): Answer => ({ ok: true, data: {
    final_url: o.finalUrl ?? job.args.url, status: o.status ?? 200, content_type_header: o.type ?? "text/html; charset=utf-8",
    redirects: o.redirects ?? [], body_base64: Buffer.from(body).toString("base64"), ...o.extra,
  } });

describe("readUrl on a hub: PC-side addresses and via pc are fetched on the PC", () => {
  it("an attached session's localhost address is fetched on its PC", async () => {
    const { core, pc, deadlines } = await hub();
    const a = pc("A", pcFetch(ARTICLE), { capabilities: [...BROWSER_PC] });
    const res = await readUrl(core, args("http://localhost:8080/article"), attachedTo("A"));
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: true });
    expect(res.title).toBe("Plain article");
    expect(res.markdown).toContain(PARA.trim());
    const jobs = a.jobs.filter((j) => j.kind === "web.fetch");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.args).toMatchObject({ url: "http://localhost:8080/article", max_bytes: expect.any(Number), deny_private: false });
    expect(jobs[0]!.args.max_bytes as number).toBeLessThanOrEqual(20 * 1024 * 1024);
    expect(deadlines).toContain(30_000 + 15_000);
    await core.close();
  });

  it("a frameset on the PC's own network: its frames are fetched on the PC too (via pc), with only the admin page refused", async () => {
    const { core, pc } = await hub();
    const FRAME = (n: string) => `<html><body><p>${n} ${PARA.repeat(3)}</p></body></html>`;
    const a = pc("A", (job) => {
      const u = String(job.args.url);
      if (u.endsWith("/frames")) return pcFetch('<html><frameset cols="*,*"><frame src="/one"><frame src="/two"></frameset></html>')(job);
      // The PC followed a redirect to another LAN address itself; the hub does not judge it.
      if (u.endsWith("/two")) return pcFetch(FRAME("SECOND"), { redirects: ["http://192.168.0.9/hop"], finalUrl: "http://192.168.0.9/two" })(job);
      return pcFetch(FRAME("FIRST"))(job);
    }, { capabilities: [...BROWSER_PC] });
    const res = await readUrl(core, args("http://localhost:8080/frames", { mode: "full" }), attachedTo("A"));
    expect(res.markdown).toContain("FIRST");
    expect(res.markdown).toContain("SECOND");
    expect(res.steps.filter((x) => x.step === "frames")).toEqual([{ step: "frames", via: "pc", ok: true, detail: "2 of 2 same-origin frames fetched" }]);
    expect(a.jobs.filter((j) => j.kind === "web.fetch").map((j) => j.args.url)).toEqual(["http://localhost:8080/frames", "http://localhost:8080/one", "http://localhost:8080/two"]);
    await core.close();
  });

  it("a PC's HTTP error or rate limit answer is reported like a hub fetch", async () => {
    const { core, pc } = await hub();
    pc("A", pcFetch("busy", { status: 429, extra: { retry_in_s: 30 } }));
    const e = await failure(readUrl(core, args("http://localhost:8080/x"), attachedTo("A")));
    expect(e.cause).toBe("rate_limited");
    expect(e.extra.retry_in_s).toBe(30);
    await core.close();
  });

  it("a PC's own failure keeps its cause: a refused connection is unreachable, a size cap keeps its setting", async () => {
    const { core, pc } = await hub();
    pc("A", () => ({ ok: false, error: "connect ECONNREFUSED 127.0.0.1:8080", cause: "unreachable" }));
    const e = await failure(readUrl(core, args("http://localhost:8080/x"), attachedTo("A")));
    expect(e.cause).toBe("unreachable");
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "pc", ok: false, cause: "unreachable" }));
    await core.close();
    const f = await hub();
    f.pc("A", () => ({ ok: false, error: "the answer is larger than the limit (5 MB); set web.max_bytes to read it", cause: "bad_request",
      extra: { setting: "web.max_bytes", body: { content_type: "application/pdf", bytes: 9_000_000 } } }));
    const big = await failure(readUrl(f.core, args("http://localhost:8080/big.pdf"), attachedTo("A")));
    expect(big.cause).toBe("bad_request");
    expect(big.extra).toMatchObject({ setting: "web.max_bytes", body: { content_type: "application/pdf", bytes: 9_000_000 } });
    await f.core.close();
  });

  it("via: pc fetches and renders on the PC for a public address too", async () => {
    const { core, pc } = await hub();
    const a = pc("A", (job) => job.kind === "web.fetch" ? pcFetch(SPA)(job) : pcPage(RENDERED)(job));
    const b = pc("B", (job) => job.kind === "web.fetch" ? pcFetch(SPA)(job) : pcPage(RENDERED)(job));
    const res = await readUrl(core, args("http://site.example.test/spa", { via: "pc" }), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: true });
    expect(a.jobs.map((j) => j.kind)).toEqual(["web.fetch", "browser.read"]);
    expect(b.jobs).toHaveLength(0);
    await core.close();
  });

  it("a PC-side result is cached per PC: another session (or another PC's session) does not get it", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcFetch(ARTICLE));
    const b = pc("B", pcFetch(ARTICLE));
    const url = "http://localhost:8080/article";
    await readUrl(core, args(url), attachedTo("A"));
    const again = await readUrl(core, args(url), attachedTo("A"));
    expect(again.cached).toBe(true);
    expect(a.jobs).toHaveLength(1);
    const other = await readUrl(core, args(url), attachedTo("B"));
    expect(other.cached).toBeUndefined();
    expect(b.jobs).toHaveLength(1);
    // The hub's own session reads its own localhost, not the PC's page.
    const e = await failure(readUrl(core, args(url), REMOTE));
    expect(e.cause).toBe("unreachable");
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "direct", ok: false }));
    expect(a.jobs).toHaveLength(1);
    expect(b.jobs).toHaveLength(1);
    await core.close();
  });

  it("a page rendered on an attached session's own PC is served to that PC's sessions from the cache (later parts of a long page)", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    const a = pc("A", pcPage(RENDERED));
    const b = pc("B", pcPage(RENDERED));
    const url = "http://site.example.test/spa";
    const first = await readUrl(core, args(url), attachedTo("A"));
    expect(first.via).toBe("pc");
    const again = await readUrl(core, args(url), attachedTo("A"));
    expect(again.cached).toBe(true);
    expect(again.markdown).toBe(first.markdown);
    expect(a.jobs.filter((j) => j.kind === "browser.read")).toHaveLength(1);
    // Another PC's session renders on its own PC (A's page ran with A's sign-ins and network).
    const other = await readUrl(core, args(url), attachedTo("B"));
    expect(other.cached).toBeUndefined();
    expect(b.jobs).toHaveLength(1);
    // A page the hub's own browser rendered (for a remote session) is not served to an attached session.
    const hubRead = await readUrl(core, args("http://site.example.test/spa2"), REMOTE);
    expect(hubRead.via).toBe("local");
    const att = await readUrl(core, args("http://site.example.test/spa2"), attachedTo("A"));
    expect(att.cached).toBeUndefined();
    expect(att.via).toBe("pc");
    // The hub's own sessions keep sharing whatever was rendered (today's rule).
    expect((await readUrl(core, args(url), REMOTE)).cached).toBe(true);
    await core.close();
  });

  it("a page rendered on the site's sign-in PC is served from the cache to the sessions whose reads go there", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcPage(RENDERED));
    const b = pc("B", pcPage(RENDERED));
    await core.loginHosts.add(["club.example.test"], "node:B");
    const url = "http://club.example.test/spa";
    await readUrl(core, args(url), attachedTo("A"));
    expect((await readUrl(core, args(url), attachedTo("A"))).cached).toBe(true);
    expect(b.jobs).toHaveLength(1);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("a PC-side page rendered on the session's own PC is cached for that PC", async () => {
    const { core, pc } = await hub();
    const a = pc("A", (job) => job.kind === "web.fetch" ? pcFetch(SPA)(job) : pcPage(RENDERED)(job));
    const url = "http://localhost:8080/spa";
    expect((await readUrl(core, args(url), attachedTo("A"))).via).toBe("pc");
    expect((await readUrl(core, args(url), attachedTo("A"))).cached).toBe(true);
    expect(a.jobs.map((j) => j.kind)).toEqual(["web.fetch", "browser.read"]);
    await core.close();
  });

  it("a redirect loop on the PC's fetch goes on to rendering", async () => {
    const { core, pc } = await hub();
    pc("A", (job) => job.kind === "web.fetch"
      ? { ok: false, error: "the redirects did not end within 10 hops", cause: "upstream_error", extra: { redirect_loop: true } }
      : pcPage(RENDERED)(job));
    const res = await readUrl(core, args("http://localhost:8080/loop"), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: false });
    await core.close();
  });

  it("a network failure of the PC's fetch of a PC-side address renders only on the session's own PC; a refused one stays final (P5)", async () => {
    const hubBrowser = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser });
    const a = pc("A", (job) => job.kind === "web.fetch"
      ? { ok: false, error: "nas.local: the name did not resolve", cause: "unreachable", extra: { net: { kind: "dns", code: "ENOTFOUND" } } }
      : pcPage(RENDERED)(job));
    const b = pc("B", pcPage(RENDERED));
    const res = await readUrl(core, args("http://nas.local/x"), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: false, cause: "unreachable", code: "ENOTFOUND" });
    expect(a.jobs.map((j) => j.kind)).toEqual(["web.fetch", "browser.read"]);
    expect(b.jobs).toHaveLength(0);
    expect(hubBrowser.calls).toHaveLength(0);
    await core.close();
    const f = await hub({ hubBrowser: new HubBrowser(hubPage(RENDERED)) });
    const c = f.pc("A", () => ({ ok: false, error: "localhost: the connection was refused", cause: "unreachable", extra: { net: { kind: "refused", code: "ECONNREFUSED" } } }));
    const e = await failure(readUrl(f.core, args("http://localhost:8080/x"), attachedTo("A")));
    expect(e.message).toMatch(/localhost: the connection was refused$/);
    expect(e.extra.steps).toEqual([expect.objectContaining({ step: "fetch", via: "pc", ok: false, code: "ECONNREFUSED" })]);
    expect(c.jobs.map((j) => j.kind)).toEqual(["web.fetch"]);
    await f.core.close();
  });

  it("a public page that redirects to localhost is still refused for the session", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcFetch(ARTICLE));
    const e = await failure(readUrl(core, args("http://site.example.test/to-local"), attachedTo("A")));
    expect(e.message).toMatch(/^this address is on your PC/);
    expect(e.message).toMatch(/the site redirected to 127\.0\.0\.1/);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("a PC without web.fetch keeps PC_SIDE_REFUSAL", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcFetch(ARTICLE), { capabilities: ["notify", "browser.read"] });
    const e = await failure(readUrl(core, args("http://localhost:8080/article"), attachedTo("A")));
    expect(e.message).toBe(PC_SIDE_REFUSAL);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("a malformed or oversized PC answer fails the fetch step", async () => {
    const { core, pc } = await hub();
    pc("A", () => ({ ok: true, data: { final_url: "http://localhost/", status: 200, content_type_header: "text/html", redirects: [], body_base64: "!!not base64!!" } }));
    const e = await failure(readUrl(core, args("http://localhost/x"), attachedTo("A")));
    expect(e.cause).toBe("upstream_error");
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "pc", ok: false }));
    await core.close();
  });

  it("read_image of a PC-side address uses the PC", async () => {
    const { core, pc } = await hub();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const a = pc("A", pcFetch(png, { type: "image/png" }));
    const img = await fetchImage(core, "http://localhost:8080/logo.png", attachedTo("A"));
    expect(img.mime).toBe("image/png");
    expect(img.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: true });
    expect(a.jobs.filter((j) => j.kind === "web.fetch")).toHaveLength(1);
    await core.close();
  });
});

describe("a read served by the session's own PC stays on it", () => {
  it("a site rule that rewrites a public address to a PC-side one is fetched on the session's PC, not the hub", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcFetch(ARTICLE));
    core.webRules.add("to_pc", { id: "to_pc", match: { hosts: ["rw.example.test"], paths: ["/{x}"] }, rewrite: "http://localhost:8080/{x}" });
    const res = await readUrl(core, args("http://rw.example.test/article"), attachedTo("A"));
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "pc", ok: true }));
    expect(a.jobs.filter((j) => j.kind === "web.fetch").map((j) => j.args.url)).toEqual(["http://localhost:8080/article"]);
    await core.close();
    // Without a PC that takes web.fetch the rewrite is refused before any request.
    const n = await hub();
    n.pc("A", pcFetch(ARTICLE), { capabilities: ["notify"] });
    n.core.webRules.add("to_pc", { id: "to_pc", match: { hosts: ["rw.example.test"], paths: ["/{x}"] }, rewrite: "http://localhost:8080/{x}" });
    const e = await failure(readUrl(n.core, args("http://rw.example.test/article"), attachedTo("A")));
    expect(e.message).toBe(`${PC_SIDE_REFUSAL} (the site rule to_pc points to localhost)`);
    await n.core.close();
  });

  it("a PC-side address whose fetch needs a browser is rendered only on the session's PC, not on a sign-in PC or in the hub's browser", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    const a = pc("A", (job) => job.kind === "web.fetch" ? pcFetch(SPA)(job) : pcPage(RENDERED)(job));
    const b = pc("B", pcPage("<p>ROUTER OF B</p>"), { capabilities: OWN_PC });
    await core.loginHosts.add(["192.168.0.1"], "node:B");
    const res = await readUrl(core, args("http://192.168.0.1/status"), attachedTo("A"));
    expect(res.via).toBe("pc");
    expect(res.markdown).not.toContain("ROUTER OF B");
    expect(a.jobs.map((j) => j.kind)).toEqual(["web.fetch", "browser.read"]);
    expect(b.jobs).toHaveLength(0);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });
});

describe('via "server" on a hub: the hub\'s own browser', () => {
  it("reads in the hub's own browser only, without a direct read and without a PC", async () => {
    const local = new HubBrowser(hubPage(RENDERED));
    const { core, pc } = await hub({ hubBrowser: local });
    const a = pc("A", pcPage("<p>FROM THE PC</p>"), { capabilities: OWN_PC });
    const res = await readUrl(core, args("http://site.example.test/spa", { via: "server" }), REMOTE);
    expect(res.via).toBe("local");
    expect(res.steps.filter((s) => s.step !== "convert").map((s) => [s.step, s.via])).toEqual([["render", "local"]]);
    expect(local.calls).toHaveLength(1);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });

  it("a hub without a browser says so, with the :browser image in next_steps", async () => {
    const { core, pc } = await hub();
    const a = pc("A", pcPage(RENDERED));
    const e = await failure(readUrl(core, args("http://site.example.test/spa", { via: "server" }), REMOTE));
    expect(e.cause).toBe("unreachable");
    expect(e.message).toBe("this hub has no browser");
    expect(e.extra.next_steps?.join(" ")).toMatch(/:browser image/);
    expect(a.jobs).toHaveLength(0);
    await core.close();
  });
});
