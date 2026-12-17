// A site that blocked this network (rulings R2 and R3): its block answer is recognized on any content type and fails
// as rate_limited (never returned as content), and the whole network then rests on that host: the next reads of it
// fail at once, before any request, until the rest ends.
import { describe, expect, it } from "vitest";
import { SonbalError, type FetchLike, type SessionInfo } from "../../src/core/types.js";
import { webFailure } from "../../src/mcp/tools/read-url.js";
import { JobHub, type JobTimers } from "../../src/server/jobs.js";
import { BLOCK_NS, BLOCK_REST_MS, BlockRests, pcNetwork, SELF_NETWORK } from "../../src/web/block-rest.js";
import { Cooldowns } from "../../src/web/cooldown.js";
import { fetchImage } from "../../src/web/image.js";
import { readUrl, SITE_REFUSED, type ReadArgs } from "../../src/web/read.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { fakeClock } from "../helpers/clock.js";
import { fakePc, type Answer, type SeenJob } from "../helpers/fake-pc.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const PARA = "This paragraph is part of a plain article served by the fake site, long enough to read as real content. ";
const ARTICLE = `<!doctype html><html><head><title>Plain article</title></head><body><article><h1>Plain article</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
/** An edge's JSON answer to a client it took for a scraper (anonymized: example host, invented reference). */
const JSON_BLOCK = '{"message":"This IP address is blocked due to suspected web scraping activity and has been reported. Reference: 0.5e6f7a8b.1700000000.1a2b3c4d"}';
/** An Akamai-style static refusal (invented reference numbers). */
const ACCESS_DENIED = '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\n \nYou don\'t have permission to access "http&#58;&#47;&#47;shop&#46;example&#46;com&#47;api&#47;items" on this server.<P>\nReference&#32;&#35;18&#46;1a2b3c4d&#46;1700000000&#46;5e6f7a8b\n<P>https&#58;&#47;&#47;errors&#46;example&#46;net&#47;18&#46;1a2b3c4d&#46;1700000000&#46;5e6f7a8b</P>\n</BODY>\n</HTML>\n';
/** A long article that talks about scraping and blocked IP addresses: an ordinary page. */
const SCRAPING_ARTICLE = `<!doctype html><html><head><title>Why sites block scrapers</title></head><body><article><h1>Why sites block scrapers</h1>
<p>Some operators said this IP address is blocked due to suspected web scraping activity when a reader asked them.</p>
${Array.from({ length: 10 }, (_, i) => `<p>Web scraping is common, and sites that see suspected scraping often block the IP address. ${PARA}${i}</p>`).join("")}</article></body></html>`;

interface Route { status: number; type: string; body: string; headers?: Record<string, string> }
const routes: Record<string, Route> = {
  "/article": { status: 200, type: "text/html; charset=utf-8", body: ARTICLE },
  "/other": { status: 200, type: "text/html; charset=utf-8", body: ARTICLE },
  "/api/json-403": { status: 403, type: "application/json", body: JSON_BLOCK },
  "/api/json-200": { status: 200, type: "application/json", body: JSON_BLOCK },
  "/api/json-403-ra": { status: 403, type: "application/json", body: JSON_BLOCK, headers: { "retry-after": "120" } },
  "/denied": { status: 403, type: "text/html", body: ACCESS_DENIED },
  "/plain-403": { status: 403, type: "text/plain", body: "Your IP has been temporarily blocked." },
  "/scraping": { status: 200, type: "text/html; charset=utf-8", body: SCRAPING_ARTICLE },
  "/busy": { status: 429, type: "text/plain", body: "Too many requests" },
  "/busy-ra": { status: 429, type: "text/plain", body: "Too many requests", headers: { "retry-after": "30" } },
  "/busy-reset": { status: 429, type: "text/plain", body: "Too many requests", headers: { "x-ratelimit-reset": "30" } },
  "/api/json-403-ra5": { status: 403, type: "application/json", body: JSON_BLOCK, headers: { "retry-after": "5" } },
};

/** The fake network: every host answers from `routes`; every request is counted. */
function network() {
  const requests: string[] = [];
  const fetch: FetchLike = async (url) => {
    requests.push(url);
    const r = routes[new URL(url).pathname] ?? { status: 404, type: "text/plain", body: "not found" };
    const headers: Record<string, string> = { "content-type": r.type, ...r.headers };
    const body = new TextEncoder().encode(r.body);
    return {
      status: r.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    };
  };
  return { fetch, requests };
}

const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url, render: "auto", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError);
  return e as SonbalError;
};

/** A browser that gets the static refusal too. */
class RefusedBrowser implements Renderer {
  readonly id = "local";
  readonly label = "this computer's browser";
  readonly calls: RenderRequest[] = [];
  constructor(private readonly page: (req: RenderRequest) => RenderResult = (req) =>
    ({ final_url: req.url, status: 403, challenge: "unresolved", refused: true, kind: "html", html: ACCESS_DENIED })) {}
  async render(req: RenderRequest): Promise<RenderResult> { this.calls.push(req); return this.page(req); }
}

async function setup(o: { renderers?: Renderer[]; config?: string } = {}) {
  const clock = fakeClock();
  const net = network();
  const core = await testCore({ fetch: net.fetch, clock, renderers: o.renderers ?? [], ...(o.config !== undefined ? { config: o.config } : {}) });
  return { core, clock, net };
}

const BLOCK_MESSAGE = /^shop\.example\.com blocked this network \(.+\); not requested again until .+, so the block does not grow$/;

/** The block failure's shape (rate_limited, retry_in_s, advice), whichever answer started it. */
function expectBlock(e: SonbalError, retryS = BLOCK_REST_MS / 1000): void {
  expect(e.cause).toBe("rate_limited");
  expect(e.message).toMatch(BLOCK_MESSAGE);
  expect(e.extra.retry_in_s).toBe(retryS);
  const next = e.extra.next_steps ?? [];
  expect(next[0]).toMatch(/^wait until /);
  expect(next[1]).toMatch(/another source.*\(say so\)/);
  expect(next[2]).toMatch(/do not retry with another HTTP client/);
  expect(next[3]).toMatch(/^if the site no longer blocks this network, the user can clear it with `\S+ web rests clear \S+`/);
  const env = webFailure(e);
  expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: retryS });
}

describe("block answers are recognized on any content type and fail as rate_limited", () => {
  it.each([
    ["a JSON 403", "/api/json-403", "403"],
    ["the same JSON with status 200", "/api/json-200", undefined],
    ["a plain-text 403", "/plain-403", "403"],
  ])("%s", async (_n, path, code) => {
    const { core } = await setup();
    const e = await failure(readUrl(core, args(`https://shop.example.com${path}`), TEST_SESSION));
    expectBlock(e);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "direct", ok: false, cause: "rate_limited", ...(code ? { code } : {}) }));
    expect(e.extra.steps?.some((s) => s.step === "convert")).toBe(false);   // never converted into content
    await core.close();
  });

  it("an Akamai-style Access Denied page that the browser gets too: the read fails as rate_limited", async () => {
    const browser = new RefusedBrowser();
    const { core, net } = await setup({ renderers: [browser] });
    const e = await failure(readUrl(core, args("https://shop.example.com/denied"), TEST_SESSION));
    expectBlock(e);
    expect(e.message).toMatch(/static block page/);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "render", via: "local", ok: false, detail: SITE_REFUSED }));
    expect(browser.calls).toHaveLength(1);
    // The next read knocks nowhere.
    const sent = net.requests.length;
    const again = await failure(readUrl(core, args("https://shop.example.com/denied"), TEST_SESSION));
    expectBlock(again);
    expect(net.requests).toHaveLength(sent);
    expect(browser.calls).toHaveLength(1);
    await core.close();
  });

  it("a long article that mentions scraping and blocked IP addresses is read normally", async () => {
    const { core } = await setup();
    const res = await readUrl(core, args("https://news.example.org/scraping", { render: "never" }), TEST_SESSION);
    expect(res.title).toBe("Why sites block scrapers");
    expect(res.markdown).toContain("Web scraping is common");
    await core.close();
  });

  it("a block in the browser's page fails the read the same way and rests the host", async () => {
    const browser = new RefusedBrowser((req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: `<html><body><p>${JSON_BLOCK}</p></body></html>` }));
    const { core, net } = await setup({ renderers: [browser] });
    const e = await failure(readUrl(core, args("https://shop.example.com/article", { render: "always" }), TEST_SESSION));
    expectBlock(e);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "render", via: "local", ok: false, cause: "rate_limited" }));
    const sent = net.requests.length;
    await failure(readUrl(core, args("https://shop.example.com/other"), TEST_SESSION));
    expect(net.requests).toHaveLength(sent);
    expect(browser.calls).toHaveLength(1);
    await core.close();
  });
});

