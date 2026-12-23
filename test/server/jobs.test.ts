import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  status = 0;
  headers: Record<string, string> = {};
  destroyed = false;
  writableEnded = false;
  writeHead(status: number, headers: Record<string, string>): this { this.status = status; this.headers = headers; return this; }
  write(s: string): boolean { this.chunks.push(s); return true; }
  end(): void { this.writableEnded = true; this.emit("close"); }
  text(): string { return this.chunks.join(""); }
}
const res = (): FakeRes & ServerResponse => new FakeRes() as never;

const node = (id: string, o: Partial<NodeRecord> = {}): NodeRecord => ({
  id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, capabilities: ["notify", "save_file"], version: "0.1.0", ...o,
});

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe("JobHub stream", () => {
  it("opens an event stream with the proxy headers and a 2 KB padding comment", () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(r.headers["cache-control"]).toBe("no-cache");
    expect(r.headers["x-accel-buffering"]).toBe("no");
    expect(r.chunks[0]!.length).toBeGreaterThanOrEqual(2048);
    expect(r.chunks[0]!.startsWith(":")).toBe(true);
  });

  it("sends a ping every 15 s and stops after the stream closes", () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    vi.advanceTimersByTime(14_999);
    expect(r.text()).not.toContain("event: ping");
    vi.advanceTimersByTime(1);
    expect(r.text().match(/event: ping/g)).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(r.text().match(/event: ping/g)).toHaveLength(3);
    r.end();
    vi.advanceTimersByTime(60_000);
    expect(r.text().match(/event: ping/g)).toHaveLength(3);
    expect(hub.connected("a")).toBe(false);
  });

  it("a second stream from the same PC replaces the first", () => {
    const hub = new JobHub();
    const one = res(), two = res();
    hub.connect(node("a"), one);
    hub.connect(node("a"), two);
    expect(one.writableEnded).toBe(true);
    expect(hub.connected("a")).toBe(true);
    hub.broadcast("mirror", { n: 1 });
    expect(two.text()).toContain('event: mirror\ndata: {"n":1}');
    expect(one.text()).not.toContain("mirror");
  });

  it("drop closes the stream of a revoked PC", () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    hub.drop("a");
    expect(r.writableEnded).toBe(true);
    expect(hub.connected("a")).toBe(false);
  });
});

