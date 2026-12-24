// Browser control end to end in the dedicated window (see control.test.ts for the user's own browser).
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND } from "../../src/brand.js";
import { MODULE_REGISTRY_ENV, PLAYWRIGHT_CORE } from "../../src/core/modules.js";
import { paths } from "../../src/core/paths.js";
import { OVERRIDE_GONE } from "../../src/web/control/pipe-backend.js";
import { LAUNCHED_IN_FRONT_NOTE, LAUNCHED_MAYBE_IN_FRONT_NOTE } from "../../src/web/control/sessions.js";
import { startControlPages, TEXT, type ControlPages } from "../fixtures/control-pages.js";
import { tmpDir } from "../helpers/tmp-dir.js";
import { alive, cleanup, client, daemonPid, freePort, freshHome, runCli, sleep, waitFor, type Client } from "./helpers.js";
import { packModule } from "./pack-module.js";
import { chrome, NO_CHROME, logText, Raw, ready, field } from "./control-kit.js";

describe.skipIf(NO_CHROME !== "")(`browser control in the dedicated window over its pipe (its own temporary profile)${NO_CHROME ? `: skipped, ${NO_CHROME}` : ""}`, () => {
  let pages: ControlPages;
  let home = "";
  let d: Client;
  let env: NodeJS.ProcessEnv = {};
  let A = "";
  const registry = createServer();
  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(home, args, "", env);
  async function events(session: string): Promise<any[]> {
    const r = await cli(["browser", "events", "--session", session, "--json"]);
    expect(r.code, r.stderr || r.stdout).toBe(0);
    return (JSON.parse(r.stdout) as { events: any[] }).events;
  }
  async function eventWhen(session: string, ok: (e: any) => boolean, ms = 10_000): Promise<any> {
    const end = Date.now() + ms;
    for (;;) {
      const found = (await events(session)).find(ok);
      if (found) return found;
      if (Date.now() > end) throw new Error(`no such event in ${session} within ${ms} ms: ${JSON.stringify(await events(session))}`);
      await sleep(250);
    }
  }
  /** The dedicated browser's main process (no --type=) on the home's profile. */
  const browserPid = (): string => {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:E2E_PROFILE) -and -not $_.CommandLine.Contains('--type=') } | ForEach-Object { $_.ProcessId }";
    if (process.platform !== "win32") return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(paths(home).browserProfile) && !l.includes("--type=")).map((l) => l.trim().split(/\s+/)[0]).join(",");
    return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, E2E_PROFILE: paths(home).browserProfile } }).split(/\s+/).filter(Boolean).join(",");
  };

  beforeAll(async () => {
    pages = await startControlPages({ certNames: [] });
    A = pages.A;
    const dir = tmpDir(`${BRAND.cli}-e2e-control-pack-`);
    const { tgz, integrity } = packModule(PLAYWRIGHT_CORE, dir);
    const tarballPath = new URL(PLAYWRIGHT_CORE.tarball).pathname;
    registry.on("request", (q, r) => { if (q.url === tarballPath) { r.writeHead(200, { "content-type": "application/octet-stream" }); r.end(tgz); } else { r.writeHead(404); r.end(); } });
    await new Promise<void>((ok) => registry.listen(0, "127.0.0.1", () => ok()));
    const port = await freePort();
    home = freshHome({ config: `admin:\n  port: ${port}\nweb:\n  browser:\n    launch: false\n    use: dedicated\n` });
    env = { [MODULE_REGISTRY_ENV]: `http://127.0.0.1:${(registry.address() as AddressInfo).port}#${integrity}` };
    d = client("CTLD", home, undefined, env);
    await d.init();
  }, 90_000);

  afterAll(async () => {
    try {
      const pid = daemonPid(home);
      await runCli(home, ["stop"], "", env);
      await waitFor(() => !alive(pid), 20_000);
    } catch { /* not started */ }
    await new Promise<void>((ok) => { registry.closeAllConnections(); registry.close(() => ok()); });
    await pages?.close();
  }, 60_000);

  it("the dedicated window over the pipe: a raw client drives a page and its alert is answered at 3.0 s; read_url renders meanwhile without a relaunch", async () => {
    const r = await cli(["browser", "cdp", "--session", "pipe"]);
    expect(r.code, r.stderr).toBe(0);
    // J7: the window was launched for the session, in front of the user's windows: the answer says so once, and the event
    // too. On Windows it is sent behind them at once (Task 26): verified, the event says so and there is no note.
    const launched = await eventWhen("pipe", (e) => e.kind === "window.launched");
    if (launched.sent_behind === true) {
      expect(process.platform).toBe("win32");
      expect(launched).toMatchObject({ window: "dedicated", front: false });
      expect(r.stderr).not.toContain(LAUNCHED_IN_FRONT_NOTE);
    } else if (launched.front === "unknown") {
      // Moved behind them, but that was not verified: the answer says it may still be in front.
      expect(process.platform).toBe("win32");
      expect(r.stderr).toContain(LAUNCHED_MAYBE_IN_FRONT_NOTE);
    } else {
      expect(launched).toMatchObject({ window: "dedicated", front: true });
      expect(r.stderr).toContain(LAUNCHED_IN_FRONT_NOTE);
    }
    const again = await cli(["browser", "cdp", "--session", "pipe"]);
    expect(again.stderr).not.toContain(LAUNCHED_IN_FRONT_NOTE);
    const raw = await Raw.connect(r.stdout.trim());
    try {
      const t = await raw.tab(`${A}/form`);
      await ready(raw, t);
      const pidBefore = browserPid();
      expect(pidBefore).toMatch(/^\d+$/);
      await raw.eval(t, "document.getElementById('name').value = 'pipe'; document.getElementById('send').click()");
      expect(await raw.eval(t, "document.getElementById('status').textContent")).toBe("sent:pipe");
      const started = Date.now();
      const a = await raw.tab(`${A}/card?onload=alert`);
      const reading = d.tool("read_url", { url: `${A}/s1`, render: "always", fresh: true });
      await raw.until(a, "document.getElementById('o').textContent", (v) => v === "after load alert", 8_000);
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(2_900);
      expect(took).toBeLessThan(4_500);
      const opened = await eventWhen("pipe", (e) => e.kind === "dialog.opened" && e.message === TEXT.popupAlert);
      const closedEv = await eventWhen("pipe", (e) => e.kind === "dialog.closed" && e.id === opened.id);
      expect(closedEv).toMatchObject({ answeredBy: "automatically" });
      expect(closedEv.afterMs).toBeGreaterThanOrEqual(2_900);
      expect(closedEv.afterMs).toBeLessThan(3_900);
      const e = await reading;
      expect(e, JSON.stringify(e.steps)).toMatchObject({ ok: true, via: "local", title: "Shop S1" });
      expect(browserPid()).toBe(pidBefore);
      expect(raw.longest).toBeLessThan(4_000);
    } finally { raw.close(); }
  }, 120_000);

  it("the certificate warning, dedicated window: passed on that tab only", async () => {
    const raw = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe"])).stdout.trim());
    try {
      const url = `https://127.0.0.1:${pages.certPort}/`;
      const t = await raw.tab(`${A}/blank?cert`);
      await ready(raw, t);
      await raw.send("Page.navigate", { url }, t.sessionId).catch(async (e: Error) => {
        const lines = logText(home).split("\n").filter((l) => /certificate|warning|pass/i.test(l)).join("\n");
        throw new Error(`${e.message}\nevents ${JSON.stringify(await events("pipe"))}\n${lines}`);
      });
      // A Chrome that removed Security.setOverrideCertificateErrors stops the passes (no fallback, by design): this case
      // fails at once and says so, rather than timing out on an event that never comes.
      const removed = (): void => {
        if (logText(home).includes(OVERRIDE_GONE)) throw new Error(`Chrome removed Security.setOverrideCertificateErrors: ${OVERRIDE_GONE}. The dedicated window's certificate passes need a new route before this Chrome ships.`);
      };
      removed();
      const ev = await eventWhen("pipe", (e) => e.kind === "certificate_warning_passed" || e.kind === "warning.not_passed", 30_000)
        .catch((e: unknown) => { removed(); throw e; });
      expect(ev.kind, JSON.stringify(ev)).toBe("certificate_warning_passed");
      expect(ev).toMatchObject({ host: "127.0.0.1" });
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(TEXT.cert), 10_000)).toContain(TEXT.cert);
      // Another tab of the same session: a navigation its page starts to the same host is not let through there (the
      // allowance is the passed tab's; the server closes every connection, so the other tab has its own handshake).
      const other = await raw.tab(`${A}/blank?other`);
      await ready(raw, other);
      const mark = (await events("pipe")).at(-1)?.seq ?? 0;
      await raw.eval(other, `location.href = ${JSON.stringify(url)}`);
      await sleep(3_000);
      // Not let through: the cancelled error leaves the tab on its old page, and the guard refuses its commands with why.
      const otherText = String(await raw.eval(other, "document.body.innerText").catch((e: Error) => e.message));
      const all = await events("pipe");
      field(`dedicated certificate: the other tab after its page's navigation: ${otherText.includes(TEXT.cert) ? "loaded" : "not loaded"}; events since ${JSON.stringify(all.filter((e) => e.seq > mark).map((e) => ({ kind: e.kind, tab: e.tab, error: e.error, url: e.url })))}`);
      expect(otherText).not.toContain(TEXT.cert);
      expect(otherText).toMatch(/certificate warning in tab \d+ instead of https:\/\/127\.0\.0\.1:\d+\/; it was not passed/);
      expect(all.filter((x2) => x2.kind === "certificate_warning_passed")).toHaveLength(1);
      // The passed tab itself goes on to the host without a new pass.
      await raw.send("Page.navigate", { url: `${url}again` }, t.sessionId);
      expect(await raw.until(t, "document.body.innerText", (v) => typeof v === "string" && v.includes(TEXT.cert), 10_000)).toContain(TEXT.cert);
    } finally { raw.close(); }
  }, 90_000);

  it("final review C1, C2 in the dedicated window: a page session's cookie wipe leaves another site's cookie; another session's tab is neither listed nor attached from a page", async () => {
    const one = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe"])).stdout.trim());
    const two = await Raw.connect((await cli(["browser", "cdp", "--session", "pipe-two"])).stdout.trim());
    try {
      const t = await one.tab(`${A}/blank?reach`);
      const theirs = await two.tab(`${A}/blank?theirs`);
      await ready(one, t);
      await one.send("Network.setCookie", { name: "keep", value: "1", domain: "other-site.example", path: "/" }, t.sessionId);
      await one.send("Network.setCookie", { name: "own", value: "1", url: `${A}/` }, t.sessionId);
      expect(await one.send("Network.clearBrowserCookies", {}, t.sessionId)).toEqual({});
      const names = ((await one.send("Storage.getCookies")).cookies as { name: string; domain: string }[]).map((x) => `${x.name}@${x.domain}`);
      expect(names).toContain("keep@other-site.example");
      expect(names.some((n) => n.startsWith("own@"))).toBe(false);
      await expect(one.send("Target.getTargets", {}, t.sessionId)).rejects.toThrow(/-32000: 'Target.getTargets' is not allowed on a page session/);
      await expect(one.send("Target.attachToTarget", { targetId: theirs.targetId, flatten: true }, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      await expect(one.send("Target.attachToBrowserTarget", {}, t.sessionId)).rejects.toThrow(/not allowed on a page session/);
      // The other session's tab still answers its own client only, and the first session lists only its own.
      expect(await two.eval(theirs, "location.search")).toBe("?theirs");
      const listed = ((await one.send("Target.getTargets")).targetInfos as { targetId: string }[]).map((x) => x.targetId);
      expect(listed).toContain(t.targetId);
      expect(listed).not.toContain(theirs.targetId);
      // The backend's own Network domain buffers nothing (B1), yet a client that enables Network still reads a body.
      await one.send("Network.enable", {}, t.sessionId);
      await one.send("Page.navigate", { url: `${A}/form` }, t.sessionId);
      const formAnswer = () => one.events.find((e) => e.method === "Network.responseReceived" && e.sessionId === t.sessionId && String((e.params as { response?: { url?: string } })?.response?.url).endsWith("/form"));
      await waitFor(() => formAnswer() !== undefined, 10_000);
      const resp = formAnswer() as unknown as { params: { requestId: string } };
      await one.until(t, "document.readyState", (v) => v === "complete");
      const body = await one.send("Network.getResponseBody", { requestId: resp.params.requestId }, t.sessionId);
      field(`B1 dedicated: a client's own Network.enable reads a body after the backend's zero-buffer enable: ${typeof body.body === "string" && body.body.length > 0 ? "yes" : "no"}`);
      expect(typeof body.body).toBe("string");
    } finally { one.close(); two.close(); }
  }, 90_000);
});

afterAll(async () => { await cleanup(); }, 60_000);
