import type { InputField, InputItems, InputType } from "./schema.js";

const typesOf = (f: InputField | InputItems): readonly InputType[] => (Array.isArray(f.type) ? f.type : [f.type as InputType]);

function matches(t: InputType, v: unknown): boolean {
  switch (t) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
  }
}

/** Strings become numbers/booleans when the field has exactly one such type (clients often send everything as text). */
function coerce(f: InputField, v: unknown): unknown {
  if (typeof v !== "string" || Array.isArray(f.type)) return v;
  const t = typesOf(f)[0]!;
  const s = v.trim();
  if ((t === "number" || t === "integer") && /^-?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  if (t === "boolean" && (s === "true" || s === "false")) return s === "true";
  return v;
}

export function validateInput(schema: Record<string, InputField> | undefined, args: unknown):
  { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
  const defs = schema ?? {};
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
    return { ok: false, errors: ["arguments must be an object"] };
  }
  const given = (args ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  const value: Record<string, unknown> = {};
  for (const key of Object.keys(given)) if (!Object.hasOwn(defs, key)) errors.push(`unknown argument "${key}"`);
  for (const [name, f] of Object.entries(defs)) {
    let v = Object.hasOwn(given, name) ? given[name] : undefined;
    if (v === undefined || v === null) {
      if (f.default !== undefined) value[name] = f.default;
      else if (f.required) errors.push(`missing required argument "${name}"`);
      continue;
    }
    v = coerce(f, v);
    if (!typesOf(f).some((t) => matches(t, v))) { errors.push(`"${name}" must be ${typesOf(f).join(" or ")}`); continue; }
    if (f.enum && !f.enum.some((e) => e === v)) { errors.push(`"${name}" must be one of ${f.enum.map((e) => JSON.stringify(e)).join(", ")}`); continue; }
    const items = f.items;
    if (items && Array.isArray(v)) {
      const bad = v.findIndex((x) => !typesOf(items).some((t) => matches(t, x)) || (items.enum !== undefined && !items.enum.some((e) => e === x)));
      if (bad >= 0) {
        const want = items.enum ? `one of ${items.enum.map((e) => JSON.stringify(e)).join(", ")}` : typesOf(items).join(" or ");
        errors.push(`"${name}" items must be ${want} (item ${bad} is not)`);
        continue;
      }
    }
    value[name] = v;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

export function toJsonSchema(schema: Record<string, InputField> | undefined):
  { type: "object"; properties: Record<string, object>; required?: string[] } {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const [name, f] of Object.entries(schema ?? {})) {
    const p: Record<string, unknown> = { type: Array.isArray(f.type) ? [...f.type] : f.type };
    if (f.description) p.description = f.description;
    if (f.enum) p.enum = [...f.enum];
    if (f.default !== undefined) p.default = f.default;
    // Some clients (VS Code language model tools, Gemini) reject an array schema without items.
    if (typesOf(f).includes("array")) {
      const items: Record<string, unknown> = {};
      if (f.items) {
        items.type = Array.isArray(f.items.type) ? [...f.items.type] : f.items.type;
        if (f.items.enum) items.enum = [...f.items.enum];
      }
      p.items = items;
    }
    properties[name] = p;
    if (f.required) required.push(name);
  }
  return required.length ? { type: "object", properties, required } : { type: "object", properties };
}
