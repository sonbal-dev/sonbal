// The numbers of earlier snapshots (design 2026-12-29-after-press): the same thing under its new number, or why not.
import { describe, expect, it } from "vitest";
import { keepRefs, KEPT_LISTS, refNow } from "../../../src/web/control/kept-refs.js";

const P = "https://shop.example/cart", b = (name: string, role = "button") => ({ role, name });

describe("numbers of earlier snapshots", () => {
  it("one thing with this role and name in both lists is taken", () => {
    const ts = {};
    keepRefs(ts, 1, P, { e2: b("More"), e3: b("Order") });
    expect(refNow(ts, 1, P, "e3")).toEqual({ why: expect.stringContaining("no longer has") });
    keepRefs(ts, 1, `${P}#top`, { e6: b("More"), e7: b("Coupon"), e8: b(" Order\n") });
    expect(refNow(ts, 1, P, "e3")).toEqual({ ref: "e8", what: 'button "Order"' });
    expect(refNow(ts, 2, P, "e3")).toBeUndefined();
    expect(refNow(ts, 1, P, "e99")).toBeUndefined();
  });
  it("two alike, now or then, are not guessed between, and the answer has their numbers", () => {
    const ts = {};
    keepRefs(ts, 1, P, { e1: b("Delete"), e2: b("Buy"), e3: b("Buy"), e4: b("", "textbox"), e5: b("Gone") });
    keepRefs(ts, 1, P, { e11: b("Delete"), e12: b("Delete"), e13: b("Buy"), e14: b("", "textbox"), e15: b("Delete", "link") });
    expect(refNow(ts, 1, P, "e1")).toEqual({ why: expect.stringContaining("2: @e11, @e12") });
    expect(refNow(ts, 1, P, "e2")).toEqual({ why: expect.stringContaining("one: @e13") });
    expect(refNow(ts, 1, P, "e4")).toEqual({ why: expect.stringContaining("without a name") });
    expect(refNow(ts, 1, P, "e5")).toEqual({ why: expect.stringContaining("has none") });
  });
  it("a button of the same name on another page is another button", () => {
    const ts = {};
    keepRefs(ts, 1, P, { e1: b("Confirm") });
    keepRefs(ts, 1, "https://shop.example/pay", { e5: b("Confirm") });
    expect(refNow(ts, 1, "https://shop.example/pay", "e1")).toEqual({ why: expect.stringContaining("on another page") });
  });
  it("only the last lists are kept", () => {
    const ts = {};
    keepRefs(ts, 1, P, { e1: b("Go") });
    for (let i = 0; i < KEPT_LISTS; i++) keepRefs(ts, 1, P, { [`e${10 + i}`]: b("Go") });
    expect(refNow(ts, 1, P, "e1")).toBeUndefined();
  });
});
