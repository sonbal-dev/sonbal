// Hub-side tools for an attached PC's session: save and connector_add(path) go through jobs to that PC, and
// secret_request opens the entry page there. A real JobHub with fake PCs; nothing is written on the hub.
import { existsSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobHub } from "../../src/server/jobs.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { fakePc, type Answer, type SeenJob } from "../helpers/fake-pc.js";
import { connect, data, text, type ConnectOptions } from "../helpers/mcp.js";
import { ECHO, ECHO2, REPO_CONNECTORS } from "../helpers/test-core.js";

afterEach(() => { vi.unstubAllEnvs(); });

const TOKEN = "fakeEchoToken123456";
const parse = (r: Parameters<typeof text>[0]) => JSON.parse(text(r));
const rows = () => ({ status: 200, json: Array.from({ length: 30 }, (_, i) => ({ i, k: TOKEN })) });

/** Fast deadlines: a job nobody answers fails after a few ms. */
const quick = (): JobHub => new JobHub({ timers: { every: () => () => {}, after: (fn) => { const t = setTimeout(fn, 5); return () => clearTimeout(t); } } });

async function attached(route: "attached" | "remote", jobs: JobHub, core: ConnectOptions["core"] = {}) {
  const links: AdminLinks & { open: ReturnType<typeof vi.fn> } = {
    secretUrl: (c, _p, _f, o) => `${o?.base ?? "https://hub.example.com"}/?t=${o?.full ? "full" : "keys"}-${c}`, open: vi.fn(async () => true),
    adminUrl: () => "https://hub.example.com/?t=admin", approvalUrl: () => "https://hub.example.com/?t=approvals",
  };
  let me: Awaited<ReturnType<typeof connect>> | undefined;
  const c = await connect({
    route,
    core: { builtinDir: REPO_CONNECTORS, user: { "echo.yaml": ECHO, "echo2.yaml": ECHO2 }, secrets: { "echo.default.token": TOKEN }, respond: rows, ...core },
    register: (ts, k) => { k.nodeJobs = jobs; registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session] }); },
  });
  me = c;
  if (route === "attached") { c.session.info.node = "n1"; c.session.info.pc = "pc-n1"; }
  return { ...c, links };
}

const saved = { saved: "C:\\Users\\someone\\Documents\\rates.csv", rows: 30, columns: ["i", "k"], head: [] };
const answerSave = (job: SeenJob): Answer => (job.kind === "save_file" ? { ok: true, data: saved } : { ok: true });
const hubFiles = (o: { core: { paths: { workspace: string } } }) => (existsSync(o.core.paths.workspace) ? readdirSync(o.core.paths.workspace) : []);

