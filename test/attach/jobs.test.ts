// The PC's job stream (design 6.5): a reconnecting SSE client against a fake hub on loopback, with manual timers, and
// the four job handlers with their side effects injected.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createJobHandlers, READ_FILE_MAX_BYTES, ReadGrants, readPathOf, type JobHandlers } from "../../src/attach/handlers.js";
import { ANSWER_RETRY_MS, BACKOFF_SECONDS, HEARTBEAT_MS, JITTER, SILENT_LIMIT_MS, startJobClient, type JobClient, type JobTimers } from "../../src/attach/jobs.js";
import { STANDALONE_RETRY_S } from "../../src/attach/fallback.js";
import { BRAND } from "../../src/brand.js";
import { saveAnswer, saveOriginal } from "../../src/core/save.js";
import { SonbalError } from "../../src/core/types.js";
import { testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

interface Timer { kind: "after" | "every"; fn: () => void; ms: number; live: boolean }
/** Timers that run only when the test says so. */
function manualTimers(): JobTimers & { all: Timer[]; live(kind: Timer["kind"], ms?: number): Timer[]; fire(t: Timer): void } {
  const all: Timer[] = [];
  const make = (kind: Timer["kind"]) => (fn: () => void, ms: number): (() => void) => {
    const t: Timer = { kind, fn, ms, live: true };
    all.push(t);
    return () => { t.live = false; };
  };
  return {
    all, after: make("after"), every: make("every"),
    live: (kind, ms) => all.filter((t) => t.live && t.kind === kind && (ms === undefined || t.ms === ms)),
    fire(t) { if (t.kind === "after") t.live = false; t.fn(); },
  };
}

interface FakeHub {
  base: string;
  connections: ServerResponse[];
  posts: Array<{ path: string; auth: string | undefined; body: unknown }>;
  /** What GET /node/jobs answers: a stream (default) or an error status. */
  status: number;
  /** GET /node/jobs requests received, and while `hold` is set new streams send nothing (held) until released. */
  gets: number;
  hold: boolean;
  held: ServerResponse[];
  /** Job answers (POST /node/jobs/<id>) to refuse before one is taken, and the status they get. */
  failAnswers: number;
  answerStatus: number;
  send(event: string, data: unknown): void;
}

async function fakeHub(): Promise<FakeHub> {
  const hub: FakeHub = { base: "", connections: [], posts: [], status: 200, gets: 0, hold: false, held: [], failAnswers: 0, answerStatus: 502, send: () => {} };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/node/jobs") {
      hub.gets++;
      if (hub.status !== 200) { res.writeHead(hub.status).end("no"); return; }
      if (hub.hold) { res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders(); hub.held.push(res); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`: ${" ".repeat(2048)}\n\n`);
      hub.connections.push(res);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      hub.posts.push({ path: req.url ?? "", auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      if ((req.url ?? "").startsWith("/node/jobs/") && hub.failAnswers > 0) {
        hub.failAnswers--;
        res.writeHead(hub.answerStatus).end("no");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  hub.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hub.send = (event, data) => { for (const c of hub.connections) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  cleanup.push(async () => {
    for (const c of hub.connections) c.destroy();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return hub;
}

function client(hub: FakeHub, o: { handlers?: JobHandlers; random?: () => number; retryCapS?: () => number | undefined; check?: () => Promise<string | undefined>; onConnected?: () => void } = {}) {
  const timers = manualTimers();
  const states: Array<[string, string | undefined]> = [];
  const refusals: boolean[] = [];
  const mirrors: unknown[] = [];
  const c: JobClient = startJobClient({
    hubBase: hub.base, token: () => "tok-1", handlers: o.handlers ?? {}, timers, random: o.random ?? (() => 0),
    onMirror: async (d) => { mirrors.push(d); },
    onState: (s, cause, refused) => { states.push([s, cause]); refusals.push(refused === true); },
    ...(o.retryCapS ? { retryCapS: o.retryCapS } : {}),
    ...(o.check ? { check: o.check } : {}),
    ...(o.onConnected ? { onConnected: o.onConnected } : {}),
  });
  cleanup.push(() => c.stop());
  return { c, timers, states, mirrors, refusals };
}

describe("job client", () => {
  it("backs off 1, 2, 4, 8, 16, 32, 60, 60 s, each within jitter, and starts over once a connection comes up", async () => {
    const hub = await fakeHub();
    hub.status = 503;
    const { timers, states, c } = client(hub, { random: () => 0.5 });
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      await waitFor(() => timers.live("after").some((t) => t.ms !== SILENT_LIMIT_MS));
      const retry = timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!;
      delays.push(retry.ms);
      timers.fire(retry);
    }
    const nominal = [...BACKOFF_SECONDS, 60];
    delays.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(nominal[i]! * (1 - JITTER) * 1000 - 1);
      expect(ms).toBeLessThanOrEqual(nominal[i]! * 1000);
    });
    expect(delays.at(-1)).toBeLessThanOrEqual(60_000);
    expect(delays[7]).toBeGreaterThan(delays[5]!);   // 60 s is above 32 s even with jitter
    expect(states).toEqual([["down", "the hub answered HTTP 503"]]);   // reported once, not per attempt

    await waitFor(() => timers.live("after").some((t) => t.ms !== SILENT_LIMIT_MS));   // the 9th attempt has failed too
    hub.status = 200;
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => c.state === "up");
    expect(states.at(-1)).toEqual(["up", undefined]);
    hub.connections[0]!.destroy();   // lost again: the pause is back to the first step
    await waitFor(() => c.state === "down");
    const retry = timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!;
    expect(retry.ms).toBe(Math.round(1 * (1 - JITTER * 0.5) * 1000));
  });

  it("onConnected fires once per stream open, including after a reconnect", async () => {
    const hub = await fakeHub();
    let n = 0;
    const { c, timers } = client(hub, { onConnected: () => { n++; } });
    await waitFor(() => c.state === "up");
    expect(n).toBe(1);
    hub.send("ping", {});
    expect(n).toBe(1);
    hub.connections[0]!.destroy();
    await waitFor(() => c.state === "down");
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => n === 2);
    expect(c.state).toBe("up");
  });

  it("while standalone (retryCapS 30) the pauses stop growing at 30 s, the spec's retry cadence", async () => {
    const hub = await fakeHub();
    hub.status = 503;
    let standalone = true;
    const { timers } = client(hub, { random: () => 0, retryCapS: () => (standalone ? STANDALONE_RETRY_S : undefined) });
    const delays: number[] = [];
    for (let i = 0; i < 8; i++) {
      await waitFor(() => timers.live("after").some((t) => t.ms !== SILENT_LIMIT_MS));
      const retry = timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!;
      delays.push(retry.ms);
      if (i === 6) standalone = false;   // back to the normal cap for the next pause
      timers.fire(retry);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 60000]);
  });

  it("reconnect() opens the stream again at once (once while one is under way) and reports its state again, even when up as before", async () => {
    const hub = await fakeHub();
    const { c, states } = client(hub);
    await waitFor(() => c.state === "up");
    hub.hold = true;
    c.reconnect();
    await waitFor(() => hub.gets === 2);
    c.reconnect();   // several relays going down together: the reconnect under way is the one
    c.reconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect(hub.gets).toBe(2);
    hub.held[0]!.write(`: ${" ".repeat(2048)}\n\n`);   // the stream comes up
    await waitFor(() => states.length === 2);
    expect(states).toEqual([["up", undefined], ["up", undefined]]);
    expect(c.state).toBe("up");
    hub.hold = false;
    c.reconnect();   // the earlier one is over: this one runs
    await waitFor(() => hub.gets === 3);
    for (const r of hub.held) r.destroy();
  });

  it("reconnects when no ping arrives for more than 45 s", async () => {
    const hub = await fakeHub();
    const { timers, c, states } = client(hub);
    await waitFor(() => c.state === "up");
    const dog = timers.live("after", SILENT_LIMIT_MS);
    expect(dog).toHaveLength(1);
    timers.fire(dog[0]!);
    await waitFor(() => c.state === "down");
    expect(states.at(-1)![1]).toContain("45 s");
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => hub.connections.length === 2 && c.state === "up");
  });

  it("a ping event keeps the watchdog from firing (it starts over)", async () => {
    const hub = await fakeHub();
    const { timers, c } = client(hub);
    await waitFor(() => c.state === "up");
    const first = timers.live("after", SILENT_LIMIT_MS)[0]!;
    hub.send("ping", { t: 1 });
    await waitFor(() => !first.live);   // replaced by a new one
    expect(timers.live("after", SILENT_LIMIT_MS)).toHaveLength(1);
  });

  it("posts /node/ping every 15 s with the device token while up", async () => {
    const hub = await fakeHub();
    const { timers, c } = client(hub);
    await waitFor(() => c.state === "up");
    const beat = timers.live("every", HEARTBEAT_MS);
    expect(beat).toHaveLength(1);
    timers.fire(beat[0]!);
    await waitFor(() => hub.posts.some((p) => p.path === "/node/ping"));
    expect(hub.posts.find((p) => p.path === "/node/ping")!.auth).toBe("Bearer tok-1");
    c.stop();
    expect(timers.live("every")).toHaveLength(0);
  });

  it("runs a job and answers it; a failing handler and unknown kinds answer ok:false", async () => {
    const hub = await fakeHub();
    const { c } = client(hub, { handlers: {
      notify: async (a) => ({ got: a }),
      open_url: async () => { throw new Error("nope"); },
    } });
    await waitFor(() => c.state === "up");
    hub.send("job", { id: "j1", kind: "notify", args: { title: "t" } });
    hub.send("job", { id: "j2", kind: "open_url", args: {} });
    hub.send("job", { id: "j3", kind: "browser.click", args: {} });
    hub.send("job", { id: "j4", kind: "wat", args: {} });
    await waitFor(() => hub.posts.filter((p) => p.path.startsWith("/node/jobs/")).length === 4);
    const by = (id: string) => hub.posts.find((p) => p.path === `/node/jobs/${id}`)!;
    expect(by("j1").body).toEqual({ ok: true, data: { got: { title: "t" } } });
    expect(by("j1").auth).toBe("Bearer tok-1");
    expect(by("j2").body).toEqual({ ok: false, error: "nope" });
    expect(by("j3").body).toEqual({ ok: false, error: "not supported by this PC yet" });
    expect((by("j4").body as { ok: boolean }).ok).toBe(false);
  });

  it("quiesce() leaves the stream, and the job under way still runs to its end and is answered", async () => {
    const hub = await fakeHub();
    let finish = (): void => {};
    const { c } = client(hub, { handlers: { notify: () => new Promise((r) => { finish = () => r("done"); }) } });
    await waitFor(() => c.state === "up");
    hub.send("job", { id: "j1", kind: "notify", args: {} });
    await waitFor(() => c.running === 1);
    c.quiesce();
    await waitFor(() => hub.connections[0]!.destroyed || hub.connections[0]!.closed);
    c.reconnect();
    expect(hub.gets).toBe(1);
    finish();
    await waitFor(() => c.running === 0);
    expect(hub.posts.find((p) => p.path === "/node/jobs/j1")?.body).toEqual({ ok: true, data: "done" });
  });

  it("an answer the tunnel refuses (502) is sent again; a 404 (the job already finished) is not (FC-18)", async () => {
    const hub = await fakeHub();
    const { timers, c } = client(hub, { handlers: { notify: async () => "done" } });
    await waitFor(() => c.state === "up");
    hub.failAnswers = 2;
    hub.send("job", { id: "j1", kind: "notify", args: {} });
    const answers = (id: string) => hub.posts.filter((p) => p.path === `/node/jobs/${id}`);
    for (const ms of ANSWER_RETRY_MS.slice(0, 2)) {
      await waitFor(() => timers.live("after", ms).length === 1);
      timers.fire(timers.live("after", ms)[0]!);
    }
    await waitFor(() => answers("j1").length === 3);
    expect(answers("j1").map((p) => p.body)).toEqual(Array(3).fill({ ok: true, data: "done" }));

    hub.failAnswers = 1;
    hub.answerStatus = 404;
    hub.send("job", { id: "j2", kind: "notify", args: {} });
    await waitFor(() => answers("j2").length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(answers("j2")).toHaveLength(1);
    expect(timers.live("after", ANSWER_RETRY_MS[0])).toHaveLength(0);
  });

  it("a SonbalError's cause and allow-listed extra go with the answer; steps, data and renderer flags stay on the PC", async () => {
    const hub = await fakeHub();
    const { c } = client(hub, { handlers: {
      "browser.read": async () => {
        throw new SonbalError("rate_limited", "the same site is being read; try again in a moment", {
          retry_in_s: 5, next_steps: ["wait"], steps: [{ step: "render", via: "local", ok: false }], data: { cookie: "x" }, skip: true, extension: "pending",
        });
      },
    } });
    await waitFor(() => c.state === "up");
    hub.send("job", { id: "j1", kind: "browser.read", args: {} });
    await waitFor(() => hub.posts.some((p) => p.path === "/node/jobs/j1"));
    expect(hub.posts.find((p) => p.path === "/node/jobs/j1")!.body).toEqual({
      ok: false, error: "the same site is being read; try again in a moment", cause: "rate_limited", extra: { retry_in_s: 5, next_steps: ["wait"] },
    });
  });

  it("a same-site busy skip is the one renderer skip that goes with the answer", async () => {
    const hub = await fakeHub();
    const { c } = client(hub, { handlers: {
      "browser.read": async () => { throw new SonbalError("unreachable", "skipped (the same site was busy)", { skip: true, extension: "busy" }); },
    } });
    await waitFor(() => c.state === "up");
    hub.send("job", { id: "j1", kind: "browser.read", args: {} });
    await waitFor(() => hub.posts.some((p) => p.path === "/node/jobs/j1"));
    expect(hub.posts.find((p) => p.path === "/node/jobs/j1")!.body).toEqual({
      ok: false, error: "skipped (the same site was busy)", cause: "unreachable", extra: { skip: true, extension: "busy" },
    });
  });

  it("reads a ~25 MB job event that arrives in 16 KB chunks in linear time (an original sent to the PC)", async () => {
    const payload = "A".repeat(25 * 1024 * 1024);
    const text = `: ${" ".repeat(2048)}\n\nevent: job\r\ndata: ${JSON.stringify({ id: "big", kind: "save_file", args: { text: payload } })}\r\n\r\n`;
    const bytes = new TextEncoder().encode(text);
    const CHUNK = 16 * 1024;
    let got = -1;
    let started = 0;
    let took = -1;
    const fetchFake = (async (url: string) => {
      if (!String(url).endsWith("/node/jobs")) return new Response('{"ok":true}', { status: 200 });
      let at = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (at === 0) started = performance.now();
          if (at >= bytes.length) return;   // stay open, like the hub
          ctl.enqueue(bytes.subarray(at, at + CHUNK));
          at += CHUNK;
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const c = startJobClient({
      hubBase: "http://hub.example.test", token: () => "t", timers: manualTimers(), random: () => 0, fetch: fetchFake,
      handlers: { save_file: async (a) => { got = ((a as { text: string }).text).length; took = performance.now() - started; return { saved: "x" }; } },
      onMirror: async () => {}, onState: () => {},
    });
    cleanup.push(() => c.stop());
    await waitFor(() => got >= 0, 20_000);
    expect(got).toBe(payload.length);
    expect(took).toBeLessThan(1000);
  }, 30_000);

  it("hands mirror events to onMirror", async () => {
    const hub = await fakeHub();
    const { c, mirrors } = client(hub);
    await waitFor(() => c.state === "up");
    hub.send("mirror", { config: { a: 1 } });
    await waitFor(() => mirrors.length === 1);
    expect(mirrors[0]).toEqual({ config: { a: 1 } });
  });

  it("a 200 that closes at once (not an event stream, or empty) never reports up and the pauses keep growing", async () => {
    const quick = createServer((req, res) => { res.writeHead(200, { "content-type": req.url === "/node/jobs" ? "text/html" : "x" }).end("<html>portal</html>"); });
    const empty = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }).end(); });
    for (const [srv, expected] of [[quick, /not an event stream/], [empty, /before sending anything/]] as const) {
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      cleanup.push(() => new Promise<void>((r) => srv.close(() => r())));
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const { c, timers, states } = client({ base } as FakeHub, { random: () => 0 });
      const delays: number[] = [];
      for (let i = 0; i < 4; i++) {
        await waitFor(() => timers.live("after").some((t) => t.ms !== SILENT_LIMIT_MS));
        const retry = timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!;
        delays.push(retry.ms);
        timers.fire(retry);
      }
      expect(delays).toEqual([1000, 2000, 4000, 8000]);
      expect(states).toHaveLength(1);
      expect(states[0]![0]).toBe("down");
      expect(states[0]![1]).toMatch(expected);
      expect(c.state).toBe("down");
    }
  });

  it("a revoked device token (401) says to attach again and keeps backing off", async () => {
    const hub = await fakeHub();
    hub.status = 401;
    const { states } = client(hub);
    await waitFor(() => states.length === 1);
    expect(states[0]![1]).toBe(`the hub no longer accepts this PC (HTTP 401); run \`${BRAND.cli} attach ${hub.base}\` again`);
  });

  it("check runs before every connection: a refusal opens no stream, is reported down (refused) with its cause, and is tried again", async () => {
    const hub = await fakeHub();
    let refusal: string | undefined = "This PC runs Sonbal 0.2.0 and the hub runs 0.1.0; update the hub to attach this PC.";
    let checks = 0;
    const { c, timers, states, refusals } = client(hub, { check: async () => { checks++; return refusal; } });
    await waitFor(() => states.length === 1);
    expect(states).toEqual([["down", refusal]]);
    expect(refusals).toEqual([true]);
    expect(hub.gets).toBe(0);
    // Another refusal cause is reported again (it is what the notice and hub status show).
    refusal = "the hub's key changed; run `sonbal attach http://x` again";
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => states.length === 2);
    expect(states[1]).toEqual(["down", refusal]);
    expect(hub.gets).toBe(0);
    // Fixed: the next attempt connects.
    refusal = undefined;
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => c.state === "up");
    expect(states.at(-1)).toEqual(["up", undefined]);
    expect(hub.gets).toBe(1);
    // reconnect() checks again too.
    c.reconnect();
    await waitFor(() => checks === 4);
  });

  it("a plain failure after a refusal is reported (the refusal is over); repeated plain failures are not", async () => {
    const hub = await fakeHub();
    hub.status = 503;
    let refusal: string | undefined = "update this PC";
    const { timers, states, refusals } = client(hub, { check: async () => refusal });
    await waitFor(() => states.length === 1);
    refusal = undefined;
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => states.length === 2);
    timers.fire(timers.live("after").find((t) => t.ms !== SILENT_LIMIT_MS)!);
    await waitFor(() => hub.gets === 2);
    await new Promise((r) => setTimeout(r, 50));
    expect(states).toEqual([["down", "update this PC"], ["down", "the hub answered HTTP 503"]]);
    expect(refusals).toEqual([true, false]);
  });

  it("a kind named like an Object.prototype member is not a handler", async () => {
    const hub = await fakeHub();
    const { c } = client(hub, { handlers: {} });
    await waitFor(() => c.state === "up");
    hub.send("job", { id: "p1", kind: "constructor", args: {} });
    await waitFor(() => hub.posts.some((p) => p.path === "/node/jobs/p1"));
    expect((hub.posts.find((p) => p.path === "/node/jobs/p1")!.body as { ok: boolean }).ok).toBe(false);
  });

  it("reports a refused connection as down with its cause, and stop() ends everything", async () => {
    const hub = await fakeHub();
    const { c, timers, states } = client({ ...hub, base: "http://127.0.0.1:1" });
    await waitFor(() => states.length === 1);
    expect(states[0]![0]).toBe("down");
    expect(states[0]![1]).toBeTruthy();
    c.stop();
    expect(timers.live("after")).toHaveLength(0);
  });
});

