// `sonbal browser open|status|reset` against a daemon hosted in the test (the real pipe and handshake). No browser is
// launched: status reads what is there, reset closes nothing that runs, and open is refused before it opens anything.
import { createServer, type Server, type Socket } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../../src/cli/commands.js";
import type { Core } from "../../src/core/index.js";
import { SonbalError } from "../../src/core/types.js";
import { cliCommands, extensionCommands, type ExtensionCommandOptions } from "../../src/daemon/cli-commands.js";
import { handleConnection } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { writeState } from "../../src/daemon/state.js";
import type { Session } from "../../src/mcp/session.js";
import { registerCoreTools, type AdminLinks, type DaemonInfo } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import type { Renderer } from "../../src/web/render-types.js";
import { installedBuildId, STARTED_NOT_CONNECTED } from "../../src/web/extension/install.js";
import { CHROME, closeFakeExtensions, EDGE, helloExtension, pairExtension, serveHub } from "../helpers/fake-extension.js";
import { testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const links: AdminLinks = { secretUrl: () => "fake", open: async () => false, adminUrl: () => "fake", approvalUrl: () => "fake" };
const cores: Core[] = [];
const servers: Server[] = [];
const sockets = new Set<Socket>();
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  closeFakeExtensions();
  for (const stop of stops.splice(0)) await stop();
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const c of cores.splice(0)) await c.close();
});

async function daemon(config?: string, o: { extension?: ExtensionCommandOptions; renderers?: Renderer[] } = {}): Promise<Core> {
  const core = await testCore({ ...(config !== undefined ? { config } : {}), ...(o.renderers ? { renderers: o.renderers } : {}) });
  cores.push(core);
  const toolset = new Toolset(core);
  const sessions = new Set<Session>();
  const info: DaemonInfo = { pid: process.pid, version: VERSION, started: 0, sessions: () => [...sessions] };
  registerCoreTools(toolset, core, links, info);
  const cli = cliCommands(core, links, info, o.extension ? extensionCommands(o.extension) : {});
  const lifecycle = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
  const pipe = pipeAddress(core.paths);
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    handleConnection(sock, { token: "good", core, toolset, lifecycle, daemon: info, sessions, onStop: () => {}, cli });
  });
  await new Promise<void>((r) => server.listen(pipe, () => r()));
  servers.push(server);
  writeState(core.paths, { pid: process.pid, version: VERSION, protocol: PROTOCOL, pipe, httpPort: 1, token: "good", started: 0 });
  return core;
}

function io(core: Core, o: { confirm?: boolean } = {}) {
  const out: string[] = [], err: string[] = [], questions: string[] = [];
  const value: CliIo = {
    paths: core.paths, env: {}, cwd: core.paths.home,
    out: (t) => { out.push(t); }, err: (t) => { err.push(t); },
    readSecret: async () => { throw new Error("no secret expected"); },
    readText: async () => "", open: async () => false,
    ...(o.confirm !== undefined ? { confirm: async (q: string) => { questions.push(q); return o.confirm!; } } : {}),
    daemonPath: "/opt/sonbal/daemon.mjs", shimPath: "/opt/sonbal/shim.mjs", nodePath: "/usr/bin/node",
  };
  return { io: value, out: () => out.join(""), err: () => err.join(""), questions };
}

