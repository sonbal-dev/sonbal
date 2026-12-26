// What the settings pages say, in the language of the page.
import { describe, expect, it } from "vitest";
import { approvalsPage, indexPage } from "../../src/admin/pages.js";

describe("the settings pages' words", () => {
  it("a key use that waits is told in the page's language, its names as text", () => {
    const grants = [{ key: "a", id: "my-key", connector: "web", origin: "https://example.com/<b>" }, { key: "b", id: "$&", connector: "tool", origin: "raw" }];
    const ko = indexPage("ko", [], [], "n", 0, undefined, false, [], [], grants), en = indexPage("en", [], [], "n", 0, undefined, false, [], [], grants);
    expect(ko).toContain("my-key 키: web 커넥터가 사용, 보내는 주소 https://example.com/&lt;b&gt;");
    expect(ko).toContain("$&amp; 키: tool 커넥터의 코드가 키 값을 직접 읽음");
    expect(ko).not.toContain("used by");
    expect(en).toContain("Key my-key: used by the connector web, sent to https://example.com/&lt;b&gt;");
  });
  it("on a phone each time in the approval history says what it is; an empty cell says nothing", () => {
    const row = { id: "h1", summary: "x", kind: "order", connector: "binance", tool: "send", session: { client: "c", route: "remote" }, created: "2026-12-25T00:00:00Z", expires: "2026-12-25T00:05:00Z" };
    const page = approvalsPage("ko", { pending: [], history: [{ ...row, status: "rejected", decided: { by: "admin_page", decision: "reject", at: "2026-12-25T00:01:00Z" } }, { ...row, id: "h2", status: "expired" }] } as never, "n", {} as never);
    expect(page.match(/data-l="결정"/g)).toHaveLength(1);
    expect(page.match(/<td class="mut" data-l="요청 시각">/g)).toHaveLength(2);
  });
});
