// Installing and updating the extension's files (the daemon's copy in <home>/extension and the port file), the reload of
// an extension running older files, the pending list's events and cap, and the wait for a newly loaded extension.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SpawnOptions } from "node:child_process";
import { VERSION } from "../../../src/version.js";
import type { ExtensionHub, ExtensionStatus } from "../../../src/web/extension/hub.js";
import { MAX_PENDING } from "../../../src/web/extension/hub.js";
import {
  dialogToken, extensionSource, freshDialogToken, extensionView, installGuide, isBuildId, openExtensionsPage, readBuild, STARTED_NOT_CONNECTED, syncExtension, waitForNewConnection,
} from "../../../src/web/extension/install.js";
import { CLOSE, DAEMON_FILE } from "../../../src/web/extension/protocol.js";
import { DIALOG_KEY_SLOT, DIALOG_TOKEN_SLOT, isDialogToken } from "../../../src/web/extension/wire.js";
import { CHROME, closeFakeExtensions, EDGE, helloExtension, pairExtension, serveHub } from "../../helpers/fake-extension.js";
import { fakeClock } from "../../helpers/clock.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

const OLD = "0.1.0+aaaaaaaaaaaa";
const NEW = "0.1.0+bbbbbbbbbbbb";
const quiet = { info: () => {} };

/** A built extension folder with `build`. */
function built(build: string, files: Record<string, string> = {}): string {
  const dir = tmpDir("ext-src-");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, version: "0.1.0", build }));
  writeFileSync(join(dir, "background.js"), `// ${build}`);
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), body);
  }
  writeFileSync(join(dir, "build.json"), JSON.stringify({ build }) + "\n");
  return dir;
}

const port = (dir: string): unknown => JSON.parse(readFileSync(join(dir, DAEMON_FILE), "utf8"));
/** A handshake secret as the hub makes one (32 bytes, base64url). */
const SECRET = "c2VjcmV0LWZvci10ZXN0cy1vbmx5LTMyLWJ5dGVzLi4";

describe("build ids", () => {
  it("are the version, +, and 12 hex digits; a manifest version alone is not one", () => {
    expect(isBuildId(OLD)).toBe(true);
    expect(isBuildId("0.1.0")).toBe(false);
    expect(isBuildId("0.1.0+xyz")).toBe(false);
    expect(isBuildId(undefined)).toBe(false);
  });
});

describe("the dialog token", () => {
  it("is made once (24 hex digits, no product name), kept in the home and the same for every later copy; a damaged file gets a new one", () => {
    const file = join(tmpDir("ext-token-"), "state", "extension-token");
    const t = dialogToken(file);
    expect(isDialogToken(t)).toBe(true);
    expect(dialogToken(file)).toBe(t);
    expect(readFileSync(file, "utf8").trim()).toBe(t);
    expect(dialogToken(join(tmpDir("ext-token-"), "t"))).not.toBe(t);   // per install
    writeFileSync(file, "sonbal-read\n");
    const again = dialogToken(file);
    expect(isDialogToken(again)).toBe(true);
    expect(again).not.toBe(t);
    // A home where it cannot be kept still gets a token for this copy (never a throw that would stop the extension's sync).
    const blocked = join(tmpDir("ext-token-"), "file");
    writeFileSync(blocked, "");
    expect(isDialogToken(dialogToken(join(blocked, "state", "extension-token")))).toBe(true);
  });

  it("fills every slot in the scripts it copies, first copy and update alike; other files and a copy without a token are left as built", () => {
    const token = "0123456789abcdef01234567";
    const slot = (build: string): Record<string, string> => ({
      "dialogs.js": `(() => { const t = "${DIALOG_TOKEN_SLOT}"; const k = "${DIALOG_KEY_SLOT}"; })();`,
      "notes.txt": DIALOG_TOKEN_SLOT,
      "background.js": `// ${build} ${DIALOG_TOKEN_SLOT}`,
    });
    const dir = join(tmpDir("ext-home-"), "extension");
    syncExtension({ source: built(OLD, slot(OLD)), dir, port: 7001, secret: SECRET, log: quiet, token });
    expect(readFileSync(join(dir, "dialogs.js"), "utf8")).toBe(`(() => { const t = "${token}"; const k = "_${token.slice(-12)}"; })();`);
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe(`// ${readBuild(dir)} ${token}`);
    expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe(DIALOG_TOKEN_SLOT);
    syncExtension({ source: built(NEW, slot(NEW)), dir, port: 7001, secret: SECRET, log: quiet, token });
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe(`// ${readBuild(dir)} ${token}`);
    expect(readFileSync(join(dir, "dialogs.js"), "utf8")).not.toContain(DIALOG_TOKEN_SLOT);
    const bare = join(tmpDir("ext-home-"), "extension");
    syncExtension({ source: built(OLD, slot(OLD)), dir: bare, port: 7001, secret: SECRET, log: quiet });
    expect(readFileSync(join(bare, "background.js"), "utf8")).toBe(`// ${OLD} ${DIALOG_TOKEN_SLOT}`);
  });
});

