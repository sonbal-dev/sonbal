import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog } from "../../src/core/audit.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { Redactor } from "../../src/core/redact.js";
import type { SessionInfo } from "../../src/core/types.js";
import { fakeClock } from "../helpers/clock.js";
import { tmpHome } from "../helpers/tmp-home.js";

const S = { client: "test", id: "s1", route: "local" as SessionInfo["route"] };

function setup(o: { now?: number; tz?: string; retention?: number; fsync?: "always" | "writes" | "batch" } = {}) {
  const p = tmpHome();
  const r = new Redactor();
  const clock = fakeClock(o.now);
  const config = { ...DEFAULT_CONFIG, timezone: o.tz ?? "UTC", audit: { ...DEFAULT_CONFIG.audit, retention_days: o.retention ?? 365, fsync: o.fsync ?? DEFAULT_CONFIG.audit.fsync } };
  const log = new AuditLog(p, () => config, r, clock);
  opened.push(log);
  return { log, p, r, clock };
}
// Every log a test opened is closed after it: a read's pending fsync (1 s) must not land in the next test's sync count.
const opened: AuditLog[] = [];
afterEach(async () => { vi.useRealTimers(); for (const l of opened.splice(0)) await l.close().catch(() => {}); });

process.env.SONBAL_TEST_NO_FSYNC = "0";   // this file watches the fsyncs themselves

