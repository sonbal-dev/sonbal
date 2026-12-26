// A provider that cuts every connection gets no more reads for a while; an order still goes out.
import { describe, expect, it } from "vitest";
import { ConnectionCuts, CUTS_MAX, HOLD_S } from "../../src/core/cuts.js";
import { fakeClock } from "../helpers/clock.js";
import { BROKER, ECHO, GET, SEND, testCore } from "../helpers/test-core.js";

const reset = (): never => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }); };

describe("connections cut one after another", () => {
  it("holds reads after CUTS_MAX in a row, longer each time the next one is cut again, and any answer ends it", () => {
    const clock = fakeClock(), c = new ConnectionCuts(() => clock.now());
    for (let i = 1; i < CUTS_MAX; i++) c.cut("a.test");
    expect(c.held("a.test")).toBeUndefined();
    for (const s of [...HOLD_S, HOLD_S.at(-1)!]) {
      c.cut("a.test");
      c.cut("a.test");   // one already under way changes nothing
      expect(c.held("a.test")).toBe(s);
      clock.advance(s * 1000);
      expect(c.held("a.test")).toBeUndefined();
    }
    expect(c.held("b.test")).toBeUndefined();
    c.answered("a.test");
    c.cut("a.test");
    expect(c.held("a.test")).toBeUndefined();
  });

  it("a read is refused before it is sent and says so; a write goes out; the first answer opens the way again", async () => {
    const clock = fakeClock(); let cut = true;
    const c = await testCore({ clock, user: { "echo.yaml": ECHO, "broker.yaml": BROKER }, secrets: { "echo.default.token": "fakeEchoToken123456" }, respond: () => (cut ? reset() : { status: 200, json: { ok: 1 } }) });
    const read = () => c.pipeline.call({ connector: "echo", method: "GET", path: `/v1/items/${Math.random()}` }, GET);
    for (let i = 0; i < 2; i++) expect(await read()).toMatchObject({ ok: false, cause: "unreachable" });
    // The third call's last try is the ninth cut: it already says what is up.
    expect(await read()).toMatchObject({ ok: false, cause: "rate_limited", retry_in_s: HOLD_S[0], error: expect.stringContaining("echo.test cut the last 9 connections in a row") as unknown });
    const sent = c.requests.length;
    expect(await read()).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(c.requests).toHaveLength(sent);
    await c.pipeline.call({ connector: "echo", method: "POST", path: "/v1/items", body: { a: 1 } }, SEND);
    expect(c.requests).toHaveLength(sent + 1);
    clock.advance(HOLD_S[0] * 1000);
    cut = false;
    expect(await read()).toMatchObject({ ok: true });
    cut = true;
    expect(await read()).toMatchObject({ ok: false, cause: "unreachable" });
  });
});