describe("the token changes at each daemon start", () => {
  const slot = (build: string): Record<string, string> => ({ "dialogs.js": `const t = "${DIALOG_TOKEN_SLOT}";`, "background.js": `// ${build} ${DIALOG_TOKEN_SLOT}` });

  it("freshDialogToken makes a different valid token each time", () => {
    const a = freshDialogToken(), b = freshDialogToken();
    expect(isDialogToken(a) && isDialogToken(b)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("two starts with different tokens: the installed scripts carry the second token and the installed build changes, the files with it", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const tokenFile = join(home, "state", "extension-token");
    const source = built(OLD, slot(OLD));
    const t1 = freshDialogToken(), t2 = freshDialogToken();
    const first = syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t1, tokenFile });
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(t1);
    const second = syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t2, tokenFile });
    expect(second.copied).toBe(true);
    expect(second.previous).toBe(first.build);
    expect(second.build).not.toBe(first.build);
    expect(isBuildId(second.build)).toBe(true);
    expect(readBuild(dir)).toBe(second.build);
    expect(readFileSync(join(dir, "dialogs.js"), "utf8")).toBe(`const t = "${t2}";`);
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe(`// ${second.build} ${t2}`);   // the build the extension reports is the installed one
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(t2);
    // The same token again (a command that installs without rotating): nothing is copied.
    expect(syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t2, tokenFile })).toMatchObject({ copied: false, build: second.build });
  });

  it("writes the token file after the scripts and before build.json", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const tokenFile = join(home, "state", "extension-token");
    const order: string[] = [];
    const spy = (file: string, data: string | Buffer): void => { order.push(basename(file)); writeFileSync(file, data); };
    syncExtension({ source: built(OLD, slot(OLD)), dir, port: 7001, secret: SECRET, log: quiet, token: freshDialogToken(), tokenFile, write: spy });
    expect(order.indexOf("extension-token")).toBeGreaterThan(order.indexOf("dialogs.js"));
    expect(order.indexOf("extension-token")).toBeLessThan(order.indexOf("build.json"));
  });

  it("a token that cannot be kept marks no finished copy, so the next sync copies again", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const tokenFile = join(home, "state", "extension-token");
    const source = built(OLD, slot(OLD));
    const t1 = freshDialogToken(), t2 = freshDialogToken();
    const first = syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t1, tokenFile });
    const failing = (file: string, data: string | Buffer): void => {
      if (basename(file) === "extension-token") throw new Error("read-only");
      writeFileSync(file, data);
    };
    syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t2, tokenFile, write: failing });
    expect(first.copied).toBe(true);
    expect(readBuild(dir)).toBeUndefined();
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(t1);
    // A later install with the kept token copies again, so the scripts agree on one token.
    expect(syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: t1, tokenFile }).copied).toBe(true);
    expect(readFileSync(join(dir, "dialogs.js"), "utf8")).toBe(`const t = "${t1}";`);
  });
});

