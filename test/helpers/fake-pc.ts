// A fake attached PC for the hub-side tests: it is connected to a real JobHub over a recorded stream and answers each
// job it is given through `answer` (or never, when `answer` returns "silent").
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { JobHub } from "../../src/server/jobs.js";
import type { NodeRecord } from "../../src/server/nodes.js";

export interface SeenJob { id: string; kind: string; args: Record<string, unknown> }
export type Answer = { ok: true; data?: unknown } | { ok: false; error: string; cause?: string; extra?: Record<string, unknown> } | "silent";

class FakeRes extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  onJob: (job: SeenJob) => void = () => {};
  writeHead(): this { return this; }
  write(s: string): boolean {
    const m = /^event: job\ndata: (.*)\n\n$/s.exec(s);
    if (m) onMicrotask(() => this.onJob(JSON.parse(m[1]!) as SeenJob));
    return true;
  }
  end(): void { this.writableEnded = true; this.emit("close"); }
}
const onMicrotask = (f: () => void): void => { queueMicrotask(f); };

export function fakePc(hub: JobHub, id: string, answer: (job: SeenJob) => Answer, o: Partial<NodeRecord> = {}): { node: NodeRecord; jobs: SeenJob[] } {
  const node: NodeRecord = {
    id, name: `pc-${id}`, token_hash: "0".repeat(64), paired_at: 0, version: "0.1.0",
    capabilities: ["notify", "open_url", "save_file", "read_file"], ...o,
  };
  const res = new FakeRes();
  const jobs: SeenJob[] = [];
  res.onJob = (job) => {
    jobs.push(job);
    const a = answer(job);
    if (a !== "silent") hub.result(id, job.id, a);
  };
  hub.connect(node, res as unknown as ServerResponse);
  return { node, jobs };
}
