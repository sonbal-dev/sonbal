import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a plain ES module plugin, no types
import { render } from "../../plugins/cloudflare-browser-run/index.mjs";
import { readManifest } from "../../src/plugins/manifest.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DIR = join(__dirname, "..", "..", "plugins", "cloudflare-browser-run");
type Reply = { status: number; body: unknown; headers?: Record<string, string> };

function fakeFetch(replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies.shift()!;
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  };
  return { f, calls };
}
const ctx = (keys: Record<string, string> = {}) => ({ keys: { account_id: ACCOUNT, api_token: "tok", ...keys }, stateDir: tmpDir("cf-state-") });
const req = { url: "https://example.com/a", timeout_ms: 30_000, max_bytes: 1_000_000, wait: { until: "networkidle", extra_ms: 500 } };

describe("the Cloudflare Browser Run plugin", () => {
  it("has a valid plugin.yaml", () => {
    const m = readManifest(DIR, readFileSync(join(DIR, "plugin.yaml"), "utf8"));
    expect(m).toMatchObject({ id: "cloudflare-browser-run", network: "remote" });
    expect(Object.keys(m.keys)).toEqual(["account_id", "api_token", "daily_minutes"]);
  });

  it("posts the address to /content with the token and returns the HTML, counting the browser time", async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: { success: true, result: "<html>ok</html>" }, headers: { "x-browser-ms-used": "4200" } }]);
    const c = ctx();
    const r = await render(req, c, f, () => Date.parse("2026-12-11T10:00:00Z"));
    expect(calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/browser-run/content`);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ url: req.url, gotoOptions: { waitUntil: "networkidle2", timeout: 30_000 }, waitForTimeout: 500 });
    expect(r).toMatchObject({ kind: "html", html: "<html>ok</html>", status: 200, notes: ["Cloudflare Browser Run: 4 of 600 browser seconds used today (UTC)"] });
  });

  it("a page that never finishes loading, or navigates away while waiting, is tried once more at DOM ready", async () => {
    for (const message of ["A timeout was reached. Check gotoOptions/waitForSelector/waitForTimeout/actionTimeout options.", "The execution context was destroyed, most likely because of a navigation or page reload."]) {
      const { f, calls } = fakeFetch([
        { status: 422, body: { success: false, errors: [{ message }] } },
        { status: 200, body: { success: true, result: "<html>late</html>" } },
      ]);
      const r = await render({ ...req, wait: undefined }, ctx(), f);
      expect(r.html).toBe("<html>late</html>");
      expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ gotoOptions: { waitUntil: "domcontentloaded", timeout: 25_000 }, waitForTimeout: 3000 });
      expect(r.notes.join(" ")).toContain("DOM ready");
    }
    // another 422 is not retried
    const { f, calls } = fakeFetch([{ status: 422, body: { success: false, errors: [{ message: "Network connection aborted." }] } }]);
    await expect(render(req, ctx(), f)).rejects.toMatchObject({ sonbalCause: "upstream_error" });
    expect(calls).toHaveLength(1);
  });

  it("falls back to the old endpoint name on 404", async () => {
    const { f, calls } = fakeFetch([{ status: 404, body: "nf" }, { status: 200, body: { success: true, result: "<p/>" } }]);
    await render(req, ctx(), f);
    expect(calls[1]!.url).toContain("/browser-rendering/content");
  });

  it("stops for the day at the budget and says when it resets", async () => {
    const c = ctx({ daily_minutes: "1" });
    const now = () => Date.parse("2026-12-11T23:00:00Z");
    const { f } = fakeFetch([{ status: 200, body: { success: true, result: "<p/>" }, headers: { "x-browser-ms-used": "61000" } }]);
    await render(req, c, f, now);
    await expect(render(req, c, f, now)).rejects.toMatchObject({ sonbalCause: "rate_limited", retryInS: 3600 });
  });

  it("reports a long 429 with its wait, and a refused token as not configured", async () => {
    const { f } = fakeFetch([{ status: 429, body: "slow down", headers: { "retry-after": "120" } }]);
    await expect(render(req, ctx(), f)).rejects.toMatchObject({ sonbalCause: "rate_limited", retryInS: 120 });
    const { f: f2 } = fakeFetch([{ status: 403, body: { success: false, errors: [{ message: "Authentication error" }] } }]);
    await expect(render(req, ctx(), f2)).rejects.toMatchObject({ sonbalCause: "not_configured" });
    await expect(render(req, ctx({ account_id: "nope" }), f2)).rejects.toThrow(/32 hexadecimal/);
  });
});