describe("JobHub jobs", () => {
  it("send writes a job event and resolves with the PC's data", async () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    const p = hub.send("a", "notify", { text: "hi" }, 5_000);
    const m = /event: job\ndata: (.+)\n\n/.exec(r.text())!;
    const job = JSON.parse(m[1]!) as { id: string; kind: string; args: unknown; deadline: number };
    expect(job).toMatchObject({ kind: "notify", args: { text: "hi" }, deadline: Date.now() + 5_000 });
    expect(hub.result("a", job.id, { ok: true, data: { shown: true } })).toBe(true);
    await expect(p).resolves.toEqual({ shown: true });
    expect(hub.result("a", job.id, { ok: true })).toBe(false);   // answered once only
  });

  it("an answer from another PC is refused", async () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    hub.connect(node("b"), res());
    const p = hub.send("a", "notify", {}, 5_000);
    const id = JSON.parse(/data: (.+)\n\n/.exec(r.text().replace(/^[^]*?\n\n/, ""))![1]!).id as string;
    expect(hub.result("b", id, { ok: true })).toBe(false);
    hub.result("a", id, { ok: false, error: "no display" });
    const e = await p.catch((x: unknown) => x) as SonbalError;
    expect(e.message).toMatch(/no display/);
    expect(e.cause).toBe("upstream_error");   // a refusal, not unreachability
  });

  it("a PC's error keeps its cause and the allow-listed extra; anything else is dropped", async () => {
    const hub = new JobHub();
    const r = res();
    hub.connect(node("a"), r);
    const ask = async (body: Record<string, unknown>): Promise<SonbalError> => {
      const p = hub.send("a", "browser.read", {}, 5_000);
      const job = [...r.text().matchAll(/event: job\ndata: (.+)\n\n/g)].at(-1)![1]!;
      hub.result("a", (JSON.parse(job) as { id: string }).id, { ok: false, ...body });
      return await p.catch((x: unknown) => x) as SonbalError;
    };
    const busy = await ask({
      error: "the same site is being read; try again in a moment", cause: "rate_limited",
      extra: {
        retry_in_s: 5, next_steps: ["wait"], setting: "web.max_bytes", http_status: 429, redirect_loop: true,
        blocked: ["10.0.0.1:80 (private)"], body: { content_type: "text/html", bytes: 10 },
        steps: [{ step: "x" }], data: { secret: 1 }, skip: true, extension: "not_installed", alternatives: ["x"],
      },
    });
    expect(busy).toBeInstanceOf(SonbalError);
    expect(busy.cause).toBe("rate_limited");
    expect(busy.message).toBe("the PC could not do it: the same site is being read; try again in a moment");
    expect(busy.extra).toEqual({
      retry_in_s: 5, next_steps: ["wait"], setting: "web.max_bytes", http_status: 429, redirect_loop: true,
      blocked: ["10.0.0.1:80 (private)"], body: { content_type: "text/html", bytes: 10 },
    });
    // Values of the wrong type are dropped one by one; the cause stays.
    const odd = await ask({ error: "refused", cause: "unreachable", extra: { retry_in_s: -1, next_steps: "wait", http_status: 42.5, redirect_loop: "yes", setting: 7, body: [] } });
    expect(odd.cause).toBe("unreachable");
    expect(odd.extra).toEqual({});
    // An unknown cause (a newer PC, or a malformed answer) is today's upstream_error, without its extra.
    const unknown = await ask({ error: "odd", cause: "melted", extra: { retry_in_s: 5 } });
    expect(unknown.cause).toBe("upstream_error");
    expect(unknown.extra).toEqual({});
    // An old PC's answer (no cause) stays upstream_error.
    const old = await ask({ error: "no display" });
    expect(old.cause).toBe("upstream_error");
    expect(old.message).toBe("the PC could not do it: no display");
  });

  it("fails at the deadline with the last signal text", async () => {
    const hub = new JobHub();
    hub.connect(node("a"), res());
    const p = hub.send("a", "notify", {}, 20_000);
    const seen = p.catch((e: unknown) => e);
    vi.advanceTimersByTime(20_000);
    const e = (await seen) as SonbalError;
    expect(e).toBeInstanceOf(SonbalError);
    expect(e.cause).toBe("unreachable");
    expect(e.message).toBe("the PC did not answer (last signal 20 s ago)");
  });

  it("fails at once for a PC that is not connected", async () => {
    const hub = new JobHub();
    vi.advanceTimersByTime(60_001);
    await expect(hub.send("ghost", "notify", {}, 5_000)).rejects.toThrow("the PC did not answer (no signal yet): it is not connected, so nothing was sent");
  });

  it("a job for a PC that went away moments ago (starting again) waits for it to come back, 15 s at most", async () => {
    const hub = new JobHub();
    const first = res();
    hub.connect(node("a"), first);
    first.end();
    const sent = hub.send("a", "notify", { n: 1 }, 40_000);
    await vi.advanceTimersByTimeAsync(4_000);
    const again = res();
    hub.connect(node("a"), again);
    await vi.advanceTimersByTimeAsync(0);
    const id = /"id":"([^"]+)"/.exec(again.text())![1]!;
    hub.result("a", id, { ok: true, data: "done" });
    await expect(sent).resolves.toBe("done");
    again.end();
    const lost = hub.send("a", "notify", {}, 40_000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await lost).toMatchObject({ cause: "unreachable", extra: { not_sent: true } });
  });
});

describe("JobHub pick", () => {
  it("takes the one with the latest request, skips the unconnected and the silent, and honours the preference", () => {
    const hub = new JobHub();
    const a = node("a", { last_request: "2026-11-19T10:00:00Z" });
    const b = node("b", { last_request: "2026-11-19T11:00:00Z" });
    hub.connect(a, res());
    hub.connect(b, res());
    expect(hub.pick("notify")?.id).toBe("b");
    expect(hub.pick("notify", "a")?.id).toBe("a");
    expect(hub.pick("notify", "nobody")?.id).toBe("b");
    expect(hub.pick("browser.read")).toBeUndefined();   // nobody lists it
    vi.advanceTimersByTime(46_000);
    hub.touch("a");
    expect(hub.pick("notify")?.id).toBe("a");   // b has been silent for more than 45 s
    expect(hub.pick("notify", "b")?.id).toBe("a");
    hub.drop("a");
    expect(hub.pick("notify")).toBeUndefined();
  });
});
