import { describe, expect, it } from "vitest";
import { HELP_TOPICS, HELP_WHEN } from "../../src/mcp/help.js";
import { closest } from "../../src/mcp/tools/help.js";
import { procedureTopics } from "../../src/mcp/procedures.js";

const all = { ...HELP_TOPICS, ...procedureTopics() };

describe("help by what is asked", () => {
  it("every topic of the list says when to open it", () => {
    for (const t of Object.keys(all).filter((x) => !x.startsWith("procedure-"))) expect(HELP_WHEN[t], t).toBeTruthy();
    for (const t of Object.keys(HELP_WHEN)) expect(Object.keys(all), t).toContain(t);
  });
  it.each([
    ["use it on my phone", "hub"], ["폰에서 쓰기", "hub"], ["keys", "secrets"], ["키 저장 안전", "secrets"], ["adding a new API", "connector-format"], ["새 API 추가", "connector-format"],
    ["ads", "filter"], ["광고", "filter"], ["real money orders", "approvals"], ["live prices", "realtime"], ["installing", "install"], ["설치 방법", "install"],
  ])("%s -> %s", (asked, topic) => { expect(closest(asked, all)).toBe(topic); });
  it("nothing close, no guess", () => { expect(closest("zebra", all)).toBeUndefined(); });
});
