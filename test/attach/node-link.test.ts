import { describe, expect, it } from "vitest";
import { BROWSER_CONTROL, BROWSER_CONTROL_TOOLS, CONTROL_WAIT_MS, controlDeadlineMs, jobFailureExtra, JOB_RESULT_MAX_BYTES, parseWireEnvelope, PC_JOB_GRACE_MS, SITE_REQUEST } from "../../src/node-link.js";

describe("jobFailureExtra: secret_ref (B5 M5)", () => {
  it("passes a site's name or a connector kind and drops anything else", () => {
    expect(jobFailureExtra({ secret_ref: { kind: "site", site: "demo" } })).toEqual({ secret_ref: { kind: "site", site: "demo" } });
    expect(jobFailureExtra({ secret_ref: { kind: "connector", site: "x" } })).toEqual({ secret_ref: { kind: "connector" } });
    expect(jobFailureExtra({ secret_ref: { kind: "site", site: "a b" } })).toEqual({});
    expect(jobFailureExtra({ secret_ref: { kind: "other" } })).toEqual({});
    expect(parseWireEnvelope({ ok: false, cause: "secret_not_found", error: "e", secret_ref: { kind: "site", site: "demo" } })).toMatchObject({ secret_ref: { kind: "site", site: "demo" } });
  });
});

describe("jobFailureExtra: the net class", () => {
  it("a valid kind, code and cert pass through", () => {
    expect(jobFailureExtra({ net: { kind: "cert", code: "CERT_HAS_EXPIRED", cert: "expired" } })).toEqual({ net: { kind: "cert", code: "CERT_HAS_EXPIRED", cert: "expired" } });
    expect(jobFailureExtra({ net: { kind: "dns", code: "ENOTFOUND" } })).toEqual({ net: { kind: "dns", code: "ENOTFOUND" } });
  });
  it("an invalid cert is dropped and the rest stays", () => {
    expect(jobFailureExtra({ net: { kind: "cert", code: "X", cert: "bogus" } })).toEqual({ net: { kind: "cert", code: "X" } });
  });
  it("an invalid kind, a missing code or a non-object drops net", () => {
    expect(jobFailureExtra({ net: { kind: "bogus", code: "X" } })).toEqual({});
    expect(jobFailureExtra({ net: { kind: "dns" } })).toEqual({});
    expect(jobFailureExtra({ net: { kind: "dns", code: "x".repeat(61) } })).toEqual({});
    expect(jobFailureExtra({ net: "dns" })).toEqual({});
    expect(jobFailureExtra({ net: [] })).toEqual({});
  });
});

describe("jobFailureExtra: final", () => {
  it("keeps final: true only", () => {
    expect(jobFailureExtra({ final: true })).toEqual({ final: true });
    expect(jobFailureExtra({ final: "yes" })).toEqual({});
  });
});

describe("parseWireEnvelope", () => {
  it("keeps what a list of commands had done before its failure, and what code threw", () => {
    const failed = { ok: false, cause: "upstream_error", error: "command 2 of 3 failed", ran: 1, stopped_at: 1, results: [{ i: 0, cmd: "get url", ok: true, output: { url: "u" } }], error_name: "TypeError", code_at: "line 1: x()", stack: "at x", stderr_tail: ["l"] };
    expect(parseWireEnvelope(failed)).toEqual(failed);
    expect(() => parseWireEnvelope({ ...failed, results: "no" })).toThrow();
  });
  const good = { ok: true, data: { a: 1 }, hints: ["h"], note: "n", browser: "Chrome 157 on e2e-pc (your browser)", browser_events: [{ x: 1 }], open_dialogs: [], steps_started: ["s"], images: [{ mime: "image/png", base64: "aGk=" }], audit_id: "a1", next_steps: ["do"] };
  it("keeps listed keys and drops others", () => {
    const out = parseWireEnvelope({ ...good, extra: "no", _images: [] });
    expect(out).toEqual(good);
    expect(out).not.toHaveProperty("extra");
    expect(parseWireEnvelope({ ok: false, cause: "unreachable", error: "gone" })).toEqual({ ok: false, cause: "unreachable", error: "gone" });
  });
  it("rejects an unknown cause, non-array hints, a non-base64 image and a data URL", () => {
    const bad = (x: unknown) => expect(() => parseWireEnvelope(x)).toThrow(/the PC could not do it: malformed answer/);
    bad({ ok: false, cause: "made_up", error: "x" });
    bad({ ok: true, hints: "one" });
    bad({ ok: true, hints: [1] });
    bad({ ok: true, images: [{ mime: "image/png", base64: "not base64!!" }] });
    bad({ ok: true, images: [{ mime: "image/png", base64: "data:image/png;base64,aGk=" }] });
    bad({ ok: true, images: [{ mime: "text/html", base64: "aGk=" }] });
    bad({ ok: "yes" });
    bad(null);
    bad([]);
  });
  it("rejects an answer past the job result cap", () => {
    const big = "A".repeat(JOB_RESULT_MAX_BYTES + 4);
    expect(() => parseWireEnvelope({ ok: true, images: [{ mime: "image/png", base64: big }] })).toThrow(/malformed answer/);
  });
});

describe("browser.control on the link", () => {
  it("the deadline is the limit plus the grace", () => {
    expect(controlDeadlineMs(30_000)).toBe(45_000);
    expect(CONTROL_WAIT_MS).toBeLessThan(PC_JOB_GRACE_MS);
    expect(BROWSER_CONTROL).toBe("browser.control");
    expect(SITE_REQUEST).toBe("site.request");
    expect(BROWSER_CONTROL_TOOLS).toHaveLength(8);
  });
});

describe("parseWireEnvelope: the parts a hub needs to carry on", () => {
  it("keeps a needs_decision answer's dialog and ask_timeout_s", () => {
    const asked = { ok: false, cause: "needs_decision", error: "a confirm dialog waits", dialog: { dialog_id: "d1", tab: 3, type: "confirm", message: "Sure?" }, ask_timeout_s: 120, next_steps: ["browser_dialog answer"], browser_events: [] };
    expect(parseWireEnvelope(asked)).toEqual(asked);
    expect(() => parseWireEnvelope({ ...asked, dialog: "text" })).toThrow(/malformed answer/);
    expect(() => parseWireEnvelope({ ...asked, ask_timeout_s: "120" })).toThrow(/malformed answer/);
  });
  it("keeps a document answer's paging and fields, and a failure's typed extras; drops what is not listed", () => {
    const doc = { ok: true, data: "# page", paging: "chars", tab: 2, final_url: "https://example.com/", format: "markdown", via: "tab", notes: [], steps: [] };
    expect(parseWireEnvelope(doc)).toEqual(doc);
    const failed = parseWireEnvelope({ ok: false, cause: "engine_failed", error: "x", retry: true, visibility_state: "hidden", steps_more: 4, retry_in_s: 3, whatever: 1 });
    expect(failed).toEqual({ ok: false, cause: "engine_failed", error: "x", retry: true, visibility_state: "hidden", steps_more: 4, retry_in_s: 3 });
    expect(() => parseWireEnvelope({ ok: true, paging: "words" })).toThrow(/malformed answer/);
  });
});
