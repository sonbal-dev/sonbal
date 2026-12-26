// A large page is turned into Markdown by an attached PC, and by this side whenever that does not work out.
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { JobHub } from "../../src/server/jobs.js";
import { convert } from "../../src/web/convert/index.js";
import { SonbalError } from "../../src/core/types.js";
import { convertForHub, convertNear, PC_CONVERT_MIN_BYTES, PC_CONVERT_REST_MS, type WebConvertJob } from "../../src/web/pc-convert.js";
import { fakeClock } from "../helpers/clock.js";
import { fakePc, type SeenJob } from "../helpers/fake-pc.js";
import { testCore } from "../helpers/test-core.js";

const page = (n: number): Uint8Array => new TextEncoder().encode(`<html><head><title>Long</title></head><body><article><h1>Long</h1>${"<p>A sentence of the page that says something of its own.</p>".repeat(n)}</article></body></html>`);
const LARGE = page(Math.ceil(PC_CONVERT_MIN_BYTES / 50)), OPTIONS = { baseUrl: "https://a.example/x", mode: "article" as const, contentType: "text/html", hiddenMarks: true };

async function setup(answer: (hub: JobHub, job: SeenJob) => void, capabilities = ["web.convert"]) {
  const clock = fakeClock(), core = await testCore({ clock }), hub = new JobHub({ clock });
  core.nodeJobs = hub;
  const pc = fakePc(hub, "p1", (job) => { answer(hub, job); return "silent"; }, { capabilities });
  return { core, clock, pc };
}
const works = (hub: JobHub, job: SeenJob): void => { void convertForHub(job.args).then((data) => hub.result("p1", job.id, { ok: true, data: JSON.parse(JSON.stringify(data)) as unknown })); };

describe("convertNear", () => {
  it("gives a large page to the PC, and the answer is what this side would have made", async () => {
    const { core, pc } = await setup(works);
    const got = await convertNear(core, LARGE, OPTIONS);
    expect(pc.jobs.map((j) => j.kind)).toEqual(["web.convert"]);
    expect(got).toEqual(JSON.parse(JSON.stringify(await convert("html", LARGE, OPTIONS))));
    expect(got.markdown).toContain("A sentence of the page");
  });
  it("converts a small page, and any page while no PC can, itself", async () => {
    const small = await setup(works);
    expect((await convertNear(small.core, page(3), OPTIONS)).markdown).toContain("A sentence");
    expect(small.pc.jobs).toEqual([]);
    const old = await setup(works, ["web.fetch"]);
    expect((await convertNear(old.core, LARGE, OPTIONS)).markdown).toContain("A sentence");
    expect(old.pc.jobs).toEqual([]);
  });
  it("converts it itself when the PC fails or sends nonsense, and leaves that PC alone for ten minutes", async () => {
    for (const bad of [{ ok: false as const, error: "no" }, { ok: true as const, data: { markdown: 5 } }]) {
      const { core, clock, pc } = await setup((hub, job) => { hub.result("p1", job.id, bad); });
      expect((await convertNear(core, LARGE, OPTIONS)).markdown).toContain("A sentence");
      await convertNear(core, LARGE, OPTIONS);
      expect(pc.jobs.length).toBe(1);
      clock.advance(PC_CONVERT_REST_MS + 1);
      expect((await convertNear(core, LARGE, OPTIONS)).markdown).toContain("A sentence");
    }
  });
  it("waits longer for a larger page, and a PC late with one still gets the smaller ones", async () => {
    const clock = fakeClock(), core = await testCore({ clock }), asked: number[] = [];
    let late = true;
    core.nodeJobs = { pick: () => ({ id: "p1" }), send: async (_id: string, _kind: string, job: WebConvertJob, ms: number) => {
      asked.push(ms);
      if (!late) return await convertForHub(job);
      clock.advance(ms);
      throw new SonbalError("unreachable", "the PC did not answer");
    } } as unknown as NonNullable<typeof core.nodeJobs>;
    const huge = page(Math.ceil(PC_CONVERT_MIN_BYTES / 50) * 14);
    expect((await convertNear(core, huge, OPTIONS)).markdown).toContain("A sentence");
    late = false;
    await convertNear(core, huge, OPTIONS);
    expect(asked).toHaveLength(1);
    await convertNear(core, LARGE, OPTIONS);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toBeGreaterThan(asked[1]!);
    clock.advance(PC_CONVERT_REST_MS + 1);
    await convertNear(core, huge, OPTIONS);
    expect(asked).toHaveLength(3);
  });
});

it("the PC refuses a hub of another build, and anything that is not a page", async () => {
  const html_gzip = gzipSync(page(3)).toString("base64");
  await expect(convertForHub({ build: "another", html_gzip, options: OPTIONS })).rejects.toThrow(/another build/);
  await expect(convertForHub({ build: "source", html_gzip, options: { mode: "article" } })).rejects.toThrow(/options/);
  await expect(convertForHub({ html_gzip })).rejects.toThrow(/takes build/);
});
