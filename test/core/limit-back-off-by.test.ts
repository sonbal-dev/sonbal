import { describe, expect, it } from "vitest";
import { fakeClock } from "../helpers/clock.js";
import { GET, testCore } from "../helpers/test-core.js";

// Design: docs/design/2026-12-22-context-filter.md (a 429 from one model must not stop the next model).
const conn = (limits: string) => `sonbal: 1
id: ai
kind: http
hosts:
  default: https://api.example.test
headers_allowed: [content-type]
effects:
  - { match: { method: POST }, effect: read }
${limits}`;
const ask = (model: unknown, n: number) => ({ connector: "ai", method: "POST", path: "/v1/decide", body: { model, n } });

async function open(limits: string) {
  const sent: string[] = [];
  const core = await testCore({
    clock: fakeClock(), user: { "ai.yaml": conn(limits) },
    respond: (r) => {
      const { model } = JSON.parse(r.body!) as { model: string };
      sent.push(model);
      return model === "busy" ? { status: 429, json: { model }, headers: { "retry-after": "60" } } : { status: 200, json: { model } };
    },
  });
  return { core, sent };
}

describe("limits.back_off_by", () => {
  it("a 429 holds only the calls with the same value of that body field", async () => {
    const { core, sent } = await open(`limits: { enforce: "100/s", back_off_by: model }\n`);
    expect(await core.pipeline.call(ask("busy", 1), GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(await core.pipeline.call(ask("free", 2), GET)).toMatchObject({ ok: true });
    const before = sent.length;
    expect(await core.pipeline.call(ask("busy", 3), GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    expect(sent.length).toBe(before);   // still resting: nothing was sent
    await core.close();
  });

  it("without the field in the body, or without the setting, the whole connector rests as before", async () => {
    const { core } = await open(`limits: { enforce: "100/s" }\n`);
    await core.pipeline.call(ask("busy", 1), GET);
    expect(await core.pipeline.call(ask("free", 2), GET)).toMatchObject({ ok: false, cause: "rate_limited" });
    await core.close();
  });
});
