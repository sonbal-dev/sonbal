// A connector's site request made on a hub (design 2026-12-18-browser-session-requests): the hub sends it to the PC its
// session's browser calls go to (the same binding as the browser tools, the session "default"), as a
// `browser.site_fetch` job with the templates unfilled; the PC runs it on its own site sender and answers the tab's
// answer. A hub bound to its own browser sends it there. The PC refuses it when hub.browser_control is off.
import { writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserJobHandlers } from "../../src/attach/browser-jobs.js";
import type { Core } from "../../src/core/index.js";
import { needsSignIn, type SiteAnswer, type SiteRequest, type SiteSender } from "../../src/core/site-request.js";
import { SonbalError, type SessionInfo } from "../../src/core/types.js";
import { clientKey } from "../../src/mcp/calls/tracker.js";
import { BROWSER_CONTROL, PC_JOB_GRACE_MS, SITE_FETCH } from "../../src/node-link.js";
import { HubBrowsers } from "../../src/server/browser-route.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";
import { HubSiteSender } from "../../src/server/site-forward.js";
import { SITE_LIMIT_MS } from "../../src/web/control/site-fetch.js";
import { testCore } from "../helpers/test-core.js";

class FakeRes extends EventEmitter {
  destroyed = false; writableEnded = false;
  writeHead(): this { return this; }
  write(): boolean { return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const node = (id: string): NodeRecord => ({ id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: [BROWSER_CONTROL, "browser.own"], version: "0.1.0" });
const remote: SessionInfo = { id: "s1", client: "claude-ai", route: "remote", capabilities: {} };
const REQ: SiteRequest = {
  connector: "kbland", site: "https://x.test", templates: { authorization: "bearer {{cookie:accessToken_}}" }, logged_in: { cookie: "sid" },
  url: "https://api.x.test/list", method: "POST", headers: { "content-type": "application/json" }, body: "{}", maxBytes: 1000, session: remote,
};
const ANSWER: SiteAnswer = { status: 200, headers: { "content-type": "application/json" }, body_base64: "e30=", final_url: "https://api.x.test/list", elapsed_ms: 3 };

const cores: Core[] = [];
afterEach(async () => { for (const c of cores.splice(0)) await c.close(); vi.restoreAllMocks(); });

async function hub(reply: unknown) {
  const core = await testCore();
  cores.push(core);
  const jobs = new JobHub({ clock: core.clock });
  jobs.connect(node("a"), new FakeRes() as unknown as ServerResponse);
  core.nodeJobs = jobs;
  core.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => false, clock: core.clock });
  const sent: { nodeId: string; kind: string; args: Record<string, unknown>; deadline: number }[] = [];
  vi.spyOn(jobs, "send").mockImplementation(async (nodeId, kind, args, deadline) => {
    sent.push({ nodeId, kind, args: args as Record<string, unknown>, deadline });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const local: SiteSender & { seen: SiteRequest[] } = { seen: [], async send(r) { this.seen.push(r); return ANSWER; } };
  return { core, sent, local, sender: new HubSiteSender(core, local) };
}

describe("HubSiteSender", () => {
  it("sends the request to the session's PC as browser.site_fetch, templates unfilled, and reads its answer", async () => {
    const h = await hub(ANSWER);
    expect(await h.sender.send(REQ)).toEqual(ANSWER);
    expect(h.sent).toEqual([{
      nodeId: "a", kind: SITE_FETCH, deadline: SITE_LIMIT_MS + PC_JOB_GRACE_MS,
      args: {
        connector: "kbland", site: "https://x.test", templates: { authorization: "bearer {{cookie:accessToken_}}" }, logged_in: { cookie: "sid" },
        url: "https://api.x.test/list", method: "POST", headers: { "content-type": "application/json" }, body: "{}", max_bytes: 1000,
      },
    }]);
    expect(h.local.seen).toHaveLength(0);
    // The same binding as the session's browser tools.
    expect(h.core.hubBrowsers!.bound({ client: clientKey(remote), name: "default" })).toMatchObject({ kind: "node", nodeId: "a" });
  });

  it("the PC's failure keeps its cause (needs_user); an answer of the wrong shape is upstream_error", async () => {
    const h = await hub(new SonbalError("needs_user", "the PC could not do it: Not signed in to https://x.test in Chrome"));
    await expect(h.sender.send(REQ)).rejects.toMatchObject({ cause: "needs_user" });
    const bad = await hub({ status: "200" });
    await expect(bad.sender.send(REQ)).rejects.toMatchObject({ cause: "upstream_error" });
  });

  it("a hub bound to its own browser sends it there; without any browser it is no_browser", async () => {
    const none = await testCore();
    cores.push(none);
    const jobs = new JobHub({ clock: none.clock });
    none.nodeJobs = jobs;
    none.hubBrowsers = new HubBrowsers(jobs, { hubBrowser: () => true, clock: none.clock });
    const local: SiteSender & { seen: SiteRequest[] } = { seen: [], async send(r) { this.seen.push(r); return ANSWER; } };
    expect(await new HubSiteSender(none, local).send(REQ)).toEqual(ANSWER);
    expect(local.seen).toHaveLength(1);
    const empty = await testCore();
    cores.push(empty);
    const j2 = new JobHub({ clock: empty.clock });
    empty.nodeJobs = j2;
    empty.hubBrowsers = new HubBrowsers(j2, { hubBrowser: () => false, clock: empty.clock });
    await expect(new HubSiteSender(empty, local).send(REQ)).rejects.toMatchObject({ cause: "no_browser" });
  });
});

describe("the PC's browser.site_fetch job", () => {
  async function pc(sender?: SiteSender) {
    const core = await testCore();
    cores.push(core);
    if (sender) core.siteSender = sender;
    return { core, h: createBrowserJobHandlers(core, { run: async () => ({ ok: true }) }) };
  }
  const job = { ...REQ, max_bytes: 1000, session: undefined, maxBytes: undefined };

  it("runs the request on this PC's site sender and answers the tab's answer", async () => {
    const seen: SiteRequest[] = [];
    const { h } = await pc({ send: async (r) => { seen.push(r); return ANSWER; } });
    expect(await h[SITE_FETCH](job)).toEqual(ANSWER);
    expect(seen[0]).toMatchObject({ connector: "kbland", site: "https://x.test", templates: REQ.templates, logged_in: { cookie: "sid" }, url: REQ.url, method: "POST", body: "{}", maxBytes: 1000 });
    expect(seen[0]!.session).toMatchObject({ route: "local", via: "hub" });
  });

  it("passes needs_user on; refuses a malformed job, a PC without a browser, and hub.browser_control: false", async () => {
    const { h } = await pc({ send: async () => { throw needsSignIn("https://x.test", "cookie:accessToken_ is empty"); } });
    await expect(h[SITE_FETCH](job)).rejects.toMatchObject({ cause: "needs_user" });
    await expect(h[SITE_FETCH]({ ...job, url: 5 })).rejects.toMatchObject({ cause: "bad_request" });
    await expect((await pc()).h[SITE_FETCH](job)).rejects.toMatchObject({ cause: "no_browser" });
    const off = await pc({ send: async () => ANSWER });
    writeFileSync(off.core.paths.config, "hub:\n  browser_control: false\n");
    off.core.config.reload();
    await expect(off.h[SITE_FETCH](job)).rejects.toMatchObject({ cause: "blocked_by_policy" });
  });
});