describe("a block makes this network rest on that host", () => {
  it("the next read of that host fails at once (auto, via direct, fresh: true) and sends nothing; another host reads normally", async () => {
    const { core, net } = await setup();
    await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    const sent = net.requests.length;
    for (const extra of [{}, { via: "direct" }, { fresh: true }, { render: "never" as const }]) {
      const e = await failure(readUrl(core, args("https://shop.example.com/article", extra), TEST_SESSION));
      expectBlock(e);
      expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "rate_limited", detail: "skipped (this site blocked this network, 30 min left)" }]);
    }
    expect(net.requests).toHaveLength(sent);
    const other = await readUrl(core, args("https://news.example.org/article"), TEST_SESSION);
    expect(other.title).toBe("Plain article");
    await core.close();
  });

  it("read_image of a resting host fails at once with the same answer and sends nothing", async () => {
    const { core, net } = await setup();
    await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    const sent = net.requests.length;
    const e = await failure(fetchImage(core, "https://shop.example.com/logo.png", TEST_SESSION));
    expectBlock(e);
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "rate_limited", detail: "skipped (this site blocked this network, 30 min left)" }]);
    expect(net.requests).toHaveLength(sent);
    await core.close();
  });

  it("the rest is kept in core.kv: a new Cooldowns instance on the same kv sees it", async () => {
    const { core, clock } = await setup();
    await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    expect(new Cooldowns(core.kv, clock, undefined, { ns: BLOCK_NS }).active(SELF_NETWORK, "shop.example.com")).toBe(BLOCK_REST_MS);
    await core.close();
  });

  it("ends after 30 minutes", async () => {
    const { core, clock, net } = await setup();
    await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    clock.advance(BLOCK_REST_MS - 60_000);
    const e = await failure(readUrl(core, args("https://shop.example.com/article"), TEST_SESSION));
    expect(e.extra.retry_in_s).toBe(60);
    clock.advance(60_000);
    const sent = net.requests.length;
    const res = await readUrl(core, args("https://shop.example.com/article"), TEST_SESSION);
    expect(res.title).toBe("Plain article");
    expect(net.requests.length).toBe(sent + 1);
    await core.close();
  });

  it("ends after the site's Retry-After when it gives one", async () => {
    const { core, clock } = await setup();
    const e = await failure(readUrl(core, args("https://shop.example.com/api/json-403-ra"), TEST_SESSION));
    expectBlock(e, 120);
    clock.advance(120_000);
    const res = await readUrl(core, args("https://shop.example.com/article"), TEST_SESSION);
    expect(res.title).toBe("Plain article");
    await core.close();
  });

  it("a cache hit is still served during the rest", async () => {
    const { core, net } = await setup();
    const first = await readUrl(core, args("https://shop.example.com/article"), TEST_SESSION);
    expect(first.cached).toBeUndefined();
    await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    const sent = net.requests.length;
    const hit = await readUrl(core, args("https://shop.example.com/article"), TEST_SESSION);
    expect(hit.cached).toBe(true);
    expect(net.requests).toHaveLength(sent);
    await core.close();
  });

  it("a rest after a block answer lasts at least 60 s, whatever its Retry-After", async () => {
    const { core } = await setup();
    const e = await failure(readUrl(core, args("https://shop.example.com/api/json-403-ra5"), TEST_SESSION));
    expectBlock(e, 60);
    await core.close();
  });

  it("web.block_rest_minutes: 0 turns rests off: a block answer still fails with its advice, and the next read goes out", async () => {
    const { core, net } = await setup({ config: ["web:", "  block_rest_minutes: 0", ""].join("\n") });
    const e = await failure(readUrl(core, args("https://shop.example.com/api/json-403"), TEST_SESSION));
    expect(e.cause).toBe("rate_limited");
    expect(e.message).toMatch(/^shop\.example\.com blocked this network \(.+\); rests are off \(web\.block_rest_minutes: 0\)/);
    expect(e.extra.next_steps?.[1]).toMatch(/another source/);
    const sent = net.requests.length;
    const res = await readUrl(core, args("https://shop.example.com/article"), TEST_SESSION);
    expect(res.title).toBe("Plain article");
    expect(net.requests.length).toBe(sent + 1);
    expect(new Cooldowns(core.kv, fakeClock(), undefined, { ns: BLOCK_NS }).active(SELF_NETWORK, "shop.example.com")).toBeUndefined();
    await core.close();
  });

  it("a 429 whose reset header says how long to wait is the site's own wait, never a rest", async () => {
    const { core, clock } = await setup();
    for (let i = 0; i < 3; i++) {
      const e = await failure(readUrl(core, args("https://shop.example.com/busy-reset"), TEST_SESSION));
      expect(e.message).not.toMatch(/blocked this network/);
      clock.advance(60_000);
    }
    await core.close();
  });

  it("a static refusal rests the host the page ended on, not the address asked for", async () => {
    const browser = new RefusedBrowser((req) => ({ final_url: "https://login.example.com/denied", status: 403, challenge: "unresolved", refused: true, kind: "html", html: ACCESS_DENIED }));
    const { core, clock } = await setup({ renderers: [browser] });
    const e = await failure(readUrl(core, args("https://shop.example.com/denied"), TEST_SESSION));
    expect(e.cause).toBe("rate_limited");
    const table = new Cooldowns(core.kv, clock, undefined, { ns: BLOCK_NS });
    expect(table.active(SELF_NETWORK, "login.example.com")).toBe(BLOCK_REST_MS);
    expect(table.active(SELF_NETWORK, "shop.example.com")).toBeUndefined();
    await core.close();
  });

  it("a 429 without Retry-After twice within 10 minutes starts a rest; with Retry-After it does not", async () => {
    const { core, clock, net } = await setup();
    const one = await failure(readUrl(core, args("https://shop.example.com/busy"), TEST_SESSION));
    expect(one.message).not.toMatch(/blocked this network/);
    clock.advance(5 * 60_000);
    const two = await failure(readUrl(core, args("https://shop.example.com/busy"), TEST_SESSION));
    expectBlock(two);
    expect(two.message).toMatch(/429/);
    const sent = net.requests.length;
    await failure(readUrl(core, args("https://shop.example.com/article"), TEST_SESSION));
    expect(net.requests).toHaveLength(sent);

    for (let i = 0; i < 3; i++) {
      const e = await failure(readUrl(core, args("https://api.example.org/busy-ra"), TEST_SESSION));
      expect(e.message).not.toMatch(/blocked this network/);
      expect(e.extra.retry_in_s).toBe(30);
    }
    await core.close();
  });
});

