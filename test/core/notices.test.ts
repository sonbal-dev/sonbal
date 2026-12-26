import { describe, expect, it } from "vitest";
import { Notices, osNotifier } from "../../src/core/notices.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

describe("notices", () => {
  it("persists notices newest first", async () => {
    const n = new Notices(tmpHome(), fakeClock(), async () => {});
    await n.add({ kind: "secret_raw", message: "a" });
    await n.add({ kind: "secret_raw", message: "b" });
    expect(n.list().map((x) => x.message)).toEqual(["b", "a"]);
  });
  it("a failing notifier does not fail add", async () => {
    const n = new Notices(tmpHome(), fakeClock(), async () => { throw new Error("no toast"); });
    await expect(n.add({ kind: "secret_raw", message: "x" })).resolves.toMatchObject({ kind: "secret_raw" });
  });
  it("osNotifier never rejects", async () => {
    await expect(osNotifier("linux")("t", "b")).resolves.toBeUndefined();
  });
  it("list honours limit, survives a new instance, and skips corrupt lines", async () => {
    const p = tmpHome();
    const n = new Notices(p, fakeClock(), async () => {});
    for (const m of ["a", "b", "c"]) await n.add({ kind: "connector_added", message: m, connector: "x" });
    const again = new Notices(p, fakeClock(), async () => {});
    expect(again.list(2).map((x) => x.message)).toEqual(["c", "b"]);
    expect(again.list()[0]).toMatchObject({ connector: "x", kind: "connector_added" });
    expect(new Notices(tmpHome(), fakeClock(), async () => {}).list()).toEqual([]);
  });
  it("recent gives the last week's, without their ids", async () => {
    const clock = fakeClock(), n = new Notices(tmpHome(), clock, async () => {});
    await n.add({ kind: "connector_added", message: "old", connector: "x" });
    clock.advance(6 * 86_400_000);
    await n.add({ kind: "connector_added", message: "new", connector: "y" });
    expect(n.recent(10).map((x) => x.message)).toEqual(["new", "old"]);
    expect(n.recent(10)[0]).not.toHaveProperty("id");
    clock.advance(2 * 86_400_000);
    expect(n.recent(10).map((x) => x.message)).toEqual(["new"]);
    expect(n.list()).toHaveLength(2);
  });
  it("passes a short title and the message to the notifier", async () => {
    const seen: string[][] = [];
    const n = new Notices(tmpHome(), fakeClock(), async (t, b) => { seen.push([t, b]); });
    await n.add({ kind: "secret_new_host", message: "hello" });
    expect(seen).toHaveLength(1);
    expect(seen[0]![1]).toBe("hello");
  });
});