describe("job handlers", () => {
  function deps(o: { opened?: string[]; openOk?: boolean; save?: (d: unknown, n: string) => never; publicOrigin?: string; grants?: ReadGrants; home?: string } = {}) {
    const notes: Array<{ kind: string; message: string }> = [];
    const opened = o.opened ?? [];
    const handlers = createJobHandlers({
      hubOrigin: "https://hub.example.test", publicOrigin: () => o.publicOrigin,
      notices: { add: async (n) => { notes.push(n); return { id: "1", ts: "t", ...n }; } },
      openUrl: async (u) => { opened.push(u); return o.openOk ?? true; },
      save: (o.save ?? ((d: unknown, n: string) => ({ saved: n, rows: 0, columns: [], head: [d] }))) as never,
      saveOriginal: (b: Uint8Array, n: string) => ({ saved: n, bytes: b.length }),
      readGrants: o.grants ?? new ReadGrants(), home: o.home ?? join(tmpdir(), "sonbal-no-such-home"),
    });
    return { handlers, notes, opened };
  }

  it("notify records a notice; a url goes into the text because the notifier cannot open one", async () => {
    const { handlers, notes } = deps();
    await handlers.notify({ title: "Done", body: "all fine", url: "https://hub.example.test/approve/1" });
    await handlers.notify({ title: "Plain" });
    expect(notes[0]).toEqual({ kind: "hub_notify", message: "Done: all fine\nhttps://hub.example.test/approve/1" });
    expect(notes[1]!.message).toBe("Plain");
    await expect(handlers.notify({ body: "x" })).rejects.toThrow(/title/);
  });

  it("open_url opens an address on the hub's origin and refuses any other", async () => {
    const { handlers, opened } = deps();
    expect(await handlers.open_url({ url: "https://hub.example.test/approvals?x=1" })).toEqual({ opened: true });
    expect(opened).toEqual(["https://hub.example.test/approvals?x=1"]);
    await handlers.open_url({ url: "https://user:pw@hub.example.test/x" });
    expect(opened.at(-1)).toBe("https://hub.example.test/x");
    opened.pop();
    for (const url of ["https://evil.example.test/", "https://hub.example.test.evil.test/", "http://hub.example.test/", "file:///etc/passwd", "javascript:alert(1)", "nonsense"]) {
      await expect(handlers.open_url({ url })).rejects.toThrow(/open_url/);
    }
    expect(opened).toHaveLength(1);
    const failing = deps({ openOk: false });
    await expect(failing.handlers.open_url({ url: "https://hub.example.test/" })).rejects.toThrow(/did not start/);
  });

  it("open_url also opens addresses on the hub's public address its greeting told (a PC attached over the LAN)", async () => {
    const { handlers, opened } = deps({ publicOrigin: "https://sonbal.example.com" });
    expect(await handlers.open_url({ url: "https://sonbal.example.com/?t=abc" })).toEqual({ opened: true });
    expect(opened).toEqual(["https://sonbal.example.com/?t=abc"]);
    await expect(handlers.open_url({ url: "https://other.example.com/" })).rejects.toThrow(/hub\.example\.test or https:\/\/sonbal\.example\.com/);
  });

  it("read_file returns the text, refuses a file over 1 MiB with its size, and a relative path", async () => {
    const dir = tmpDir("sonbal-readfile-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const small = join(dir, "a.txt");
    writeFileSync(small, "hello");
    const big = join(dir, "big.txt");
    writeFileSync(big, "x".repeat(READ_FILE_MAX_BYTES + 5));
    const grants = new ReadGrants();
    for (const p of [small, big, "rel.txt", join(dir, "missing")]) grants.grant(p);
    const { handlers } = deps({ grants });
    expect(await handlers.read_file({ path: small, max_bytes: 100 })).toEqual({ text: "hello" });
    await expect(handlers.read_file({ path: big, max_bytes: 10 * READ_FILE_MAX_BYTES })).rejects.toThrow(String(READ_FILE_MAX_BYTES + 5));
    await expect(handlers.read_file({ path: small, max_bytes: 3 })).rejects.toThrow(/larger than 3/);
    await expect(handlers.read_file({ path: "rel.txt" })).rejects.toThrow(/absolute/);
    await expect(handlers.read_file({ path: join(dir, "missing") })).rejects.toThrow(/Cannot read/);
  });

  it("read_file refuses a path this PC's relay did not send in a connector_add call (or sent over 60 s ago), and anything under the home folder", async () => {
    const dir = tmpDir("sonbal-readfile-");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home");
    mkdirSync(join(home, "vault"), { recursive: true });
    const vaultFile = join(home, "vault", "master.key");
    writeFileSync(vaultFile, "secret key material");
    const def = join(dir, "def.yaml");
    writeFileSync(def, "sonbal: 1");
    let now = 1_000_000;
    const grants = new ReadGrants(() => now);
    const { handlers } = deps({ grants, home });
    await expect(handlers.read_file({ path: def })).rejects.toThrow(/was not named in a connector_add call from this PC in the last 60 s/);
    grants.grant(def);
    expect(await handlers.read_file({ path: def })).toEqual({ text: "sonbal: 1" });
    now += 60_001;
    await expect(handlers.read_file({ path: def })).rejects.toThrow(/not named in a connector_add call/);
    grants.grant(vaultFile);   // even a path the relay sent: the home folder is never read for the hub
    await expect(handlers.read_file({ path: vaultFile })).rejects.toThrow(/home folder, which is never read/);
    await expect(handlers.read_file({ path: join(home, "vault", "..", "vault", "master.key") })).rejects.toThrow(/home folder/);
  });

  it("readPathOf finds the path of a connector_add call, direct or through use", () => {
    expect(readPathOf({ name: "connector_add", arguments: { id: "x", path: "/tmp/x.yaml" } })).toBe("/tmp/x.yaml");
    expect(readPathOf({ name: "use", arguments: { tool: "connector_add", args: { id: "x", path: "/tmp/y.yaml" } } })).toBe("/tmp/y.yaml");
    expect(readPathOf({ name: "connector_add", arguments: { id: "x", definition: "sonbal: 1" } })).toBeUndefined();
    expect(readPathOf({ name: "get", arguments: { path: "/etc/passwd" } })).toBeUndefined();
  });

  async function savingHandlers() {
    const core = await testCore();
    cleanup.push(() => core.close());
    const handlers = createJobHandlers({
      hubOrigin: "https://hub.example.test",
      notices: core.notices,
      openUrl: async () => true,
      save: (data, name) => saveAnswer({ data, name, paths: core.paths, config: core.config.get(), redactor: core.redactor, route: "local" }),
      saveOriginal: (bytes, name) => saveOriginal({ bytes, name, paths: core.paths, config: core.config.get(), route: "local" }),
      readGrants: new ReadGrants(), home: core.paths.home,
    });
    return { core, handlers };
  }

  it("save_file with encoding base64 writes the original's bytes unchanged, under the PC's own save rules", async () => {
    const { core, handlers } = await savingHandlers();
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0, 1, 2, 0xff, 0xfe, 0x0d, 0x0a, 0x1a]);
    const r = (await handlers.save_file({ name: "doc", ext: ".pdf", text: bytes.toString("base64"), encoding: "base64" })) as { saved: string; bytes: number };
    expect(r).toEqual({ saved: join(core.paths.workspace, "doc.pdf"), bytes: bytes.length });
    expect(readFileSync(r.saved).equals(bytes)).toBe(true);
    await expect(handlers.save_file({ name: "doc", ext: ".exe", text: bytes.toString("base64"), encoding: "base64" })).rejects.toThrow(/\.exe/);
    await expect(handlers.save_file({ name: "../doc", ext: ".pdf", text: "AAAA", encoding: "base64" })).rejects.toThrow(/leaves the workspace/);
    await expect(handlers.save_file({ name: "doc", ext: ".pdf", text: "not base64!", encoding: "base64" })).rejects.toThrow(/not base64/);
    await expect(handlers.save_file({ name: "doc", ext: ".pdf", text: "AAAA", encoding: "hex" })).rejects.toThrow(/unknown encoding/);
    // A text answer saved as .md arrives as JSON of the string and is written as it is.
    const md = (await handlers.save_file({ name: "page", ext: ".md", text: JSON.stringify("# Page\n\ntext") })) as { saved: string; chars: number };
    expect(readFileSync(md.saved, "utf8")).toBe("# Page\n\ntext");
  });

  it("save_file writes the text with saveData and the PC's own save settings, and answers its result", async () => {
    const { handlers } = await savingHandlers();
    const rows = [{ a: 1, b: "x" }, { a: 2, b: "y" }];
    const r = (await handlers.save_file({ name: "rates", ext: "csv", text: JSON.stringify(rows) })) as { saved: string; rows: number; columns: string[]; head: unknown[] };
    expect(r.rows).toBe(2);
    expect(r.columns).toEqual(["a", "b"]);
    expect(r.head).toEqual(rows);
    expect(readFileSync(r.saved, "utf8")).toBe("a,b\r\n1,x\r\n2,y\r\n");
    await expect(handlers.save_file({ name: "x", ext: "csv", text: "not json" })).rejects.toThrow(/not JSON/);
    await expect(handlers.save_file({ name: "../x", ext: "csv", text: "[]" })).rejects.toThrow();
  });
});
