import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const KEY = "kakao-rest-key-123456";
const SECRET = "kakao-client-secret-789";
const CALLBACK = "https://hub.example/connect/callback";

const reply = (r: Recorded) => {
  if (r.url.host === "kauth.kakao.com") {
    return { status: 200, json: { access_token: "kakao-access-abcdefghij", refresh_token: "kakao-refresh-abcdefghij", token_type: "bearer", expires_in: 21599, scope: "talk_message talk_calendar" } };
  }
  if (r.url.pathname === "/v2/api/calendar/create/event") return { status: 200, json: { event_id: "e1" } };
  if (r.url.pathname === "/v2/api/talk/memo/default/send") return { status: 200, json: { result_code: 0 } };
  return { status: 200, json: { documents: [], meta: { is_end: true } } };
};

async function kakao() {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: reply,
    secrets: { "kakao.default.rest_api_key": KEY, "kakao.default.client_secret": SECRET } });
  core.oauth.callback = () => CALLBACK;
  const url = new URL((await core.oauth.start("kakao", "default", CALLBACK))!);
  expect(url.origin + url.pathname).toBe("https://kauth.kakao.com/oauth/authorize");
  expect(url.searchParams.get("client_id")).toBe(KEY);
  expect(url.searchParams.get("scope")).toContain("talk_calendar");
  await core.oauth.finish(url.searchParams.get("state")!, "the-code");
  return core;
}

describe("kakao sign-in APIs", () => {
  it("the token request carries the REST key and client secret; search keeps KakaoAK on dapi", async () => {
    const core = await kakao();
    const tok = new URLSearchParams(core.requests.find((r) => r.url.host === "kauth.kakao.com")!.body);
    expect(tok.get("client_id")).toBe(KEY);
    expect(tok.get("client_secret")).toBe(SECRET);
    expect(core.oauth.status("kakao", "default").connected).toBe(true);
    await core.pipeline.call({ connector: "kakao", method: "GET", path: "/v2/search/web", params: { query: "x" } }, GET);
    const s = core.requests.at(-1)!;
    expect(s.url.host).toBe("dapi.kakao.com");
    expect(s.headers.authorization).toBe(`KakaoAK ${KEY}`);
  });

  it("calendar_add posts a form with a valid event JSON to kapi with the user's token, as a write", async () => {
    const core = await kakao();
    const ctx = core.pipeline.context("kakao", undefined, { tool: "kakao_calendar_add", session: TEST_SESSION, mode: "send" });
    const env = await core.registry.get("kakao")!.module.tools!.calendar_add!.handler({ title: 'Sonbal "시험"', start_at: "2026-12-16T05:00:00Z", end_at: "2026-12-16T05:30:00Z", description: "줄\n바꿈" }, ctx);
    expect(env).toMatchObject({ ok: true, effect: "write" });
    const post = core.requests.at(-1)!;
    expect(post.url.host).toBe("kapi.kakao.com");
    expect(post.headers.authorization).toBe("Bearer kakao-access-abcdefghij");
    const form = new URLSearchParams(post.body);
    expect(form.get("calendar_id")).toBe("primary");
    expect(JSON.parse(form.get("event")!)).toEqual({ title: 'Sonbal "시험"', time: { start_at: "2026-12-16T05:00:00Z", end_at: "2026-12-16T05:30:00Z", time_zone: "Asia/Seoul", all_day: false }, description: "줄\n바꿈" });
  });

  it("calendar_events takes days of Korea, the last one included, and times with a zone", async () => {
    const core = await kakao();
    const ctx = core.pipeline.context("kakao", undefined, { tool: "kakao_calendar_events", session: TEST_SESSION, mode: "get" });
    const asked = async (from: string, to: string) => { await core.registry.get("kakao")!.module.tools!.calendar_events!.handler({ from, to, calendar_id: "primary" }, ctx); const q = core.requests.at(-1)!.url.searchParams; return [q.get("from"), q.get("to")]; };
    expect(await asked("2027-01-01", "2027-01-02")).toEqual(["2026-12-31T15:00:00Z", "2027-01-02T15:00:00Z"]);
    expect(await asked("2027-01-01T09:00:00+09:00", "2027-01-01T03:00:00Z")).toEqual(["2027-01-01T00:00:00Z", "2027-01-01T03:00:00Z"]);
  });

  it("memo_send posts a text template to the user's own KakaoTalk", async () => {
    const core = await kakao();
    const ctx = core.pipeline.context("kakao", undefined, { tool: "kakao_memo_send", session: TEST_SESSION, mode: "send" });
    const env = await core.registry.get("kakao")!.module.tools!.memo_send!.handler({ text: "안녕" }, ctx);
    expect(env).toMatchObject({ ok: true, effect: "write" });
    const tpl = JSON.parse(new URLSearchParams(core.requests.at(-1)!.body).get("template_object")!);
    expect(tpl).toMatchObject({ object_type: "text", text: "안녕", link: { web_url: "https://developers.kakao.com" } });
  });
});
