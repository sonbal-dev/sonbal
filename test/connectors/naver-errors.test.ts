import { describe, expect, it } from "vitest";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

describe("built-in connector naver: errors", () => {
  it("a 024 scope error says the app has no such API and where to search instead", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, secrets: { "naver.default.client_id": "fakeNaverId", "naver.default.client_secret": "fakeNaverSecret" },
      respond: () => ({ status: 401, json: { errorMessage: "Scope Status Invalid : Authentication failed. (인증에 실패했습니다.)", errorCode: "024" } }),
    });
    const env = await core.pipeline.call({ connector: "naver", method: "GET", path: "/v1/search/blog.json", params: { query: "x" } }, GET);
    expect(env.ok).toBe(false);
    expect(String(env.error)).toMatch(/not allowed this API.*kakao_search/);
    await core.close();
  });
});
