// get and connector calls after a site blocked this network (rulings R2 and R3): the block answer fails as rate_limited
// with the advice, and the next requests to that host are refused before anything is sent, until the rest ends.
import { describe, expect, it } from "vitest";
import { BLOCK_NS, BLOCK_REST_MS, BlockRests, SELF_NETWORK } from "../../src/web/block-rest.js";
import { Cooldowns } from "../../src/web/cooldown.js";
import { fakeClock } from "../helpers/clock.js";
import { BROKER, ECHO, ECHO2, GET, SEND, testCore } from "../helpers/test-core.js";
import type { FakeReply } from "../helpers/fake-fetch.js";

const JSON_BLOCK = { message: "This IP address is blocked due to suspected web scraping activity and has been reported. Reference: 0.5e6f7a8b.1700000000.1a2b3c4d" };

async function core(reply: (host: string, path: string) => FakeReply | undefined) {
  const clock = fakeClock();
  const c = await testCore({
    clock, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2, "broker.yaml": BROKER }, secrets: { "echo.default.token": "fakeEchoToken123456" },
    respond: (r) => reply(r.url.hostname, r.url.pathname),
  });
  return { core: c, clock };
}

function expectBlock(env: Record<string, unknown>, retryS = BLOCK_REST_MS / 1000): void {
  expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: retryS });
  expect(env.error).toMatch(/^echo\.test blocked this network \(.+\); not requested again until .+, so the block does not grow$/);
  const next = env.next_steps as string[];
  expect(next[0]).toMatch(/^wait until /);
  expect(next[1]).toMatch(/another source.*\(say so\)/);
  expect(next[2]).toMatch(/do not retry with another HTTP client/);
  expect(next[3]).toMatch(/the user can clear it with `\S+ web rests clear echo\.test`/);
}

describe("get after a site blocked this network", () => {
  it("a JSON block answer is rate_limited with the advice and alternatives; the next get to that host sends nothing; another host is not affected", async () => {
    const { core: c, clock } = await core((host) => (host === "echo.test" ? { status: 403, json: JSON_BLOCK } : undefined));
    const first = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expectBlock(first);
    expect(first.alternatives).toEqual(["echo2"]);
    expect(c.requests).toHaveLength(1);   // a block is not retried
    expect(new Cooldowns(c.kv, clock, undefined, { ns: BLOCK_NS }).active(SELF_NETWORK, "echo.test")).toBe(BLOCK_REST_MS);

    const second = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/other" }, GET);
    expectBlock(second);
    expect(second.alternatives).toEqual(["echo2"]);
    expect(c.requests).toHaveLength(1);
    // The audit says the rest refused it, and nothing went out.
    const rec = (await c.audit.query({})).find((r) => r.id === second.audit_id)!;
    expect(rec.result).toMatchObject({ ok: false, cause: "rate_limited", error: expect.stringMatching(/not requested again until/) });
    expect(rec.result?.http_status).toBeUndefined();

    // A write to the resting host is not sent either.
    const write = await c.pipeline.call({ connector: "echo", method: "POST", path: "/v1/items", body: { a: 1 } }, SEND);
    expect(write).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(c.requests).toHaveLength(1);

    const other = await c.pipeline.call({ connector: "echo2", method: "GET", path: "/v1/items" }, GET);
    expect(other).toMatchObject({ ok: true });
    expect(c.requests).toHaveLength(2);

    clock.advance(BLOCK_REST_MS);
    await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/again" }, GET);
    expect(c.requests).toHaveLength(3);   // the rest ended by itself
    await c.close();
  });

  it("the same block with status 200 fails the same way and is not cached", async () => {
    const { core: c } = await core((host) => (host === "echo.test" ? { status: 200, json: JSON_BLOCK } : undefined));
    expectBlock(await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET));
    expectBlock(await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET));
    expect(c.requests).toHaveLength(1);
    await c.close();
  });

  it("a block on a 503 is not retried, and the rest follows the site's Retry-After", async () => {
    const { core: c } = await core((host) => (host === "echo.test" ? { status: 503, headers: { "retry-after": "300" }, text: "Your IP has been temporarily blocked." } : undefined));
    expectBlock(await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET), 300);
    expect(c.requests).toHaveLength(1);
    await c.close();
  });

  it("an ordinary error is not a block", async () => {
    const { core: c } = await core((host) => (host === "echo.test" ? { status: 403, json: { error: "forbidden" } } : undefined));
    const env = await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/items" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error" });
    await c.pipeline.call({ connector: "echo", method: "GET", path: "/v1/other" }, GET);
    expect(c.requests).toHaveLength(2);
    await c.close();
  });

  it("a trade to a resting host asks for no approval and sends nothing", async () => {
    const { core: c } = await core((host) => (host === "broker.test" ? { status: 403, text: "Too many requests from this IP." } : undefined));
    expect(await c.pipeline.call({ connector: "broker", method: "GET", path: "/balance" }, GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    const env = await c.pipeline.call({ connector: "broker", method: "POST", path: "/order" }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true });
    expect(env.approval).toBeUndefined();
    expect(c.requests).toHaveLength(1);
    await c.close();
  });

  it("a connector's 429s without a wait header never rest the host: the connector backs off a minute, then sends again", async () => {
    const { core: c, clock } = await core((host) => (host === "echo.test" ? { status: 429, text: "Too many requests" } : undefined));
    for (let i = 0; i < 4; i++) {
      const env = await c.pipeline.call({ connector: "echo", method: "GET", path: `/v1/r${i}` }, GET);
      expect(env).toMatchObject({ ok: false, cause: "rate_limited", retry_in_s: 60 });
      expect(env.error).not.toMatch(/blocked this network/);
      clock.advance(61_000);   // the connector's own back-off ends
    }
    expect(c.requests).toHaveLength(4);   // every call after the back-off reached the provider again
    await c.close();
  });

  it("a 429 with a rate-limit reset header is the site's own wait: no rest", async () => {
    const { core: c, clock } = await core((host) => (host === "echo.test" ? { status: 429, headers: { "x-ratelimit-reset": "30" }, text: "Too many requests" } : undefined));
    for (let i = 0; i < 3; i++) {
      const env = await c.pipeline.call({ connector: "echo", method: "GET", path: `/v1/r${i}` }, GET);
      expect(env.error).not.toMatch(/blocked this network/);
      clock.advance(61_000);
    }
    expect(c.requests).toHaveLength(3);
    await c.close();
  });

  it("a connector redirect to a host that rests is not followed", async () => {
    const HOP = ["sonbal: 1", "id: hop", "kind: http", "title: Hop", "hosts:", "  default: https://hop.test", "redirects: same_host", ""].join("\n");
    let started: Promise<void> | undefined;
    const c: Awaited<ReturnType<typeof testCore>> = await testCore({
      user: { "hop.yaml": HOP },
      respond: (r) => {
        if (r.url.pathname !== "/start") return undefined;
        // The host is blocked while the first request is in flight; its redirect must not be followed.
        started = BlockRests.of(c).start(SELF_NETWORK, "hop.test", "it answered 403: test").saved;
        return { status: 302, headers: { location: "/next" }, text: "" };
      },
    });
    const env = await c.pipeline.call({ connector: "hop", method: "GET", path: "/start" }, GET);
    await started;
    expect(env).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(env.error).toMatch(/^hop\.test blocked this network/);
    expect(c.requests.map((r) => r.url.pathname)).toEqual(["/start"]);
    await c.close();
  });
});

