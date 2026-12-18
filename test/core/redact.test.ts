import { describe, expect, it } from "vitest";
import { MASK, Redactor } from "../../src/core/redact.js";

describe("Redactor", () => {
  it("keeps JSON valid when a registered value is a bare number in JSON text", () => {
    const r = new Redactor();
    r.register("98765432");
    const text = JSON.stringify({ account: 98765432, list: [98765432, 1], nested: { n: 1987654321 }, s: "x98765432" });
    const out = r.redact(text);
    expect(out).not.toContain("98765432");
    expect(() => JSON.parse(out)).not.toThrow();
    expect(JSON.parse(out)).toEqual({ account: "***", list: ["***", 1], nested: { n: "1***1" }, s: "x***" });
  });
  it("does not touch a mask inside a JSON string", () => {
    const r = new Redactor();
    r.register("98765432");
    const text = JSON.stringify({ msg: "account: 98765432, then", list: ["a, 98765432]"], n: 98765432 });
    const out = r.redact(text);
    expect(JSON.parse(out)).toEqual({ msg: "account: ***, then", list: ["a, ***]"], n: "***" });
  });
  it("leaves masks in plain text unquoted", () => {
    const r = new Redactor();
    r.register("98765432");
    expect(r.redact("key 98765432 here")).toBe("key *** here");
  });
  it("masks raw and encoded forms", () => {
    const r = new Redactor();
    const v = "fakeKisAppSecret+/=abc def";
    r.register(v);
    for (const form of [v, encodeURIComponent(v), encodeURIComponent(v).replace(/%20/g, "+"), encodeURI(v)])
      expect(r.redact(`x ${form} y`)).toBe("x *** y");
  });
  it("ignores values shorter than 6", () => {
    const r = new Redactor();
    r.register("abc12");
    expect(r.redact("abc12")).toBe("abc12");
    expect(r.has("abc12")).toBe(false);
  });
  it("ignores empty, undefined and null", () => {
    const r = new Redactor();
    r.register(undefined);
    r.register(null);
    r.register("");
    expect(r.redact("anything")).toBe("anything");
  });
  it("replaces longer forms first", () => {
    const r = new Redactor();
    r.register("secret/value1");
    expect(r.redact("secret%2Fvalue1")).toBe("***");
  });
  it("masks URLSearchParams and JSON-escaped forms", () => {
    const r = new Redactor();
    const v = 'fake"Key' + String.fromCharCode(92) + "~!()x";
    r.register(v);
    expect(r.redact(new URLSearchParams([["k", v]]).toString())).toBe("k=***");
    expect(r.redact(JSON.stringify({ v }))).toBe('{"v":"***"}');
  });
  it("has() reports registered raw values and MASK is ***", () => {
    const r = new Redactor();
    r.register("fakeValue123");
    expect(r.has("fakeValue123")).toBe(true);
    expect(r.has("other-value")).toBe(false);
    expect(MASK).toBe("***");
  });
  it("unregister removes a value and its encoded forms", () => {
    const r = new Redactor();
    const v = "fakeToken/abc def";
    r.register(v);
    r.register("otherValue123");
    r.unregister(v);
    expect(r.has(v)).toBe(false);
    for (const form of [v, encodeURIComponent(v), JSON.stringify(v)]) expect(r.redact(form)).toBe(form);
    expect(r.redact("otherValue123")).toBe("***");
    r.unregister("never-registered");
    r.unregister(undefined);
    expect(r.redact("otherValue123")).toBe("***");
  });
  it("unregister keeps a form another registered value still produces", () => {
    const r = new Redactor();
    const a = "secret/value1";
    const b = encodeURIComponent(a); // "secret%2Fvalue1": a raw value equal to one of a's encoded forms
    r.register(a);
    r.register(b);
    r.unregister(a);
    expect(r.redact(a)).toBe(a);
    expect(r.redact(b)).toBe("***");
    expect(r.has(b)).toBe(true);
    r.unregister(b);
    expect(r.redact(b)).toBe(b);
  });
  it("registering a value again after unregister masks it again", () => {
    const r = new Redactor();
    r.register("fakeValue123");
    r.unregister("fakeValue123");
    r.register("fakeValue123");
    expect(r.redact("x fakeValue123")).toBe("x ***");
  });
  it("instances do not share values", () => {
    const a = new Redactor();
    const b = new Redactor();
    a.register("fakeValue123");
    expect(b.redact("fakeValue123")).toBe("fakeValue123");
  });
});

