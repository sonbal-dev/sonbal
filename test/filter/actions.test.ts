import { afterEach, describe, expect, it } from "vitest";
import type { Core } from "../../src/core/index.js";
import type { Press } from "../../src/filter/actions.js";
import { condense } from "../../src/web/control/events.js";
import { ControlSessions } from "../../src/web/control/sessions.js";
import { FakeBackend } from "../helpers/fake-backend.js";
import { fakeClock } from "../helpers/clock.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

// Design: docs/design/2026-12-22-context-filter.md (행동 필터). The model here says 0.9 for a button with 결제, 0.4 for
// one with 계속 and 0.02 for the rest; an allow rule fits what mentions 연습.
const RULES = (rule = `{ name: 결제, action: "돈이 나가는 버튼", do: ask }`): string => `filters:\n  rules:\n    - ${rule}\n`;
const press = (name: string, more: Partial<Press> = {}): Press => ({ url: "https://shop.example.test/cart?x=1", title: "장바구니", name, kind: "button", around: "합계 48,000원", ...more });

const open: Array<() => Promise<void>> = [];
afterEach(async () => { while (open.length > 0) await open.pop()!(); });

async function start(config = RULES(), o: { down?: boolean } = {}): Promise<{ core: Core; clock: ReturnType<typeof fakeClock>; states: string[] }> {
  const states: string[] = [];
  const clock = fakeClock();
  const core = await testCore({
    clock, builtinDir: REPO_CONNECTORS, config, secrets: { "openrouter.default.api_key": "sk-or-test-0123456789abcdef" },
    respond: (r) => {
      if (r.url.pathname === "/api/v1/models") return { status: 200, json: { data: [{ id: "perplexity/pplx-decider-v1.3:free", pricing: { prompt: "0" } }] } };
      if (o.down) return { status: 500, json: { error: { code: 500, message: "down" } } };
      const b = JSON.parse(r.body!) as { state: string; questions: Record<string, { instructions: string }> };
      states.push(b.state);
      const button = /버튼: (.*)$/m.exec(b.state)![1]!;
      const p = button.includes("결제") ? 0.9 : button.includes("계속") ? 0.4 : 0.02;
      return { status: 200, json: { answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { noul: new RegExp(`규칙 ${k[0]}: .*연습`).test(b.state) ? (b.state.includes("연습장") ? 0.95 : 0.01) : p }])), usage: { cost: 0 } } };
    },
  });
  open.push(() => core.close());
  return { core, clock, states };
}

describe("a press against the action rules", () => {
  it("a rule for some apps: the hub decides for which one, and an attached PC only when the hub is away", async () => {
    const { core } = await start(RULES(`{ name: 결제, action: "돈이 나가는 버튼", do: deny, apps: ["!Main"] }`));
    const from = (client: string, pc?: string) => core.filter.press(press("결제하기"), { id: "x", client, route: "attached", capabilities: {}, ...(pc ? { pc } : {}) });
    expect(await from("local|claude-code", "Main")).toEqual({ verdict: "pass" });
    expect(await from("hub:Muse (7Fxs)", "Main")).toMatchObject({ verdict: "deny" });
    const asked: string[] = [];
    core.filter.remote = async (_p, client) => { asked.push(client); return { verdict: "pass" }; };
    core.filter.pc = "Main";
    await core.filter.press(press("결제하기"), { ...TEST_SESSION, client: "local|claude-code" });
    expect(asked).toEqual(["local|claude-code"]);
    core.filter.remote = async () => { throw new Error("offline"); };
    expect(await core.filter.press(press("결제하기"), { ...TEST_SESSION, client: "local|claude-code" })).toEqual({ verdict: "pass" });
    expect(await core.filter.press(press("결제하기"), { ...TEST_SESSION, client: "hub:Muse (7Fxs)" })).toMatchObject({ verdict: "ask" });
  });
  it("a harmless button goes through, a fitting or unsure one is asked about, once per screen", async () => {
    const { core, states } = await start();
    expect(await core.filter.press(press("장바구니에 담기"), TEST_SESSION)).toEqual({ verdict: "pass" });
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "ask", rule: "결제", message: expect.stringContaining('"결제하기" was not pressed') });
    expect(await core.filter.press(press("동의하고 계속"), TEST_SESSION)).toMatchObject({ verdict: "ask" });
    expect(states).toHaveLength(3);
    expect(states[0]).toContain("[1] 화면: 장바구니 / 합계 48,000원 / https://shop.example.test/cart?x=1 / 버튼: 장바구니에 담기");
    await core.filter.press(press("장바구니에 담기"), TEST_SESSION);
    expect(states).toHaveLength(3);
  });
  it("the user's approval lets the same press through once", async () => {
    const { core } = await start();
    const v = await core.filter.press(press("결제하기"), TEST_SESSION) as { approval: string };
    expect(core.approvals.get(v.approval)).toMatchObject({ status: "pending", description: { summary: 'Press "결제하기" on shop.example.test (filter rule "결제")' } });
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ approval: v.approval });   // no second question
    await core.approvals.decide(v.approval, "approve", "admin");
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toEqual({ verdict: "pass" });
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "ask" });
  });
  it("a rejected or late approval lets nothing through", async () => {
    const { core, clock } = await start();
    const a = await core.filter.press(press("결제하기"), TEST_SESSION) as { approval: string };
    await core.approvals.decide(a.approval, "reject", "admin");
    const b = await core.filter.press(press("결제하기"), TEST_SESSION) as { verdict: string; approval: string };
    expect(b).toMatchObject({ verdict: "ask" });
    expect(b.approval).not.toBe(a.approval);
    await core.approvals.decide(b.approval, "approve", "admin");
    clock.advance(601_000);
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "ask" });
  });
  it("deny refuses without an approval, allow makes an exception, sites limit the rule", async () => {
    const a = await start(RULES(`{ name: 결제, action: "돈이 나가는 버튼", do: deny }`));
    expect(await a.core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "deny" });
    expect(a.core.approvals.pending()).toEqual([]);
    const b = await start(RULES() + `    - { name: 예외, action: "연습 페이지의 버튼", do: allow }\n`);
    expect(await b.core.filter.press(press("결제하기", { title: "연습장" }), TEST_SESSION)).toEqual({ verdict: "pass" });
    expect(await b.core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "ask" });
    const c = await start(RULES(`{ name: 결제, action: "돈이 나가는 버튼", sites: ["!example.test"] }`));
    expect(await c.core.filter.press(press("결제하기"), TEST_SESSION)).toEqual({ verdict: "pass" });
  });
  it("no answer from any model: the press is held back and asked about", async () => {
    const { core } = await start(RULES(), { down: true });
    expect(await core.filter.press(press("장바구니에 담기"), TEST_SESSION)).toMatchObject({ verdict: "ask", message: expect.stringContaining("could not be checked") });
  });
  it("on an attached PC the hub decides, and a hub that does not answer holds the press back", async () => {
    const { core, states } = await start();
    core.filter.remote = async (p, client) => ({ verdict: "deny", rule: "결제", message: `${client}: ${p.name}` });
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toEqual({ verdict: "deny", rule: "결제", message: "vitest: 결제하기" });
    core.filter.remote = async () => { throw new Error("offline"); };
    expect(await core.filter.press(press("결제하기"), TEST_SESSION)).toMatchObject({ verdict: "ask", message: expect.stringContaining("offline") });
    expect(states).toEqual([]);
  });
});

