import { describe, expect, it } from "vitest";
import { LineTransport } from "../../src/mcp/transport.js";

describe("LineTransport", () => {
  it("LineTransport splits and joins lines", async () => {
    const out: string[] = []; const got: unknown[] = []; const t = new LineTransport((l) => out.push(l)); t.onmessage = (m) => got.push(m);
    t.deliver('{"jsonrpc":"2.0","id":1,"method":"ping"}'); expect(got).toEqual([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    await t.send({ jsonrpc: "2.0", id: 1, result: {} }); expect(out).toEqual(['{"jsonrpc":"2.0","id":1,"result":{}}\n']);
  });

  it("ignores blank lines, tolerates CRLF and reports bad lines as errors", () => {
    const got: unknown[] = []; const errors: Error[] = []; const t = new LineTransport(() => {});
    t.onmessage = (m) => got.push(m); t.onerror = (e) => errors.push(e);
    t.deliver(""); t.deliver("   "); t.deliver('{"jsonrpc":"2.0","method":"notifications/initialized"}\r\n');
    t.deliver("not json"); t.deliver('{"hello":1}');
    expect(got).toEqual([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
    expect(errors).toHaveLength(2);
  });

  it("reports non-string input as an error instead of throwing", () => {
    const errors: Error[] = []; const t = new LineTransport(() => {}); t.onerror = (e) => errors.push(e);
    expect(() => t.deliver(undefined as unknown as string)).not.toThrow();
    expect(() => t.deliver(42 as unknown as string)).not.toThrow();
    expect(errors).toHaveLength(2);
  });

  it("close fires onclose once and stops traffic", async () => {
    const out: string[] = []; const got: unknown[] = []; let closed = 0; const t = new LineTransport((l) => out.push(l));
    t.onmessage = (m) => got.push(m); t.onclose = () => closed++;
    await t.close(); await t.close(); expect(closed).toBe(1);
    t.deliver('{"jsonrpc":"2.0","id":1,"method":"ping"}'); expect(got).toEqual([]);
    await expect(t.send({ jsonrpc: "2.0", id: 1, result: {} })).rejects.toThrow(/closed/);
    expect(out).toEqual([]);
  });
});
