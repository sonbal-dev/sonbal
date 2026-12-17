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

/** The properties the schema declares (top level). */
export function schemaProperties(schema: object): string[] {
  const p = (schema as { properties?: unknown }).properties;
  return p !== null && typeof p === "object" ? Object.keys(p) : [];
}
