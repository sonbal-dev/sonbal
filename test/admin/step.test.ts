// /step/<id>: a sign-in the owner finishes by hand. Who may open it, and that what is typed is kept nowhere.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { SonbalError } from "../../src/core/types.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { STEP_MS, UserSteps } from "../../src/server/user-steps.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

const PASSWORD = "correct horse battery", TYPED = "zq7typed4k";
let clock: ReturnType<typeof fakeClock>, core: Awaited<ReturnType<typeof testCore>>, server: Server | undefined, port = 0;
const sent: unknown[] = [];
let answer: () => unknown = () => ({});

beforeEach(async () => {
  clock = fakeClock(); core = await testCore({ clock }); sent.length = 0;
  answer = () => ({ mime: "image/jpeg", base64: "aGk=", width: 10, height: 10, host: "shop.example", signed_in: false });
  core.userSteps = new UserSteps(clock, "https://hub.example");
  core.nodeJobs = { send: async (...a: unknown[]) => { sent.push(a); return answer(); } } as never;
  const owner = new OwnerAccount(core.paths, clock, core.log);
  await owner.setPassword(owner.newSetupCode(), PASSWORD);
  const admin = createAdmin(core, new Toolset(core), { port: () => port, server: { lanHosts: [], owner } });
  ({ server, port } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler));
});
afterEach(async () => { server?.closeAllConnections(); await new Promise<void>((r) => (server ? server.close(() => r()) : r())); await core.close(); });

const req = (method: string, path: string, o: { json?: unknown; cookie?: string } = {}) => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
  const body = o.json === undefined ? undefined : JSON.stringify(o.json);
  const r = request({ port, host: "127.0.0.1", method, path, headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...(body ? { "content-type": "application/json", origin: `http://127.0.0.1:${port}` } : {}) } }, (res) => {
    let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: b }));
  });
  r.on("error", reject); r.end(body);
});
const signIn = async () => String((await req("POST", "/login", { json: { password: PASSWORD } })).headers["set-cookie"]).split(";")[0]!;
const open = () => core.userSteps!.open({ nodeId: "a", pc: "desk", key: { client: "app", name: "default" }, tab: 7, site: "shop.example", asks: "captcha" });

it("opens for the signed-in owner only, for ten minutes, and not with the switch off", async () => {
  const id = open().id, cookie = await signIn();
  expect((await req("GET", `/step/${id}`)).status).toBe(302);
  expect((await req("POST", `/api/step/${id}`, { json: { action: { kind: "look" } } })).status).toBe(401);
  const page = await req("GET", `/step/${id}`, { cookie });
  expect(page.status).toBe(200);
  expect(page.body).toContain("shop.example");
  expect((await req("GET", "/step/none", { cookie })).status).toBe(410);
  core.config.get().browser.user_page = false;
  expect((await req("GET", `/step/${id}`, { cookie })).status).toBe(410);
  core.config.get().browser.user_page = true;
  clock.advance(STEP_MS);
  expect((await req("POST", `/api/step/${id}`, { cookie, json: { action: { kind: "look" } } })).status).toBe(410);
  expect(sent).toEqual([]);
});

it("says what stands in the way in the page's words, never the PC's, and stays open while the user is at it", async () => {
  const id = open().id, cookie = await signIn(), act = (kind: string) => req("POST", `/api/step/${id}`, { cookie, json: { action: { kind } } });
  answer = () => ({ problem: "no_button" });
  expect(JSON.parse((await act("submit")).body)).toEqual({ ok: false, error: expect.stringMatching(/Tap it in the picture|그림에서/) });
  clock.advance(STEP_MS - 1);
  expect((await act("submit")).status).toBe(200);
  clock.advance(STEP_MS - 1);
  answer = () => { throw new SonbalError("engine_failed", "raw words of the PC"); };
  expect((await act("submit")).body).not.toContain("raw words");
  answer = () => ({ problem: "finished" });
  expect(JSON.parse((await act("look")).body).ok).toBe(false);
  expect((await act("look")).status).toBe(410);
});

it("sends what is typed to that tab, and keeps it in no record and no log", async () => {
  const id = open().id, cookie = await signIn();
  const r = await req("POST", `/api/step/${id}`, { cookie, json: { action: { kind: "text", text: TYPED } } });
  expect(JSON.parse(r.body)).toMatchObject({ ok: true, base64: "aGk=" });
  expect(sent[0]).toMatchObject(["a", "browser.user_step", { session: { client: "app", name: "default" }, tab: 7, action: { kind: "text", text: TYPED } }, expect.any(Number)]);
  expect((await req("POST", `/api/step/${id}`, { cookie, json: { action: { kind: "run", code: "1" } } })).status).toBe(400);
  answer = () => { throw new SonbalError("blocked_by_policy", "this page is open in a tab that an AI drives"); };
  expect((await req("POST", `/api/step/${id}`, { cookie, json: { action: { kind: "text", text: TYPED } } })).status).toBe(409);
  const files = readdirSync(core.paths.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name), "utf8")).join("\n");
  expect(files).toContain("admin_step");
  expect(files).not.toContain(TYPED);
});