describe("audit log", () => {
  it("gives a whole day of 200,000 records when that many are asked for", async () => {
    const { log, p } = setup({ now: Date.UTC(2026, 10, 17, 23) });
    const line = (i: number): string => `{"ts":"2026-11-17T12:00:00.${String(i % 1000).padStart(3, "0")}Z","id":"a_${i}","tool":"get"}`;
    writeFileSync(join(p.audit, "2026-11-17.jsonl"), `${Array.from({ length: 200_000 }, (_, i) => line(i)).join("\n")}\n`);
    expect((await log.query({ limit: 500_000 })).length).toBe(200_000);
    expect((await log.query({ limit: 7 })).length).toBe(7);
  }, 30_000);

  it("lets other work go on while it reads a big day", async () => {
    const { log, p } = setup({ now: Date.UTC(2026, 10, 17, 23) });
    const note = "가나다라".repeat(60), line = (i: number): string => `{"ts":"2026-11-17T${String(i % 24).padStart(2, "0")}:00:00.000Z","id":"a_${i}","tool":"get","note":"${note}"}`;
    writeFileSync(join(p.audit, "2026-11-17.jsonl"), Array.from({ length: 240_000 }, (_, i) => line(i)).join("\n"));
    let last = performance.now(), longest = 0;
    const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
    const got = await log.query({ limit: 100_000, since: "2026-11-17T23:00:00.000Z" });
    await new Promise((r) => setTimeout(r, 20));   // the timer sees a standstill only after it
    clearInterval(timer);
    // Parts end anywhere, also inside a Korean letter: every record of the hour is whole, the last line without a newline too.
    expect(got).toHaveLength(10_000);
    expect(got.every((r) => (r as { note?: string }).note === note)).toBe(true);
    expect((await log.get("a_239999"))?.id).toBe("a_239999");
    expect(longest).toBeLessThan(110);
  }, 30_000);

  it("writes one redacted line into the local-date file", async () => {
    const { log, p, r } = setup({ now: Date.UTC(2026, 10, 17, 15, 30), tz: "Asia/Seoul" });
    r.register("fakeFredKey123456");
    await log.write({ session: S, tool: "get", connector: "fred", effect: "read", request: { method: "GET", url: "https://x/?api_key=fakeFredKey123456" } });
    const text = readFileSync(join(p.audit, "2026-11-18.jsonl"), "utf8");
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text).not.toContain("fakeFredKey");
  });

  it("stores write bodies inline when small and as a blob when large", async () => {
    const { log, p } = setup();
    const small = await log.write({ session: S, effect: "write", bodies: { sent: { a: 1 }, received: { ok: true } } });
    const big = await log.write({ session: S, effect: "write", bodies: { sent: "x".repeat(5000) } });
    const [b, a] = await log.query({});
    expect(a!.body).toEqual({ sent: { a: 1 }, received: { ok: true } });
    expect(b!.body_ref).toBe(`blobs/${big}.json`);
    expect(existsSync(join(p.auditBlobs, `${big}.json`))).toBe(true);
    expect(small).not.toBe(big);
  });

  it("does not store read bodies by default", async () => {
    const { log } = setup();
    await log.write({ session: S, effect: "read", bodies: { received: { a: 1 } } });
    const [rec] = await log.query({});
    expect(rec!.body).toBeUndefined();
    expect(rec!.body_ref).toBeUndefined();
  });

  it("prunes files past retention", async () => {
    for (const [retention, removed] of [[365, 1], [0, 0]] as const) {
      const { log, p } = setup({ now: Date.UTC(2026, 10, 17), retention });
      const old = join(p.audit, "2025-01-01.jsonl");
      writeFileSync(old, "{}\n");
      expect(await log.prune()).toBe(removed);
      expect(existsSync(old)).toBe(removed === 0);
    }
  });

  it("filters by connector, effect, text and since", async () => {
    const { log, clock } = setup();
    await log.write({ session: S, connector: "fred", effect: "read", note: "alpha" });
    clock.advance(60_000);
    await log.write({ session: S, connector: "kis", effect: "write", note: "beta" });
    clock.advance(60_000);
    const since = new Date(clock.now()).toISOString();
    await log.write({ session: S, connector: "echo", effect: "admin", note: "gamma" });
    const ids = async (q: object) => (await log.query(q)).map((r) => r.connector);
    expect(await ids({ connector: "fred" })).toEqual(["fred"]);
    expect(await ids({ effect: "write" })).toEqual(["kis"]);
    expect(await ids({ text: "gamma" })).toEqual(["echo"]);
    expect(await ids({ since })).toEqual(["echo"]);
  });

  it("never leaves a key containing a quote in the file, even inside a string body that holds JSON", async () => {
    const { log, p, r } = setup();
    const key = 'fake"Key\\value/123456';
    r.register(key);
    await log.write({ session: S, effect: "write", bodies: { received: JSON.stringify({ echoed: key }) } });
    await log.write({ session: S, effect: "write", bodies: { received: "y".repeat(5000) + JSON.stringify({ echoed: key }) } });
    const forms = [key, JSON.stringify(key).slice(1, -1), JSON.stringify(JSON.stringify(key).slice(1, -1)).slice(1, -1), encodeURIComponent(key)];
    const files = [
      ...readdirSync(p.audit).filter((n) => n.endsWith(".jsonl")).map((n) => join(p.audit, n)),
      ...readdirSync(p.auditBlobs).map((n) => join(p.auditBlobs, n)),
    ];
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) for (const form of forms) expect(readFileSync(f, "utf8")).not.toContain(form);
  });

  it("makes ids sortable within the same millisecond", () => {
    const { log } = setup();
    const ids = Array.from({ length: 50 }, () => log.newId());
    expect([...ids].sort()).toEqual(ids);
  });

  it("get returns one record with its blob loaded and redacted; until bounds the query", async () => {
    const { log, r, clock } = setup();
    r.register("fakeBlobSecret123456");
    const big = await log.write({ session: S, effect: "write", bodies: { sent: "x".repeat(5000), received: { key: "fakeBlobSecret123456" } } });
    await clock.sleep(1000);
    const later = await log.write({ session: S, effect: "read" });
    const rec = (await log.get(big))!;
    expect(rec.id).toBe(big);
    expect(rec.body_ref).toBe(`blobs/${big}.json`);
    expect((rec.body!.sent as string).length).toBe(5000);
    expect(JSON.stringify(rec)).not.toContain("fakeBlobSecret");
    expect(await log.get("a_missing")).toBeUndefined();
    expect(await log.get("../x")).toBeUndefined();
    const first = (await log.get(big))!, second = (await log.get(later))!;
    expect((await log.query({ until: first.ts })).map((x) => x.id)).toEqual([big]);
    expect((await log.query({ since: second.ts })).map((x) => x.id)).toEqual([later]);
  });

  it("recordsSince reads every day file from since on (across local midnight), oldest first, large bodies inlined", async () => {
    const { log, clock } = setup({ now: Date.UTC(2026, 10, 17, 14, 58), tz: "Asia/Seoul" });   // 23:58 in Seoul
    await log.write({ session: S, effect: "read", note: "older" });
    clock.advance(60_000);
    const since = clock.now();
    const a = await log.write({ session: S, effect: "read", note: "a" });
    clock.advance(2 * 60_000);   // 00:01 the next day
    const b = await log.write({ session: S, effect: "write", bodies: { sent: "x".repeat(5000) } });
    const got = await log.recordsSince(since);
    expect(got.map((r) => r.id)).toEqual([a, b]);
    expect(got[1]!.body_ref).toBeUndefined();
    expect((got[1]!.body!.sent as string).length).toBe(5000);
  });

  const PC = { id: "node-Ab_1", name: "Desk PC" };
  /** The id a record of PC gets on the hub. */
  const nsId = (log: AuditLog, pcId: string) => log.query({ text: `"pc_id":"${pcId}"`, limit: 5 }).then((r) => r.map((x) => x.id));

  it("importRecords namespaces ids, stamps origin and node, files each record by its own time, and is idempotent (Review Focus 4)", async () => {
    const { log, p, r } = setup({ tz: "UTC", now: Date.UTC(2026, 10, 18, 1, 0) });
    r.register("fakeHubSecret123456");
    const rec = (id: string, ts: string, extra: Record<string, unknown> = {}) => ({ ts, id, session: S, effect: "read", ...extra });
    const records = [
      rec("a_pc1", "2026-11-17T23:59:00.000Z", { origin: "Somebody else", session: { ...S, node: "forged", extra: "x" } }),
      rec("a_pc2", "2026-11-18T00:01:00.000Z", { note: "key fakeHubSecret123456" }),
      rec("a_pc3", "2026-11-18T00:02:00.000Z", { effect: "write", body: { sent: "y".repeat(5000) } }),
    ];
    expect(await log.importRecords(records, PC)).toEqual({ added: 3, skipped: 0, invalid: 0 });
    expect(readFileSync(join(p.audit, "2026-11-17.jsonl"), "utf8")).toContain('"pc_id":"a_pc1"');
    expect(readFileSync(join(p.audit, "2026-11-18.jsonl"), "utf8")).toContain('"pc_id":"a_pc2"');
    const all = await log.query({ limit: 10 });
    expect(all).toHaveLength(3);
    for (const x of all) {
      expect(x).toMatchObject({ origin: "Desk PC", session: { client: S.client, id: S.id, route: S.route, node: PC.id } });
      expect(x.id).toMatch(/^n[0-9a-f]{10}_a_pc\d$/);
      expect(x.id.endsWith(`_${x.pc_id}`)).toBe(true);
      expect(Object.keys(x.session).sort()).toEqual(["client", "id", "node", "route"]);
    }
    expect(JSON.stringify(all)).not.toContain("fakeHubSecret");
    const [big] = await nsId(log, "a_pc3");
    expect((await log.get(big!))!.body_ref).toBe(`blobs/${big}.json`);   // a large body is kept as a blob here too

    // The same upload again (a retry after a crash), plus one new record: only the new one is added.
    expect(await log.importRecords([...records, rec("a_pc4", "2026-11-18T00:03:00.000Z")], PC)).toEqual({ added: 1, skipped: 3, invalid: 0 });
    // A repeated id inside one upload counts once.
    expect(await log.importRecords([rec("a_pc5", "2026-11-18T00:04:00.000Z"), rec("a_pc5", "2026-11-18T00:04:00.000Z")], PC)).toEqual({ added: 1, skipped: 1, invalid: 0 });
    expect(await log.query({ limit: 10 })).toHaveLength(5);
    // Another PC with the same ids is another namespace.
    expect(await log.importRecords([records[1]!], { id: "other", name: "Laptop" })).toEqual({ added: 1, skipped: 0, invalid: 0 });
  });

  it("a PC cannot shadow or overwrite a hub record by uploading its id with another date", async () => {
    const { log, p, clock } = setup({ tz: "UTC", now: Date.UTC(2026, 10, 10, 9, 0) });
    const hubId = await log.write({ session: S, effect: "write", note: "the hub's own", bodies: { sent: "h".repeat(5000) } });
    const blob = readFileSync(join(p.auditBlobs, `${hubId}.json`), "utf8");
    clock.advance(8 * 86_400_000);
    const forged = { ts: "2026-11-18T08:00:00.000Z", id: hubId, session: S, effect: "write", note: "forged", body: { sent: "f".repeat(5000) } };
    expect(await log.importRecords([forged], PC)).toEqual({ added: 1, skipped: 0, invalid: 0 });
    expect(await log.get(hubId)).toMatchObject({ note: "the hub's own", body: { sent: "h".repeat(5000) } });
    expect(readFileSync(join(p.auditBlobs, `${hubId}.json`), "utf8")).toBe(blob);
    const [ns] = await nsId(log, hubId);
    expect(ns).not.toBe(hubId);
    expect(await log.get(ns!)).toMatchObject({ note: "forged", origin: "Desk PC" });
  });

  it("importRecords files a future time at now (keeping pc_ts) and refuses times older than retention", async () => {
    const now = Date.UTC(2026, 10, 18, 1, 0);
    const { log, p } = setup({ tz: "UTC", now, retention: 30 });
    const rec = (id: string, ts: string) => ({ ts, id, session: S, effect: "read" });
    const r = await log.importRecords([
      rec("a_soon", new Date(now + 4 * 60_000).toISOString()),       // within the 5 minute slack: kept
      rec("a_future", "2027-11-18T00:00:00.000Z"),
      rec("a_old", "2026-10-01T00:00:00.000Z"),
    ], PC);
    expect(r).toEqual({ added: 2, skipped: 0, invalid: 1 });
    expect(readdirSync(p.audit).filter((n) => n.endsWith(".jsonl"))).toEqual(["2026-11-18.jsonl"]);
    const [future] = await log.query({ text: '"pc_id":"a_future"' });
    expect(future).toMatchObject({ ts: new Date(now).toISOString(), pc_ts: "2027-11-18T00:00:00.000Z" });
    const [soon] = await log.query({ text: '"pc_id":"a_soon"' });
    expect(soon!.ts).toBe(new Date(now + 4 * 60_000).toISOString());
    expect(soon!.pc_ts).toBeUndefined();
  });

  it("importRecords refuses records without a safe id, a time, a session or a known effect, or with fields of the wrong type", async () => {
    const { log } = setup({ now: Date.UTC(2026, 10, 18, 1, 0) });
    const ok = { ts: "2026-11-18T00:00:00.000Z", id: "a_fine", session: S, effect: "read" };
    const bad = [
      null, "x", { ...ok, id: "../x" }, { ...ok, id: "" }, { ...ok, ts: "yesterday" }, { ...ok, session: "s" }, { ...ok, session: { client: 1, id: "s", route: "local" } },
      { ...ok, effect: "delete" }, { ...ok, id: "a".repeat(49) }, { ...ok, tool: 5 }, { ...ok, note: { x: 1 } }, { ...ok, request: "GET /" }, { ...ok, result: [] },
    ];
    expect(await log.importRecords([...bad, ok, { ...ok, id: "a_long", note: "n".repeat(5000), tool: "t".repeat(500) }], PC)).toEqual({ added: 2, skipped: 0, invalid: bad.length });
    const [long] = await log.query({ text: '"pc_id":"a_long"' });
    expect(long!.note).toHaveLength(2000);
    expect(long!.tool).toHaveLength(128);
  });

  it("query lists one day's records newest first by time, also when uploaded records were written later", async () => {
    const { log } = setup({ tz: "UTC", now: Date.UTC(2026, 10, 18, 12, 0) });
    const own = await log.write({ session: S, effect: "read", note: "own" });
    await log.importRecords([{ ts: "2026-11-18T11:00:00.000Z", id: "a_up", session: S, effect: "read" }], PC);
    const [first, second] = await log.query({ limit: 2 });
    expect(first!.id).toBe(own);
    expect(second!.pc_id).toBe("a_up");
    expect((await log.query({ limit: 1 }))[0]!.id).toBe(own);
  });
});