describe("Redactor hardening", () => {
  const BS = String.fromCharCode(92);
  const E = String.fromCharCode(0xe9);
  it("masks the longer value when a shorter prefix value is also registered", () => {
    const r = new Redactor();
    r.register("abcdef");
    r.register("abcdef123456");
    expect(r.redact("abcdef123456")).toBe("***");
  });
  it("matches percent-encoded forms case-insensitively", () => {
    const r = new Redactor();
    r.register("secret/value1");
    expect(r.redact("secret%2fvalue1")).toBe("***");
    expect(r.redact("secret%2Fvalue1")).toBe("***");
  });
  it("masks the JSON slash escape form", () => {
    const r = new Redactor();
    r.register("ab/cdefgh");
    expect(r.redact(`ab${BS}/cdefgh`)).toBe("***");
  });
  it("masks ensure_ascii unicode-escape forms in both hex cases", () => {
    const r = new Redactor();
    r.register(`fakeK${E}y12345`);
    expect(r.redact(`fakeK${BS}u00e9y12345`)).toBe("***");
    expect(r.redact(`fakeK${BS}u00E9y12345`)).toBe("***");
    const s = new Redactor();
    s.register(`ab/K${E}yzzz`);
    expect(s.redact(`ab${BS}/K${BS}u00e9yzzz`)).toBe("***");
  });
  it("still masks the raw value when a lone surrogate breaks encoding", () => {
    const r = new Redactor();
    const v = "fakeKey" + String.fromCharCode(0xd800) + "tail1";
    expect(() => r.register(v)).not.toThrow();
    expect(r.has(v)).toBe(true);
    expect(r.redact(`x ${v} y`)).toBe("x *** y");
  });
  describe("holders", () => {
    const v = "Pw-4f9a7c";
    it("hold masks until release", () => {
      const r = new Redactor();
      expect(r.hold(v, "s1")).toBe(true);
      expect(r.redact(`x ${v}`)).toBe("x ***");
      expect(r.release("s1")).toBe(1);
      expect(r.redact(`x ${v}`)).toBe(`x ${v}`);
    });
    it("a vault value survives a session release", () => {
      const r = new Redactor();
      r.register(v);
      r.hold(v, "s1");
      expect(r.release("s1")).toBe(0);
      expect(r.redact(v)).toBe("***");
    });
    it("two holders", () => {
      const r = new Redactor();
      r.hold(v, "s1");
      r.hold(v, "s2");
      r.release("s1");
      expect(r.redact(v)).toBe("***");
      r.release("s2");
      expect(r.redact(v)).toBe(v);
    });
    it("short values are not held", () => {
      const r = new Redactor();
      expect(r.hold("12345", "s1")).toBe(false);
      expect(r.redact("12345")).toBe("12345");
    });
    it("encoded forms follow the holder", () => {
      const r = new Redactor();
      const w = "pw é/&=+ test";
      const forms = [encodeURIComponent(w), JSON.stringify(w).slice(1, -1)];
      r.hold(w, "s1");
      for (const f of forms) expect(r.redact(`x ${f}`)).toBe("x ***");
      r.release("s1");
      for (const f of forms) expect(r.redact(`x ${f}`)).toBe(`x ${f}`);
    });
    it("unregister drops only the vault's holding", () => {
      const r = new Redactor();
      r.register(v);
      r.hold(v, "s1");
      r.unregister(v);
      expect(r.redact(v)).toBe("***");
      expect(r.has(v)).toBe(true);
    });
  });
});

describe("redactor quick check", () => {
  it("keeps up with values added and dropped (the one-scan check is rebuilt)", () => {
    const r = new Redactor();
    expect(r.redact("nothing here")).toBe("nothing here");
    r.register("alphaSecret123456");
    expect(r.redact("x alphaSecret123456 y")).toBe("x *** y");
    r.hold("betaSecret987654", "s1");
    expect(r.redact("betaSecret987654")).toBe("***");
    expect(r.count("alphaSecret123456 betaSecret987654")).toBe(2);
    r.release("s1");
    expect(r.redact("betaSecret987654")).toBe("betaSecret987654");
    r.unregister("alphaSecret123456");
    expect(r.redact("alphaSecret123456")).toBe("alphaSecret123456");
  });
});

describe("redactWhole", () => {
  it("gives redact()'s answer for a large text, also after a value is added or dropped", () => {
    const r = new Redactor();
    const big = "x".repeat(120_000) + " gammaSecret555555";
    expect(r.redactWhole(big)).toBe(big);
    r.register("gammaSecret555555");
    expect(r.redactWhole(big)).toBe(r.redact(big));
    expect(r.redactWhole(big).endsWith(" ***")).toBe(true);
    r.unregister("gammaSecret555555");
    expect(r.redactWhole(big)).toBe(big);
  });
});