describe("syncExtension", () => {
  it("copies the files when the installed build differs, and always rewrites the port file", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const logs: string[] = [];
    const log = { info: (m: string) => { logs.push(m); } };

    const first = syncExtension({ source: built(OLD, { "sub/x.js": "x" }), dir, port: 7001, secret: SECRET, log });
    expect(first).toMatchObject({ copied: true, build: OLD, port_written: true });
    expect(readBuild(dir)).toBe(OLD);
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe(`// ${OLD}`);
    expect(existsSync(join(dir, "sub", "x.js"))).toBe(true);
    expect(port(dir)).toEqual({ port: 7001, secret: SECRET });

    // The same build: nothing copied (a local edit stays), the port is written again.
    writeFileSync(join(dir, "background.js"), "edited");
    const same = syncExtension({ source: built(OLD), dir, port: 7002, secret: SECRET, log });
    expect(same).toMatchObject({ copied: false, build: OLD, port_written: true });
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe("edited");
    expect(port(dir)).toEqual({ port: 7002, secret: SECRET });

    // A newer build: copied, a file the new build no longer has is removed, the port file stays.
    const next = syncExtension({ source: built(NEW), dir, port: 7003, secret: SECRET, log });
    expect(next).toMatchObject({ copied: true, build: NEW, previous: OLD });
    expect(readBuild(dir)).toBe(NEW);
    expect(readFileSync(join(dir, "background.js"), "utf8")).toBe(`// ${NEW}`);
    expect(existsSync(join(dir, "sub", "x.js"))).toBe(false);
    expect(port(dir)).toEqual({ port: 7003, secret: SECRET });
    expect(logs.some((m) => m.includes(`installed the`) && m.includes(`(was ${OLD})`))).toBe(true);
  });

  it("writes the port file with the secret it is given, readable by the user only where modes exist", () => {
    const dir = join(tmpDir("ext-home-"), "extension");
    const other = "b3RoZXItc2VjcmV0LWZvci10ZXN0cy0zMi1ieXRlcy4u";
    syncExtension({ source: built(OLD), dir, port: 7001, secret: SECRET, log: quiet });   // the first copy (staging)
    if (process.platform !== "win32") expect(statSync(join(dir, DAEMON_FILE)).mode & 0o777).toBe(0o600);
    syncExtension({ source: built(OLD), dir, port: 7001, secret: other, log: quiet });    // the next start: a new secret
    expect(port(dir)).toEqual({ port: 7001, secret: other });
    if (process.platform !== "win32") expect(statSync(join(dir, DAEMON_FILE)).mode & 0o777).toBe(0o600);
  });

  it("without built files does nothing but say so, and still writes the port into a folder installed before", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const logs: string[] = [];
    const none = syncExtension({ source: undefined, dir, port: 7001, secret: SECRET, log: { info: (m) => { logs.push(m); } } });
    expect(none).toMatchObject({ copied: false, port_written: false });
    expect(none.build).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    expect(logs[0]).toContain("dist/extension");

    syncExtension({ source: built(OLD), dir, port: 7001, secret: SECRET, log: quiet });
    const later = syncExtension({ source: undefined, dir, port: 7009, secret: SECRET, log: quiet });
    expect(later).toMatchObject({ copied: false, build: OLD, port_written: true });
    expect(port(dir)).toEqual({ port: 7009, secret: SECRET });
  });
});

describe("syncExtension: the first copy", () => {
  it("goes through a staging folder: a copy that fails midway leaves no extension folder (and the next one cleans up)", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    const source = built(OLD, { "a.js": "a", "b.js": "b" });
    let writes = 0;
    const failing = (file: string, data: string | Buffer): void => {
      if (++writes === 2) throw new Error("disk full");
      writeFileSync(file, data);
    };
    expect(() => syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, write: failing })).toThrow("disk full");
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(home)).toEqual([]);

    // A staging folder a crash left behind is removed by the next sync, which then installs the whole build.
    mkdirSync(join(home, "extension.tmp-dead"));
    writeFileSync(join(home, "extension.tmp-dead", "background.js"), "half");
    expect(syncExtension({ source, dir, port: 7002, secret: SECRET, log: quiet })).toMatchObject({ copied: true, build: OLD, port_written: true });
    expect(readdirSync(home)).toEqual(["extension"]);
    expect(readdirSync(dir).sort()).toEqual(["a.js", "b.js", "background.js", "build.json", "manifest.json", DAEMON_FILE].sort());
    expect(port(dir)).toEqual({ port: 7002, secret: SECRET });
  });

  it("an update cut off midway keeps the old build.json, so the next sync copies again", () => {
    const home = tmpDir("ext-home-");
    const dir = join(home, "extension");
    syncExtension({ source: built(OLD), dir, port: 7001, secret: SECRET, log: quiet });
    const source = built(NEW);
    let writes = 0;
    const failing = (file: string, data: string | Buffer): void => {
      if (++writes === 2) throw new Error("disk full");
      writeFileSync(file, data);
    };
    expect(() => syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, write: failing })).toThrow("disk full");
    expect(readBuild(dir)).toBe(OLD);
    expect(syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet })).toMatchObject({ copied: true, build: NEW, previous: OLD });
  });
});

