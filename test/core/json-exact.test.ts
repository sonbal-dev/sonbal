import { describe, expect, it } from "vitest";
import { parseJsonExact } from "../../src/core/json-exact.js";

describe("parseJsonExact", () => {
  it("keeps integers beyond 2^53 exact as strings and leaves everything else as JSON.parse does", () => {
    const text = '{"orderId":8389766279621306451,"neg":-9223372036854775807,"safe":9007199254740991,"price":"8389766279621306451","f":1.5e300,"d":12345678901234567.5,"a":[8389766279621306451, 1],"s":"x\\"8389766279621306451"}';
    expect(parseJsonExact(text)).toEqual({
      orderId: "8389766279621306451", neg: "-9223372036854775807", safe: 9007199254740991, price: "8389766279621306451",
      f: 1.5e300, d: 12345678901234567.5, a: ["8389766279621306451", 1], s: 'x"8389766279621306451',
    });
    expect(parseJsonExact('{"a":1,"b":[2,3]}')).toEqual({ a: 1, b: [2, 3] });
    expect(() => parseJsonExact("{bad")).toThrow();
  });
});

import { ECHO, GET, testCore } from "../helpers/test-core.js";

describe("connector answers keep big integers exact", () => {
  it("an order id beyond 2^53 in a JSON answer comes back with every digit", async () => {
    const core = await testCore({ user: { "echo.yaml": ECHO }, secrets: { "echo.default.token": "fakeEchoToken123456" }, respond: () => ({ status: 200, text: '{"orderId":8389766279621306451,"qty":1}', headers: { "content-type": "application/json" } }) });
    const env = await core.pipeline.call({ connector: "echo", method: "GET", path: "/anything" }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(env.data).toEqual({ orderId: "8389766279621306451", qty: 1 });
    await core.close();
  });
});
