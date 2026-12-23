// Attaching a PC to a hub, end to end (design 6.5 and section 8, "attach"): two real daemons started by the real CLI
// in temporary homes. The hub listens on loopback with `server.public_url: http://127.0.0.1:<port>`; the PC pairs with
// a code from `server pair-code`, sends its key sealed, restarts attached, and its shim clients are served by the hub.
// Then the hub stops (the PC answers on its own, with the notice), starts again (the PC's audit records of that time
// go up with `origin`), and a PC reporting another minor version is refused. The test-only environment variables keep
// the operating system out of it: <PREFIX>_AUTOSTART=fake records the logon command, <PREFIX>_OPENER=fake records the
// addresses the PC would open, <PREFIX>_FAKE_VERSION changes the version a PC reports, <PREFIX>_RENDERER=fake gives the
// PC a test renderer (one fixed page, no browser) and a window that records what browser_open shows. The hub has no
// browser (web.browser.path names nothing), so its pages are rendered on the PC (W4). Fake keys only; the upstream is
// the loopback fake from helpers.ts. A second hub sits behind a loopback gateway that passes requests on like a tunnel
// and answers 530 with an error page once the hub is gone: a session already open on the PC moves to the PC.
// Run with `npm run test:e2e`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OPENER_ENV } from "../../src/admin/open.js";
import { AUTOSTART_ENV } from "../../src/attach/autostart.js";
import { FAKE_VERSION_ENV, VERSION } from "../../src/version.js";
import { paths } from "../../src/core/paths.js";
import { FAKE_PAGE_TEXT, fakeWindowFile, RENDERER_ENV } from "../../src/web/fake-renderer.js";
import { HUB_SIDE_ADDRESS } from "../../src/web/pc-renderer.js";
import { NO_TEXT } from "../../src/web/read.js";
import { cleanup, client, freePort, freshHome, runCli, upstream, waitFor, type Client } from "./helpers.js";

const PC_KEY = "fakePcEchoToken987654321";
const PC_NAME = "e2e-pc";
/** The PC's daemon and shims: the fakes instead of Task Scheduler, the OS opener and the browsers. */
const PC_ENV = { [AUTOSTART_ENV]: "fake", [OPENER_ENV]: "fake", [RENDERER_ENV]: "fake" };
/** A browser path that names nothing: the hub has no browser of its own. */
const NO_BROWSER = join(tmpdir(), "no-such-browser-e2e", "chrome");
const NOTICE = /^hub unreachable \(.+\); answered by this PC on its own$/;
/** An address no network resolves (RFC 6761): only a browser route reaches the test renderer with it. */
const NOWHERE = "https://w4-e2e.invalid/app";

/** A JavaScript-only page (it needs a browser) and a plain article (it does not), on loopback: the PC's own network. */
const ARTICLE_TEXT = "A plain article on the PC's own network, readable without a browser.";
const site: Server = createServer((req, res) => {
  const page = req.url === "/js-only"
    ? '<html><head><title>App</title></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><script>document.getElementById("root").textContent = "hi";</script></body></html>'
    : req.url === "/article" ? `<html><head><title>Article</title></head><body><article><h1>Article</h1>${`<p>${ARTICLE_TEXT}</p>`.repeat(12)}</article></body></html>`
    : undefined;
  res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
  res.end(page ?? "not found");
});
let siteBase = "";

let base: string;
let hub: string;
let pc: string;
const hubCli = (args: string[], stdin?: string) => runCli(hub, args, stdin, { SONBAL_SCREEN: "none" });
const pcCli = (args: string[], stdin?: string, env: NodeJS.ProcessEnv = {}) => runCli(pc, args, stdin, { ...PC_ENV, ...env });
const pcClient = (name: string): Client => client(name, pc, undefined, PC_ENV);
const json = <T>(r: { code: number; stdout: string; stderr: string }): T => {
  if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout) as T;
};
type Status = { state: string; link?: string; hub?: string; hub_version?: string; cause?: string };
const pcStatus = async (): Promise<Status> => json<Status>(await pcCli(["hub", "status", "--json"]));
type Audit = Array<{ id: string; session: { route: string; client: string; node?: string }; request?: { url: string }; origin?: string; pc_id?: string }>;
const audit = async (run: (a: string[]) => Promise<{ code: number; stdout: string; stderr: string }>): Promise<Audit> =>
  json<Audit>(await run(["audit", "--limit", "500", "--json"]));

