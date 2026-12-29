// A page that put its own class in the place of Map or Set (www.nl.go.kr, 2026-12-28): what our engines put into it gets whole ones.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { WHOLE_MAP_SET, withBuiltins } from "../../../src/web/control/page-builtins.js";

const OLD_MAP = "globalThis.Map = function () { this.map = new Object(); }; Map.prototype = { put: function (k, v) { this.map[k] = v; }, get: function (k) { return this.map[k]; }, size: function () { return 0; }, keys: function () { return []; } };";
const inPage = (before: string, code: string): unknown => runInNewContext(`${before}\n(() => { ${WHOLE_MAP_SET}\n${code} })()`);
const SAME = `
  const out = [], a = {}, f = () => 1, y = Symbol("y"), m = new Map([[1, "one"], ["1", "text"], [a, "obj"], [f, "fn"], [y, "sym"], [NaN, "nan"], [null, "null"], [undefined, "undef"], [-0, "zero"]]);
  out.push(m.size, m.get(1), m.get("1"), m.get(a), m.get(f), m.get(y), m.get(NaN), m.get(null), m.get(undefined), m.get(0), m.has({}), m.get("__proto__"), m.has("constructor"));
  m.set(1, "uno"); out.push([...m.values()].join(), m.delete("1"), m.delete("1"), m.size);
  const walked = []; for (const [k, v] of m) { walked.push(v); if (v === "uno") { m.delete(1); m.delete(a); m.set("late", "late"); } } out.push(walked.join());
  m.forEach((v, k, all) => out.push(v, all === m)); m.clear(); m.set("x", 1); out.push(m.size, [...m.keys()].join(), [...m.entries()].join());
  const s = new Set([3, 3, "3", a, a]); s.add(4).delete(3); out.push(s.size, s.has(a), s.has(3), [...s].length, [...s.entries()][0].join(), [...new Set("hello")].join(""));
  const seen = []; for (const v of s) { seen.push(typeof v); if (seen.length < 6) s.add("n" + seen.length); } out.push(seen.join()); s.clear(); out.push(s.size);
  return JSON.stringify(out);`;

describe("a whole Map and Set", () => {
  it("does what the browser's own does, where the page replaced either", () => {
    const real = runInNewContext(`(() => { ${SAME} })()`);
    expect(inPage(OLD_MAP, SAME)).toBe(real);
    expect(inPage("globalThis.Set = function () {};", SAME)).toBe(real);
    expect(inPage(`${OLD_MAP} globalThis.Set = undefined;`, SAME)).toBe(real);
  });
  it("a page that kept them keeps being used, and none is changed", () => {
    expect(inPage("", "return Map === globalThis.Map && Set === globalThis.Set")).toBe(true);
    expect(inPage(OLD_MAP, "return Map !== globalThis.Map && Set === globalThis.Set && typeof globalThis.Map.prototype.put === 'function'")).toBe(true);
  });
});

describe("withBuiltins", () => {
  const bundle = readFileSync(join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "lib", "coreBundle.js"), "utf8");
  it("Playwright still makes its two page scripts as one function", () => {
    expect(bundle.match(/\(\(\) => \{\s+\$\{globalsSnapshot\}\s+const module = \{\};\s+\$\{source\d+\}\s+return new \(module\.exports\.(?:UtilityScript|InjectedScript)\(\)\)\(/g)).toHaveLength(2);
  });
  const script = (name: string): string => `\n(() => {\n const module = {};\n ${"/* long */".repeat(1200)} module.exports = {}; module.exports.${name} = () => class { constructor() { this._engines = new Map(); this._engines.set("css", 1); } n() { return this._engines.size; } };\n return new (module.exports.${name}())(globalThis, false);\n})();`;
  it("its scripts work in a page with an old Map; without it they fail as they did", () => {
    for (const name of ["UtilityScript", "InjectedScript"]) {
      const p = withBuiltins("Runtime.evaluate", { expression: script(name), contextId: 3 });
      expect(p.contextId).toBe(3);
      expect(runInNewContext(`${OLD_MAP}\n(${String(p.expression).trim().replace(/;$/, "")}).n()`)).toBe(1);
      expect(() => runInNewContext(`${OLD_MAP}\n${script(name)}`)).toThrow("_engines.set is not a function");
    }
  });
  it("a function called on an element, and one with inputs, get them too", () => {
    const f = (decl: string): string => String(withBuiltins("Runtime.callFunctionOn", { functionDeclaration: decl }).functionDeclaration);
    expect(runInNewContext(`${OLD_MAP}\n(${f("function() { const m = new Map([[1, this.x]]); return m.has(1) && m.get(1); }")}).call({ x: "me" })`)).toBe("me");
    expect(runInNewContext(`${OLD_MAP}\n(${f("(a, b) => { return new Map([[a, b]]).get(a); }")})("k", 5)`)).toBe(5);
  });
  it("any other command goes as it came", () => {
    for (const [m, p] of [
      ["Runtime.evaluate", { expression: "new Map()" }], ["Runtime.evaluate", { expression: "(() => { return 1; })()" }], ["Page.navigate", { url: "x" }],
      ["Runtime.callFunctionOn", { functionDeclaration: "function() { const Map = 1; return new Set(); }" }], ["Runtime.evaluate", { expression: "(() => { const { Set } = window; return new Set(); })()" }],
    ] as const) expect(withBuiltins(m, p)).toBe(p);
  });
});