describe("extensionSource", () => {
  it("is extension/ next to the daemon bundle, when it holds a build", () => {
    const dist = tmpDir("dist-");
    const bundle = pathToFileURL(join(dist, "daemon.mjs")).href;
    expect(extensionSource(bundle)).toBeUndefined();
    const ext = join(dist, "extension");
    mkdirSync(ext);
    writeFileSync(join(ext, "manifest.json"), "{}");
    writeFileSync(join(ext, "build.json"), JSON.stringify({ build: OLD }));
    expect(extensionSource(bundle)).toBe(ext);
  });

  it("from source is the repo's dist/extension", () => {
    const repo = tmpDir("repo-");
    const mod = pathToFileURL(join(repo, "src", "web", "extension", "install.ts")).href;
    expect(extensionSource(mod)).toBeUndefined();
    const ext = join(repo, "dist", "extension");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "manifest.json"), "{}");
    writeFileSync(join(ext, "build.json"), JSON.stringify({ build: NEW }));
    expect(extensionSource(mod)).toBe(ext);
  });
});

describe("installGuide", () => {
  it("says file access is on for an unpacked extension, what the gate still refuses, and what turning it off changes (spec 9.5 correction, gap 30)", () => {
    const en = installGuide("en", "/x", "chrome://extensions").fileAccess;
    expect(en).toMatch(/"Allow access to file URLs" on for an unpacked extension/);
    expect(en).toMatch(/drive file: pages/);
    expect(en).toMatch(/still refuses the Sonbal home, \/proc and the master key file/);
    expect(en).toMatch(/Turning it off .* keeps every file: page away from the extension; uploads then go through the page \(50 MB in all\)/);
    expect(en).not.toMatch(/[Ll]eave it off|unless you need it/);
    const ko = installGuide("ko", "/x", "chrome://extensions").fileAccess;
    expect(ko).toContain("파일 URL에 대한 액세스 허용");
    expect(ko).toContain("/proc");
    expect(ko).toContain("50 MB");
  });

  it("says an update needs the extension reloaded, and that a new permission such as clipboardWrite applies only after it", () => {
    const en = installGuide("en", "/x", "chrome://extensions");
    expect(en.update).toMatch(/reload/i);
    expect(en.update).toContain("chrome://extensions");
    expect(en.update).toContain("clipboardWrite");
    expect(en.permissions.join(" ")).toContain("clipboardWrite");
    const ko = installGuide("ko", "/x", "edge://extensions");
    expect(ko.update).toContain("edge://extensions");
    expect(ko.update).toContain("clipboardWrite");
    expect(ko.update).toContain("다시 불러");
  });

  it("on macOS says how to reach the dot folder in the picker; elsewhere the plain step", () => {
    const dir = "/Users/someone/.sonbal/extension";
    for (const lang of ["en", "ko"] as const) {
      const mac = installGuide(lang, dir, "chrome://extensions", "darwin").steps[2];
      expect(mac).toContain(dir);
      expect(mac).toContain("Cmd+Shift+.");
      expect(mac).toContain("Cmd+Shift+G");
      for (const other of ["win32", "linux"] as const) expect(installGuide(lang, dir, "chrome://extensions", other).steps[2]).not.toContain("Cmd+");
    }
  });
});

describe("openExtensionsPage", () => {
  it("starts the browser with only the extensions page as argument, detached, without the daemon's variables", () => {
    const calls: Array<{ file: string; args: readonly string[]; o: SpawnOptions }> = [];
    const spawn = (file: string, args: readonly string[], o: SpawnOptions) => { calls.push({ file, args, o }); return { on: () => {}, unref: () => {} }; };
    expect(openExtensionsPage({ path: "/x/chrome", kind: "chrome" }, { spawn, env: { PATH: "/bin", SONBAL_MASTER_KEY: "k" } })).toBe("chrome://extensions");
    expect(openExtensionsPage({ path: "/x/msedge", kind: "edge" }, { spawn, env: {} })).toBe("edge://extensions");
    expect(calls[0]).toMatchObject({ file: "/x/chrome", args: ["chrome://extensions"], o: { detached: true, env: { PATH: "/bin" } } });
    expect(calls[0]!.o.env).not.toHaveProperty("SONBAL_MASTER_KEY");
    expect(calls[1]!.args).toEqual(["edge://extensions"]);
  });
});

