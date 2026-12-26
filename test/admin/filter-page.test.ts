// The admin page's Filter tab: the user writes what to leave out, saves it, and the next read follows it. The page's own
// script runs in the installed Chrome on a temporary profile.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); }, 60_000);

async function local(config = "") {
  const core = await testCore({ clock: fakeClock(), config });
  let port = 0;
  const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true });
  const { server, port: p } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
  port = p;
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await core.close(); });
  const host = `127.0.0.1:${port}`;
  const cookieOf = async (url: string): Promise<string> => String((await fetch(url, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
  const cookie = await cookieOf(admin.links.adminUrl());
  const raw = (method: string, path: string, body?: unknown, c = cookie): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    const q = request({ host: "127.0.0.1", port, method, path, headers: { host, origin: `http://${host}`, cookie: c, "content-type": "application/json", "accept-language": "ko" } }, (r) => {
      let out = "";
      r.setEncoding("utf8"); r.on("data", (d) => { out += d; }); r.on("end", () => resolve({ status: r.statusCode!, body: out }));
    });
    q.on("error", reject);
    q.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { core, raw, admin, keys: () => cookieOf(admin.links.secretUrl("x")) };
}

describe("the Filter page", () => {
  it("saves the rules into config.yaml, keeps the rest of the file, and they hold at once", async () => {
    const l = await local("# mine\ntimezone: Asia/Seoul\n");
    const r = await l.raw("POST", "/api/filter", { rules: [{ name: "정치", text: "선거 이야기", do: "remove", sites: ["!mail.example.com"] }], on_error: "hide", monthly_usd: 2 });
    expect([r.status, JSON.parse(r.body).ok]).toEqual([200, true]);
    expect(l.core.config.get().filters).toMatchObject({ on_error: "hide", monthly_usd: 2, rules: [{ name: "정치", text: "선거 이야기", do: "remove", sites: ["!mail.example.com"] }] });
    expect(readFileSync(l.core.paths.config, "utf8")).toMatch(/^# mine\ntimezone: Asia\/Seoul/);
  });
  it("a rule's name may hold commas, brackets and line breaks", async () => {
    const l = await local();
    const r = await l.raw("POST", "/api/filter", { rules: [{ name: "정당, 선거 [국회]\n이야기", text: "선거 이야기" }] });
    expect([r.status, r.body]).toEqual([200, expect.stringContaining('"ok":true')]);
    expect(l.core.config.get().filters.rules[0]!.name).toBe("정당, 선거 [국회] 이야기");
  });
  it("a bad rule is refused with the reason and changes nothing; an empty list turns the filter off", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기" }\n`);
    const bad = await l.raw("POST", "/api/filter", { rules: [{ name: "", text: "x" }] });
    expect(bad.status).toBe(400);
    expect(l.core.config.get().filters.rules).toHaveLength(1);
    expect((await l.raw("POST", "/api/filter", { rules: [] })).status).toBe(200);
    expect(l.core.config.get().filters.rules).toEqual([]);
  });
  it("the owner's page works also when the chat may not change the rules; a link given to an assistant and an attached PC cannot", async () => {
    const l = await local("filters:\n  edit: owner\n");
    expect((await l.raw("POST", "/api/filter", { rules: [{ name: "a", text: "b" }] })).status).toBe(200);
    expect((await l.raw("POST", "/api/filter", { rules: [] }, await l.keys())).status).toBe(403);
    l.core.filter.remote = async () => ({ verdict: "pass" });
    expect((await l.raw("POST", "/api/filter", { rules: [] })).status).toBe(409);
    expect((await l.raw("GET", "/filter")).body).toContain("홈서버의 관리 화면에서 바꾸세요");
  });
  it("the switches act at once and keep the rules; a rule that is gone and an unknown body change nothing", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기" }\n    - { name: 광고, text: "홍보" }\n`);
    const names = (): string[] => l.core.filter.textRules("https://a.test/").map((r) => r.name);
    expect((await l.raw("POST", "/api/filter", { switch: { name: "정치", enabled: false } })).status).toBe(200);
    expect([names(), l.core.config.get().filters.rules.length]).toEqual([["광고"], 2]);
    expect((await l.raw("POST", "/api/filter", { enabled: false })).status).toBe(200);
    expect(names()).toEqual([]);
    await l.raw("POST", "/api/filter", { enabled: true }); await l.raw("POST", "/api/filter", { switch: { name: "정치", enabled: true } });
    expect(names()).toEqual(["정치", "광고"]);
    expect(l.core.config.get().filters.rules[0]).toEqual({ name: "정치", text: "선거 이야기", do: "remove" });
    expect((await l.raw("POST", "/api/filter", { switch: { name: "없음", enabled: false } })).status).toBe(404);
    expect((await l.raw("POST", "/api/filter", {})).status).toBe(400);
    expect(l.core.config.get().filters.phone).toBe(true);
    expect((await l.raw("POST", "/api/filter", { phone: false })).status).toBe(200);
    expect(l.core.config.get().filters).toMatchObject({ phone: false, enabled: true });
    expect((await l.raw("POST", "/api/filter", { cover: { links: true } })).status).toBe(200);
    expect(l.core.config.get().filters.cover).toEqual({ page: true, screenshots: true, search: true, scripts: "filter", links: true });
    expect((await l.raw("POST", "/api/filter", { cover: { scripts: "all" } })).status).toBe(400);
  });
  it("tells today's free calls, or nothing when OpenRouter did not say", async () => {
    const l = await local();
    const call = vi.spyOn(l.core.pipeline, "call").mockResolvedValue({ ok: true, data: { data: { free_model_daily_requests: { used: 990, limit: 1000, remaining: 10 } } } } as never);
    const free = JSON.parse((await l.raw("GET", "/api/filter/free")).body) as { resets_at: string };
    expect(call.mock.calls[0]![0]).toMatchObject({ connector: "openrouter", method: "GET", path: "/api/v1/key" });
    expect(free).toMatchObject({ used: 990, limit: 1000, remaining: 10 });
    expect([free.resets_at.slice(10), Date.parse(free.resets_at) > l.core.clock.now(), Date.parse(free.resets_at) - l.core.clock.now() <= 86_400_000]).toEqual(["T00:00:00.000Z", true, true]);
    call.mockResolvedValue({ ok: false, error: "no key" } as never);
    expect(JSON.parse((await l.raw("GET", "/api/filter/free")).body)).toEqual({});
  });
  it("without a key: a hint while there are no rules, a warning once a rule waits for it", async () => {
    const l = await local();
    expect((await l.raw("GET", "/filter")).body).toMatch(/<p class="mut">AI 모델이 글을 읽고[^<]*<a href="\/secrets\/openrouter">키 넣기/);
    await l.raw("POST", "/api/filter", { rules: [{ name: "정치", text: "선거 이야기", do: "remove" }] });
    expect((await l.raw("GET", "/filter")).body).toMatch(/<p class="warn">규칙이 아직 동작하지 않습니다[^<]*<a href="\/secrets\/openrouter">키 넣기/);
  });
  it("shows this month's use per model", async () => {
    const l = await local();
    l.core.filter.judge.stats.call("a/model", { ok: true, ms: 1500, questions: 40, usd: 0.0123 });
    l.core.filter.judge.stats.call("a/model", { ok: false, ms: 10_000 });
    l.core.filter.judge.stats.page(2000, 3);
    const { body } = await l.raw("GET", "/filter");
    expect(body).toContain("<td>a/model</td><td>2</td><td>1</td><td>1.5초</td><td>$0.0123</td>");
    for (const [label, value] of [["판단한 페이지", "1"], ["지운 조각", "3"], ["페이지당 추가 시간", "2.0초"]]) expect(body).toContain(`${label}</span><b>${value}</b>`);
  });
  it("locked: neither the page nor the settings show the rules, they cannot be changed, and the filter works on", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기", apps: ["!Old App"] }\n    - { name: 광고, text: "홍보", enabled: false }\n`);
    l.core.filter.remember("https://news.example.test/a", [{ rule: "정치", text: "총선이 다가온다", p: 0.93 }]);
    expect((await l.raw("POST", "/api/filter", { locked: true })).status).toBe(200);
    const { body } = await l.raw("GET", "/filter");
    expect(body).toContain("규칙 2개 중 1개가 켜져");
    expect(body.replace(/"examples":.*?"models":/s, "")).not.toMatch(/선거 이야기|Old App|news\.example\.test|총선이 다가온다|"rules":\[\{/);
    for (const b of [{ rules: [] }, { switch: { name: "정치", enabled: false } }]) expect((await l.raw("POST", "/api/filter", b)).status).toBe(409);
    expect((await l.raw("POST", "/api/filter", { locked: false })).status).toBe(400);
    expect((await l.raw("POST", "/api/filter/unlock", {}, await l.keys())).status).toBe(403);
    expect((await l.raw("POST", "/api/filter", { on_error: "hide" })).status).toBe(200);
    expect(l.core.filter.textRules("https://a.test/").map((r) => r.name)).toEqual(["정치"]);
    expect((await l.raw("POST", "/api/filter/unlock", {})).status).toBe(200);
    expect(l.core.config.get().filters).toMatchObject({ locked: false, on_error: "hide", rules: [{ name: "정치" }, { name: "광고" }] });
    expect((await l.raw("GET", "/filter")).body).toContain("총선이 다가온다");
  });
  it("shows what was taken out, as text only", async () => {
    const l = await local();
    l.core.filter.remember("https://news.example.test/a", [{ rule: "정치", text: "<img src=x onerror=alert(1)> 총선", p: 0.93 }]);
    const { body } = await l.raw("GET", "/filter");
    expect(body).toContain("&lt;img src=x onerror=alert(1)&gt; 총선");
    expect(body).toContain("93%");
    expect(body).toContain('href="/filter" aria-current="page"');
  });
});

const chrome = findBrowser();
describe.skipIf(!chrome)("the Filter page in a browser (installed Chrome, temporary profile)", () => {
  it("a person adds an example, writes a rule of their own, saves, and finds them again", async () => {
    const l = await local();
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(tmpDir("filter-page-"), { executablePath: chrome!.path, headless: true, locale: "ko-KR", viewport: { width: 1000, height: 1300 } });
    closers.push(() => context.close());
    const page = context.pages()[0] ?? await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(l.admin.links.adminUrl());
    await page.goto(new URL("/filter", page.url()).href);
    await page.getByLabel("예시로 추가").selectOption({ label: "정치" });
    await page.getByRole("button", { name: "규칙 추가" }).click();
    const own = page.locator("#rules .rule").nth(1);
    await own.locator("[name=kind]").selectOption("action");
    expect(await own.locator("[name=do]").inputValue()).toBe("ask");
    await own.locator("[name=name]").fill("결제");
    await own.locator("[name=meaning]").fill("돈이 나가는 버튼");
    await own.locator("[name=sites]").fill("shop.example.com, !test.example.com");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다").waitFor();
    expect(l.core.config.get().filters.rules).toEqual([
      expect.objectContaining({ name: "정치", do: "remove", text: expect.stringContaining("정당, 선거") }),
      { name: "결제", action: "돈이 나가는 버튼", do: "ask", sites: ["shop.example.com", "!test.example.com"] },
    ]);
    await page.reload();
    expect(await page.locator("#rules .rule").count()).toBe(2);
    // A saved rule is one line; the rest unfolds.
    const first = page.locator("#rules .rule").first();
    expect(await first.locator(".sum").textContent()).toBe("지우기, 모든 사이트, 모든 앱빼고 싶은 글");
    expect(await first.locator("[name=meaning]").isVisible()).toBe(false);
    await first.getByRole("button", { name: "편집" }).click();
    await first.getByRole("button", { name: "삭제" }).click();
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다").waitFor();
    expect(l.core.config.get().filters.rules.map((r) => r.name)).toEqual(["결제"]);
    expect(errors).toEqual([]);
  }, 60_000);
  it("switches a rule and the whole filter off and on without Save, and saves another model", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기" }\n`);
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(tmpDir("filter-page-"), { executablePath: chrome!.path, headless: true, locale: "ko-KR", viewport: { width: 1000, height: 1500 } });
    closers.push(() => context.close());
    const page = context.pages()[0] ?? await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/filter/models", (r) => r.fulfill({ json: { models: [{ id: "x/free", name: "X Free", usd_per_million: 0, usd_per_call: 0, free: true }, { id: "x/paid", name: "X Paid", usd_per_million: 0.04, usd_per_call: 0, free: false }, { id: "x/call", name: "X Call", usd_per_million: 0, usd_per_call: 0.001, free: false }] } }));
    await page.goto(l.admin.links.adminUrl());
    await page.goto(new URL("/filter", page.url()).href);
    // Everything but the rules is folded away: a person opens it first.
    await page.locator("#cf details").evaluateAll((l) => { for (const d of l) (d as HTMLDetailsElement).open = true; });
    const f = () => l.core.config.get().filters;
    const st = page.locator("#cf .st");
    await page.locator("#rules [name=on]").uncheck();
    await st.getByText("적용했습니다").waitFor();
    expect(f().rules[0]!.enabled).toBe(false);
    await page.getByLabel("필터 사용").uncheck();
    await page.getByText("필터가 꺼져 있어").waitFor();
    await expect.poll(() => f().enabled).toBe(false);
    await page.getByLabel("필터 사용").check();
    await expect.poll(() => f().enabled).toBe(true);
    await page.getByLabel("휴대폰에도 적용").uncheck();
    await expect.poll(() => f().phone).toBe(false);
    await page.getByLabel("페이지에서 먼저 지우기").uncheck();
    await expect.poll(() => f().cover.page).toBe(false);
    await page.getByLabel("링크 주소도 가리기").check();
    await expect.poll(() => f().cover.links).toBe(true);
    await page.getByLabel("실행하지 않기").check();
    await expect.poll(() => f().cover.scripts).toBe("block");
    const models = page.locator("[name=model]");
    expect(await models.evaluateAll((l) => l.map((s) => (s as HTMLSelectElement).value))).toEqual(["perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-flash-v1.3:free", "respan/span-01-lite", "celeris/celeris-1.1-decision"]);
    await models.nth(0).locator("option", { hasText: "X Free · 무료" }).waitFor({ state: "attached" });
    // No price per token, but one per call: not free.
    expect(await models.nth(0).locator("option", { hasText: "X Call" }).textContent()).toBe("X Call · $0.001 / 호출");
    await models.nth(0).selectOption("x/free");
    await st.getByText("아직 저장하지 않았습니다").waitFor();
    await models.nth(1).selectOption("");
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다").waitFor();
    expect(f().models).toEqual([{ id: "x/free", free_only: true }, { id: "respan/span-01-lite", free_only: true }, { id: "celeris/celeris-1.1-decision" }]);
    expect(f().rules).toEqual([{ name: "정치", text: "선거 이야기", do: "remove", enabled: false }]);
    expect(errors).toEqual([]);
  }, 60_000);
  it("locks and opens with a button, and the other settings can be saved while locked", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기" }\n`);
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(tmpDir("filter-page-"), { executablePath: chrome!.path, headless: true, locale: "ko-KR", viewport: { width: 1000, height: 1100 } });
    closers.push(() => context.close());
    const page = context.pages()[0] ?? await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(l.admin.links.adminUrl());
    await page.goto(new URL("/filter", page.url()).href);
    // Everything but the rules is folded away: a person opens it first.
    await page.locator("#cf details").evaluateAll((l) => { for (const d of l) (d as HTMLDetailsElement).open = true; });
    if (process.env.SHOT3) await page.screenshot({ path: `${process.env.SHOT3}-open.png` });
    await page.getByRole("button", { name: "잠그기" }).click();
    await page.getByText("규칙이 잠겨 있습니다").waitFor();
    expect(await page.locator("#rules .rule").count()).toBe(0);
    expect(await page.locator("#state").textContent()).toBe("규칙 1개 중 1개 켜짐");
    await page.locator("#cf details").evaluateAll((l) => { for (const d of l) (d as HTMLDetailsElement).open = true; });
    await page.locator("[name=hide]").selectOption("hide");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다").waitFor();
    expect(l.core.config.get().filters).toMatchObject({ locked: true, on_error: "hide", rules: [{ name: "정치" }] });
    if (process.env.SHOT3) {
      await page.reload(); await page.screenshot({ path: `${process.env.SHOT3}-locked.png` });
      await page.emulateMedia({ colorScheme: "dark" }); await page.setViewportSize({ width: 390, height: 900 }); await page.screenshot({ path: `${process.env.SHOT3}-phone.png` });
    }
    await page.getByRole("button", { name: "잠금 열기" }).click();
    await page.locator("#rules .rule").waitFor();
    expect(l.core.config.get().filters.locked).toBe(false);
    expect(errors).toEqual([]);
  }, 60_000);
  it("chooses the apps: for the whole filter at once, for a rule with Save", async () => {
    const l = await local(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기", apps: ["!Old App"] }\n`);
    for (const client of ["Main PC", "muse"]) l.core.filter.textRules("https://a.test/", { client, route: "local" });
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(tmpDir("filter-page-"), { executablePath: chrome!.path, headless: true, locale: "ko-KR", viewport: { width: 1000, height: 1500 } });
    closers.push(() => context.close());
    const page = context.pages()[0] ?? await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(l.admin.links.adminUrl());
    await page.goto(new URL("/filter", page.url()).href);
    // Everything but the rules is folded away: a person opens it first.
    await page.locator("#cf details").evaluateAll((l) => { for (const d of l) (d as HTMLDetailsElement).open = true; });
    const f = () => l.core.config.get().filters;
    const whole = page.locator("#apps"), rule = page.locator("#rules .rule");
    expect([await whole.locator(".which").textContent(), await rule.locator(".which").textContent()]).toEqual(["모든 앱", "Old App 빼고 모두"]);
    await whole.getByLabel("muse").uncheck();
    await expect.poll(() => f().apps).toEqual(["!muse"]);
    expect(await whole.locator(".which").textContent()).toBe("muse 빼고 모두");
    await whole.getByLabel("새로 연결하는 앱").uncheck();
    await expect.poll(() => f().apps).toEqual(["Main PC", "Old App"]);
    await whole.getByLabel("새로 연결하는 앱").check();
    await whole.getByLabel("muse").check();
    await expect.poll(() => f().apps).toEqual([]);
    await rule.getByRole("button", { name: "편집" }).click();
    for (const name of ["새로 연결하는 앱", "muse"]) await rule.getByLabel(name).uncheck();
    expect(await rule.locator(".which").textContent()).toBe("Main PC만");
    expect(f().rules[0]!.apps).toEqual(["!Old App"]);
    if (process.env.SHOT2) await page.screenshot({ path: process.env.SHOT2, fullPage: true });
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.getByText("저장했습니다").waitFor();
    expect(f().rules[0]!.apps).toEqual(["Main PC"]);
    await page.reload();
    expect(await page.locator("#rules .which").textContent()).toBe("Main PC만");
    expect(errors).toEqual([]);
  }, 60_000);
  it("takes what people type: a name with commas, only a name, only a meaning, a pasted address; and says in Korean what is missing", async () => {
    const l = await local();
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(tmpDir("filter-page-"), { executablePath: chrome!.path, headless: true, locale: "ko-KR" });
    closers.push(() => context.close());
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(l.admin.links.adminUrl());
    await page.goto(new URL("/filter", page.url()).href);
    // Everything but the rules is folded away: a person opens it first.
    await page.locator("#cf details").evaluateAll((l) => { for (const d of l) (d as HTMLDetailsElement).open = true; });
    const add = async (name: string, meaning: string, sites = ""): Promise<void> => {
      await page.getByRole("button", { name: "규칙 추가" }).click();
      const row = page.locator("#rules .rule").last();
      await row.locator("[name=name]").fill(name);
      await row.locator("[name=meaning]").fill(meaning);
      await row.locator("[name=sites]").fill(sites);
    };
    const save = () => page.getByRole("button", { name: "저장", exact: true }).click();
    await add("정당, 선거", "정치 이야기", "https://www.Example.com/news?a=1, !http://mail.example.com/");
    await add("연예인 [열애설]", "");
    await add("", "드라마의 결말이나 반전을 알려 주는 말이다. 방영 시간은 아니다.");
    await save();
    await page.getByText("저장했습니다").waitFor();
    expect(l.core.config.get().filters.rules).toEqual([
      expect.objectContaining({ name: "정당, 선거", text: "정치 이야기", sites: ["www.example.com", "!mail.example.com"] }),
      expect.objectContaining({ name: "연예인 [열애설]", text: "연예인 [열애설]" }),
      expect.objectContaining({ name: "드라마의 결말이나 반전을 알려 주는 말이다", text: "드라마의 결말이나 반전을 알려 주는 말이다. 방영 시간은 아니다." }),
    ]);
    await add("", "");
    await save();
    await page.getByText("4번째 규칙에 뺄 내용을 적어 주세요").waitFor();
    await page.locator("#rules .rule").last().locator("[name=name]").fill("광고");
    await page.locator("#rules .rule").last().locator("[name=sites]").fill("네이버");
    await save();
    await page.getByText("4번째 규칙의 사이트 \"네이버\"").waitFor();
    expect(l.core.config.get().filters.rules).toHaveLength(3);
  }, 60_000);
});
