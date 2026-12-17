// $ref for `sequence`: {"$ref": "<i>.<path>"} stands for a value of an earlier step's (unredacted) envelope.
import { SonbalError, type Envelope } from "../../core/types.js";

const REF = /^(\d+)((?:\.[^.[\]]+|\[\d+\])*)$/;
const SEGMENT = /\.([^.[\]]+)|\[(\d+)\]/g;

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Replaces every object that is exactly {"$ref": string} in `args` (at any depth) with the value it points to.
 * `results[i]` is the envelope of step i (undefined when it has not run); `at` is the step the args belong to, so a
 * reference may only point at an earlier step. `onValue` sees each resolved value (a copy) and may throw to refuse it. Throws SonbalError("bad_request") naming the bad reference.
 */
export function resolveRefs(args: unknown, results: ReadonlyArray<Envelope | undefined>, at: number, onValue?: (value: unknown, ref: string) => void): unknown {
  if (Array.isArray(args)) return args.map((v) => resolveRefs(v, results, at, onValue));
  if (!isPlain(args)) return args;
  const keys = Object.keys(args);
  if (keys.length === 1 && keys[0] === "$ref" && typeof args.$ref === "string") {
    // A copy: the step gets no shared reference into an earlier answer.
    const value = structuredClone(lookup(args.$ref, results, at));
    onValue?.(value, args.$ref);
    return value;
  }
  // Own properties only (an own "__proto__" key stays a plain key and never becomes the prototype).
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, resolveRefs(v, results, at, onValue)]));
}

function lookup(ref: string, results: ReadonlyArray<Envelope | undefined>, at: number): unknown {
  const bad = (why: string): SonbalError => new SonbalError("bad_request", `$ref "${ref}": ${why}`, {
    next_steps: ['Use {"$ref": "<i>.<path>"} with i the number of an earlier step, e.g. "0.data.price" or "1.data.rows[0].id".'],
  });
  const m = REF.exec(ref);
  if (!m) throw bad("not of the form <i>.<path> (segments .key or [n]).");
  const i = Number(m[1]);
  if (i >= at) throw bad(`step ${i} is not before this step (${at}); only earlier steps can be referenced.`);
  let cur: unknown = results[i];
  if (cur === undefined) throw bad(`step ${i} has not run.`);
  for (const s of (m[2] ?? "").matchAll(SEGMENT)) {
    if (s[1] !== undefined) {
      if (!isPlain(cur) || !Object.hasOwn(cur, s[1])) throw bad(`step ${i} has no "${s[1]}" at this point of the path.`);
      cur = cur[s[1]];
    } else {
      const n = Number(s[2]);
      if (!Array.isArray(cur) || n >= cur.length) throw bad(`step ${i} has no item [${n}] at this point of the path.`);
      cur = cur[n];
    }
  }
  return cur;
}