/** Every file under `dir` (recursively) as text. */
function filesUnder(dir: string): Array<{ file: string; text: string }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ file: string; text: string }> = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) out.push(...filesUnder(file));
    else out.push({ file, text: readFileSync(file, "utf8") });
  }
  return out;
}

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  hub = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "${base}"\nweb:\n  browser:\n    path: ${JSON.stringify(NO_BROWSER)}\n` });
  pc = freshHome();
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteBase = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  expect((await hubCli(["start"])).code).toBe(0);
  // The PC's own key for the echo connector (both homes have echo.yaml); this also starts the PC's daemon.
  expect((await pcCli(["secret", "set", "echo", "token"], `${PC_KEY}\n`)).code).toBe(0);
}, 60_000);

afterAll(async () => {
  await pcCli(["stop"]).catch(() => undefined);
  await hubCli(["stop"]).catch(() => undefined);
  await new Promise<void>((r) => { site.closeAllConnections(); site.close(() => r()); });
  await cleanup();
}, 60_000);

describe("attaching a PC to a hub", () => {
  let attachOut = "";

  it("pair-code on the hub -> attach on the PC: the key goes sealed, autostart is registered, the daemon restarts attached", async () => {
    const { code } = json<{ code: string; expires_in_s: number }>(await hubCli(["server", "pair-code", "--json"]));
    expect(code).toMatch(/^\w{8}$/);
    const r = await pcCli(["attach", base, "--code", code, "--name", PC_NAME, "--keys", "keep", "--json"]);
    attachOut = r.stdout + r.stderr;
    const report = json<{
      hub: string; node_id: string; keys: { moved: string[]; kept: string[]; failed: string[] };
      connectors: { moved: string[]; clashes: string[] }; autostart: string; restarted: boolean;
    }>(r);
    expect(report.hub).toBe(base);
    expect(report.keys.moved).toEqual(["echo.default.token"]);
    // --keys keep (move is the default): the standalone tests below need the PC's own copy while the hub is down.
    expect(report.keys.kept).toEqual(["echo.default.token"]);
    expect(report.keys.failed).toEqual([]);
    expect(report.connectors.clashes).toEqual(["echo"]);         // the hub has its own echo: its copy is kept
    expect(report.autostart).toBe("registered");
    expect(report.restarted).toBe(true);

    const fake = JSON.parse(readFileSync(join(pc, "state", "autostart-fake.json"), "utf8")) as { cmd: string[] };
    expect(fake.cmd).toContain("--attached");
    expect(fake.cmd.at(-1)).toBe(pc);

    // The restarted PC daemon opens the job stream; the hub lists the PC as connected.
    await waitFor(async () => (await pcStatus()).link === "up", 20_000);
    expect(await pcStatus()).toMatchObject({ state: "attached", hub: base, hub_version: VERSION });
    const nodes = json<{ nodes: Array<{ id: string; name: string; connected: boolean }> }>(await hubCli(["server", "nodes", "--json"])).nodes;
    expect(nodes).toEqual([expect.objectContaining({ id: report.node_id, name: PC_NAME, connected: true })]);
    // hub.url stays in the PC's config.yaml after the hub's settings copy arrived (machine-local sections are kept).
    await waitFor(() => existsSync(join(pc, "state", "hub-mirror.json")), 10_000);
    expect(readFileSync(join(pc, "config.yaml"), "utf8")).toContain(base);
  }, 90_000);

  it("a shim client on the PC is served by the hub: the hub sends the request with the moved key and audits it as attached", async () => {
    const c = pcClient("attached");
    try {
      await c.init();
      const r = await c.tool("get", { connector: "echo", path: "/attached-e2e" });
      expect(r).toMatchObject({ ok: true });
      expect(r.notice).toBeUndefined();
      expect(JSON.stringify(r)).not.toContain(PC_KEY);
    } finally {
      await c.close();
    }
    expect(upstream.count("GET", "/attached-e2e")).toBe(1);
    expect(upstream.requests.find((q) => q.path === "/attached-e2e")!.headers.authorization).toBe(`Bearer ${PC_KEY}`);
    const records = (await audit(hubCli)).filter((a) => a.request?.url.includes("/attached-e2e"));
    expect(records).toHaveLength(1);
    expect(records[0]!.session).toMatchObject({ route: "attached", client: expect.stringContaining(PC_NAME) });
    // The PC itself made no request of its own for it.
    expect((await audit((a) => pcCli(a))).some((a) => a.request?.url.includes("/attached-e2e"))).toBe(false);
  }, 60_000);

  it("secret_request on the hub opens the key entry page on the PC (open_url job, recorded by the fake opener)", async () => {
    const c = pcClient("secret");
    try {
      await c.init();
      const r = await c.tool("secret_request", { connector: "echo" });
      expect(r).toMatchObject({ ok: true, data: { opened: true } });
    } finally {
      await c.close();
    }
    const opened = readFileSync(join(pc, "state", "opened-fake.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { url: string });
    expect(opened).toHaveLength(1);
    const url = new URL(opened[0]!.url);
    expect(url.origin).toBe(base);   // the hub's page, opened on the PC
    expect(url.searchParams.get("t")).toEqual(expect.any(String));   // a one-time sign-in link to the echo key page
    const followed = await fetch(url, { redirect: "manual" });
    // On a hub the owner signs in first, then the link continues to the page.
    expect(followed.status).toBe(302);
    const login = new URL(followed.headers.get("location")!, base);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(`${url.pathname}${url.search}`);
  }, 60_000);

  it("save lands in the PC's workspace, not on the hub", async () => {
    const c = pcClient("save");
    let saved = "";
    try {
      await c.init();
      const r = await c.tool("get", { connector: "echo", path: "/save-e2e", save: "attach-e2e.json" });
      expect(r).toMatchObject({ ok: true, data: { saved: expect.any(String) } });
      saved = r.data.saved as string;
    } finally {
      await c.close();
    }
    expect(resolve(saved).toLowerCase().startsWith(resolve(pc, "workspace").toLowerCase())).toBe(true);
    expect(JSON.parse(readFileSync(saved, "utf8"))).toMatchObject({ path: "/save-e2e" });
    expect(readdirSync(join(hub, "workspace"))).toEqual([]);
  }, 60_000);

  // ---- W4: the hub reads through the attached PC -------------------------------------------------------------------

  type Step = { step: string; via: string; ok: boolean; cause?: string; detail?: string };
  type Read = { ok: boolean; via: string; steps: Step[]; data: string; error?: string };

  it("the PC tells the hub what it can do: web.fetch, and browser.read and browser.open with its (test) renderer", async () => {
    type Nodes = { nodes: Array<{ name: string; capabilities: string[] }> };
    const caps = async (): Promise<string[]> => json<Nodes>(await hubCli(["server", "nodes", "--json"])).nodes.find((n) => n.name === PC_NAME)?.capabilities ?? [];
    await waitFor(async () => (await caps()).includes("browser.read"), 20_000);
    expect(await caps()).toEqual(expect.arrayContaining(["web.fetch", "browser.read", "browser.open"]));
    expect(await caps()).not.toContain("browser.own");   // no extension is paired on the PC
    expect(readFileSync(join(hub, "logs", "daemon.log"), "utf8")).toContain("this hub has no browser");
  }, 60_000);

  it("an attached session's JavaScript-only page on the PC's own network is fetched and rendered on the PC", async () => {
    const c = pcClient("w4-js");
    try {
      await c.init();
      const r = await c.tool("read_url", { url: `${siteBase}/js-only` }) as Read;
      expect(r).toMatchObject({ ok: true, via: "pc" });
      expect(r.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: true });
      expect(r.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringContaining(`on ${PC_NAME} with dedicated window`) }));
      expect(r.data).toContain(FAKE_PAGE_TEXT);
      expect(r.data).toContain(`${siteBase}/js-only`);
    } finally {
      await c.close();
    }
  }, 60_000);

  it("an attached session's plain page on the PC's own network is fetched on the PC (steps[0] via pc), with no render", async () => {
    const c = pcClient("w4-article");
    try {
      await c.init();
      const r = await c.tool("read_url", { url: `${siteBase}/article` }) as Read;
      expect(r).toMatchObject({ ok: true, via: "pc" });
      expect(r.steps[0]).toMatchObject({ step: "fetch", via: "pc", ok: true });
      expect(r.steps.some((s) => s.step === "render")).toBe(false);
      expect(r.data).toContain(ARTICLE_TEXT);
    } finally {
      await c.close();
    }
  }, 60_000);

  it("a session on the hub itself (not a PC's) renders on the PC used last; the hub's own local address is never sent to a PC", async () => {
    const c = client("w4-hub", hub);
    try {
      await c.init();
      // A browser route, so the hub (which has no browser) asks the PC; the address resolves nowhere, so only the
      // test renderer can have answered.
      const r = await c.tool("read_url", { url: NOWHERE, via: "browser" }) as Read;
      expect(r).toMatchObject({ ok: true, via: "pc" });
      expect(r.steps.filter((s) => s.step !== "convert")).toEqual([expect.objectContaining({ step: "render", via: "pc", ok: true, detail: expect.stringContaining(`on ${PC_NAME}`) })]);
      expect(r.data).toContain(FAKE_PAGE_TEXT);
      // 127.0.0.1 from a hub session is the hub's own machine: the PC would read its own network under it.
      const local = await c.tool("read_url", { url: `${siteBase}/js-only` }) as Read;
      // Only the server HTML is left, and it shows no text: since W6 such a read fails with its likely cause (before W6
      // this case expected an ok answer with the empty server HTML).
      expect(local).toMatchObject({ ok: false, cause: "upstream_error" });
      expect(local.error).toContain(`${NO_TEXT} (likely: javascript only)`);
      expect(local.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", ok: false, detail: HUB_SIDE_ADDRESS }));
      expect(JSON.stringify(local)).not.toContain(FAKE_PAGE_TEXT);
    } finally {
      await c.close();
    }
  }, 60_000);

  it("browser_open from an attached session opens on its PC (recorded by the test renderer's window)", async () => {
    const c = pcClient("w4-open");
    try {
      await c.init();
      const r = await c.tool("browser_open", { url: `${NOWHERE}/login` });
      expect(r).toMatchObject({ ok: true, data: { opened_on: PC_NAME, where: "dedicated" } });
    } finally {
      await c.close();
    }
    const shown = readFileSync(fakeWindowFile(paths(pc)), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { url: string }).url);
    expect(shown).toEqual([`${NOWHERE}/login`]);
    expect(existsSync(fakeWindowFile(paths(hub)))).toBe(false);
  }, 60_000);

  it("the hub stops -> the PC answers on its own with the notice; the hub starts -> the PC's records of that time go up with origin", async () => {
    expect((await hubCli(["stop"])).code).toBe(0);
    await waitFor(async () => (await pcStatus()).state === "standalone", 30_000);

    const c = pcClient("standalone");
    let closed = false;
    try {
      await c.init();
      const r = await c.tool("get", { connector: "echo", path: "/standalone-e2e" });
      expect(r).toMatchObject({ ok: true });
      expect(r.notice).toMatch(NOTICE);
      expect(upstream.count("GET", "/standalone-e2e")).toBe(1);
      expect(upstream.requests.find((q) => q.path === "/standalone-e2e")!.headers.authorization).toBe(`Bearer ${PC_KEY}`);   // the PC's own copy
      const local = (await audit((a) => pcCli(a))).find((a) => a.request?.url.includes("/standalone-e2e"));
      expect(local).toBeDefined();

      // The hub comes back on the same address; the PC's job stream finds it (while standalone it tries at least every 30 s).
      expect((await hubCli(["start"])).code).toBe(0);
      await waitFor(async () => { const s = await pcStatus(); return s.state === "attached" && s.link === "up"; }, 60_000);
      // The session answered on the PC keeps the period open; when it closes, its records go to the hub.
      await c.close();
      closed = true;
      await waitFor(async () => (await audit(hubCli)).some((a) => a.origin !== undefined && a.request?.url.includes("/standalone-e2e")), 20_000);
      const up = (await audit(hubCli)).filter((a) => a.request?.url.includes("/standalone-e2e"));
      expect(up).toHaveLength(1);
      expect(up[0]).toMatchObject({ origin: PC_NAME, pc_id: local!.id });
      expect(up[0]!.id).not.toBe(local!.id);   // namespaced by the PC's node on the hub
    } finally {
      if (!closed) await c.close();
    }
  }, 150_000);

  it("a PC reporting another minor version is refused before the pairing code is used", async () => {
    const other = freshHome();
    const { code } = json<{ code: string }>(await hubCli(["server", "pair-code", "--json"]));
    const env = { ...PC_ENV, [FAKE_VERSION_ENV]: "0.99.0" };
    try {
      const r = await runCli(other, ["attach", base, "--code", code, "--name", "e2e-other"], "", env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("update the hub");
      expect(r.stderr).toContain("0.99.0");
      expect(existsSync(join(other, "state", "autostart-fake.json"))).toBe(false);
      const nodes = json<{ nodes: Array<{ name: string }> }>(await hubCli(["server", "nodes", "--json"])).nodes;
      expect(nodes.map((n) => n.name)).toEqual([PC_NAME]);
      // The code was never sent: it still pairs (that node is then revoked again).
      const paired = await fetch(`${base}/node/pair`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: "e2e-probe", version: VERSION, capabilities: [] }),
      });
      expect(paired.status).toBe(200);
      const probe = (await paired.json()) as { node_id: string };
      expect((await hubCli(["server", "nodes", "--revoke", probe.node_id])).code).toBe(0);
    } finally {
      await runCli(other, ["stop"], "", env);
    }
  }, 60_000);

  it("the key value appears in no file of either home (logs, audit, state, notices) and in no CLI output", () => {
    expect(attachOut).not.toContain(PC_KEY);
    const leaks = [...filesUnder(hub), ...filesUnder(pc)].filter((f) => f.text.includes(PC_KEY)).map((f) => f.file);
    expect(leaks).toEqual([]);
    // The logs did record the attach on both sides (so the scan above looked at real content).
    expect(readFileSync(join(pc, "logs", "daemon.log"), "utf8")).toContain(`attached to the hub at ${base}`);
    expect(readFileSync(join(hub, "logs", "daemon.log"), "utf8")).toContain("pairing code");
  });
});

/** A tunnel stand-in: passes every request to `target` (Host rewritten, streams piped), and answers 530 with an error page when the target refuses. */
async function gateway(target: string): Promise<{ base: string; close(): Promise<void> }> {
  const t = new URL(target);
  const page = `<!DOCTYPE html><html><head><title>Origin unreachable</title><style>body{font:14px sans-serif}</style></head><body><h1>Error 1033</h1><p>${"The tunnel's origin did not answer. ".repeat(20)}</p></body></html>`;
  const server: Server = createServer((req, res) => {
    const up = request({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
      r.on("error", () => res.destroy());
    });
    up.on("error", () => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(530, { "content-type": "text/html; charset=utf-8" });
      res.end(page);
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

describe("a hub behind a tunnel that answers 530 while the hub is down", () => {
  let hub2 = "";
  let pc2 = "";
  let gw: Awaited<ReturnType<typeof gateway>> | undefined;
  const hub2Cli = (args: string[]) => runCli(hub2, args);
  const pc2Cli = (args: string[], stdin?: string) => runCli(pc2, args, stdin, PC_ENV);

  beforeAll(async () => {
    const port = await freePort();
    const direct = `http://127.0.0.1:${port}`;
    hub2 = freshHome({ config: `server:\n  enabled: true\n  listen: "127.0.0.1:${port}"\n  public_url: "${direct}"\n` });
    pc2 = freshHome();
    expect((await hub2Cli(["start"])).code).toBe(0);
    gw = await gateway(direct);
    expect((await pc2Cli(["secret", "set", "echo", "token"], `${PC_KEY}\n`)).code).toBe(0);
    const { code } = json<{ code: string }>(await hub2Cli(["server", "pair-code", "--json"]));
    json(await pc2Cli(["attach", gw.base, "--code", code, "--name", "e2e-tunnel-pc", "--keys", "keep", "--json"]));
    await waitFor(async () => json<Status>(await pc2Cli(["hub", "status", "--json"])).link === "up", 20_000);
  }, 90_000);

  afterAll(async () => {
    await pc2Cli(["stop"]).catch(() => undefined);
    await hub2Cli(["stop"]).catch(() => undefined);
    await gw?.close();
  }, 60_000);

  it("a session opened through the hub keeps working: after the hub stops, its next call is answered by the PC with a short cause", async () => {
    const c = client("tunnel", pc2, undefined, PC_ENV);
    try {
      await c.init();
      const relayed = await c.tool("get", { connector: "echo", path: "/tunnel-relayed" });
      expect(relayed).toMatchObject({ ok: true });
      expect(relayed.notice).toBeUndefined();
      expect(upstream.count("GET", "/tunnel-relayed")).toBe(1);

      expect((await hub2Cli(["stop"])).code).toBe(0);
      const r = await c.tool("get", { connector: "echo", path: "/tunnel-standalone" });
      expect(r).toMatchObject({ ok: true });
      expect(r.notice).toMatch(NOTICE);
      expect(r.notice).not.toMatch(/[<>]|Streamable HTTP error/);   // a status and a short text, never the tunnel's page
      expect(String(r.notice).length).toBeLessThan(400);
      expect(upstream.count("GET", "/tunnel-standalone")).toBe(1);
      expect(upstream.requests.find((q) => q.path === "/tunnel-standalone")!.headers.authorization).toBe(`Bearer ${PC_KEY}`);   // the PC's own copy
    } finally {
      await c.close();
    }
    const status = json<Status>(await pc2Cli(["hub", "status", "--json"]));
    expect(status.state).toBe("standalone");
    expect(status.cause).not.toMatch(/[<>]/);
  }, 90_000);
});
