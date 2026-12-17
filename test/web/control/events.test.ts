import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../src/core/config.js";
import { condense, EVENT_LOG_MAX, EventLog, hintsFor, type ControlEvent } from "../../../src/web/control/events.js";
import { fakeClock } from "../../helpers/clock.js";

const SECRET = "s3cr3t-value-123456";
const redact = (s: string): string => s.split(SECRET).join("***");
const mk = (): { log: EventLog; clock: ReturnType<typeof fakeClock> } => {
  const clock = fakeClock();
  return { log: new EventLog(redact, clock), clock };
};

describe("EventLog", () => {
  it("numbers events 1, 2, 3 and stamps the clock", () => {
    const { log, clock } = mk();
    expect(log.last).toBe(0);
    const a = log.add("navigation", 3, { url: "https://a.example/" });
    clock.advance(40);
    const b = log.add("target.closed", undefined, {});
    expect([a.seq, b.seq, log.last]).toEqual([1, 2, 2]);
    expect(b.t - a.t).toBe(40);
    expect(a).toMatchObject({ kind: "navigation", tab: 3, url: "https://a.example/" });
    expect("tab" in b).toBe(false);
  });

  it("keeps the last EVENT_LOG_MAX: event 2001 drops event 1", () => {
    const { log } = mk();
    for (let i = 0; i < EVENT_LOG_MAX + 1; i++) log.add("navigation", 1, { n: i });
    const all = log.since(0);
    expect(all).toHaveLength(EVENT_LOG_MAX);
    expect(all[0]?.seq).toBe(2);
    expect(log.last).toBe(EVENT_LOG_MAX + 1);
  });

  it("since(seq) gives the events after seq", () => {
    const { log } = mk();
    for (let i = 0; i < 2000; i++) log.add("navigation", 1, { n: i });
    expect(log.since(1995).map((e) => e.seq)).toEqual([1996, 1997, 1998, 1999, 2000]);
    expect(log.since(2000)).toEqual([]);
    expect(log.since(5000)).toEqual([]);
  });

  it("redacts every string field, nested ones too, and fields cannot overwrite seq, t, kind or tab", () => {
    const { log } = mk();
    const e = log.add("navigation", 2, {
      url: `https://x.example/?k=${SECRET}`, list: [SECRET, 4, { deep: `a ${SECRET}` }], obj: { a: { b: SECRET } },
      seq: 99, kind: "x", tab: 7, t: 1,
    });
    expect(JSON.stringify(e)).not.toContain(SECRET);
    expect(e.url).toBe("https://x.example/?k=***");
    expect(e.list).toEqual(["***", 4, { deep: "a ***" }]);
    expect(e.obj).toEqual({ a: { b: "***" } });
    expect([e.seq, e.kind, e.tab]).toEqual([1, "navigation", 2]);
    expect(e.t).not.toBe(1);
  });

  it("masks a number whose text is a registered value, and keeps the others", () => {
    const clock = fakeClock();
    const log = new EventLog((t) => t.split("48151623").join("***"), clock);
    const e = log.add("navigation", 1, { n: 48151623, m: 7, deep: [48151623] });
    expect([e.n, e.m, e.deep]).toEqual(["***", 7, ["***"]]);
  });

  it("copies the fields: a later change by the caller does not change the log", () => {
    const { log } = mk();
    const f = { list: ["a"] };
    log.add("navigation", 1, f);
    f.list.push("b");
    expect(log.since(0)[0]?.list).toEqual(["a"]);
  });
});

const ev = (seq: number, kind: ControlEvent["kind"], tab: number | undefined, f: Record<string, unknown> = {}): ControlEvent =>
  ({ seq, t: 1, kind, ...(tab !== undefined ? { tab } : {}), ...f });

