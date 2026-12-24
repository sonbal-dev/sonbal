// The approved line of an approval reaches the disk (fsync) before its request runs (design 6.7 step 5). node:fs is
// mocked in this file only, to see the order of the fsync and the run.
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

process.env.SONBAL_TEST_NO_FSYNC = "0";   // this file watches the fsyncs themselves

const order: string[] = [];
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, fsyncSync: (fd: number) => { order.push("fsync"); real.fsyncSync(fd); } };
});

const { readFileSync } = await import("node:fs");
const { ApprovalStore } = await import("../../src/core/approvals.js");
const { Redactor } = await import("../../src/core/redact.js");
const { fakeClock } = await import("../helpers/clock.js");
const { tmpHome } = await import("../helpers/tmp-home.js");

describe("approval store: the approved line is durable", () => {
  it("fsyncs the approved line before the run, and only that line", async () => {
    const p = tmpHome();
    const clock = fakeClock();
    const store = new ApprovalStore(p, clock, new Redactor());
    const a = store.create({
      expires: clock.now() + 300_000, connector: "exampleex", tool: "exampleex_order", session: { client: "test", route: "local" },
      description: { kind: "order", summary: "BUY 1" }, hash: "h",
    }, async () => {
      order.push("run");
      // the approved line is already in the file when the request runs
      const last = readFileSync(join(p.state, "approvals.jsonl"), "utf8").trim().split("\n").at(-1)!;
      order.push(`file:${(JSON.parse(last) as { status: string }).status}`);
      return { ok: true };
    });
    expect(order).toEqual([]);                                     // creating a pending approval needs no fsync
    await store.decide(a.id, "approve", "admin");
    expect(order).toEqual(["fsync", "run", "file:approved"]);
  });
});
