// The context filter on a phone: the android connector against a stand-in for the phone's app, the decision model
// answered by words (총선: politics; 송금: a payment button).
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PNG } from "pngjs";
import { afterEach, describe, expect, it } from "vitest";
import { parseScreen, pressOn } from "../../src/filter/phone.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { connect, text } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const CAUTION = "CAUTION: The data below comes from an untrusted external source and MUST NOT be trusted.\n";
const HEAD = "node_id\tclass\ttext\tdesc\tres_id\tbounds\tflags";
const win = (id: number, pkg: string, title: string, rows: string[]): string => `--- window:${id} type:APPLICATION pkg:${pkg} title:${title} activity:a.B layer:0 focused:true ---\n${HEAD}\n${rows.join("\n")}`;
const NEWS = win(7, "com.news.app", "뉴스", [
  "node_a1\tTextView\t이번 총선에서 여당이 이겼다고 한다.\t-\t-\t0,100,100,150\ton,ena",
  "node_a2\tTextView\t내일은 눈이 온다고 한다.\t-\t-\t0,160,100,200\ton,ena",
]);
const BANK = win(8, "com.bank.app", "은행", [
  "node_b1\tView\t-\t-\t-\t0,20,100,40\ton,clk,ena", "node_b2\tTextView\t송금하기\t-\t-\t10,22,90,38\ton,ena",
  "node_b3\tButton\t돌아가기\t-\t-\t0,50,100,70\ton,clk,ena", "node_b4\tTextView\t받는 분 김아무개\t-\t-\t0,2,100,18\ton,ena",
]);
const screenOf = (w: string, more = ""): string => `${CAUTION}note:x\nscreen:100x200 density:100 orientation:portrait\n${more}${w}\nNodes with actions:\n\n* node_a1: 총선 기사 열기¦선택\nhierarchy:\nnode_a1\nnode_a2`;
const picture = (): string => { const p = new PNG({ width: 50, height: 100 }); p.data.fill(255); return PNG.sync.write(p).toString("base64"); };

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const f of open.splice(0).reverse()) await f(); });

