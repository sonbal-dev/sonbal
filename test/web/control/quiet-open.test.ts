// quietOpen's early-stop paths (B4 Task 9, from the Task 8 re-review): the comparison tab is opened as soon as a bot check is seen,
// beside the wait for it to clear, and must not outlive what it was for. navigateTab is played by the test; the browser is a FakeBackend.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { NavigateOutcome } from "../../../src/web/control/navigate.js";
import { quietOpen } from "../../../src/web/control/quiet-commands.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import type { Snapshot } from "../../../src/web/page-snapshot.js";
import { FakeBackend } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

const nav = vi.hoisted(() => ({ run: undefined as undefined | ((o: { onBotCheck?: (url: string) => void }) => Promise<unknown>) }));
vi.mock("../../../src/web/control/navigate.js", async (orig) => ({ ...(await orig<typeof import("../../../src/web/control/navigate.js")>()), navigateTab: (_ts: unknown, _tab: number, _url: string, o: { onBotCheck?: (url: string) => void }) => nav.run!(o) }));

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const URL_ = "https://work.example/gate";
const check = { url: URL_, html: "<html></html>", shadowRoots: 0, title: "Just a moment...", contentType: "text/html", text: "Verify you are human", status: 200, images: 0 } as Snapshot;

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let ts: ToolSession;
let tab: number;

const closed = (): number => backend.calls.filter((c) => c.startsWith("closeTab(")).length;
const opened = (): number => backend.calls.filter((c) => c.startsWith("createTab(") && c.includes('"attach":false')).length;
const page: NavigateOutcome = { kind: "page", url: URL_, title: "Shop", status: 200, challenge: "waited" };

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore();
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  const tools = new ToolSessions(makeControl(core, gate, sessions), { queue: core.queue, unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://work.example/")).tabId;
  backend.answer("Runtime.evaluate", () => ({ result: { value: { title: "Shop", url: URL_, text: "Welcome", length: 7 } } }));
  // The comparison tab shows a bot check too, and each read takes real time (the fake clock's sleeps take none), so the comparison
  // would keep reading for seconds if nothing stopped it.
  backend.snapshotAnswer = async () => { await new Promise((ok) => setTimeout(ok, 300)); return { main: check, frames: [] }; };
  backend.calls.length = 0;
});
afterEach(async () => {
  nav.run = undefined;
  await sessions.close();
  await gate.close();
  await core.close();
});

/** Waits until the comparison tab has been opened (it starts beside the wait). */
const untilOpened = (): Promise<void> => vi.waitFor(() => { if (opened() === 0) throw new Error("no comparison tab yet"); });

describe("quietOpen: the comparison stops with what it was for", () => {
  it("a check that clears by itself is not compared: the comparison is stopped, its tab closed, and the answer has no comparison", async () => {
    nav.run = async (o) => { o.onBotCheck?.(URL_); await untilOpened(); return page; };
    const r = await quietOpen(ts, tab, URL_, { deadline: core.clock.now() + 30_000 });
    expect(r.outcome).toMatchObject({ kind: "page", challenge: "waited" });
    expect(r.compare).toBeUndefined();
    expect(opened()).toBe(1);
    expect(closed()).toBe(1);
  });

  it("navigateTab failing stops the comparison, closes its tab and rethrows the failure", async () => {
    nav.run = async (o) => { o.onBotCheck?.(URL_); await untilOpened(); throw new Error("net::ERR_FAILED"); };
    await expect(quietOpen(ts, tab, URL_, { deadline: core.clock.now() + 30_000 })).rejects.toThrow("net::ERR_FAILED");
    expect(opened()).toBe(1);
    expect(closed()).toBe(1);
  });

  it("a cancel in the middle of the wait stops the comparison and closes its tab", async () => {
    const cancel = new AbortController();
    nav.run = async (o) => {
      o.onBotCheck?.(URL_);
      await untilOpened();
      cancel.abort();
      throw new Error("the call was cancelled");
    };
    await expect(quietOpen(ts, tab, URL_, { deadline: core.clock.now() + 30_000, signal: cancel.signal })).rejects.toThrow("cancelled");
    expect(closed()).toBe(1);
  });

  it("the session ending in the middle of the wait stops the comparison too (it is bound to the session's end signal)", async () => {
    const end = new AbortController();
    vi.spyOn(ts.session, "endSignal", "get").mockReturnValue(end.signal);
    nav.run = async (o) => {
      o.onBotCheck?.(URL_);
      await untilOpened();
      end.abort();
      // The call itself is still waiting (nothing else was told): only the comparison's own binding can close its tab.
      await vi.waitFor(() => { if (closed() === 0) throw new Error("the comparison tab is still open"); }, { timeout: 2_000 });
      return page;
    };
    await quietOpen(ts, tab, URL_, { deadline: core.clock.now() + 30_000 });
    expect(closed()).toBe(1);
  });
});