describe("the browser session's gate", () => {
  const down = { type: "mousePressed", x: 10, y: 20, button: "left", clickCount: 1 };
  async function session(config: string) {
    const s = await start(config);
    const backend = new FakeBackend();
    let under: unknown = press("결제하기");
    backend.answer("Runtime.evaluate", () => ({ result: { value: under } }));
    const sessions = new ControlSessions(s.core, () => backend);
    open.push(() => sessions.close());
    const cs = await sessions.open({ client: "local|claude-code", name: "default" });
    const tab = await cs.openTab("https://shop.example.test/cart");
    const sent = (m: string): number => backend.sent.filter((x) => x.method === m).length;
    return { ...s, cs, tab: tab.tabId, sent, under: (v: unknown) => { under = v; } };
  }
  it("a held press never reaches the page, the event says why, and a harmless one goes on", async () => {
    const { cs, tab, sent, under } = await session(RULES());
    await expect(cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 })).rejects.toThrow(/was not pressed.*approval_result/);
    expect(sent("Input.dispatchMouseEvent")).toBe(0);
    expect(cs.events.since(0).map((e) => e.kind)).toContain("press.held");
    under(press("찜하기"));
    await cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 });
    expect(sent("Input.dispatchMouseEvent")).toBe(1);
  });
  it("a locked rule is not named in what the caller or the approval says", async () => {
    const { cs, tab, core } = await session(RULES().replace("filters:\n", "filters:\n  locked: true\n"));
    const e = await cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 }).then(() => "", (x: Error) => x.message);
    expect(e).toMatch(/one of the user's rules.*approval_result/);
    const names = core.config.get().filters.rules.map((r) => r.name);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(e + JSON.stringify(core.approvals.pending())).not.toContain(`rule "${n}"`);
  });
  it("a client that tries the same press again and again is told once per answer", async () => {
    const { cs, tab } = await session(RULES());
    for (let i = 0; i < 3; i++) await cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 }).catch(() => undefined);
    expect(condense(cs.events.since(0)).filter((e) => "press_held" in e)).toHaveLength(1);
  });
  it("Enter and Space are presses; other keys, moves and spots without a button are not looked up at a model", async () => {
    const { cs, tab, states, under } = await session(RULES());
    await expect(cs.command(tab, "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, { timeoutMs: 5_000 })).rejects.toThrow(/was not pressed/);
    const n = states.length;
    await cs.command(tab, "Input.dispatchKeyEvent", { type: "keyDown", key: "a" }, { timeoutMs: 5_000 });
    await cs.command(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, { timeoutMs: 5_000 });
    under(undefined);
    await cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 });
    expect(states).toHaveLength(n);
  });
  it("without an action rule nothing is looked at in the page", async () => {
    const { cs, tab, sent } = await session(`filters:\n  rules:\n    - { name: 정치, text: "선거 이야기" }\n`);
    await cs.command(tab, "Input.dispatchMouseEvent", down, { timeoutMs: 5_000 });
    expect(sent("Runtime.evaluate")).toBe(0);
  });
});