describe("the hub and the installed build", () => {
  let core: Awaited<ReturnType<typeof testCore>>;
  let hub: ExtensionHub;
  let served: Awaited<ReturnType<typeof serveHub>>;
  const install = (build: string): void => {
    mkdirSync(core.paths.extensionDir, { recursive: true });
    writeFileSync(join(core.paths.extensionDir, "build.json"), JSON.stringify({ build }));
  };

  beforeEach(async () => {
    core = await testCore({ clock: fakeClock() });
    hub = core.extension;
    served = await serveHub(hub);
  });
  afterEach(async () => {
    closeFakeExtensions();
    await core.close();
    await served.stop();
  });

  it("welcomes with the installed build, or the version when none is installed", async () => {
    const a = await pairExtension(served, { build: OLD });
    expect(a.first).toMatchObject({ op: "welcome", build: VERSION });
    install(NEW);
    const b = await helloExtension(served, { build: NEW, token: a.first.token });
    expect(b.first).toMatchObject({ op: "welcome", build: NEW });
  });

  it("tells a paired extension with an older build to reload, once per installed build (no loop)", async () => {
    const a = await pairExtension(served, { build: OLD });
    const token = a.first.token as string;
    install(NEW);
    const b = await helloExtension(served, { build: OLD, token });
    expect(b.first).toEqual({ op: "reload" });
    expect(await b.closed).toBe(1000);
    // Files loaded from another folder still say the old build: told once, then taken as they are.
    const c = await helloExtension(served, { build: OLD, token });
    expect(c.first).toMatchObject({ op: "welcome", build: NEW });
    // The newer build connects normally.
    const d = await helloExtension(served, { build: NEW, token });
    expect(d.first).toMatchObject({ op: "welcome" });
  });

  it("never reloads when the installed build is unknown or the hello build is not a build id", async () => {
    const a = await pairExtension(served, { build: OLD });
    const token = a.first.token as string;
    // No build.json installed.
    expect((await helloExtension(served, { build: OLD, token })).first).toMatchObject({ op: "welcome" });
    // An installed build.json that is not a build id.
    mkdirSync(core.paths.extensionDir, { recursive: true });
    writeFileSync(join(core.paths.extensionDir, "build.json"), JSON.stringify({ build: "0.1.0" }));
    expect((await helloExtension(served, { build: OLD, token })).first).toMatchObject({ op: "welcome", build: VERSION });
    // A source checkout's extension (the manifest version): no reload.
    install(NEW);
    expect((await helloExtension(served, { build: "0.1.0", token })).first).toMatchObject({ op: "welcome", build: NEW });
  });

  it("an extension running the files of the last start is told to reload when only the token changed", async () => {
    const dir = core.paths.extensionDir;
    const source = built(OLD, { "background.js": `// ${OLD}` });
    const first = syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: freshDialogToken() });
    const a = await pairExtension(served, { build: first.build! });
    expect(hub.reloadOutdated()).toEqual([]);
    const second = syncExtension({ source, dir, port: 7001, secret: SECRET, log: quiet, token: freshDialogToken() });
    expect(second.copied).toBe(true);
    expect(hub.reloadOutdated()).toEqual([hub.connected()[0]!.pairing.id]);
    expect(await a.next()).toEqual({ op: "reload" });
  });

  it("reloadOutdated tells connected extensions with another build, once", async () => {
    const a = await pairExtension(served, { build: OLD });
    expect(hub.reloadOutdated()).toEqual([]);   // nothing installed: unknown
    install(NEW);
    const id = hub.connected()[0]!.pairing.id;
    expect(hub.reloadOutdated()).toEqual([id]);
    expect(await a.next()).toEqual({ op: "reload" });
    expect(hub.reloadOutdated()).toEqual([]);
  });

  it("emits pending_closed when a waiting extension is accepted", async () => {
    await pairExtension(served, { build: OLD });
    const events: ExtensionStatus[] = [];
    hub.onStatus((e) => events.push(e));
    const b = await helloExtension(served, { build: OLD, browser: EDGE });
    expect(b.first).toEqual({ op: "pending" });
    const key = hub.pending()[0]!.key;
    expect(hub.accept(key)).toBeDefined();
    expect(events.map((e) => e.type)).toEqual(["pending", "pending_closed", "connected"]);
    expect(events[1]).toEqual({ type: "pending_closed", key });
  });

  it(`keeps at most ${MAX_PENDING} waiting extensions, closing the oldest first`, async () => {
    await pairExtension(served, { build: OLD });
    const clock = core.clock as ReturnType<typeof fakeClock>;
    const waiting = [];
    for (let i = 0; i < MAX_PENDING; i++) {
      clock.advance(1000);
      waiting.push(await helloExtension(served, { build: OLD, browser: EDGE }));
    }
    const oldest = hub.pending().sort((x, y) => x.at - y.at)[0]!.key;
    const closedKeys: string[] = [];
    hub.onStatus((e) => { if (e.type === "pending_closed") closedKeys.push(e.key); });
    clock.advance(1000);
    const extra = await helloExtension(served, { build: OLD, browser: CHROME });
    expect(extra.first).toEqual({ op: "pending" });
    expect(hub.pending()).toHaveLength(MAX_PENDING);
    expect(hub.pending().some((p) => p.key === oldest)).toBe(false);
    expect(closedKeys).toEqual([oldest]);
    expect(await waiting[0]!.closed).toBe(CLOSE.tooManyPending);
  });

  it("waits for the first connection of an extension that was not connected when the install began", async () => {
    const a = await pairExtension(served, { build: OLD });
    const already = new Set(hub.connected().map((c) => c.pairing.id));
    const since = core.clock.now();
    // The one already connected does not count, even when it reconnects.
    const pending = waitForNewConnection(hub, { since, already, ms: 3000 });
    await helloExtension(served, { build: OLD, token: a.first.token });
    hub.pairings.openAutoAccept();
    await helloExtension(served, { build: OLD, browser: EDGE });
    expect((await pending)?.pairing.name).toBe("Edge 140");
    expect(await waitForNewConnection(hub, { since: core.clock.now() + 1, already: new Set(), ms: 50 })).toBeUndefined();
    // One told to reload counts when it connects again.
    const id = hub.pairings.list().find((p) => p.name === "Chrome 157")!.id;
    const back = waitForNewConnection(hub, { since: core.clock.now(), already: new Set([id]), reloading: new Set([id]), ms: 3000 });
    await helloExtension(served, { build: OLD, token: a.first.token });
    expect((await back)?.pairing.id).toBe(id);
  });

  it("the view says when the last wait started the browser and the extension still did not connect", async () => {
    const f = await pairExtension(served, { build: OLD });
    const id = hub.connected()[0]!.pairing.id;
    const view = () => extensionView(hub, { dir: core.paths.extensionDir, port: 7000 });
    expect(view()).toMatchObject({ port: 7000, pairings: [{ id, name: "Chrome 157", connected: true, pinned: false }], pending: [] });
    expect(view().outcome).toBeUndefined();
    f.ws.close();
    await f.closed;
    hub.noteWait(id, false, false);
    expect(view().outcome).toBeUndefined();   // not started: the read said so in its own step
    hub.noteWait(id, true, false);
    expect(view().outcome).toBe(STARTED_NOT_CONNECTED);
    // Connected again: the outcome is old news.
    await helloExtension(served, { build: OLD, token: f.first.token });
    expect(view().outcome).toBeUndefined();
  });

  it("drops a waiting extension whose socket goes away, with pending_closed", async () => {
    await pairExtension(served, { build: OLD });
    const b = await helloExtension(served, { build: OLD, browser: EDGE });
    expect(hub.pending()).toHaveLength(1);
    const events: string[] = [];
    hub.onStatus((e) => events.push(e.type));
    b.ws.close();
    await b.closed;
    await new Promise((r) => setTimeout(r, 50));
    expect(hub.pending()).toHaveLength(0);
    expect(events).toEqual(["pending_closed"]);
  });
});
