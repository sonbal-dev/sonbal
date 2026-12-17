// An attached PC's session in the approval flow (hub mode): the chat question, and the notify job every pending
// approval sends to a PC. A real JobHub with fake PCs; a fake broker and fake fetch only.
import { describe, expect, it, vi } from "vitest";
import type { CallOptions } from "../../src/core/pipeline.js";
import { DEFAULT_TRADE_SETTINGS } from "../../src/core/trade-settings.js";
import type { SessionInfo } from "../../src/core/types.js";
import { JobHub } from "../../src/server/jobs.js";
import { fakeClock } from "../helpers/clock.js";
import { fakePc } from "../helpers/fake-pc.js";
import { ORDER, TRADING } from "../helpers/node-hub.js";
import { SEND, TEST_SESSION, testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

type Elicit = NonNullable<SessionInfo["elicit"]>;
const session = (route: SessionInfo["route"], elicit?: Elicit, node?: string): CallOptions =>
  ({ ...SEND, session: { ...TEST_SESSION, route, ...(elicit ? { elicit } : {}), ...(node ? { node } : {}) } });

async function hub() {
  const clock = fakeClock();
  const core = await testCore({ ...TRADING, clock });
  const jobs = new JobHub({ clock });
  core.nodeJobs = jobs;
  core.approvalUi = { open: async () => true, url: (id, at) => `${at ?? "http://127.0.0.1:1"}/approvals#${id}`, publicUrl: (id) => `https://hub.example.com/approvals#${id}` };
  return { core, jobs, clock };
}

describe("attached sessions in the approval flow", () => {
  it("an attached session's trade gets the chat question, even under local_only", async () => {
    const { core } = await hub();
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await core.pipeline.call(ORDER, session("attached", elicit, "n1"));
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(env).toMatchObject({ ok: true, effect: "trade" });
  });

  it("a remote session still gets no chat question under local_only", async () => {
    const { core } = await hub();
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const elicit = vi.fn<Elicit>(async () => "approve");
    const env = await core.pipeline.call(ORDER, session("remote", elicit));
    expect(elicit).not.toHaveBeenCalled();
    expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
  });

  it("a trade decided in the chat sends no notify", async () => {
    const { core, jobs } = await hub();
    const pc = fakePc(jobs, "n1", () => ({ ok: true }));
    await core.pipeline.call(ORDER, session("attached", async () => "approve", "n1"));
    expect(pc.jobs).toEqual([]);
  });

  it("a pending approval sends one notify to the session's own PC with the approval link", async () => {
    const { core, jobs } = await hub();
    const own = fakePc(jobs, "n1", () => ({ ok: true }), { last_request: "2026-01-01T00:00:00Z" });
    const other = fakePc(jobs, "n2", () => ({ ok: true }), { last_request: "2026-02-01T00:00:00Z" });
    const env = await core.pipeline.call(ORDER, session("attached", async () => "unavailable", "n1"));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    await waitFor(() => own.jobs.length === 1);
    expect(other.jobs).toEqual([]);
    const id = (env as unknown as { approval: { id: string } }).approval.id;
    expect(own.jobs[0]).toMatchObject({ kind: "notify", args: { body: "Approve this trade? BUY 1 BTCUSDT", url: `https://hub.example.com/approvals#${id}` } });
  });

  it("a PC that gave its hub address at pairing gets the notify link and the answer's link on it, never the hub's loopback", async () => {
    const { core, jobs } = await hub();
    const own = fakePc(jobs, "n1", () => ({ ok: true }), { hub_url: "http://hub.example.test:7662" });
    const o = session("attached", async () => "unavailable", "n1");
    const env = await core.pipeline.call(ORDER, { ...o, session: { ...o.session, hubBase: "http://hub.example.test:7662" } });
    const id = (env as unknown as { approval: { id: string; url: string } }).approval.id;
    expect((env as unknown as { approval: { url: string } }).approval.url).toBe(`http://hub.example.test:7662/approvals#${id}`);
    await waitFor(() => own.jobs.length === 1);
    expect(own.jobs[0]!.args).toMatchObject({ url: `http://hub.example.test:7662/approvals#${id}` });
  });

  it("a claude.ai session's trade sends exactly one notify to the most recent PC", async () => {
    const { core, jobs } = await hub();
    const old = fakePc(jobs, "n1", () => ({ ok: true }), { last_request: "2026-01-01T00:00:00Z" });
    const recent = fakePc(jobs, "n2", () => ({ ok: true }), { last_request: "2026-02-01T00:00:00Z" });
    await core.pipeline.call(ORDER, session("remote"));
    await waitFor(() => recent.jobs.length === 1);
    expect(old.jobs).toEqual([]);
    expect(recent.jobs).toHaveLength(1);
  });

  it("a PC silent for over 45 s is skipped: the notify goes to the PC that is heard from", async () => {
    const { core, jobs, clock } = await hub();
    const stale = fakePc(jobs, "n2", () => ({ ok: true }), { last_request: "2026-02-01T00:00:00Z" });
    clock.advance(60_000);
    const live = fakePc(jobs, "n1", () => ({ ok: true }), { last_request: "2026-01-01T00:00:00Z" });
    await core.pipeline.call(ORDER, session("remote"));
    await waitFor(() => live.jobs.length === 1);
    expect(stale.jobs).toEqual([]);
  });

  it("no PC, or a PC that refuses the notify, never blocks the approval", async () => {
    const { core, jobs } = await hub();
    expect(await core.pipeline.call(ORDER, session("remote"))).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    const pc = fakePc(jobs, "n1", () => ({ ok: false, error: "no notifications here" }));
    const env = await core.pipeline.call({ ...ORDER, body: { ...ORDER.body, qty: 2 } }, session("attached", undefined, "n1"));
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    await waitFor(() => pc.jobs.length === 1);
    expect(core.approvals.pending()).toHaveLength(2);
  });

  it("a hub with no public address sends the notify without a url", async () => {
    const { core, jobs } = await hub();
    core.approvalUi = { open: async () => true, url: (id) => `http://127.0.0.1:1/approvals#${id}`, publicUrl: () => undefined };
    const pc = fakePc(jobs, "n1", () => ({ ok: true }));
    await core.pipeline.call(ORDER, session("remote"));
    await waitFor(() => pc.jobs.length === 1);
    expect(pc.jobs[0]!.args).not.toHaveProperty("url");
  });

  it("a standalone core (no job hub) queues as before", async () => {
    const core = await testCore(TRADING);
    expect(await core.pipeline.call(ORDER, session("remote"))).toMatchObject({ ok: false, cause: "needs_approval" });
  });
});