describe("sonbal browser", () => {
  it("status prints the browser found, the profile, whether it runs, the module state and the signed-in sites", async () => {
    const fake = join(process.cwd(), "package.json");   // stands in for an executable: only its presence is checked
    const core = await daemon(`web:\n  browser:\n    path: ${JSON.stringify(fake)}\n`);
    await core.loginHosts.add(["nid.naver.com", "www.gov.go.kr"], "local");
    const t = io(core);
    expect(await runCli(["browser", "status"], t.io)).toBe(0);
    const text = t.out();
    expect(text).toContain(`Browser: chrome (${fake}, from web.browser.path)`);
    expect(text).toContain(`Profile: ${core.paths.browserProfile} (not created yet)`);
    expect(text).toContain("Running: no");
    expect(text).toContain("Browser module: missing (downloaded on the first browser read, 3 MB)");
    expect(text).toContain("Signed-in sites: 2");
    expect(text).toMatch(/\n {2}gov\.go\.kr {2}this computer {2}\d{4}-\d\d-\d\d /);
    expect(text).toMatch(/\n {2}naver\.com {2}this computer/);

    const j = io(core);
    expect(await runCli(["browser", "status", "--json"], j.io)).toBe(0);
    expect(JSON.parse(j.out())).toMatchObject({ browser: { path: fake, kind: "chrome" }, running: "no", module: { state: "missing" }, login_hosts: [{ domain: "gov.go.kr" }, { domain: "naver.com" }] });
  });

  it("status says how to get a browser when none is found", async () => {
    const core = await daemon(`web:\n  browser:\n    path: ${JSON.stringify(join(process.cwd(), "no-such-browser.exe"))}\n`);
    const t = io(core);
    expect(await runCli(["browser", "status"], t.io)).toBe(0);
    expect(t.out()).toContain("Browser: not found at web.browser.path");
    expect(t.out()).toContain("Signed-in sites: none");
  });

  it("reset asks first and keeps everything on no; on yes (or --yes) it deletes the profile and clears the signed-in sites", async () => {
    const core = await daemon();
    mkdirSync(core.paths.browserProfile, { recursive: true });
    writeFileSync(join(core.paths.browserProfile, "Cookies"), "x");
    await core.loginHosts.add(["naver.com"], "local");

    const no = io(core, { confirm: false });
    expect(await runCli(["browser", "reset"], no.io)).toBe(1);
    expect(no.questions[0]).toMatch(/^Delete the dedicated browser profile .* and the 1 signed-in site\? \[y\/N\] $/);
    expect(no.out()).toContain("Nothing was deleted.");
    expect(existsSync(core.paths.browserProfile)).toBe(true);
    expect(core.loginHosts.has("naver.com")).toBe(true);

    // Without a terminal to ask on, --yes is needed.
    const none = io(core);
    expect(await runCli(["browser", "reset"], none.io)).toBe(1);
    expect(none.err()).toContain("--yes");
    expect(existsSync(core.paths.browserProfile)).toBe(true);

    // A page read while signed in, in the read cache: forgotten with the sign-ins.
    core.webCache.set("https://mail.example.com/|auto|auto|article|links", {
      result: { markdown: "inbox", final_url: "https://mail.example.com/", format: "html", via: "local", steps: [], notes: [], fetchedAt: 0 }, pcSide: false, hosts: [],
    }, 300);
    const yes = io(core, { confirm: true });
    expect(await runCli(["browser", "reset"], yes.io)).toBe(0);
    expect(core.webCache.get("https://mail.example.com/|auto|auto|article|links")).toBeUndefined();
    expect(yes.out()).toContain(`Deleted the browser profile ${core.paths.browserProfile}`);
    expect(yes.out()).toContain("Cleared 1 signed-in site.");
    expect(existsSync(core.paths.browserProfile)).toBe(false);
    expect(core.loginHosts.list()).toEqual([]);
    const audit = await core.audit.query({});
    expect(audit.some((r) => r.tool === "cli_browser_reset")).toBe(true);

    await core.loginHosts.add(["example.com"], "local");
    const flag = io(core);
    expect(await runCli(["browser", "reset", "--yes"], flag.io)).toBe(0);
    expect(flag.questions).toEqual([]);
    expect(core.loginHosts.list()).toEqual([]);
  });

  it("open refuses what a read refuses, with the reason, and opens nothing", async () => {
    const core = await daemon();
    const t = io(core);
    expect(await runCli(["browser", "open", "ftp://example.com/a"], t.io)).toBe(1);
    expect(t.err()).toContain("only http and https addresses");
    // A file of this computer opens (design 2026-12-20-show-pdf), but not one that is not there.
    const t2 = io(core);
    expect(await runCli(["browser", "open", join(tmpDir("no-file-"), "none.pdf")], t2.io)).toBe(1);
    expect(t2.err()).toContain("there is no file at");
    expect(await runCli(["browser", "open"], io(core).io)).toBe(2);
  });
});

const BUILD = "0.1.0+cccccccccccc";
/** The dialog token of the test daemon's home (seeded, so the install does not make another). */
const TOKEN = "0123456789abcdef01234567";
/** The build the installed files report (and the extension says in hello): the source build with the token's hash. */
const INSTALLED = installedBuildId(BUILD, TOKEN);

/** A built extension folder (what dist/extension holds). */
function builtExtension(): string {
  const dir = tmpDir("ext-src-");
  writeFileSync(join(dir, "manifest.json"), "{}");
  writeFileSync(join(dir, "background.js"), "// bg");
  writeFileSync(join(dir, "build.json"), JSON.stringify({ build: BUILD }));
  return dir;
}

