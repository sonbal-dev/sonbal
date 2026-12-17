// The page hook, run in the page's own world at document start on the sites of control sessions only (registered by
// PageHook.sites). Chrome tells neither CDP nor an extension API about a pop-up it blocked, nor about a dialog a
// page showed before a debugger was attached: this reports both. It changes nothing for the page: every wrapper calls
// the function it wrapped and returns its value.
//
// It leaves no name of its own in the page: no global, no product name. Each wrapper is a Proxy of the original (same
// name and length), and Function.prototype.toString answers for a wrapper with the original's own text. What a page can
// still find while a session works on the site: that `Function.prototype.toString` is itself a Proxy; the stack frames
// of an error thrown through a wrapper (a Proxy trap shows as an anonymous frame of this script, with the extension's
// address); a wrapper has no own `prototype` as a native method has none either; and side effects (a getter the page
// defined on its own objects is not run by the hook, but a page that patches `Function.prototype.apply`/`Reflect.apply`
// before the hook runs cannot be ruled out). The reports go to the bridge on a channel whose name the page never sees.
import { HOOK_TEXT_MAX, HOOK_URL_MAX, type HookReport } from "./hook-channel.js";

type Fn = (...args: unknown[]) => unknown;
type Win = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

// Taken at load, before any page script: the hook builds its reports with these only.
const call = Reflect.apply, slice = String.prototype.slice, Str = String, hasOwn = Object.hasOwn;
/** The keys a report can have: reports are built from this list, not from `Object.keys` of what was passed. */
const KEYS = ["what", "url", "target", "userGesture", "dialog", "type", "message", "inPopup"];

/** A string a page passed, as text. Only primitives are read: an object's own `toString` would run page code (twice). */
function textOf(v: unknown, max: number): string {
  if (typeof v === "string") return call(slice, v, [0, max]) as string;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return call(slice, Str(v), [0, max]) as string;
  return "";
}

/** A getter (or data value) of `name` on `obj` or its prototypes, taken now. */
function reader(obj: unknown, name: string, apply: typeof Reflect.apply): (() => unknown) | undefined {
  for (let o = obj as object | null; o !== null && o !== undefined; o = Object.getPrototypeOf(o) as object | null) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (!d) continue;
    const get = d.get;
    if (get) return () => apply(get, obj, []);
    return () => d.value as unknown;
  }
  return undefined;
}

/**
 * Wraps `window.open`, `alert`, `confirm` and `prompt` of `win`, and reports through `emit` (one JSON string per
 * report). Everything it needs is taken now (Reflect.apply, JSON.stringify, the URL `href` getter, the activation
 * state's getter), so a page that patches them later does not reach the hook and the hook runs no page code.
 */
export function installHook(win: Win, emit: (json: string) => void): void {
  const apply = Reflect.apply, define = Object.defineProperty, describe = Object.getOwnPropertyDescriptor, bare = Object.create as (p: null) => Record<string, unknown>;
  const stringify = JSON.stringify, Wrapper = Proxy;
  const hrefGetter = Object.getOwnPropertyDescriptor((win.URL as { prototype?: object } | undefined)?.prototype ?? {}, "href")?.get;
  const activation = (win.navigator as { userActivation?: unknown } | undefined)?.userActivation;
  const isActive = activation === undefined ? undefined : reader(activation, "isActive", apply);
  const originals = new WeakMap<object, object>();   // a wrapper -> what it wraps
  const masked = new WeakSet<object>();              // the Function.prototype objects whose toString answers for wrappers

  const report = (r: HookReport): void => { try { emit(stringify(r)); } catch { /* the page must not feel it */ } };
  const make = (fields: Record<string, unknown>): Record<string, unknown> => { const o = bare(null); for (let i = 0; i < KEYS.length; i++) { const k = KEYS[i]!; if (hasOwn(fields, k)) o[k] = fields[k]; } return o; };

  /** An address argument as text: a URL object by its own `href` getter (a brand check, no page code), anything else as a primitive. */
  const addressOf = (v: unknown): string => {
    if (typeof v === "object" && v !== null && hrefGetter) {
      try { return textOf(apply(hrefGetter, v, []), HOOK_URL_MAX); } catch { return ""; }
    }
    return textOf(v, HOOK_URL_MAX);
  };

  const maskToString = (target: Win): void => {
    const proto = target.Function?.prototype as Win | undefined;
    if (!proto || masked.has(proto)) return;
    const d = describe(proto, "toString");
    if (!d || typeof d.value !== "function") return;
    const wrapper = new Wrapper(d.value as Fn, { apply: (t, thisArg, args) => apply(t, originals.get(thisArg as object) ?? thisArg, args) });
    originals.set(wrapper, d.value);
    define(proto, "toString", { ...d, value: wrapper });
    masked.add(proto);
  };

  const replace = (target: Win, name: string, make_: (original: Fn) => ProxyHandler<Fn>["apply"]): void => {
    const d = describe(target, name);
    if (!d || typeof d.value !== "function" || (!d.writable && !d.configurable)) return;
    const original = d.value as Fn;
    const wrapper = new Wrapper(original, { apply: make_(original) });
    originals.set(wrapper, original);
    try { define(target, name, { ...d, value: wrapper }); } catch { return; }
    maskToString(target);
  };

  /** `inPopup`: the reports come from the opener's wrapper of a window it opened, not from that window's own hook. */
  const wrapDialogs = (target: Win, inPopup: boolean): void => {
    for (const type of ["alert", "confirm", "prompt"] as const) {
      replace(target, type, (original) => (_t, thisArg, args) => {
        const dialog = make({ type, message: textOf(args[0], HOOK_TEXT_MAX) });
        report(make({ what: "dialog.called", dialog, ...(inPopup ? { inPopup: true } : {}) }) as unknown as HookReport);
        return apply(original, thisArg, args);
      });
    }
  };

  wrapDialogs(win, false);
  replace(win, "open", (original) => (_t, thisArg, args) => {
    let userGesture = false;   // read before the call: opening may use the activation up
    try { userGesture = isActive?.() === true; } catch { /* unknown */ }
    const opened = apply(original, thisArg, args) as unknown;
    if (opened === null) {
      report(make({ what: "popup.blocked", url: addressOf(args[0]), target: textOf(args[1], HOOK_URL_MAX), userGesture }) as unknown as HookReport);
    } else if (typeof opened === "object" && opened !== undefined) {
      // A window the page opened (about:blank is reused for the page's own writing, spike 3): its dialogs are reported too.
      try { wrapDialogs(opened as Win, true); } catch { /* another origin */ }
    }
    return opened;
  });
}