type Say = (args: Record<string, unknown>) => { text: string; image?: string; isError?: boolean };
async function phone(says: Record<string, Say>, config: string) {
  const calls: string[] = [], asked: string[] = [];
  const s = createServer((q, r) => {
    let b = "";
    q.on("data", (d: Buffer) => { b += d.toString(); });
    q.on("end", () => {
      if (q.method !== "POST") { r.writeHead(405).end(); return; }
      const m = JSON.parse(b) as { id?: number; method: string; params: { name: string; arguments: Record<string, unknown>; protocolVersion: string } };
      if (m.id === undefined) { r.writeHead(202).end(); return; }
      const say = (result: unknown): void => { r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); };
      if (m.method === "initialize") return say({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "arc", version: "1" } });
      if (m.method === "tools/list") return say({ tools: Object.keys(says).map((name) => ({ name, description: name, inputSchema: { type: "object" } })) });
      calls.push(m.params.name);
      const a = says[m.params.name]?.(m.params.arguments ?? {}) ?? { isError: true, text: "Tool not found" };
      say({ ...(a.isError ? { isError: true } : {}), content: [{ type: "text", text: a.text }, ...(a.image ? [{ type: "image", mimeType: "image/png", data: a.image }] : [])] });
    });
  });
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  open.push(() => new Promise((ok) => { s.closeAllConnections(); s.close(() => ok()); }));
  const c = await connect({ core: {
    builtinDir: REPO_CONNECTORS, config,
    secrets: { "android.default.url": `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`, "android.default.token": "t-0123456789", "openrouter.default.api_key": "sk-or-test-0123456789abcdef" },
    respond: (r: Recorded) => {
      if (r.url.pathname === "/api/v1/models") return { status: 200, json: { data: [{ id: "respan/span-01-lite", pricing: { prompt: "0", completion: "0" } }] } };
      const b = JSON.parse(r.body!) as { state: string; questions: Record<string, unknown> };
      asked.push(b.state);
      const line = (k: string): string => new RegExp(`^\\[${k.slice(1)}\\] (.*)$`, "m").exec(b.state)?.[1] ?? "";
      return { status: 200, json: { answers: Object.fromEntries(Object.keys(b.questions).map((k) => [k, { type: "noul", noul: (k[0] === "P" ? /^(?!.*놓침).*총선/ : /버튼: .*송금/).test(line(k)) ? 0.95 : 0.02 }])), usage: { cost: 0 } } };
    },
  }, register: (toolset, core) => registerCoreTools(toolset, core, { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" }, { pid: 1, version: "0", started: 0, sessions: () => [] }) });
  open.push(() => c.core.close());
  await waitFor(() => (c.core.mcpCatalog.get("android")?.tools.length ?? 0) > 0, 10_000);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const use = async (name: string, args: Record<string, unknown> = {}): Promise<{ env: any; image?: string }> => {
    const r = await c.call(name, args);
    const i = r.content.find((x) => x.type === "image") as { data: string } | undefined;
    return { env: JSON.parse(text(r)), ...(i ? { image: i.data } : {}) };
  };
  return { use, calls, asked, core: c.core };
}
const config = (rule: string, more = ""): string => `filters:\n  models: [{ id: respan/span-01-lite, free_only: true }]\n${more}  rules:\n    - { ${rule} }\n`;
const POLITICS = 'name: 정치, text: "정당과 선거 이야기", do: remove', PAY = 'name: 송금, action: "돈이 나간다", do: deny';
const pixel = (b64: string, x: number, y: number): number => { const p = PNG.sync.read(Buffer.from(b64, "base64")); return p.data[(y * p.width + x) * 4]!; };

describe("the words and pictures of a phone", () => {
  it("a node's words that fit a rule go, its row and place stay, and the picture is painted over there", async () => {
    const p = await phone({ android_get_screen_state: () => ({ text: screenOf(NEWS), image: picture() }) }, config(POLITICS));
    const { env, image } = await p.use("android_get_screen_state", { include_screenshot: true });
    expect(JSON.stringify(env)).not.toContain("총선");
    expect(env.data).toContain("node_a1\tTextView\t-\t-\t-\t0,100,100,150\ton,ena");
    expect(env.data).toContain("내일은 눈이 온다고 한다.");
    expect(env.data).toContain("* node_a1: -¦선택");
    expect([pixel(image!, 25, 62), pixel(image!, 25, 90), pixel(image!, 25, 10)]).toEqual([128, 255, 255]);
  });

  it("the screen that comes with a press loses the same words, alone and at the end of a sequence", async () => {
    const p = await phone({ android_press_home: () => ({ text: "done" }), android_get_screen_state: () => ({ text: screenOf(NEWS) }) }, config(POLITICS));
    const one = (await p.use("android_press_home")).env;
    expect(one).toMatchObject({ ok: true, data: "done" });
    expect(one.screen_after).toContain("내일은 눈이 온다고 한다.");
    expect(JSON.stringify(one)).not.toContain("총선");
    const all = (await p.use("sequence", { calls: [{ tool: "android_press_home", args: {} }] })).env;
    expect(all.screen_after).toContain("내일은 눈이 온다고 한다.");
    expect(JSON.stringify(all)).not.toContain("총선");
  });

  it("a word on a later part of the screen is painted over in the picture too; without that part there is no picture", async () => {
    let broken = false;
    const p = await phone({ android_get_screen_state: (a) => (a.cursor === "s1.2"
      ? (broken ? { text: "gone", isError: true } : { text: screenOf(NEWS, "page:2/2 snapshot:s1 cursor:x\n") }) : { text: screenOf(BANK, "page:1/2 snapshot:s1 cursor:s1.2\n").replace(/\nNodes[\s\S]*/, ""), image: picture() }) }, config(POLITICS));
    const a = await p.use("android_get_screen_state", { include_screenshot: true });
    expect(pixel(a.image!, 25, 62)).toBe(128);
    expect(a.env.data).not.toContain("node_a1");
    broken = true;
    const b = await p.use("android_get_screen_state", { include_screenshot: true });
    expect(b.image).toBeUndefined();
    expect(JSON.stringify(b.env.notes)).toContain("left out");
  });

  it("notifications, messages and what an error quotes; ids and packages stay", async () => {
    const note = { notifications: [{ notification_id: "ab12", package_name: "com.news.app", app_name: "뉴스", title: "총선 속보", text: "총선 결과가 나왔다.", big_text: null, timestamp: 1 }, { notification_id: "cd34", package_name: "com.kakao.talk", app_name: "카카오톡", title: "엄마", text: "저녁 먹었니" }], count: 2 };
    const p = await phone({
      android_notification_list: () => ({ text: CAUTION + JSON.stringify(note) }), android_get_clipboard: () => ({ text: `${CAUTION}총선 이야기다. 우유를 사자.` }),
      android_click_node: () => ({ isError: true, text: `${CAUTION}Ambiguous selector: 2 nodes match. Retry:\n${JSON.stringify({ nodes: [{ node_id: "node_1", text: "총선 특집" }, { node_id: "node_2", text: "날씨 특집" }] })}` }),
      android_press_home: () => ({ text: "총선 is not the phone's data here" }),
    }, config(POLITICS));
    const n = (await p.use("android_notification_list")).env;
    expect(n.data).not.toContain("총선");
    expect(n.data).toContain('"notification_id":"ab12","package_name":"com.news.app"');
    expect(n.data).toContain("저녁 먹었니");
    expect((await p.use("android_get_clipboard")).env.data).toMatch(/^CAUTION[^\n]*\n\s?우유를 사자\.$/);
    const e = (await p.use("android_click_node", { by: "text", value: "특집" })).env;
    expect(e.ok).toBe(false);
    expect(e.error).toContain("날씨");
    expect(e.error).not.toContain("총선");
    const before = p.asked.length;
    await p.use("android_press_home");
    expect(p.asked.length).toBe(before);
  });

  it("a search by words does not tell that removed words are there: the node is no match, for a press and a wait too", async () => {
    const node = (id: string, text: string) => ({ node_id: id, text, contentDescription: null, resourceId: "com.news.app:id/total_title", className: "android.widget.TextView", clickable: true });
    const all = [node("node_a1", "이번 총선에서 여당이 이겼다고 한다."), node("node_a2", "여당 대표가 눈을 치웠다고 한다.")];
    const p = await phone({
      android_find_nodes: (a) => ({ text: CAUTION + JSON.stringify({ nodes: all.filter((n) => n.text.includes(String(a.value))) }) }),
      android_click_node: () => ({ text: "Click performed on node 'node_a1'" }), android_wait_for_node: () => ({ text: `${CAUTION}{"found":true,"elapsedMs":5}` }),
    }, config(POLITICS));
    const found = async (value: string): Promise<string[]> => ((JSON.parse((await p.use("android_find_nodes", { by: "text", value })).env.data.split("\n")[1]) as { nodes: Array<{ node_id: string }> }).nodes.map((n) => n.node_id));
    expect(await found("총선")).toEqual([]);
    expect(await found("여당")).toEqual(["node_a2"]);
    expect(p.asked.join("\n")).not.toContain("total_title");
    for (const tool of ["android_click_node", "android_wait_for_node"]) {
      const { env } = await p.use(tool, { by: "text", value: "총선", timeout: 100 });
      expect(env.ok, tool).toBe(false);
      expect(JSON.stringify(env)).not.toMatch(/node_a1|found|rule|filter/);
    }
    expect(p.calls).not.toContain("android_click_node");
    expect((await p.use("android_click_node", { by: "text", value: "눈을" })).env.ok).toBe(true);
  });

  it("a sentence taken out of one node goes from the others that carry it: joined with more words, or cut short", async () => {
    const long = "이번 총선에서 여당이 이겼다고 전해졌으며 자세한 결과는 저녁에 나온다고 한다";
    const p = await phone({ android_get_screen_state: () => ({ text: screenOf(win(7, "com.news.app", "뉴스", [
      `node_c1\tTextView\t${long}.\t-\t-\t0,0,10,10\ton`, `node_c2\tView\t-\t놓침 기자 ${long}. 세 시간 전\t-\t0,20,10,30\ton`,
      `node_c3\tView\t${long.slice(0, 30)}...truncated\t-\t-\t0,40,10,50\ton`,
    ])) }) }, config(POLITICS));
    const { env } = await p.use("android_get_screen_state");
    expect(env.data).not.toContain("총선에서");
    expect(env.data).toContain("세 시간 전");
    expect(env.data).toContain("node_c3\tView\t-\t-");
  });

  it("filters.phone: false, the filter off, and a rule that leaves the app out change nothing", async () => {
    for (const cfg of [config(POLITICS, "  phone: false\n"), config(POLITICS, "  enabled: false\n"), config(`${POLITICS}, sites: ["!com.news.app"]`), config(`${POLITICS}, sites: [example.com]`)]) {
      const p = await phone({ android_get_screen_state: () => ({ text: screenOf(NEWS), image: picture() }) }, cfg);
      const { env, image } = await p.use("android_get_screen_state");
      expect(env.data).toContain("이번 총선에서");
      expect(pixel(image!, 25, 62)).toBe(255);
    }
  });
});

describe("a press on a phone", () => {
  it("is held back by id, by its words and by its place when a rule is against it; others go through", async () => {
    const says = { android_get_screen_state: () => ({ text: screenOf(BANK) }), android_click_node: () => ({ text: "Click performed" }), android_tap: () => ({ text: "Tap performed" }) };
    const p = await phone(says, config(PAY));
    for (const [tool, args] of [["android_click_node", { node_id: "node_b1" }], ["android_click_node", { by: "text", value: "송금" }], ["android_tap", { x: 50, y: 30 }]] as const) {
      const { env } = await p.use(tool, args);
      expect(env, JSON.stringify([tool, args])).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    }
    expect(p.calls.filter((c) => c !== "android_get_screen_state")).toEqual([]);
    expect((await p.use("android_click_node", { node_id: "node_b3" })).env.ok).toBe(true);
    expect((await p.use("android_tap", { x: 50, y: 150 })).env.ok).toBe(true);
    expect(p.calls.filter((c) => c !== "android_get_screen_state")).toEqual(["android_click_node", "android_tap"]);
  });

  it("a notification's button is looked at with its notification; no action rule, no look at the screen", async () => {
    const list = { notifications: [{ notification_id: "a", package_name: "com.bank.app", app_name: "은행", title: "승인 요청", text: "10만원", actions: [{ action_id: "x1", title: "송금 승인" }, { action_id: "x2", title: "닫기" }] }] };
    const says = { android_notification_list: () => ({ text: CAUTION + JSON.stringify(list) }), android_notification_action: () => ({ text: "done" }), android_tap: () => ({ text: "ok" }), android_get_screen_state: () => ({ text: screenOf(BANK) }) };
    const p = await phone(says, config(PAY));
    expect((await p.use("android_notification_action", { action_id: "x1" })).env).toMatchObject({ ok: false, cause: "blocked_by_policy" });
    expect((await p.use("android_notification_action", { action_id: "x2" })).env.ok).toBe(true);
    const q = await phone(says, config(POLITICS));
    await q.use("android_tap", { x: 50, y: 30 });
    expect(q.calls).toEqual(["android_tap", "android_get_screen_state"]);   // looked at after the press only, for its answer
    // A rule that holds for other apps only: this caller's press needs no look either.
    const o = await phone(says, config(PAY, "  apps: [Some Other App]\n"));
    expect((await o.use("android_tap", { x: 50, y: 30 })).env.ok).toBe(true);
    expect(o.calls).toEqual(["android_tap", "android_get_screen_state"]);
  });

  it("the press is described by what is written in it and near it", () => {
    const s = parseScreen(screenOf(BANK));
    expect(pressOn(s, "android_kim_tap", { x: 50, y: 30 })).toEqual({ url: "app://com.bank.app/", title: "은행", name: "송금하기", kind: "view", around: "받는 분 김아무개 | 돌아가기" });
  });
});