/** A daemon with the extension commands and its /extension path served; the browser is a recording fake. */
async function extensionDaemon(o: { renderers?: (core: Core) => Renderer[] } = {}) {
  const opened: string[] = [];
  let core!: Core;
  let url = "";   // set once served
  let port = 0;
  const source = builtExtension();
  core = await daemon(undefined, {
    extension: {
      hubMode: false, port: () => port, source: () => source,
      find: (kind) => ({ path: "/fake/chrome", kind: kind ?? "chrome" }),
      openPage: (f) => { opened.push(f.path); return f.kind === "edge" ? "edge://extensions" : "chrome://extensions"; },
    },
  });
  if (o.renderers) core.renderers = o.renderers(core);
  mkdirSync(join(core.paths.extensionToken, ".."), { recursive: true });
  writeFileSync(core.paths.extensionToken, `${TOKEN}
`);
  const served = await serveHub(core.extension);
  stops.push(served.stop);
  url = served.url;
  port = served.port;
  /** Where the fake extension connects: the ws address, the secret of the port file, the hub. */
  const end = () => ({ url, secret: core.extension.secret, hub: core.extension });
  return { core, opened, end, port: () => port };
}

describe("sonbal browser extension", () => {
  it("install copies the files, opens the extensions page, prints the three steps and the warnings, and waits for the extension", async () => {
    const d = await extensionDaemon();
    const t = io(d.core);
    let connecting: Promise<unknown> | undefined;
    // The extension connects once the steps are printed (the user loaded it).
    const out = t.io.out;
    t.io.out = (text) => {
      out(text);
      if (connecting === undefined && text.includes("Load unpacked")) connecting = helloExtension(d.end(), { build: INSTALLED, browser: EDGE });
    };
    expect(await runCli(["browser", "extension", "install"], t.io)).toBe(0);
    await connecting;
    const text = t.out();
    expect(d.opened).toEqual(["/fake/chrome"]);
    expect(text).toContain(`Copied the Sonbal extension (build ${INSTALLED}) to ${d.core.paths.extensionDir}.`);
    expect(text).toContain("Opened chrome://extensions in Chrome.");
    expect(text).toContain("profile you use every day");
    expect(text).toContain('1. On chrome://extensions, turn on "Developer mode".');
    expect(text).toContain('2. Click "Load unpacked".');
    expect(text).toContain(`3. Choose this folder: ${d.core.paths.extensionDir}`);
    expect(text).toContain('"Read and change all your data on all websites"');
    expect(text).toContain('"Block content on any page"');
    expect(text).toContain("never reads cookie values");
    expect(text).toMatch(/"Allow access to file URLs" on for an unpacked extension/);
    expect(text).toMatch(/a new extension connects without asking/);
    expect(text.trimEnd().endsWith("connected: Edge 140")).toBe(true);
    // The folder holds the build and the admin port; the auto-accept window is open.
    expect(JSON.parse(readFileSync(join(d.core.paths.extensionDir, "build.json"), "utf8"))).toEqual({ build: INSTALLED });
    expect(JSON.parse(readFileSync(join(d.core.paths.extensionDir, "sonbal.json"), "utf8"))).toEqual({ port: d.port(), secret: d.core.extension.secret });
    expect(d.core.extension.pairings.autoAccepting()).toBe(true);
    const audit = await d.core.audit.query({});
    expect(audit.some((r) => r.tool === "cli_browser_extension_install")).toBe(true);
  });

  it("install while connected and up to date says so and ends at once; --wait (another browser) waits for a new pairing", async () => {
    const d = await extensionDaemon();
    await pairExtension(d.end(), { build: INSTALLED });   // already paired and connected
    const now = io(d.core);
    expect(await runCli(["browser", "extension", "install"], now.io)).toBe(0);
    expect(now.out()).toContain("Connected: Chrome 157. Nothing to load.");
    expect(now.out()).toContain("browser extension install --wait");
    expect(d.opened).toEqual([]);   // no extensions page: nothing to load
    expect(d.core.extension.pairings.autoAccepting()).toBe(false);

    const again = io(d.core);
    expect(await runCli(["browser", "extension", "install"], again.io)).toBe(0);
    expect(again.out()).toContain("are up to date");

    const first = io(d.core);
    // The connected one does not end the wait: a newly loaded Edge does.
    const out = first.io.out;
    let connecting: Promise<unknown> | undefined;
    first.io.out = (text) => {
      out(text);
      if (connecting === undefined && text.includes("Load unpacked")) connecting = helloExtension(d.end(), { build: INSTALLED, browser: EDGE });
    };
    expect(await runCli(["browser", "extension", "install", "--browser", "edge", "--wait"], first.io)).toBe(0);
    await connecting;
    expect(first.out()).toContain("Opened edge://extensions in Edge.");
    expect(first.out()).toContain("Already connected: Chrome 157.");
    expect(first.out()).toContain("connected: Edge 140");
    const bad = io(d.core);
    expect(await runCli(["browser", "extension", "install", "--browser", "firefox"], bad.io)).toBe(1);
    expect(bad.err()).toContain("browser must be one of chrome, edge, chromium");
  });

  it("install with newer files tells the connected extension to reload and succeeds when it connects again", async () => {
    const d = await extensionDaemon();
    // An older build installed and running.
    mkdirSync(d.core.paths.extensionDir, { recursive: true });
    writeFileSync(join(d.core.paths.extensionDir, "build.json"), JSON.stringify({ build: "0.0.9+dddddddddddd" }));
    const ext = await pairExtension(d.end(), { build: "0.0.9+dddddddddddd" });
    const token = ext.first.token as string;
    // The extension reloads when told and comes back with the new build.
    const reloaded = ext.next().then(async (m) => {
      expect(m).toEqual({ op: "reload" });
      return helloExtension(d.end(), { build: INSTALLED, token });
    });
    const t = io(d.core);
    expect(await runCli(["browser", "extension", "install"], t.io)).toBe(0);
    expect((await reloaded).first).toMatchObject({ op: "welcome", build: INSTALLED });
    expect(t.out()).toContain(`Copied the Sonbal extension (build ${INSTALLED})`);
    expect(t.out()).toContain("Told the connected extension to load the new files");
    expect(t.out().trimEnd().endsWith("connected: Chrome 157")).toBe(true);
    expect(t.out()).not.toContain("Load unpacked");
    expect(d.opened).toEqual([]);
  });

  it("reset asks first; without a terminal it needs --yes; on yes it removes every pairing", async () => {
    const d = await extensionDaemon();
    d.core.extension.pairings.add({ browser: { ...CHROME } });
    d.core.extension.pairings.add({ browser: { ...EDGE } });

    const no = io(d.core, { confirm: false });
    expect(await runCli(["browser", "extension", "reset"], no.io)).toBe(1);
    expect(no.questions[0]).toMatch(/^Remove every browser extension pairing\? .*\[y\/N\] $/);
    expect(no.out()).toContain("Nothing was removed.");
    expect(d.core.extension.pairings.list()).toHaveLength(2);

    const none = io(d.core);
    expect(await runCli(["browser", "extension", "reset"], none.io)).toBe(1);
    expect(none.err()).toContain("browser extension reset --yes");
    expect(d.core.extension.pairings.list()).toHaveLength(2);

    const yes = io(d.core, { confirm: true });
    expect(await runCli(["browser", "extension", "reset"], yes.io)).toBe(0);
    expect(yes.out()).toContain("Removed 2 browser extension pairings.");
    // No pairing comes back by itself: only an accept or a new install pairs again (ruling R29).
    expect(no.questions[0]).toContain("when you accept it (admin page or sonbal browser status --accept) or after sonbal browser extension install");
    expect(yes.out()).toContain("pairs again when you accept it");
    expect(d.core.extension.pairings.autoAccepting()).toBe(false);
    expect(d.core.extension.pairings.list()).toEqual([]);

    d.core.extension.pairings.add({ browser: { ...CHROME } });
    expect(await runCli(["browser", "extension", "reset", "--yes"], io(d.core).io)).toBe(0);
    expect(d.core.extension.pairings.list()).toEqual([]);
    expect((await d.core.audit.query({})).filter((r) => r.tool === "cli_browser_extension_reset")).toHaveLength(2);
    expect(await runCli(["browser", "extension", "remove"], io(d.core).io)).toBe(2);
  });

  it("status lists the pairings, the waiting ones with their numbers, the admin port and the last wait; --accept <n> pairs one", async () => {
    const d = await extensionDaemon();
    const a = await pairExtension(d.end(), { build: INSTALLED });
    const away = d.core.extension.pairings.add({ browser: { ...EDGE }, profile: "Profile 1" }).pairing;
    d.core.extension.pairings.pin(away.id);
    const waiting = await helloExtension(d.end(), { build: INSTALLED, browser: { name: "chromium", version: "150.0.1" } });
    expect(waiting.first).toEqual({ op: "pending" });
    d.core.extension.noteWait(away.id, true, false);

    const t = io(d.core);
    expect(await runCli(["browser", "status"], t.io)).toBe(0);
    const text = t.out();
    expect(text).toContain(`Browser extension (your own browser): folder ${d.core.paths.extensionDir} (not installed yet), admin port ${d.port()}`);
    expect(text).toMatch(/\n {2}Chrome 157 {2}Chrome 157\.0\.7000\.12 {2}profile unknown {2}connected\n/);
    expect(text).toMatch(/\n {2}Edge 140 \(default\) {2}Edge 140\.0\.3000\.1 {2}profile Profile 1 {2}last seen \d{4}-\d\d-\d\d /);
    expect(text).toContain("Waiting to be accepted: 1");
    expect(text).toMatch(/\n {4}1\. Chromium 150\.0\.1, asked \d{4}-/);
    expect(text).toContain("browser status --accept <n>");
    expect(text).toContain(`Last wait: ${STARTED_NOT_CONNECTED}`);

    const j = io(d.core);
    expect(await runCli(["browser", "status", "--json"], j.io)).toBe(0);
    expect(JSON.parse(j.out()).extension).toMatchObject({ available: true, port: d.port(), pending: [{ n: 1, browser: "chromium" }], outcome: STARTED_NOT_CONNECTED });
    expect(j.out()).not.toContain(String(a.first.token));

    const acc = io(d.core);
    expect(await runCli(["browser", "status", "--accept", "1"], acc.io)).toBe(0);
    expect(await waiting.next()).toMatchObject({ op: "welcome", token: expect.any(String) });
    expect(acc.out()).toContain("Waiting to be accepted: none");
    expect(acc.out()).toContain("Accepted: Chromium 150");
    expect(d.core.extension.pairings.list()).toHaveLength(3);

    const missing = io(d.core);
    expect(await runCli(["browser", "status", "--accept", "1"], missing.io)).toBe(1);
    expect(missing.err()).toContain("No extension is waiting to be accepted.");
    expect(await runCli(["browser", "status", "--accept", "x"], io(d.core).io)).toBe(1);
  });

  it("open goes to the user's own browser when its extension is connected, like browser_open", async () => {
    const d = await extensionDaemon({ renderers: () => [{ id: "extension", label: "your browser", authoritative: true, render: async () => { throw new Error("unused"); } }] });
    const ext = await pairExtension(d.end(), { build: INSTALLED });
    const t = io(d.core);
    const done = runCli(["browser", "open", "https://example.com/login"], t.io);
    const req = await ext.next();
    expect(req).toMatchObject({ op: "open", url: "https://example.com/login" });
    ext.send({ id: req.id, ok: true, result: {} });
    expect(await done).toBe(0);
    expect(t.out()).toContain("Opened https://example.com/login in a new tab of your Chrome 157.");
    const audit = await d.core.audit.query({});
    expect(audit.some((r) => r.tool === "cli_browser_open" && String(r.note).includes("Chrome 157"))).toBe(true);
  });

  it("open with a paired extension that does not connect fails with what to do, and opens no dedicated window (ruling R31)", async () => {
    const away = new SonbalError("unreachable", "not connected after 35 s (browser started: no)", { skip: true, extension: "not_connected" });
    const d = await extensionDaemon({
      renderers: () => [{ id: "extension", label: "your browser", authoritative: true, render: async () => { throw new Error("unused"); }, connection: async () => { throw away; } } as Renderer],
    });
    d.core.extension.pairings.add({ browser: { ...CHROME } });
    const t = io(d.core);
    expect(await runCli(["browser", "open", "https://example.com/login"], t.io)).toBe(1);
    expect(t.err()).toContain("its Sonbal extension is not connected (not connected after 35 s (browser started: no))");
    expect(t.err()).toContain("start your browser");
    expect(d.opened).toEqual([]);
  });
});

