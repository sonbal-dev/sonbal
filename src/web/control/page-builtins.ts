// Map and Set for the scripts that work inside a page. Old sites put a class of their own in the place of one: a Java-like
// Map with put and containsKey, say (www.nl.go.kr). What Playwright puts into the page then fails ("this._engines.set is
// not a function"), and page.evaluate answers null for every list and object without a word. The page keeps what it has:
// only the script gets a whole one, made here, and only when the page's is not.

/** Declares `Map` and `Set` in the scope it stands in: the page's own when they are whole, else these. */
export const WHOLE_MAP_SET = `const { Map, Set } = (() => {
  const g = globalThis;
  const whole = (C, names) => { try { return typeof C === "function" && typeof C.prototype[Symbol.iterator] === "function" && names.every((n) => typeof C.prototype[n] === "function"); } catch { return false; } };
  const mapOk = whole(g.Map, ["get", "set", "has", "delete", "clear", "forEach", "keys", "values", "entries"]);
  const setOk = whole(g.Set, ["add", "has", "delete", "clear", "forEach", "keys", "values", "entries"]);
  if (mapOk && setOk) return g;
  const byRef = (k) => (typeof k === "object" && k !== null) || typeof k === "function";
  const name = (k) => typeof k === "symbol" ? k : typeof k + ":" + String(k);
  class SonbalMap {
    constructor(from) { this._head = {}; this._head.p = this._head; this.clear(); if (from !== undefined && from !== null) for (const [k, v] of from) this.set(k, v); }
    clear() { for (let e = this._head.n; e; e = e.n) { e.gone = true; e.p = this._head; } this._head.n = undefined; this._last = this._head; this._refs = new WeakMap(); this._names = Object.create(null); this._size = 0; }
    get size() { return this._size; }
    _find(k) { return byRef(k) ? this._refs.get(k) : this._names[name(k)]; }
    has(k) { return this._find(k) !== undefined; }
    get(k) { const e = this._find(k); return e === undefined ? undefined : e.v; }
    set(k, v) {
      const old = this._find(k);
      if (old !== undefined) { old.v = v; return this; }
      const e = { k: k === 0 ? 0 : k, v, p: this._last, n: undefined, gone: false };
      this._last.n = e; this._last = e; this._size++;
      if (byRef(k)) this._refs.set(k, e); else this._names[name(k)] = e;
      return this;
    }
    delete(k) {
      const e = this._find(k);
      if (e === undefined) return false;
      if (byRef(k)) this._refs.delete(k); else delete this._names[name(k)];
      e.p.n = e.n; if (e.n) e.n.p = e.p; else this._last = e.p;
      e.gone = true; this._size--;
      return true;
    }
    *_walk() { for (let e = this._head; ;) { while (e.gone) e = e.p; e = e.n; if (!e) return; yield e; } }
    *entries() { for (const e of this._walk()) yield [e.k, e.v]; }
    *keys() { for (const e of this._walk()) yield e.k; }
    *values() { for (const e of this._walk()) yield e.v; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(f, self) { for (const e of this._walk()) f.call(self, e.v, e.k, this); }
  }
  class SonbalSet {
    constructor(from) { this._map = new SonbalMap(); if (from !== undefined && from !== null) for (const v of from) this.add(v); }
    get size() { return this._map.size; }
    add(v) { this._map.set(v, v); return this; }
    has(v) { return this._map.has(v); }
    delete(v) { return this._map.delete(v); }
    clear() { this._map.clear(); }
    keys() { return this._map.keys(); }
    values() { return this._map.keys(); }
    *entries() { for (const v of this._map.keys()) yield [v, v]; }
    [Symbol.iterator]() { return this._map.keys(); }
    forEach(f, self) { for (const v of this._map.keys()) f.call(self, v, v, this); }
  }
  return { Map: mapOk ? g.Map : SonbalMap, Set: setOk ? g.Set : SonbalSet };
})();`;

/** The opening of a script that is one function: the engines' own all are, `(() => {` or `function() {`. */
const FUNCTION = /^\s*\(?\s*(?:async\s+)?(?:function\s*\w*\s*\([^()]*\)|\([^()]*\)\s*=>)\s*\{/;
const USES = /\bnew (?:Map|Set)\b/;
/** One that has its own by these names in that scope, as far as its first lines say, is left alone. */
const OWN = /\b(?:const|let|var|class|function)\s+(?:Map|Set)\b|\b(?:const|let|var)\s*\{[^}]*\b(?:Map|Set)\b/;

/** The params of a client's command: a function put into the page that uses Map or Set gets whole ones, everything else goes as it is. */
export function withBuiltins(method: string, params: Record<string, unknown>): Record<string, unknown> {
  const key = method === "Runtime.evaluate" ? "expression" : method === "Runtime.callFunctionOn" ? "functionDeclaration" : undefined;
  const x = key === undefined ? undefined : params[key];
  if (typeof x !== "string" || !USES.test(x)) return params;
  const open = FUNCTION.exec(x)?.[0].length;
  return open === undefined || OWN.test(x.slice(0, 5_000)) ? params : { ...params, [key!]: `${x.slice(0, open)}\n${WHOLE_MAP_SET}\n${x.slice(open)}` };
}