/** Job timers on the core's fake clock (as in read-pc.test.ts). */
function quickTimers(clock: ReturnType<typeof fakeClock>): JobTimers {
  return {
    every: () => () => {},
    after(fn, ms) {
      let live = true;
      setImmediate(() => { if (live) { clock.advance(ms); fn(); } });
      return () => { live = false; };
    },
  };
}
const pcFetch = (route: Route) => (job: SeenJob): Answer => ({ ok: true, data: {
  final_url: job.args.url, status: route.status, content_type_header: route.type, redirects: [], body_base64: Buffer.from(route.body).toString("base64"),
} });
const attachedTo = (node: string): SessionInfo => ({ ...TEST_SESSION, route: "attached", node });

describe("the network that rests is the one the request left from", () => {
  it("a block seen through a PC's fetch rests only that PC's network", async () => {
    const clock = fakeClock();
    const net = network();
    const core = await testCore({ fetch: net.fetch, clock, renderers: [] });
    const jobs = new JobHub({ clock, timers: quickTimers(clock) });
    core.nodeJobs = jobs;
    const caps = ["notify", "open_url", "save_file", "read_file", "web.fetch"];
    const a = fakePc(jobs, "A", (job) => pcFetch(String(job.args.url).endsWith("/api/json-403") ? routes["/api/json-403"]! : routes["/article"]!)(job), { name: "PC-A", capabilities: caps });
    const b = fakePc(jobs, "B", pcFetch(routes["/article"]!), { name: "PC-B", capabilities: caps });

    const e = await failure(readUrl(core, args("https://shop.example.com/api/json-403", { via: "pc" }), attachedTo("A")));
    expectBlock(e);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "pc", ok: false, cause: "rate_limited" }));
    expect(new Cooldowns(core.kv, clock, undefined, { ns: BLOCK_NS }).active(pcNetwork("A"), "shop.example.com")).toBe(BLOCK_REST_MS);

    // PC A's network rests on the host: no job goes out.
    const aJobs = a.jobs.length;
    const again = await failure(readUrl(core, args("https://shop.example.com/article", { via: "pc" }), attachedTo("A")));
    expectBlock(again);
    expect(again.extra.steps).toEqual([{ step: "fetch", via: "pc", ok: false, cause: "rate_limited", detail: "skipped (this site blocked this network, 30 min left)" }]);
    expect(a.jobs).toHaveLength(aJobs);

    // PC B and the hub's own network are not affected.
    const fromB = await readUrl(core, args("https://shop.example.com/article", { via: "pc" }), attachedTo("B"));
    expect(fromB.title).toBe("Plain article");
    expect(b.jobs.filter((j) => j.kind === "web.fetch")).toHaveLength(1);
    const own = await readUrl(core, args("https://shop.example.com/other", { render: "never" }), TEST_SESSION);
    expect(own.title).toBe("Plain article");
    expect(net.requests).toHaveLength(1);
    await core.close();
  });

  it("the hub's own rest stops its direct fetch and its own browser only: a remote session's read still renders on an attached PC", async () => {
    const clock = fakeClock();
    const net = network();
    const hubBrowser = new RefusedBrowser((req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: "<html><body>never</body></html>" }));
    const core = await testCore({ fetch: net.fetch, clock, renderers: [hubBrowser] });
    const jobs = new JobHub({ clock, timers: quickTimers(clock) });
    core.nodeJobs = jobs;
    const caps = ["notify", "open_url", "save_file", "read_file", "browser.read", "browser.open", "web.fetch"];
    const a = fakePc(jobs, "A", (job) => ({ ok: true, data: { via: "local", final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: ARTICLE } }), { name: "PC-A", capabilities: caps, last_seen: clock.now() });
    await BlockRests.of(core).start(SELF_NETWORK, "shop.example.com", "it answered 403: test").saved;
    const res = await readUrl(core, args("https://shop.example.com/article"), { ...TEST_SESSION, route: "remote" });
    expect(res.title).toBe("Plain article");
    expect(res.steps[0]).toEqual({ step: "fetch", via: "direct", ok: false, cause: "rate_limited", detail: "skipped (this site blocked this network, 30 min left)" });
    expect(a.jobs.filter((j) => j.kind === "browser.read")).toHaveLength(1);
    expect(net.requests).toHaveLength(0);
    expect(hubBrowser.calls).toHaveLength(0);
    await core.close();
  });

  it("a PC whose own network rests on the host says so, and the hub keeps that PC's rest", async () => {
    const clock = fakeClock();
    const net = network();
    const core = await testCore({ fetch: net.fetch, clock, renderers: [] });
    const jobs = new JobHub({ clock, timers: quickTimers(clock) });
    core.nodeJobs = jobs;
    const caps = ["notify", "open_url", "save_file", "read_file", "web.fetch"];
    const a = fakePc(jobs, "A", () => ({ ok: false, cause: "rate_limited", error: "shop.example.com blocked this network (it answered 403: test); not requested again until later, so the block does not grow",
      extra: { retry_in_s: 600, block_rest: { why: "it answered 403: test" } } }), { name: "PC-A", capabilities: caps });
    const e = await failure(readUrl(core, args("https://shop.example.com/article", { via: "pc" }), attachedTo("A")));
    expectBlock(e, 600);
    expect(e.message).toContain("(it answered 403: test)");
    expect(new Cooldowns(core.kv, clock, undefined, { ns: BLOCK_NS }).active(pcNetwork("A"), "shop.example.com")).toBe(600_000);
    const sent = a.jobs.length;
    await failure(readUrl(core, args("https://shop.example.com/other", { via: "pc" }), attachedTo("A")));
    expect(a.jobs).toHaveLength(sent);
    await core.close();
  });

  it("with rests off on the hub, a PC's own rest is still named: the PC holds it, with its time", async () => {
    const clock = fakeClock();
    const net = network();
    const core = await testCore({ fetch: net.fetch, clock, renderers: [], config: ["web:", "  block_rest_minutes: 0", ""].join("\n") });
    const jobs = new JobHub({ clock, timers: quickTimers(clock) });
    core.nodeJobs = jobs;
    fakePc(jobs, "A", () => ({ ok: false, cause: "rate_limited", error: "shop.example.com blocked this network (it answered 403: test)",
      extra: { retry_in_s: 600, block_rest: { why: "it answered 403: test", host: "shop.example.com" } } }), { name: "PC-A", capabilities: ["notify", "open_url", "save_file", "read_file", "web.fetch"] });
    const e = await failure(readUrl(core, args("https://shop.example.com/article", { via: "pc" }), attachedTo("A")));
    expect(e.cause).toBe("rate_limited");
    expect(e.extra.retry_in_s).toBe(600);
    expect(e.message).toMatch(/^shop\.example\.com blocked the PC's network \(it answered 403: test\); the PC holds the rest and does not request it again until .+, so the block does not grow$/);
    expect(e.message).not.toMatch(/rests are off/);
    await core.close();
  });

  it("with the hub resting, a PC renderer's own cause (a sign-in page) stays the main failure; the rest is in the steps", async () => {
    const clock = fakeClock();
    const net = network();
    const core = await testCore({ fetch: net.fetch, clock, renderers: [] });
    const jobs = new JobHub({ clock, timers: quickTimers(clock) });
    core.nodeJobs = jobs;
    const LOGIN = '<html><body><form><label>Member ID</label><input name="id"><input type="password" name="pw"></form></body></html>';
    fakePc(jobs, "A", (job) => ({ ok: true, data: { via: "local", final_url: job.args.url, status: 200, challenge: "none", kind: "html", html: LOGIN } }),
      { name: "PC-A", capabilities: ["notify", "open_url", "save_file", "read_file", "browser.read", "browser.open", "web.fetch"] });
    await BlockRests.of(core).start(SELF_NETWORK, "shop.example.com", "it answered 403: test").saved;
    const e = await failure(readUrl(core, args("https://shop.example.com/article"), { ...TEST_SESSION, route: "remote" }));
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(e.extra.steps?.[0]).toEqual({ step: "fetch", via: "direct", ok: false, cause: "rate_limited", detail: "skipped (this site blocked this network, 30 min left)" });
    await core.close();
  });
});
