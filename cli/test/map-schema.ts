import assert from "node:assert/strict";

// Test-only validator for every keyword used by this schema. No runtime dependency.
export type Schema = { type?: string; const?: unknown; enum?: unknown[]; required?: string[]; properties?: Record<string, Schema>; additionalProperties?: boolean; items?: Schema; minItems?: number; maxItems?: number; minimum?: number; pattern?: string; format?: string; allOf?: Schema[]; anyOf?: Schema[]; not?: Schema; if?: Schema; then?: Schema; else?: Schema };

// F8: the validator fails on any keyword, type or format it does not implement, anywhere in the schema.
const KEYWORDS = new Set(["$schema", "$id", "title", "description", "type", "const", "enum", "required", "properties", "additionalProperties", "items", "minItems", "maxItems", "minimum", "pattern", "format", "allOf", "anyOf", "not", "if", "then", "else"]);
function assertImplemented(schema: Schema, at = "#"): void {
  assert.ok(schema !== null && typeof schema === "object" && !Array.isArray(schema), `${at}: the test validator requires an object schema`);
  for (const [key, value] of Object.entries(schema)) {
    assert.ok(KEYWORDS.has(key), `${at}: the test validator does not implement "${key}"`);
    if (key === "type") assert.ok(["array", "boolean", "integer", "number", "object", "string"].includes(value as string), `${at}: the test validator does not implement type "${value}"`);
    if (key === "format") assert.equal(value, "date-time", `${at}: the test validator does not implement format "${value}"`);
    if (key === "additionalProperties" || key === "items") assert.equal(typeof value, key === "items" ? "object" : "boolean", `${at}: the test validator does not implement this form of "${key}"`);
  }
  for (const [name, sub] of Object.entries(schema.properties ?? {})) assertImplemented(sub, `${at}/properties/${name}`);
  for (const key of ["items", "not", "if", "then", "else"] as const) if (schema[key] !== undefined) assertImplemented(schema[key], `${at}/${key}`);
  for (const key of ["allOf", "anyOf"] as const) (schema[key] ?? []).forEach((sub, i) => assertImplemented(sub, `${at}/${key}/${i}`));
}

export function validate(value: unknown, schema: Schema): void {
  assertImplemented(schema);
  check(value, schema);
}

function check(value: unknown, schema: Schema): void {
  if (schema.type) assert.ok(schema.type === "array" ? Array.isArray(value) : schema.type === "integer" ? Number.isInteger(value) : schema.type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value) : typeof value === schema.type);
  if (Object.hasOwn(schema, "const")) assert.deepEqual(value, schema.const);
  if (schema.enum) assert.ok(schema.enum.includes(value));
  if (schema.minimum !== undefined) assert.ok((value as number) >= schema.minimum);
  if (schema.pattern) assert.match(value as string, new RegExp(schema.pattern));
  if (schema.format === "date-time") assert.ok(!Number.isNaN(Date.parse(value as string)));
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) assert.ok(value.length >= schema.minItems);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems);
    if (schema.items) for (const item of value) check(item, schema.items);
  } else if (typeof value === "object" && value !== null) {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(object, key), `missing ${key}`);
    for (const [key, item] of Object.entries(object)) {
      const documented = Object.hasOwn(schema.properties ?? {}, key);
      if (schema.additionalProperties === false) assert.ok(documented, `undocumented ${key}`);
      if (documented) check(item, schema.properties![key]!);
    }
  }
  const matches = (s: Schema) => { try { check(value, s); return true; } catch { return false; } };
  for (const s of schema.allOf ?? []) check(value, s);
  if (schema.anyOf) assert.ok(schema.anyOf.some(matches));
  if (schema.not) assert.ok(!matches(schema.not));
  if (schema.if) { const branch = matches(schema.if) ? schema.then : schema.else; if (branch) check(value, branch); }
}