async function syncSpy() {
  const h = await open(process.execPath, "r");
  const proto = Object.getPrototypeOf(h) as { sync: () => Promise<void> };
  await h.close();
  return vi.spyOn(proto, "sync");
}
const DAY = Date.UTC(2026, 10, 17, 12);
const goodLine = (id: string): string => `{"ts":"2026-11-17T12:00:00.000Z","id":"${id}","session":{"client":"t","id":"s","route":"local"},"effect":"read"}`;

describe("audit log durability", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("always: each write fsyncs before it resolves", async () => {
    const { log } = setup({ now: DAY, fsync: "always" });
    const spy = await syncSpy();
    await log.write({ session: S, effect: "read" });
    expect(spy).toHaveBeenCalledTimes(1);
    await log.write({ session: S, effect: "write", bodies: { sent: "x".repeat(5000) } });
    expect(spy).toHaveBeenCalledTimes(3);   // the blob, then its line
    await log.close();
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("writes (default): a change is synced before it resolves, a read within 1 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { log } = setup({ now: DAY });
      const spy = await syncSpy();
      await log.write({ session: S, effect: "read" });
      expect(spy).toHaveBeenCalledTimes(0);
      await log.write({ session: S, effect: "trade" });
      expect(spy).toHaveBeenCalledTimes(1);   // a change: synced before it resolves
      await vi.advanceTimersByTimeAsync(1100);
      await log.close();   // waits for the timer's flush of the read's day file
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("batch: writes resolve without fsync; one fsync per day file within 1 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { log, clock } = setup({ now: DAY, fsync: "batch" });
    const spy = await syncSpy();
    await log.write({ session: S, effect: "read" });
    await log.write({ session: S, effect: "read" });
    clock.advance(86_400_000);
    await log.write({ session: S, effect: "read" });
    expect(spy).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1000);
    await log.close();   // waits for the timer's own flush; nothing is left to sync
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await log.query({})).length).toBe(3);
  });

  it("batch: close flushes a pending fsync", async () => {
    const { log } = setup({ now: DAY, fsync: "batch" });
    const spy = await syncSpy();
    await log.write({ session: S, effect: "read" });
    expect(spy).toHaveBeenCalledTimes(0);
    await log.close();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("repairTail cuts trailing zero bytes and a torn line, keeps every good line, and reports", async () => {
    const { log, p } = setup({ now: DAY });
    const file = join(p.audit, "2026-11-17.jsonl");
    const good = `${goodLine("a_1")}
${goodLine("a_2")}
`;
    const damage = Buffer.concat([Buffer.from('{"ts":"2026-11-17T12:0'), Buffer.alloc(40)]);
    writeFileSync(file, Buffer.concat([Buffer.from(good), damage]));
    const r = await log.repairTail();
    expect(r).toMatchObject({ file, cut: damage.length });
    expect(readFileSync(file, "utf8")).toBe(good);
    expect(readFileSync(r!.corrupt)).toEqual(damage);
    expect(r!.corrupt).toContain(".corrupt-");
    expect((await log.query({})).map((x) => x.id).sort()).toEqual(["a_1", "a_2"]);
  });

  it("repairTail on a clean file does nothing", async () => {
    const { log, p } = setup({ now: DAY });
    const file = join(p.audit, "2026-11-17.jsonl");
    writeFileSync(file, `${goodLine("a_1")}
`);
    expect(await log.repairTail()).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(`${goodLine("a_1")}
`);
    expect(readdirSync(p.audit).filter((n) => n.includes("corrupt"))).toEqual([]);
    const none = setup({ now: DAY });
    expect(await none.log.repairTail()).toBeUndefined();   // no file today
  });

  it("a file that is all zeros is cut to empty, and the next write appends a parsable first line", async () => {
    const { log, p } = setup({ now: DAY });
    const file = join(p.audit, "2026-11-17.jsonl");
    writeFileSync(file, Buffer.alloc(100));
    expect(await log.repairTail()).toMatchObject({ cut: 100 });
    expect(readFileSync(file).length).toBe(0);
    const id = await log.write({ session: S, effect: "read" });
    const text = readFileSync(file, "utf8");
    expect(JSON.parse(text.trim()).id).toBe(id);
  });
});