describe("sonbal browser popups", () => {
  it("reset clears the pop-up permission Sonbal gave and says for how many sites; without browser control it says why", async () => {
    const { ControlSessions } = await import("../../src/web/control/sessions.js");
    const { CdpGate } = await import("../../src/web/control/gate.js");
    const { KV_NS } = await import("../../src/web/control/session.js");
    const { popupsKey } = await import("../../src/web/control/popups.js");
    const { FakeBackend } = await import("../helpers/fake-backend.js");
    const core = await daemon();

    // No browser control (a hub, or a daemon that did not start it).
    const off = io(core);
    expect(await runCli(["browser", "popups", "reset"], off.io)).toBe(1);
    expect(off.err()).toContain("browser control");

    const backend = new FakeBackend();
    const offline = new FakeBackend();
    offline.browserId = "offline-browser";
    offline.up = false;
    const sessions = new ControlSessions(core, () => backend, { backendOf: (id) => (id === offline.browserId && offline.up ? offline : undefined) });
    stops.push(() => sessions.close());
    const { makeControl } = await import("../../src/web/control/diagnose.js");
    core.control = makeControl(core, new CdpGate(core, () => undefined), sessions);
    await core.kv.set(KV_NS, popupsKey(backend.browserId), JSON.stringify({ sites: [{ site: "example.com" }, { site: "example.net" }] }));
    await core.kv.set(KV_NS, popupsKey(offline.browserId), JSON.stringify({ sites: [{ site: "example.org" }] }));
    const t = io(core);
    expect(await runCli(["browser", "popups", "reset"], t.io)).toBe(0);
    expect(t.out()).toContain("Cleared pop-up permission for 3 sites.");
    expect(t.out()).toContain("Cleared now in 1 browser; 1 browser that is not connected is cleared when it next connects.");
    expect(backend.calls.filter((c) => c.startsWith("clearPopups"))).toHaveLength(1);
    expect(core.kv.get(KV_NS, popupsKey(backend.browserId))).toBeUndefined();
    expect(JSON.parse(core.kv.get(KV_NS, popupsKey(offline.browserId))!)).toEqual({ sites: [], reset: true });
    expect((await core.audit.query({})).some((r) => r.tool === "cli_browser_popups_reset")).toBe(true);

    const again = io(core);
    expect(await runCli(["browser", "popups", "reset", "--json"], again.io)).toBe(0);
    expect(JSON.parse(again.out())).toMatchObject({ cleared: 0, browsers_now: 0, browsers_pending: 1 });
    expect(await runCli(["browser", "popups", "list"], io(core).io)).toBe(2);
  });
});