describe("condense", () => {
  it("gives the 6.6 example for the ISP sequence", () => {
    const events = [
      ev(1, "target.created", 7, { url: "https://pg.example/isp", opener: 6 }),
      ev(2, "popup.blocked", 7, { url: "https://pg.example/isp-app", userGesture: false }),
      ev(3, "dialog.opened", 7, { dialog: "alert", message: "Allow pop-ups and pay again" }),
      ev(4, "dialog.closed", 7, { dialog: "alert", answered: "automatically (accept) after 3.0 s" }),
    ];
    expect(condense(events)).toEqual([
      { new_window: "https://pg.example/isp", opened_by: "tab 6", tab: 7 },
      { popup_blocked: "https://pg.example/isp-app", in: "tab 7", user_gesture: false },
      { dialog: "alert", message: "Allow pop-ups and pay again", tab: 7, answered: "automatically (accept) after 3.0 s" },
    ]);
  });

  it("leaves a dialog without an answer unanswered, and shows a close that has no open", () => {
    expect(condense([ev(1, "dialog.opened", 2, { dialog: "confirm", message: "Sure?" })]))
      .toEqual([{ dialog: "confirm", message: "Sure?", tab: 2 }]);
    expect(condense([ev(1, "dialog.closed", 2, { dialog: "confirm", answered: "by you" })]))
      .toEqual([{ dialog_closed: "confirm", tab: 2, answered: "by you" }]);
    // A close joins the open of its own tab only.
    expect(condense([ev(1, "dialog.opened", 2, { dialog: "alert", message: "a" }), ev(2, "dialog.closed", 3, { dialog: "alert", answered: "x" })]))
      .toEqual([{ dialog: "alert", message: "a", tab: 2 }, { dialog_closed: "alert", tab: 3, answered: "x" }]);
  });

  it("two dialogs open on one tab are answered in the order they opened", () => {
    expect(condense([
      ev(1, "dialog.opened", 2, { dialog: "alert", message: "first" }),
      ev(2, "dialog.opened", 2, { dialog: "confirm", message: "second" }),
      ev(3, "dialog.closed", 2, { dialog: "alert", answered: "a1" }),
      ev(4, "dialog.closed", 2, { dialog: "confirm", answered: "a2" }),
    ])).toEqual([
      { dialog: "alert", message: "first", tab: 2, answered: "a1" },
      { dialog: "confirm", message: "second", tab: 2, answered: "a2" },
    ]);
  });

  it("omits opened_by without an opener", () => {
    expect(condense([ev(1, "target.created", 4, { url: "https://a.example/" })])).toEqual([{ new_window: "https://a.example/", tab: 4 }]);
  });

  it("shapes the warning passes, a certificate with its note", () => {
    expect(condense([ev(1, "http_warning_passed", 5, { host: "plain.example", front: true })]))
      .toEqual([{ http_warning_passed: "plain.example", tab: 5, front: true }]);
    expect(condense([ev(1, "certificate_warning_passed", 5, { host: "old.example", cert: "expired", front: true })]))
      .toEqual([{ certificate_warning_passed: "old.example", cert: "expired", tab: 5, front: true, note: "the connection was not verified; other tabs of this host may reuse this unverified connection" }]);
    // RB12: a pass whose HSTS probe could not check says so.
    expect(condense([ev(1, "certificate_warning_passed", 5, { host: "old.example", cert: "expired", front: true, hsts: "unchecked" })])[0])
      .toMatchObject({ certificate_warning_passed: "old.example", hsts: "unchecked" });
  });

  it("shapes the dedicated window's launch in front (J7)", () => {
    expect(condense([ev(1, "window.launched", undefined, { window: "dedicated", front: true })])).toEqual([{ window_launched: "dedicated", front: true }]);
    // Task 26: sent behind the user's windows instead.
    expect(condense([ev(1, "window.launched", undefined, { window: "dedicated", front: false, sent_behind: true })]))
      .toEqual([{ window_launched: "dedicated", front: false, sent_behind: true }]);
    // Moved, but not verified behind: whether it is in front is not known.
    expect(condense([ev(1, "window.launched", undefined, { window: "dedicated", front: "unknown" })]))
      .toEqual([{ window_launched: "dedicated", front: "unknown" }]);
  });

  it("shapes a finished download as {download: name, path, size, tab} (7.5), and a failed one by its address", () => {
    expect(condense([ev(1, "download.done", 3, { path: "/w/report.csv", name: "report.csv", size: 8, mime: "text/csv" })]))
      .toEqual([{ download: "report.csv", path: "/w/report.csv", size: 8, tab: 3 }]);
    // FC-05: a payment page's ISP step downloaded its installer on its own.
    expect(condense([ev(3, "download.done", 3, { path: "/w/VPWSSetup.exe", name: "VPWSSetup.exe", size: 9 })])[0])
      .toMatchObject({ download: "VPWSSetup.exe", program: true, note: expect.stringContaining("never runs it") });
    expect(condense([ev(2, "download.failed", 3, { url: "https://d.example/f.zip", name: "f.zip", error: "NETWORK_FAILED" })]))
      .toEqual([{ "download.failed": "https://d.example/f.zip", name: "f.zip", error: "NETWORK_FAILED", tab: 3 }]);
  });

  it("shapes browser_tabs show as {window_shown: tab, front: true} (a J7 moment the AI asked for)", () => {
    expect(condense([ev(1, "window.shown", 6, { front: true })])).toEqual([{ window_shown: 6, front: true }]);
  });

  it("gives the other kinds as {kind: url or detail, tab}", () => {
    expect(condense([
      ev(1, "navigation", 3, { url: "https://a.example/x" }),
      ev(2, "navigation", 3, { url: "https://nope.example/", error: "net::ERR_NAME_NOT_RESOLVED" }),
      ev(3, "interstitial", 3, { detail: "safe browsing" }),
      ev(4, "auth.cancelled", 3, { url: "https://c.example/" }),
      ev(5, "target.closed", 3),
      ev(6, "download.started", 3, { url: "https://d.example/f.zip" }),
      ev(7, "engine.restarted", undefined),
    ])).toEqual([
      { navigation: "https://a.example/x", tab: 3 },
      { navigation: "https://nope.example/", error: "net::ERR_NAME_NOT_RESOLVED", tab: 3 },
      { interstitial: "safe browsing", tab: 3 },
      { "auth.cancelled": "https://c.example/", tab: 3 },
      { "target.closed": true, tab: 3 },
      { "download.started": "https://d.example/f.zip", tab: 3 },
      { "engine.restarted": true },
    ]);
  });

  it("condenses the reports of earlier tasks", () => {
    expect(condense([
      ev(1, "cookies.cleared", undefined, { count: 2 }),
      ev(2, "window.minimized_untouched", undefined, { windowId: 9 }),
      ev(3, "tab.replaced", 5),
      ev(4, "tab.gone", 6),
      ev(5, "tab.taken", 7, { by: "agent / other" }),
      ev(6, "tab.blocked", 8, { dialog: "alert" }),
      ev(7, "target.unattachable", 9, { cause: "restricted" }),
    ])).toEqual([
      { "cookies.cleared": 2 },
      { "window.minimized_untouched": 9 },
      { "tab.replaced": true, tab: 5 },
      { "tab.gone": true, tab: 6 },
      { "tab.taken": "agent / other", tab: 7 },
      { "tab.blocked": "alert", tab: 8 },
      { "target.unattachable": "restricted", tab: 9 },
    ]);
  });
});

