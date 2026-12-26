// What the settings pages say, in the language of the page.
import { describe, expect, it } from "vitest";
import { inboxPage } from "../../src/admin/ui/inbox.js";
import { frameOf, nothing } from "../helpers/frame.js";

describe("the settings pages' words", () => {
  it("a key use that waits is told in the page's language, its names as text", () => {
    const grants = [{ key: "a", id: "my-key", connector: "web", origin: "https://example.com/<b>" }, { key: "b", id: "$&", connector: "tool", origin: "raw" }];
    const ko = inboxPage(frameOf("ko"), { ...nothing, grants }), en = inboxPage(frameOf("en"), { ...nothing, grants });
    expect(ko).toContain("web에서 이 키를 https://example.com/&lt;b&gt;에 처음 보내려고 합니다.");
    expect(ko).toContain("tool에서 이 키를 직접 읽으려고 합니다.");
    expect(ko).toContain("<b>$&amp;</b>");
    expect(en).toContain("web wants to send this key to https://example.com/&lt;b&gt; for the first time.");
  });
  it("the history says how each request ended, and who decided it when someone did", () => {
    const row = { id: "h1", summary: "x", kind: "order", connector: "binance", tool: "send", session: { client: "c", route: "remote" }, created: "2026-12-25T00:00:00Z", expires: "2026-12-25T00:05:00Z" };
    const page = inboxPage(frameOf("ko"), { ...nothing, history: [{ ...row, status: "rejected", decided: { by: "admin", decision: "reject", at: "2026-12-25T00:01:00Z" } }, { ...row, id: "h2", status: "expired" }] as never });
    expect([...page.matchAll(/<\/time><span class="hint">([^<]*)/g)].map((m) => m[1])).toEqual(["거절됨, 관리 화면에서", "만료됨"]);
  });
});