describe("sonbal browser status --cdp, restart and cdp", () => {
  async function withControl(): Promise<{ core: Core; backend: InstanceType<typeof import("../helpers/fake-backend.js").FakeBackend>; sessions: import("../../src/web/control/sessions.js").ControlSessions; gate: import("../../src/web/control/gate.js").CdpGate }> {
    const { ControlSessions } = await import("../../src/web/control/sessions.js");
    const { CdpGate } = await import("../../src/web/control/gate.js");
    const { makeControl } = await import("../../src/web/control/diagnose.js");
    const { FakeBackend } = await import("../helpers/fake-backend.js");
    const core = await daemon();
    const backend = new FakeBackend();
    backend.answer("Runtime.evaluate", () => ({ result: { type: "string", value: "visible" } }));
    const sessions = new ControlSessions(core, () => backend);
    stops.push(() => sessions.close());
    const gate = new CdpGate(core, (s) => sessions.bySecret(s));
    await gate.listen();
    stops.push(() => gate.close());
    core.control = makeControl(core, gate, sessions);
    return { core, backend, sessions, gate };
  }

  it("without browser control they say why and do nothing", async () => {
    const core = await daemon();
    for (const argv of [["browser", "status", "--cdp"], ["browser", "restart"], ["browser", "cdp"]]) {
      const t = io(core);
      expect(await runCli(argv, t.io)).toBe(1);
      expect(t.err()).toContain("browser control");
    }
  });

  it("status --cdp prints the gate, each session with its tabs, the cause per tab and the next steps; --json has the same; no secret", async () => {
    const { core, backend, sessions, gate } = await withControl();
    const a = await sessions.open({ client: "local|claude-code", name: "default" });
    await a.openTab("https://work.example/");
    backend.answer("Runtime.evaluate", () => ({ result: { type: "string", value: "hidden" } }));
    const t = io(core);
    expect(await runCli(["browser", "status", "--cdp"], t.io)).toBe(0);
    const text = t.out();
    expect(text).toContain(`CDP gate: listening on 127.0.0.1:${gate.port}`);
    expect(text).toContain("Browser: Chrome 157 (your browser)");
    expect(text).toMatch(/Extension \(Chrome 157 \(your browser\)\): connected, last signal \d+ s ago/);
    expect(text).toContain("Sessions (1):");
    expect(text).toMatch(/default \(local\|claude-code\): 1 tab/);
    expect(text).toMatch(/tab \d+ {2}hidden {2}https:\/\/work\.example\//);
    expect(text).toContain("visibilityState: hidden (the window is covered or minimized)");
    expect(text).toContain("browser_tabs show");
    expect(text).not.toContain(a.secret);
    const j = io(core);
    expect(await runCli(["browser", "status", "--cdp", "--json"], j.io)).toBe(0);
    const data = JSON.parse(j.out()) as { gate: { port: number }; sessions: { name: string; diagnosis: { tabs: { state: string }[] } }[] };
    expect(data.gate.port).toBe(gate.port);
    expect(data.sessions[0]).toMatchObject({ name: "default", diagnosis: { tabs: [{ state: "hidden" }] } });
    expect(j.out()).not.toContain(a.secret);
    // The plain status still shows the dedicated browser and the extension.
    const plain = io(core);
    expect(await runCli(["browser", "status"], plain.io)).toBe(0);
    expect(plain.out()).not.toContain("CDP gate");
  });

  it("status --cdp is redacted: a registered secret in a tab address is masked in both the text and --json", async () => {
    const { core, sessions } = await withControl();
    core.redactor.register("cdp-status-secret-4821");
    const a = await sessions.open({ client: "local|claude-code", name: "default" });
    await a.openTab("https://work.example/?t=cdp-status-secret-4821");
    const t = io(core);
    expect(await runCli(["browser", "status", "--cdp"], t.io)).toBe(0);
    expect(t.out()).not.toContain("cdp-status-secret-4821");
    const j = io(core);
    expect(await runCli(["browser", "status", "--cdp", "--json"], j.io)).toBe(0);
    expect(j.out()).not.toContain("cdp-status-secret-4821");
  });

  it("restart refuses while a session's call runs and works with --force; --extension reports the reconnect", async () => {
    const { core, backend, sessions } = await withControl();
    const a = await sessions.open({ client: "local|claude-code", name: "default" });
    await a.openTab("https://work.example/");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    void core.queue.run(`control|${a.id}`, { label: "call_busy" }, () => held);
    const no = io(core);
    expect(await runCli(["browser", "restart", "--relay"], no.io)).toBe(1);
    expect(no.err()).toContain("session default has a call running (call_busy); use --force");
    const yes = io(core);
    expect(await runCli(["browser", "restart", "--relay", "--force"], yes.io)).toBe(0);
    expect(yes.out()).toContain("Closed 0 gate clients");
    const ext = io(core);
    expect(await runCli(["browser", "restart", "--extension", "--force"], ext.io)).toBe(0);
    expect(backend.reloaded).toBe(1);
    expect(ext.out()).toContain("The browser extension was told to reload and connected again; 1 session");
    expect((await core.audit.query({})).some((r) => r.tool === "cli_browser_restart")).toBe(true);
    release();
  });

  it("cdp prints the session's real ws address, which the gate accepts; the secret is masked everywhere else and in no log or audit", async () => {
    const { CdpClient } = await import("../helpers/cdp-client.js");
    const { sessionId } = await import("../../src/web/control/session.js");
    const { core, sessions, gate } = await withControl();
    const t = io(core);
    expect(await runCli(["browser", "cdp"], t.io)).toBe(0);
    const url = /ws:\/\/127\.0\.0\.1:\d+\/cdp\/[A-Za-z0-9_-]{43}\/devtools\/browser/.exec(t.out())?.[0];
    expect(url).toBeDefined();
    const s = sessions.get({ client: "cli|cli", name: "default" })!;
    expect(s.id).toBe(sessionId({ client: "cli|cli", name: "default" }));
    expect(url).toBe(gate.endpoint(s.secret).ws);
    // The secret is in the redactor: anything that goes through it shows ***.
    expect(core.redactor.redact(url!)).not.toContain(s.secret);
    const c = await CdpClient.connect(url!);
    try { expect(await c.send("Target.getTargets")).toEqual({ targetInfos: [] }); } finally { c.close(); }
    // --json, another name, and the same address again for the same name.
    const j = io(core);
    expect(await runCli(["browser", "cdp", "--session", "second", "--json"], j.io)).toBe(0);
    const other = JSON.parse(j.out()) as { session: string; endpoint: string };
    expect(other.session).toBe("second");
    expect(other.endpoint).toBe(gate.endpoint(sessions.get({ client: "cli|cli", name: "second" })!.secret).ws);
    const again = io(core);
    expect(await runCli(["browser", "cdp"], again.io)).toBe(0);
    expect(again.out()).toContain(url!);
    // Never in the log or the audit.
    const { readAll } = await import("../helpers/test-core.js");
    const audit = JSON.stringify(await core.audit.query({}));
    for (const secret of [s.secret, sessions.get({ client: "cli|cli", name: "second" })!.secret]) {
      expect(readAll(core.paths.logs)).not.toContain(secret);
      expect(audit).not.toContain(secret);
    }
    expect(JSON.parse(audit).some((r: { tool: string }) => r.tool === "cli_browser_cdp")).toBe(true);
  });

  it("cdp gives a session's note once: on standard error (the address alone on standard output), in --json as notes", async () => {
    const { core, sessions } = await withControl();
    const first = io(core);
    expect(await runCli(["browser", "cdp"], first.io)).toBe(0);
    sessions.get({ client: "cli|cli", name: "default" })!.addNote("The dedicated browser window opened in front of other windows.");
    const t = io(core);
    expect(await runCli(["browser", "cdp"], t.io)).toBe(0);
    expect(t.out().trim()).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/cdp\/[A-Za-z0-9_-]{43}\/devtools\/browser\S*$/);
    expect(t.err()).toBe("The dedicated browser window opened in front of other windows.\n");
    const again = io(core);
    expect(await runCli(["browser", "cdp"], again.io)).toBe(0);
    expect(again.err()).toBe("");
    sessions.get({ client: "cli|cli", name: "default" })!.addNote("a note");
    const j = io(core);
    expect(await runCli(["browser", "cdp", "--json"], j.io)).toBe(0);
    expect(JSON.parse(j.out())).toMatchObject({ session: "default", notes: ["a note"] });
    expect(j.err()).toBe("");
  });

  it("events lists the CLI session's event log (redacted, --since, --json) and opens no session", async () => {
    const { core, sessions } = await withControl();
    const none = io(core);
    expect(await runCli(["browser", "events"], none.io)).toBe(1);
    expect(none.err()).toContain('No browser session "default" is open for the command line');
    expect(sessions.list()).toEqual([]);
    expect(await runCli(["browser", "cdp"], io(core).io)).toBe(0);
    const s = sessions.get({ client: "cli|cli", name: "default" })!;
    s.report("popup.blocked", { tabId: 4, url: "http://b.example/", frameUrl: "http://a.example/", userGesture: false });
    s.report("dialog.closed", { tabId: 4, dialog: "d1", answered: `accept (${s.secret})` });
    const t = io(core);
    expect(await runCli(["browser", "events"], t.io)).toBe(0);
    expect(t.out()).toContain('1  popup.blocked (tab 4) {"url":"http://b.example/","frameUrl":"http://a.example/","userGesture":false}');
    expect(t.out()).toContain("2  dialog.closed (tab 4)");
    expect(t.out()).not.toContain(s.secret);
    const j = io(core);
    expect(await runCli(["browser", "events", "--since", "1", "--json"], j.io)).toBe(0);
    const data = JSON.parse(j.out()) as { last: number; events: { seq: number; kind: string }[] };
    expect(data.last).toBe(2);
    expect(data.events.map((e) => [e.seq, e.kind])).toEqual([[2, "dialog.closed"]]);
    const bad = io(core);
    expect(await runCli(["browser", "events", "--since", "x"], bad.io)).toBe(1);
    expect(bad.err()).toContain("--since needs the seq of an event");
  });
});