describe("save from an attached session", () => {
  it("sends a save_file job to its own PC, writes nothing on the hub and returns the PC's result", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", answerSave);
    const other = fakePc(jobs, "n2", answerSave, { last_request: "2999-01-01T00:00:00Z" });
    const o = await attached("attached", jobs);
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "rates.csv", where: { i: [1, 2] } }));
    expect(r).toMatchObject({ ok: true, data: saved });
    expect(pc.jobs).toHaveLength(1);
    expect(other.jobs).toEqual([]);
    const args = pc.jobs[0]!.args as { name: string; ext: string; text: string };
    expect(pc.jobs[0]!.kind).toBe("save_file");
    expect(args).toMatchObject({ name: "rates.csv", ext: ".csv" });
    expect((JSON.parse(args.text) as Array<{ i: number }>).map((r) => r.i)).toEqual([1, 2]);
    expect(args.text).not.toContain(TOKEN);
    expect(hubFiles(o)).toEqual([]);
  });

  it("with no PC answering, the whole answer comes back with save_error", async () => {
    const jobs = quick();
    fakePc(jobs, "n1", () => "silent");
    const o = await attached("attached", jobs);
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "rates.csv" }));
    expect(r.ok).toBe(true);
    expect(r.save_error).toMatchObject({ cause: "unreachable" });
    expect(r.data.rows.at(-1)[0]).toBe(29);   // uniform rows come as a table
    expect(hubFiles(o)).toEqual([]);
  });

  it("a PC that is not connected, or one that refuses, gives save_error too", async () => {
    const none = await attached("attached", quick());
    expect(parse(await none.call("get", { connector: "echo", path: "/x", save: "r.csv" })).save_error).toMatchObject({ cause: "unreachable" });
    const jobs = quick();
    fakePc(jobs, "n1", () => ({ ok: false, error: "disk full" }));
    const o = await attached("attached", jobs);
    const r = parse(await o.call("get", { connector: "echo", path: "/x", save: "r.csv" }));
    expect(r.save_error).toMatchObject({ cause: "upstream_error" });
    expect(r.save_error.error).toContain("disk full");
  });

  it("a name that can never work is refused before anything is sent", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", answerSave);
    const o = await attached("attached", jobs);
    expect(parse(await o.call("get", { connector: "echo", path: "/x", save: "rates.xml" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(o.core.requests).toHaveLength(0);
    expect(pc.jobs).toEqual([]);
  });

  it("a remote session still gets paging advice", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", answerSave);
    const o = await attached("remote", jobs);
    expect(parse(await o.call("get", { connector: "echo", path: "/x", save: "r.csv" }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(pc.jobs).toEqual([]);
  });
});

describe("connector_add(path) from an attached session", () => {
  const FILE = "C:\\Users\\someone\\mine.yaml";
  const defn = ECHO.replace("id: echo", "id: mine");

  it("reads the file on the session's PC and adds the connector", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", (j) => (j.kind === "read_file" ? { ok: true, data: { text: defn } } : { ok: true }));
    const o = await attached("attached", jobs);
    expect(parse(await o.call("connector_add", { id: "mine", path: FILE }))).toMatchObject({ ok: true, data: { id: "mine" } });
    expect(pc.jobs).toHaveLength(1);
    expect(pc.jobs[0]).toMatchObject({ kind: "read_file", args: { path: FILE, max_bytes: 1024 * 1024 } });
    expect(o.core.registry.get("mine")).toBeDefined();
  });

  it("goes to no other PC, and says so when its own is gone", async () => {
    const jobs = quick();
    const other = fakePc(jobs, "n2", () => ({ ok: true, data: { text: defn } }), { last_request: "2999-01-01T00:00:00Z" });
    const o = await attached("attached", jobs);
    expect(parse(await o.call("connector_add", { id: "mine", path: FILE }))).toMatchObject({ ok: false, cause: "unreachable" });
    expect(other.jobs).toEqual([]);
    expect(o.core.registry.get("mine")).toBeUndefined();
  });

  it("a PC that cannot read the file reports why", async () => {
    const jobs = quick();
    fakePc(jobs, "n1", () => ({ ok: false, error: "Cannot read x: ENOENT." }));
    const o = await attached("attached", jobs);
    const r = parse(await o.call("connector_add", { id: "mine", path: FILE }));
    expect(r).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(r.error).toContain("ENOENT");
  });

  it("a remote session's path is refused and no PC is asked", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", () => ({ ok: true, data: { text: defn } }));
    const o = await attached("remote", jobs);
    expect(parse(await o.call("connector_add", { id: "mine", path: FILE }))).toMatchObject({ ok: false, cause: "bad_request" });
    expect(pc.jobs).toEqual([]);
    expect(parse(await o.call("connector_add", { id: "mine", definition: defn })).ok).toBe(true);
  });
});

describe("secret_request opens the entry page on a PC", () => {
  it("an attached session: open_url to its own PC; the answer still holds the keys-only link", async () => {
    const jobs = quick();
    const own = fakePc(jobs, "n1", () => ({ ok: true }));
    const other = fakePc(jobs, "n2", () => ({ ok: true }), { last_request: "2999-01-01T00:00:00Z" });
    const o = await attached("attached", jobs);
    const d = data(await o.call("secret_request", { connector: "echo" }));
    expect(d).toMatchObject({ opened: true, url: "https://hub.example.com/?t=keys-echo" });
    expect(own.jobs).toMatchObject([{ kind: "open_url", args: { url: "https://hub.example.com/?t=full-echo" } }]);
    expect(other.jobs).toEqual([]);
    expect(o.links.open).not.toHaveBeenCalled();
  });

  it("an attached session whose PC uses another hub address (LAN): both links are on that address", async () => {
    const jobs = quick();
    const own = fakePc(jobs, "n1", () => ({ ok: true }), { hub_url: "http://hub.example.test:7662" });
    const o = await attached("attached", jobs);
    o.session.info.hubBase = "http://hub.example.test:7662";
    const d = data(await o.call("secret_request", { connector: "echo" }));
    expect(d).toMatchObject({ opened: true, url: "http://hub.example.test:7662/?t=keys-echo" });
    expect(own.jobs).toMatchObject([{ kind: "open_url", args: { url: "http://hub.example.test:7662/?t=full-echo" } }]);
  });

  it("a remote session: the page opens on the picked PC's own hub address; the answer keeps the public one", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n2", () => ({ ok: true }), { hub_url: "http://hub.example.test:7662" });
    const o = await attached("remote", jobs);
    expect(data(await o.call("secret_request", { connector: "echo" }))).toMatchObject({ opened: true, url: "https://hub.example.com/?t=keys-echo" });
    expect(pc.jobs).toMatchObject([{ kind: "open_url", args: { url: "http://hub.example.test:7662/?t=full-echo" } }]);
  });

  it("a remote session: open_url to the most recent PC", async () => {
    const jobs = quick();
    fakePc(jobs, "n1", () => ({ ok: true }), { last_request: "2026-01-01T00:00:00Z" });
    const recent = fakePc(jobs, "n2", () => ({ ok: true }), { last_request: "2026-02-01T00:00:00Z" });
    const o = await attached("remote", jobs);
    expect(data(await o.call("secret_request", { connector: "echo" })).opened).toBe(true);
    expect(recent.jobs).toHaveLength(1);
  });

  it("without a PC (and without a screen here), or when it fails to open, opened is false and the link is returned", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const o = await attached("remote", quick());
    expect(data(await o.call("secret_request", { connector: "echo" }))).toMatchObject({ opened: false, url: "https://hub.example.com/?t=keys-echo" });
    const jobs = quick();
    fakePc(jobs, "n1", () => ({ ok: false, error: "no browser" }));
    const p = await attached("attached", jobs);
    expect(data(await p.call("secret_request", { connector: "echo" })).opened).toBe(false);
  });
});
