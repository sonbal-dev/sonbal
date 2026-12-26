// Checks arguments against an external MCP tool's own JSON Schema before the server sees them (design 7 section 5.3),
// so a wrong call is answered here with the field and what it expects.
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const compiled = new WeakMap<object, ValidateFunction | Error>();

function compile(schema: object): ValidateFunction | Error {
  let v = compiled.get(schema);
  if (v === undefined) {
    try { v = ajv.compile(schema); } catch (e) { v = e instanceof Error ? e : new Error(String(e)); }
    compiled.set(schema, v);
  }
  return v;
}

const describeError = (e: ErrorObject): string => {
  const where = e.instancePath === "" ? "" : e.instancePath.slice(1).replace(/\//g, ".");
  if (e.keyword === "required") return `${where ? `${where}.` : ""}${String((e.params as { missingProperty: string }).missingProperty)} is required`;
  if (e.keyword === "additionalProperties") return `${String((e.params as { additionalProperty: string }).additionalProperty)} is not an input of this tool`;
  return `${where || "the arguments"} ${e.message ?? "is invalid"}`;
};

/** ok, or the problems in plain words. A schema the validator cannot read lets the arguments through to the server. */
export function checkArgs(schema: object, args: Record<string, unknown>): { ok: true } | { ok: false; errors: string[] } {
  const v = compile(schema);
  if (v instanceof Error) return { ok: true };
  if (v(args)) return { ok: true };
  return { ok: false, errors: [...new Set((v.errors ?? []).map(describeError))] };
}

/** Text where the schema wants only a yes or no or a number ("true", "5"), as that; anything else stays as given. */
export function inSchemaTypes(schema: object, args: Record<string, unknown>): Record<string, unknown> {
  const props = (schema as { properties?: Record<string, { type?: unknown } | undefined> }).properties ?? {};
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    const type = Object.hasOwn(props, k) ? props[k]?.type : undefined, s = typeof v === "string" ? v.trim() : "";
    if (type === "boolean" && (s === "true" || s === "false")) return [k, s === "true"];
    if ((type === "number" && /^-?\d+(\.\d+)?$/.test(s)) || (type === "integer" && /^-?\d+$/.test(s))) return [k, Number(s)];
    return [k, v];
  }));
}

/** What a tool takes, for a refused call: each input with its choices or type, the required ones marked, and what was given that is none. */
export function takes(schema: object, given: Record<string, unknown>): string {
  const s = schema as { properties?: Record<string, { type?: unknown; enum?: unknown[] } | undefined>; required?: unknown };
  const props = Object.entries(s.properties ?? {}), needed = new Set(Array.isArray(s.required) ? s.required : []);
  if (props.length === 0) return "";
  const one = ([k, p]: (typeof props)[number]): string => {
    const kind = Array.isArray(p?.enum) ? `one of ${p.enum.slice(0, 12).map((e) => JSON.stringify(e)).join(", ")}${p.enum.length > 12 ? ` and ${p.enum.length - 12} more` : ""}` : typeof p?.type === "string" ? p.type : "";
    return `${k}${needed.has(k) || kind ? ` (${[needed.has(k) ? "required" : "", kind].filter(Boolean).join(", ")})` : ""}`;
  };
  const list = [...props.filter(([k]) => needed.has(k)), ...props.filter(([k]) => !needed.has(k))].slice(0, 20).map(one).join(", ");
  const none = Object.keys(given).filter((k) => !props.some(([p]) => p === k));
  return `${none.length > 0 ? `${none.slice(0, 5).join(", ")} ${none.length === 1 ? "is" : "are"} not among its inputs; ` : ""}it takes ${list}${props.length > 20 ? ` and ${props.length - 20} more` : ""}`;
}

/** The properties the schema declares (top level). */
export function schemaProperties(schema: object): string[] {
  const p = (schema as { properties?: unknown }).properties;
  return p !== null && typeof p === "object" ? Object.keys(p) : [];
}