describe("condense: engine.events_thinned", () => {
  it("merges a call's reports into one entry per tab and engine, with the totals", () => {
    const out = condense([
      ev(1, "engine.events_thinned", 7, { engine: "agent-browser", held: { "Runtime.consoleAPICalled": 300 } }),
      ev(2, "navigation", 7, { url: "https://a.example/" }),
      ev(3, "engine.events_thinned", 7, { engine: "agent-browser", held: { "Runtime.consoleAPICalled": 200, "Log.entryAdded": 3 } }),
      ev(4, "engine.events_thinned", 8, { engine: "agent-browser", held: { "Runtime.consoleAPICalled": 1 } }),
    ]);
    expect(out.filter((x) => "engine_events_thinned" in x)).toEqual([
      { engine_events_thinned: "agent-browser", held: { "Runtime.consoleAPICalled": 500, "Log.entryAdded": 3 }, tab: 7 },
      { engine_events_thinned: "agent-browser", held: { "Runtime.consoleAPICalled": 1 }, tab: 8 },
    ]);
    expect(out).toHaveLength(3);
  });
});

describe("hintsFor", () => {
  const popup = [ev(1, "popup.blocked", 7, { url: "https://pg.example/isp-app", frameUrl: "https://pg.example/isp", userGesture: false })];
  it("tells that pop-ups are blocked by the config when browser.popups is chrome_default", () => {
    const cfg = { ...DEFAULT_CONFIG.browser, popups: "chrome_default" as const };
    expect(hintsFor(popup, cfg)).toEqual(["Pop-ups are blocked for pg.example: browser.popups is chrome_default."]);
    expect(hintsFor([...popup, ...popup], cfg)).toHaveLength(1);
  });
  it("says nothing for work_sites or all, or without a blocked pop-up", () => {
    expect(hintsFor(popup, { ...DEFAULT_CONFIG.browser, popups: "work_sites" })).toEqual([]);
    expect(hintsFor(popup, { ...DEFAULT_CONFIG.browser, popups: "all" })).toEqual([]);
    expect(hintsFor([ev(1, "navigation", 1, { url: "https://a.example/" })], { ...DEFAULT_CONFIG.browser, popups: "chrome_default" })).toEqual([]);
  });
  it("adds up what engines did not hear of a page's chatty events into one hint", () => {
    const thinned = [
      ev(1, "engine.events_thinned", 7, { engine: "agent-browser", held: { "Runtime.consoleAPICalled": 300 } }),
      ev(2, "engine.events_thinned", 7, { engine: "agent-browser", held: { "Runtime.consoleAPICalled": 200, "Log.entryAdded": 3 } }),
    ];
    const hints = hintsFor(thinned, DEFAULT_CONFIG.browser);
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("500 Runtime.consoleAPICalled, 3 Log.entryAdded");
  });
});