describe("sonbal web rests", () => {
  it("lists the hosts this network rests on, and clears one or all of them", async () => {
    const { BlockRests, pcNetwork, SELF_NETWORK } = await import("../../src/web/block-rest.js");
    const core = await daemon();
    const empty = io(core);
    expect(await runCli(["web", "rests"], empty.io)).toBe(0);
    expect(empty.out()).toContain("No site rests");

    const rests = BlockRests.of(core);
    await rests.start(SELF_NETWORK, "shop.example.com", "it answered 403: This IP address is blocked").saved;
    await rests.start(pcNetwork("pc1"), "shop.example.com", "it answered 403: test").saved;
    await rests.start(SELF_NETWORK, "api.example.org", "it answered 429 twice within 10 min without Retry-After").saved;
    const list = io(core);
    expect(await runCli(["web", "rests"], list.io)).toBe(0);
    expect(list.out()).toMatch(/shop\.example\.com {2}this network {2}until .+ {2}it answered 403: This IP address is blocked/);
    expect(list.out()).toMatch(/shop\.example\.com {2}PC pc1/);
    expect(list.out()).toContain("api.example.org");
    const j = io(core);
    expect(await runCli(["web", "rests", "--json"], j.io)).toBe(0);
    expect(JSON.parse(j.out()).rests).toHaveLength(3);

    const one = io(core);
    expect(await runCli(["web", "rests", "clear", "SHOP.example.com"], one.io)).toBe(0);
    expect(one.out()).toContain("Cleared 2 rests on shop.example.com.");
    expect(rests.active(SELF_NETWORK, "shop.example.com")).toBeUndefined();
    expect(rests.active(pcNetwork("pc1"), "shop.example.com")).toBeUndefined();
    expect(rests.active(SELF_NETWORK, "api.example.org")).toBeDefined();

    const all = io(core);
    expect(await runCli(["web", "rests", "clear"], all.io)).toBe(0);
    expect(all.out()).toContain("Cleared 1 rest.");
    expect(rests.active(SELF_NETWORK, "api.example.org")).toBeUndefined();
    expect((await core.audit.query({})).some((r) => r.tool === "cli_web_rests_clear")).toBe(true);

    const bad = io(core);
    expect(await runCli(["web", "rests", "forget"], bad.io)).not.toBe(0);
    expect(bad.err()).toContain("web rests [clear [<host>]]");
  });

  it("on a hub, clearing says that rests attached PCs hold are cleared on those PCs", async () => {
    const { BlockRests, SELF_NETWORK } = await import("../../src/web/block-rest.js");
    const { JobHub } = await import("../../src/server/jobs.js");
    const core = await daemon();
    core.nodeJobs = new JobHub({ clock: core.clock });
    await BlockRests.of(core).start(SELF_NETWORK, "shop.example.com", "it answered 403: test").saved;
    const t = io(core);
    expect(await runCli(["web", "rests", "clear", "shop.example.com"], t.io)).toBe(0);
    expect(t.out()).toContain("Cleared 1 rest on shop.example.com.");
    expect(t.out()).toContain("Rests that attached PCs hold on their own networks are cleared on those PCs (`sonbal web rests clear` there).");
  });
});