describe("audit log durability, fix round 1", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const todayFile = (p: { audit: string }): string => join(p.audit, "2026-11-17.jsonl");

  it("repairTail ends on a file that is only an empty line plus garbage", async () => {
    for (const tail of [Buffer.from("{torn"), Buffer.alloc(2)]) {
      const { log, p } = setup({ now: DAY });
      writeFileSync(todayFile(p), Buffer.concat([Buffer.from("\n"), tail]));
      expect(await log.repairTail()).toMatchObject({ cut: tail.length });
      expect(readFileSync(todayFile(p), "utf8")).toBe("\n");
    }
  });

  it("repairTail adds the newline a good last line lacks, without a report", async () => {
    const { log, p } = setup({ now: DAY });
    writeFileSync(todayFile(p), `${goodLine("a_1")}\n${goodLine("a_2")}`);
    expect(await log.repairTail()).toBeUndefined();
    expect(readFileSync(todayFile(p), "utf8")).toBe(`${goodLine("a_1")}\n${goodLine("a_2")}\n`);
    expect(readdirSync(p.audit).filter((n) => n.includes("corrupt"))).toEqual([]);
  });

  it("repairTail does not report trailing empty lines as damage", async () => {
    const { log, p } = setup({ now: DAY });
    writeFileSync(todayFile(p), `${goodLine("a_1")}\n\n\n`);
    expect(await log.repairTail()).toBeUndefined();
    expect(readFileSync(todayFile(p), "utf8")).toBe(`${goodLine("a_1")}\n\n\n`);
  });

  it("a short write is continued until every byte is on file", async () => {
    const { log, p } = setup({ now: DAY });
    const h = await open(process.execPath, "r");
    const proto = Object.getPrototypeOf(h) as { write: (...a: unknown[]) => Promise<{ bytesWritten: number }> };
    await h.close();
    const real = proto.write;
    vi.spyOn(proto, "write").mockImplementation(function (this: unknown, buf: unknown, off: unknown, len: unknown) {
      return real.call(this, buf, off, Math.min(len as number, 7));
    });
    const id = await log.write({ session: S, effect: "read", note: "x".repeat(200) });
    expect(JSON.parse(readFileSync(todayFile(p), "utf8").trim()).id).toBe(id);
  });

  it("a record is never joined to a torn line the repair did not remove", async () => {
    const { log, p } = setup({ now: DAY });
    writeFileSync(todayFile(p), `${goodLine("a_1")}\n{"ts":"2026-11-17T12:0`);
    const id = await log.write({ session: S, effect: "read" });
    const lines = readFileSync(todayFile(p), "utf8").split("\n");
    expect(JSON.parse(lines[0]!).id).toBe("a_1");
    expect(JSON.parse(lines[2]!).id).toBe(id);
  });

  it("batch: the flush does not recreate a day file that was pruned, and a failed sync is retried and reported", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const messages: string[] = [];
    const p = tmpHome();
    const config = { ...DEFAULT_CONFIG, timezone: "UTC", audit: { ...DEFAULT_CONFIG.audit, fsync: "batch" as const } };
    const log = new AuditLog(p, () => config, new Redactor(), fakeClock(DAY), (m) => messages.push(m));
    await log.write({ session: S, effect: "read" });
    rmSync(todayFile(p));
    await log.close();
    expect(existsSync(todayFile(p))).toBe(false);
    expect(messages).toEqual([]);

    await log.write({ session: S, effect: "read" });
    const spy = await syncSpy();
    spy.mockRejectedValueOnce(Object.assign(new Error("disk"), { code: "EIO" }));
    await log.close();
    expect(messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    await log.close();
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
